/**
 * Stickiness must survive the three ways the in-memory Map is reset: a plugin
 * reload (HMR), `STORE_LIMIT` eviction, and a host restart. The receipts file
 * is the durable record, so a session that ever flipped replays as flipped.
 */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { apply, Config } from '../lib/index.js';
import { cli } from '../lib/cli.mjs';

function fakeHost(config) {
  const handlers = new Map();
  const sections = [];
  const tools = new Map();
  const ctx = {
    tools: { schemas: () => [], register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section: entry => sections.push(entry) },
    get: () => undefined,
    on: (name, handler) => handlers.set(name, handler),
  };
  apply(ctx, config);
  return { handlers, sections, tools };
}

/** Mock only the `gate` op; every other op still runs the real Rust CLI. */
function stubGate(probabilities) {
  const original = cli.eval;
  const calls = [];
  cli.eval = (op, args) => {
    if (op !== 'gate') return original(op, args);
    const probability = probabilities[Math.min(calls.length, probabilities.length - 1)];
    calls.push(probability);
    return { active: probability >= (args?.threshold ?? 0.62), probability, label: '', usage: {}, latencyMs: 0 };
  };
  return { calls, restore() { cli.eval = original; } };
}

const userMsg = text => ({ role: 'user', content: [{ type: 'text', text }] });
const configOf = receiptsFile => Config({
  policy: { enabled: true },
  gate: { enabled: true, threshold: 0.5 },
  receiptsFile,
  shellTools: ['bash'],
});

test('a session that already flipped replays as flipped instead of paying a verdict again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmm-sticky-'));
  const receipts = join(dir, 'r.jsonl');
  writeFileSync(receipts, [
    JSON.stringify({ at: '2026-12-17T06:54:57.923Z', type: 'gate', session_id: 'session-sticky', active: true, probability: 0.54, via: 'typesafe', reason: null, state: 'USER: npm 升级到最新版' }),
    JSON.stringify({ at: '2026-12-17T06:55:10.000Z', type: 'gate', session_id: 'session-other', active: false, probability: 0.08, via: 'typesafe', reason: null, state: 'USER: 读一下配置' }),
  ].join('\n') + '\n');
  const stub = stubGate([0.9]);
  try {
    const host = fakeHost(configOf(receipts));
    const preStep = host.handlers.get('agent/pre-step');
    assert.ok(preStep, 'pre-step hook present');
    const decision = { messages: [userMsg('USER: 简单问题')] };
    const out = await preStep({ agent: { id: 'session-sticky' } }, async () => decision);
    assert.equal(stub.calls.length, 0, 'the replayed flag must short-circuit before any verdict');
    assert.equal(out, decision, 'and must not re-inject the dialect');
    const status = host.tools.get('harnessmm_status');
    const value = await status.execute({}, { agent: { id: 'session-sticky' } });
    assert.equal(value.gate_active, true, 'status reports the replayed flag');
  } finally {
    stub.restore();
  }
});

test('a plugin reload keeps the flip: the fresh module replays it from receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmm-reload-'));
  const receipts = join(dir, 'r.jsonl');
  const stub = stubGate([0.9, 0.9]);
  try {
    const first = fakeHost(configOf(receipts));
    const preStep = first.handlers.get('agent/pre-step');
    const decision = { messages: [userMsg('USER: 修复构建失败并跑测试')] };
    const flipped = await preStep({ agent: { id: 'session-reload' } }, async () => decision);
    assert.equal(stub.calls.length, 1, 'the first mount judges once');
    assert.notEqual(flipped, decision, 'and injects the dialect at the flip');

    const reloaded = fakeHost(configOf(receipts));
    const preStepAfter = reloaded.handlers.get('agent/pre-step');
    stub.calls.length = 0;
    const later = { messages: [userMsg('USER: 继续跑测试')] };
    const out = await preStepAfter({ agent: { id: 'session-reload' } }, async () => later);
    assert.equal(stub.calls.length, 0, 'after a reload the flip is replayed, not re-judged');
    assert.equal(out, later);
  } finally {
    stub.restore();
  }
});
