/**
 * Flow checks for conditional EDG: mock the typed-decide HTTP verdict so the
 * simple→complex flip is deterministic, then drive the real agent/pre-step
 * hook and assert injection / stickiness / re-evaluation every step.
 */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync } from 'node:fs';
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

/**
 * Inject typed-decide verdicts through the CLI bridge seam. The thin plugin
 * performs every pure decision in harnessmm-cli (a separate process), so a
 * globalThis.fetch stub can no longer reach the verdict: we swap `cli.eval`
 * instead. Only the `gate` op is mocked — `stateFromMessages` and the rest run
 * the real Rust code, so the flow still exercises the full decision chain.
 */
function stubDecide(probabilities) {
  const original = cli.eval;
  const calls = [];
  cli.eval = (op, args) => {
    if (op === 'gate') {
      const probability = probabilities[Math.min(calls.length, probabilities.length - 1)];
      calls.push({ url: `http://127.0.0.1:10300/v1/systemone`, options: args, probability });
      return {
        active: probability >= (args?.threshold ?? 0.62),
        probability,
        label: probability >= (args?.threshold ?? 0.62) ? 'yes' : 'no',
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, status: 'KNOWN' },
        latencyMs: 0,
      };
    }
    return original(op, args);
  };
  return {
    calls,
    restore() { cli.eval = original; },
  };
}

function u(text) {
  return { role: 'user', content: [{ type: 'text', text }] };
}

test('gate flips ON mid-session, injects once, then stops judging (no empty tax)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmm-gate-flow-'));
  // [trivial, trivial, complex→ON, ...later steps must NOT re-judge]
  // A 0.1 after ON would never be consulted — the gate is past judging.
  const probabilities = [0.1, 0.1, 0.9, 0.1, 0.1, 0.1];
  const stub = stubDecide(probabilities);
  try {
    const host = fakeHost(Config({
      policy: { enabled: true },
      gate: { enabled: true, threshold: 0.5 },
      receiptsFile: join(dir, 'r.jsonl'),
      shellTools: ['bash'],
    }));
    const preStep = host.handlers.get('agent/pre-step');
    assert.ok(preStep, 'pre-step hook present');
    const agent = { id: 'session-flow' };
    const status = host.tools.get('harnessmm_status');

    const step = async (messages) => {
      const decision = await preStep({ agent }, async () => ({ kind: 'enter', messages }));
      return decision;
    };

    // 1) trivial: gate off, no injection
    let d = await step([u('print hello')]);
    assert.equal(d.messages.length, 1);
    assert.equal((await status.execute({}, { agent })).gate_active, false);

    // 2) still trivial: gate off
    d = await step([u('print hello'), { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }]);
    assert.equal(d.messages.length, 2);

    // 3) complex → verdict ON: dialect injected exactly once
    d = await step([u('print hello'), u('now lint all 20 files one by one, check each exit code')]);
    assert.equal(d.messages.length, 3, 'dialect notice appended on activation');
    assert.ok(JSON.stringify(d.messages.at(-1).content).includes('CHISEL_PLAN'));
    assert.equal((await status.execute({}, { agent })).gate_active, true);

    // 4) ON again: no re-injection, and crucially NO re-judging
    d = await step([u('print hello'), u('now lint all 20 files one by one')]);
    assert.equal(d.messages.length, 2, 'no re-injection while already active');

    // 5) a later step must not consult the gate at all
    d = await step([u('print hello')]);
    assert.equal(d.messages.length, 1);

    // 6) gate stays sticky without spending another verdict
    d = await step([u('print hello')]);
    assert.equal(d.messages.length, 1);
    assert.equal((await status.execute({}, { agent })).gate_active, true, 'gate stays sticky (graph may be frozen)');

    assert.equal(stub.calls.length, 3, 'judging stops after the flip — no inert per-turn tax');
    assert.ok(stub.calls.every(c => String(c.url).includes('10300')), 'verdicts hit the typed-decide endpoint');

    // Gate records persist the exact state the verdict saw, so false negatives
    // can be audited later. The last verdict is the one that flipped ON.
    const recs = readFileSync(join(dir, 'r.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(o => o.type === 'gate');
    assert.equal(recs.length, 3, 'one gate record per verdict');
    assert.ok(recs.every(r => typeof r.state === 'string' && r.state.length > 0), 'every gate record carries the state it judged');
    assert.ok(recs.at(-1).state.includes('lint all 20 files'), 'flip-triggering state is persisted verbatim');
  } finally {
    stub.restore();
  }
});

test('unreachable decide endpoint degrades to plain loop (fail-closed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmm-gate-fc-'));
  const original = cli.eval;
  cli.eval = (op, args) => {
    if (op === 'gate') throw new Error('ECONNREFUSED');
    return original(op, args);
  };
  try {
    const host = fakeHost(Config({
      policy: { enabled: true },
      gate: { enabled: true, threshold: 0.5 },
      receiptsFile: join(dir, 'r.jsonl'),
    }));
    const preStep = host.handlers.get('agent/pre-step');
    const agent = { id: 'session-fc' };
    const decision = await preStep({ agent }, async () => ({ kind: 'enter', messages: [u('lint all 20 files')] }));
    assert.equal(decision.messages.length, 1, 'no injection when gate is unreachable');
  } finally {
    cli.eval = original;
  }
});
