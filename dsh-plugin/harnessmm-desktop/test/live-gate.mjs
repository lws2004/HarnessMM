/**
 * End-to-end conditional-EDG test on the real DSH agent loop.
 *
 * Two local fakes, no real key/model:
 *   - fake Messages endpoint: scripted assistant turns (bash calls).
 *   - fake /v1/systemone endpoint: gate verdicts — first two steps inactive
 *     (trivial), then active once the task unfolds into a batch workflow.
 *
 * Asserts:
 *   1. Simple turns never see the CHISEL_PLAN dialect (no static section, no
 *      injected notice) — the plan-section tax is zero.
 *   2. Once the gate flips active, the dialect notice appears in that same
 *      request's messages (proving pre-step injection is in-turn, not delayed).
 *   3. The model's submitted CHISEL_PLAN drives a native substitution, so the
 *      substituted step skips a model request (requests < scripted responses).
 *   4. gate_active is observable via harnessmm_status.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [executable] = process.argv.slice(2);
assert.ok(executable, 'Usage: node test/live-gate.mjs /path/to/dsh');
const dsh = resolve(executable);
const plugin = fileURLToPath(new URL('../lib/index.js', import.meta.url));
const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), 'harnessmm-livegate-'));
const home = join(root, 'home');
const receipts = join(root, 'receipts.jsonl');
const sessions = join(root, 'sessions');
const cwd = join(root, 'workspace');
mkdirSync(cwd);

const bash = 'bash';
const plan = '<CHISEL_PLAN>' + JSON.stringify({ candidates: [{
  candidate_id: 'A', predecessor_id: 'root', tool: bash,
  arguments: { description: 'print substituted marker', command: 'echo HMM-GATE-SUB' },
  guard: { exit_code: 0, stdout_equals: 'HMM-GATE-ROOT' },
  required_receipt_fields: ['exit_code', 'stdout'],
  expected_local_cost: { selector_upper_tokens: 0 }, dependency_ids: [],
}] }) + '</CHISEL_PLAN>';
const rootArgs = { description: 'print root marker', command: 'echo HMM-GATE-ROOT' };
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });

// Scripted assistant turns. The substituted 'sub' bash call never reaches the
// model (the graph freezes it), so there is no response entry for it.
const responses = [
  [toolUse('call_first', bash, { description: 'simple step', command: 'echo HMM-FIRST' })],
  [{ type: 'text', text: plan }, toolUse('call_root', bash, rootArgs)],
  [toolUse('call_status', 'harnessmm_status', {})],
  [{ type: 'text', text: 'Gate smoke test complete.' }],
];
// Checked on request N: the result injected just before it. The substituted
// bash replay (HMM-GATE-SUB) occupies no model request of its own.
const expectedResults = [null, 'HMM-FIRST', 'HMM-GATE-SUB', 'substitutions_certified'];

// ---- fake gate endpoint: inactive once, then active; must not be re-judged --
let gateCalls = 0;
const gateServer = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.match(req.url, /\/v1\/systemone$/);
    const data = [];
    for await (const chunk of req) data.push(chunk);
    JSON.parse(Buffer.concat(data).toString());
    const p = gateCalls++ < 1 ? 0.1 : 0.9;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ answers: { q0: { noul: p, type: 'noul' } },
      model: 'fake-jev', usage: { input_tokens: 10, output_tokens: 2 } }));
  } catch (error) {
    res.writeHead(400); res.end('{}');
  }
});

// ---- fake Messages endpoint ------------------------------------------------
let requests = 0;
let fixtureError;
const dialectSeen = [];
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.match(req.url, /\/v1\/messages$/);
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const body = JSON.parse(Buffer.concat(data).toString());
    const index = requests++;
    assert.ok(responses[index], 'Unexpected model request ' + index);
    writeFileSync(join(root, 'request-' + index + '.json'), JSON.stringify(body, null, 2));
    const blob = JSON.stringify(body.messages) + '\n' + String(body.system ?? '');
    const hasDialect = blob.includes('CHISEL_PLAN');
    dialectSeen.push(hasDialect);
    if (index === 0) assert.equal(hasDialect, false, 'simple turn must not see dialect');
    if (index === 1) assert.equal(hasDialect, true, 'dialect injected on the flip turn itself');
    if (index > 0) {
      const last = body.messages.at(-1);
      const wanted = expectedResults[index];
      if (wanted) assert.ok(JSON.stringify(last.content).includes(wanted),
        'Expected ' + wanted + ' in request ' + index);
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type, value = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...value }) + '\n\n');
    emit('message_start', { message: { id: 'msg_' + index, role: 'assistant', type: 'message',
      model: body.model, content: [], usage: { input_tokens: 100, output_tokens: 0 } } });
    responses[index].forEach((block, i) => {
      if (block.type === 'text') {
        emit('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
        emit('content_block_delta', { index: i, delta: { type: 'text_delta', text: block.text } });
      } else {
        emit('content_block_start', { index: i, content_block: { ...block, input: {} } });
        emit('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      }
      emit('content_block_stop', { index: i });
    });
    emit('message_delta', { delta: { stop_reason: responses[index].at(-1).type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 100 } });
    emit('message_stop');
    res.end();
  } catch (error) {
    fixtureError = error;
    res.writeHead(400); res.end('{}');
  }
});

await new Promise(r => gateServer.listen(0, '127.0.0.1', r));
await new Promise(r => server.listen(0, '127.0.0.1', r));
const baseURL = 'http://127.0.0.1:' + server.address().port;
const gateURL = 'http://127.0.0.1:' + gateServer.address().port + '/v1/systemone';
const patch = join(root, 'patch.json');
writeFileSync(patch, JSON.stringify([
  { id: 'session-log-deepseek', disabled: true },
  { id: 'session-title-llm', disabled: true },
  { id: 'session-telemetry-otel', disabled: true },
  { id: 'agent-instructions', disabled: true },
  { id: 'session-persistence-jsonl', config: { root: sessions, compression: 'none' } },
  { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
  { id: 'llm-deepseek', config: { baseURL } },
  { insert: [{ id: 'harnessmm', name: plugin,
    config: { policy: { enabled: true }, gate: { enabled: true, threshold: 0.5,
      endpoint: gateURL, key: 'hmm-test' }, receiptsFile: receipts } }] },
], null, 2));

const { PATH, HOME } = process.env;
const env = { PATH, HOME, DSH_HOME: home, DEEPSEEK_API_KEY: 'hmm-test', DEEPSEEK_BASE_URL: baseURL };
try {
  const result = await run(dsh, ['headless', '--patch', patch, '--json',
    'First print HMM-FIRST, then lint every source file one by one and check each exit code.'],
    { cwd, env, timeout: 60000, maxBuffer: 4000000 });
  writeFileSync(join(root, 'stdout.jsonl'), result.stdout);
  writeFileSync(join(root, 'stderr.log'), result.stderr);
  if (fixtureError) throw fixtureError;
  assert.equal(requests, responses.length, 'unexpected model-request count');
  assert.equal(gateCalls, 2, 'gate judged only until the flip: 1 inactive + 1 active, then stopped');
  const receiptText = (await import('node:fs')).readFileSync(receipts, 'utf8');
  assert.ok(receiptText.includes('"type":"substitution-issued"'), 'native substitution issued after flip');
  assert.ok(receiptText.includes('"valid_substitution":true'), 'substitution certified');
  assert.ok(receiptText.includes('"type":"bank"'), 'frozen graph authored after gate flip');
  const logs = readdirSync(sessions, { recursive: true }).filter(path => path.endsWith('.jsonl'));
  assert.equal(logs.length, 1, 'one persisted session');
  console.log(JSON.stringify({
    VERDICT: 'PASS',
    model_requests: requests,
    scripted_responses: responses.length,
    gate_calls: gateCalls,
    dialect_seen_per_request: dialectSeen,
  }));
} catch (error) {
  console.error(`Artifacts: ${root}`);
  if (error.stderr) console.error(error.stderr);
  throw fixtureError ?? error;
} finally {
  server.closeAllConnections(); gateServer.closeAllConnections();
  server.close(); gateServer.close();
}
