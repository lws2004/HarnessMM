/**
 * HarnessMM thin adapter — the single bridge to the Rust CLI.
 *
 * Every pure decision primitive lives in harnessmm-cli (Rust). This module is
 * the only place in the plugin that spawns it: callers hand an op name plus an
 * argument object, and get back the JSON result. Keeping the spawn in one file
 * means the rest of the plugin is pure hook adaptation and the test suite can
 * swap `cli.eval` with a seam without touching individual call sites.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BIN = path.resolve(HERE, '../../../../harnessmm-rs/target/release/harnessmm-cli');

export const cliPath = () => process.env.HARNESSMM_CLI ?? DEFAULT_BIN;

/**
 * Run one CLI op. Synchronous on purpose: the host hooks that consume these
 * results are synchronous, so a spawnSync keeps the adapter shape identical to
 * the in-process JS it replaces.
 */
function evalOp(op, args) {
  const bin = cliPath();
  const r = spawnSync(bin, [], {
    input: JSON.stringify({ op, args }),
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`harnessmm-cli ${op} exit ${r.status}: ${r.stderr?.trim() ?? ''}`);
  let out;
  try { out = JSON.parse(r.stdout.trim()); }
  catch { throw new Error(`harnessmm-cli ${op} bad JSON: ${r.stdout.slice(0, 200)}`); }
  if (out.error) throw new Error(`harnessmm-cli ${op}: ${out.error}`);
  return out.result;
}

/** Mutable so tests can inject a seam (no global fetch stubbing needed). */
export const cli = { eval: evalOp };
