/**
 * Runtime gate for conditional HarnessMM — thin bridge to harnessmm-cli.
 *
 * The noul/choice verdicts and the bounded state projection now live in Rust.
 * `masterKey` stays local because it only resolves an env/keychain value that
 * is passed to the CLI as an argument; the CLI performs the actual HTTP call.
 * The exported surface is unchanged so index.js and the test suite are intact.
 */
import { cli } from './cli.mjs';
import { execFileSync } from 'node:child_process';

const DEFAULT_ENDPOINT = 'http://127.0.0.1:10300/v1/systemone';

export function masterKey() {
  if (process.env.LITELLM_MASTER_KEY?.trim()) return process.env.LITELLM_MASTER_KEY.trim();
  try {
    const out = execFileSync('ga-keys', ['get', 'LITELLM_MASTER_KEY'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return typeof out === 'string' ? out.trim() : '';
  } catch {
    return '';
  }
}

/** Fail-closed verdict mirroring the desktop bridge: any bridge error means inactive. */
function closed(reason, threshold) {
  return {
    active: false, probability: 0, margin: -threshold, via: 'error', cached: false,
    cost: 0, latencyMs: 0, reason,
  };
}

export async function decideGate({ state, threshold = 0.62, timeoutMs = 2500, endpoint = DEFAULT_ENDPOINT, key } = {}) {
  try {
    return cli.eval('gate', { state, threshold, timeoutMs, endpoint, key });
  } catch (error) {
    return closed(`error:${String(error?.message ?? error).slice(0, 80)}`, threshold);
  }
}

export async function decideChoice({ state, instructions, options, timeoutMs = 2500, endpoint = DEFAULT_ENDPOINT, key } = {}) {
  try {
    return cli.eval('choice', { state, instructions, options, timeoutMs, endpoint, key });
  } catch (error) {
    return {
      label: '?', probability: Number.NaN, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, status: 'KNOWN' },
      cost: 0, latencyMs: 0, reason: `error:${String(error?.message ?? error).slice(0, 80)}`,
    };
  }
}

export function stateFromMessages(messages, { maxChars = 1400, maxTail = 6 } = {}) {
  const result = cli.eval('stateFromMessages', { messages, maxChars, maxTail });
  return typeof result === 'string' ? result : result?.state ?? 'Empty session.';
}

export const GATE_QUESTION = (
  'Given the current task state, is there a predictable multi-step sequence of native tool calls '
  + 'whose arguments can be decided now and whose outcomes can be checked locally from receipts, '
  + 'such that freezing them into an action graph would avoid re-reasoning on later steps? '
  + 'Answer yes only for concrete, repeated, verifiable workflows; answer no for open-ended '
  + 'research, single trivial calls, or tasks that need fresh judgement at every step.'
);
