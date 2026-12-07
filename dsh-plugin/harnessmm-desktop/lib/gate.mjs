/**
 * Runtime gate for conditional HarnessMM: decide, at each step, whether the
 * current task has a predictable multi-step native-call tail worth freezing
 * into an executable decision graph (EDG).
 *
 * This is the "runtime self-recognition" layer. It is deliberately built on the
 * local typed-decide service (:10300 /v1/systemone) rather than on the session
 * model: a single noul verdict costs ~278 input / ~21 output tokens (~1e-5 USD)
 * and ~500 ms, versus the ~858-token-per-turn plan-section tax and the multi-
 * thousand-token slow callbacks an EDG replaces. When the task is trivial the
 * gate stays off and the model never sees the graph dialect — no empty-plan tax.
 *
 * The gate is fail-closed: any error, timeout, missing key or unparseable answer
 * returns { active: false }, so a gate failure degrades to the plain loop and
 * never leaves a half-armed controller charging the plan-section tax.
 */

import { execFileSync } from 'node:child_process';

const DEFAULT_ENDPOINT = 'http://127.0.0.1:10300/v1/systemone';

// One compact question, worded for the Noul primitive (yes/no with probability).
// The state carries the evolving task context so the verdict can flip ON as the
// task unfolds from a simple request into a repeated, verifiable workflow.
const QUESTION =
  'Given the current task state, is there a predictable multi-step sequence of native tool calls ' +
  'whose arguments can be decided now and whose outcomes can be checked locally from receipts, ' +
  'such that freezing them into an action graph would avoid re-reasoning on later steps? ' +
  'Answer yes only for concrete, repeated, verifiable workflows; answer no for open-ended ' +
  'research, single trivial calls, or tasks that need fresh judgement at every step.';

/** Resolve the master key the same way the local typed-decide scripts do. */
export function masterKey() {
  if (process.env.LITELLM_MASTER_KEY?.trim()) return process.env.LITELLM_MASTER_KEY.trim();
  try {
    // execFileSync avoids a shell: the key is read from the OS keychain
    // tool, never echoed. Fail quietly — the caller degrades to inactive.
    const out = execFileSync('ga-keys', ['get', 'LITELLM_MASTER_KEY'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return typeof out === 'string' ? out.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Ask the gate whether to activate EDG for the current step.
 * @param {object} args
 * @param {string} args.state     compact, bounded task-state text
 * @param {number} args.threshold probability above which the gate turns on
 * @param {number} args.timeoutMs HTTP budget
 * @param {string} args.endpoint  override for tests
 * @returns {Promise<{active:boolean, probability:number, margin:number, via:string, cost:number|null, reason?:string}>}
 */
export async function decideGate({ state, threshold = 0.62, timeoutMs = 2500, endpoint = DEFAULT_ENDPOINT, key } = {}) {
  const started = Date.now();
  const bearer = key ?? masterKey();
  if (!bearer) return closed('no-master-key', threshold, started);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ state, questions: { q0: { type: 'noul', instructions: QUESTION } } }),
      signal: controller.signal,
    });
    if (!res.ok) return closed(`http-${res.status}`, threshold, started);
    const env = await res.json();
    const ans = env?.answers?.q0;
    // The raw /v1/systemone noul answer is {noul: <p>, type: 'noul'}; the Python
    // gateway_client materializes it into `probability` client-side. Read both.
    const raw = typeof ans?.probability === 'number' ? ans.probability : ans?.noul;
    const probability = typeof raw === 'number' ? raw : Number.NaN;
    if (!Number.isFinite(probability)) return closed('unparseable-answer', threshold, started);
    const meta = parseMeta(res.headers.get('x-decide-meta'));
    const cost = env?.usage
      ? (Number(env.usage.input_tokens || 0) + Number(env.usage.output_tokens || 0)) * 0.00000003
      : null;
    return {
      active: probability >= threshold,
      probability,
      margin: probability - threshold,
      via: meta.via ?? env?.model ?? 'systemone',
      cached: meta.cached === true,
      cost,
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return closed(`error:${String(error?.message ?? error).slice(0, 80)}`, threshold, started);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the typed-decide `choice` primitive to pick one option label.
 *
 * This replaces the paper's one-token selector: the candidate letters become
 * `options`, the selector prompt becomes `instructions`, and the frozen payload
 * becomes `state`. It rides the same local :10300 service as the runtime gate,
 * so the plugin no longer needs the host's model runtime (and no reverse-
 * delegation loop back into the session model). Like the gate it is fail-closed:
 * any error, timeout or unparseable answer returns `{ label: '?' }`, which makes
 * the caller hand the turn back to the slow actor instead of committing a wrong
 * frozen step.
 *
 * @param {object} args
 * @param {string} args.state           compact frozen payload text
 * @param {string} args.instructions    selector prompt, choice-flavoured
 * @param {string[]} args.options       candidate labels plus '?'
 * @param {number} args.timeoutMs       HTTP budget
 * @param {string} args.endpoint        override for tests
 * @param {string} args.key             override for tests
 * @returns {Promise<{label:string, probability:number|null, usage:object, via:string, cached:boolean, cost:number|null, failure:object|null, reason?:string, latencyMs:number}>}
 */
export async function decideChoice({ state, instructions, options, timeoutMs = 2500, endpoint = DEFAULT_ENDPOINT, key } = {}) {
  const started = Date.now();
  const bearer = key ?? masterKey();
  if (!bearer) return choiceClosed('no-master-key', started);
  if (!Array.isArray(options) || options.length === 0) return choiceClosed('no-options', started);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ state, questions: { q0: { type: 'choice', instructions, options } } }),
      signal: controller.signal,
    });
    if (!res.ok) return choiceClosed(`http-${res.status}`, started);
    const env = await res.json();
    const ans = env?.answers?.q0;
    const label = typeof ans?.choice === 'string' ? ans.choice : ans?.value;
    if (typeof label !== 'string' || !options.includes(label)) return choiceClosed('unparseable-answer', started);
    const probs = ans?.probabilities;
    const probability = probs && typeof probs === 'object' && Number.isFinite(probs[label]) ? probs[label] : null;
    const meta = parseMeta(res.headers.get('x-decide-meta'));
    const usageRaw = env?.usage ?? {};
    const inputTokens = Number.isSafeInteger(usageRaw.input_tokens) ? usageRaw.input_tokens : 0;
    const outputTokens = Number.isSafeInteger(usageRaw.output_tokens) ? usageRaw.output_tokens : 0;
    return {
      label,
      probability,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, status: 'KNOWN' },
      via: meta.via ?? env?.model ?? 'systemone',
      cached: meta.cached === true,
      cost: meta.costs?.q0 ?? null,
      raw: label,
      failure: null,
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return choiceClosed(`error:${String(error?.message ?? error).slice(0, 80)}`, started);
  } finally {
    clearTimeout(timer);
  }
}

