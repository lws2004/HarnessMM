/** Unit checks for the conditional-EDG runtime gate. */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import test from 'node:test';

import { apply, Config } from '../lib/index.js';
import { decideGate, stateFromMessages } from '../lib/gate.mjs';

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
  const api = apply(ctx, config);
  return { ctx, handlers, sections, tools, api };
}

function u(text) {
  return { role: 'user', content: [{ type: 'text', text }] };
}

const COMPLEX = [
  'USER: Lint all 20 source files one by one and report which fail.',
  '[tool_result] [exit_code: 0] src/a.py ok',
  'ASSISTANT: continuing',
  '[tool_result] [exit_code: 1] src/b.py failed',
].join('\n');

test('stateFromMessages skips plan-mode dialect notices', () => {
  const notice = {
    role: 'user',
    source: { kind: 'plan-mode', form: 'notice', summary: 'dialect' },
    content: [{ type: 'text', text: 'CHISEL_PLAN grammar goes here' }],
  };
  const state = stateFromMessages([notice, u('lint all files')]);
  assert.ok(state.includes('lint all files'));
  assert.ok(!state.includes('CHISEL_PLAN'));
});

test('stateFromMessages skips all injected producer messages, keeps only real user input', () => {
  const injectedSpecs = [
    ['schedule', '[SCHEDULE REMINDER] this text must not reach the gate'],
    ['plugin:dsh-restart', '（系统已重启完成）server restarted, continue previous work'],
    ['time-context', 'Time sampled while preparing turn 4'],
    ['agent-instructions', '<system-reminder> workspace discipline text </system-reminder>'],
    ['plugin:openviking-memory', '<openviking-context> recalled memory </openviking-context>'],
    ['skill-catalog', '<system-reminder> available skills </system-reminder>'],
  ];
  const injected = injectedSpecs.map(([kind, text]) => ({
    role: 'user',
    source: { kind },
    content: [{ type: 'text', text }],
  }));
  // Real user input sits among the injected ones; only it may be judged.
  const real = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'lint all 20 files one by one' }] };
  const state = stateFromMessages([...injected, real]);
  assert.ok(state.includes('lint all 20 files'), 'real user input kept');
  for (const [kind, text] of injectedSpecs) {
    assert.ok(!state.includes(text.slice(0, 30)), `injected kind "${kind}" filtered out`);
  }
});

test('stateFromMessages keeps source-less user messages (backward compat)', () => {
  const state = stateFromMessages([u('print hello')]);
  assert.ok(state.includes('print hello'), 'callers that strip provenance still work');
});

test('decideGate is fail-closed with an unreachable endpoint', async () => {
  const verdict = await decideGate({ state: COMPLEX, endpoint: 'http://127.0.0.1:1/v1/systemone', timeoutMs: 600 });
  assert.equal(verdict.active, false);
  assert.equal(verdict.via, 'fail-closed');
});

test('conditional mode registers no static dialect section but does register pre-step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmm-gate-'));
  const gated = fakeHost(Config({
    policy: { enabled: true },
    gate: { enabled: true, threshold: 0.5 },
    receiptsFile: join(dir, 'r.jsonl'),
    shellTools: ['bash'],
  }));
  assert.equal(gated.sections.length, 0, 'no static section when gate enabled');
  assert.ok(gated.handlers.has('agent/pre-step'), 'pre-step hook registered');

  const plain = fakeHost(Config({
    policy: { enabled: true },
    receiptsFile: join(dir, 'r.jsonl'),
  }));
  assert.ok(!plain.handlers.has('agent/pre-step'), 'no pre-step hook when gate disabled');
  assert.equal(plain.sections.length, 1, 'static section present when gate disabled');
});

test('status tool reports gate state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmm-gate-'));
  const gated = fakeHost(Config({
    policy: { enabled: true },
    gate: { enabled: true },
    receiptsFile: join(dir, 'r.jsonl'),
  }));
  const status = gated.tools.get('harnessmm_status');
  const value = await status.execute({}, { agent: { id: 's1' } });
  assert.equal(value.gate_enabled, true);
  assert.equal(value.gate_active, false, 'gate inactive until a verdict flips it on');
});