function choiceClosed(reason, started) {
  return {
    label: '?', probability: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, status: 'KNOWN' },
    via: 'fail-closed', cached: false, cost: null, raw: null,
    failure: { code: reason }, reason, latencyMs: Date.now() - started,
  };
}

function closed(reason, threshold, started) {
  return {
    active: false, probability: 0, margin: 0 - threshold, via: 'fail-closed',
    cached: false, cost: null, reason, latencyMs: Date.now() - started,
  };
}

function parseMeta(raw) {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

/**
 * Build the bounded state string the gate reads. Keeps the most recent user
 * request and the latest tool-result snippets so a task that grows in structure
 * can flip the gate on, while staying well under the token budget.
 */
export function stateFromMessages(messages, { maxChars = 1400, maxTail = 6 } = {}) {
  if (!Array.isArray(messages)) return 'Empty session.';
  const lines = [];
  let userSeen = 0;
  for (const message of messages) {
    const role = message?.role;
    const text = textOf(message?.content);
    if (!text) continue;
    // Only real user input is task intent. Every injected producer message
    // (schedule reminders, restart notices, agent-instructions, skill-catalog,
    // time-context, openviking context, our own plan-mode dialect, ...) arrives
    // as role=user too, but carries a source.kind other than 'user'. Feeding
    // those to the gate pollutes the verdict — a schedule reminder describing
    // multi-step tool calls once scored 0.45 against a 0.5 threshold, and a
    // sticky false flip would tax the whole session. Whitelist real input:
    // messages with no source stay eligible (backward compat with callers that
    // strip provenance), but any source must be kind 'user'.
    const source = message?.source;
    if (source && source.kind !== 'user') continue;
    if (role === 'user' && userSeen < 2) {
      lines.push(`USER: ${text}`);
      userSeen++;
    } else if (role === 'assistant' || role === 'tool') {
      lines.push(`${String(role).toUpperCase()}: ${text}`);
    }
  }
  // Keep the head (the task) and the tail (how far it has unfolded).
  const head = lines.slice(0, 3);
  const tail = lines.slice(-maxTail);
  const picked = head.concat(tail.filter(line => !head.includes(line)));
  let state = picked.join('\n');
  if (state.length > maxChars) state = state.slice(0, maxChars);
  return state || 'Empty session.';
}

function textOf(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block?.type === 'tool_result') {
      const t = typeof block.content === 'string' ? block.content : textOf(block.content);
      if (t) parts.push(`[tool_result] ${t}`);
    } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
      parts.push(`[tool_use ${block.name}]`);
    }
  }
  return parts.join(' ').trim().slice(0, 400);
}

export const GATE_QUESTION = QUESTION;
