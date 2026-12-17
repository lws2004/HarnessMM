# dsh-harnessmm

[English](./README.md) · [中文](./README.zh-CN.md)

HarnessMM for the DeepSeek Harness desktop app: guarded decision reuse over the
native tool surface.

The plugin brings the CHISEL / SAR protocol from
[`integrations/deepseek_harness/`](../../integrations/deepseek_harness/) into a
stock DSH desktop profile. The plugin selects the next tool call. The host
runs that call through its native executor and owns evaluation.

## Thin adapter (this build)

This directory is the **thin** build: all pure decision primitives live in the
[`harnessmm-rs`](../../../harnessmm-rs/) Rust CLI, and this package keeps only the
DSH hook adaptation. `lib/cli.mjs` is the single `spawnSync` bridge;
`lib/controller.mjs` and `lib/gate.mjs` are thin wrappers whose exported signatures
are identical to the desktop build, so `lib/index.js` needed no changes. Protocol
behaviour, configuration and receipts below are unchanged — only the execution
location of the pure logic moved.

The CLI binary defaults to `../../../../harnessmm-rs/target/release/harnessmm-cli`
(relative to `lib/`) and can be overridden with `HARNESSMM_CLI`. Build it with
`cargo build --release` in the Rust repo; if it is missing, verdicts fail closed
and the stock loop runs. Parity: CLI vs JS oracle 23/23 orchestration + 11/11 gate
+ 4/4 turnLevel + 14/14 dialect, and this plugin's suite 60/60.

## What it does

1. **Author once.** The slow actor is asked (through an injected system-prompt
   section) to declare a `<CHISEL_PLAN>` bank alongside its one root call. Each
   candidate is a fully literal native action plus a *receipt-local* guard, e.g.
   `{"exit_code": 0}`.
2. **Gate on the receipt.** After the root result arrives, `projectTurn` rebuilds
   the live decision state from the request messages and every candidate guard is
   evaluated against the public receipt only.
3. **Substitute the callback.** When a candidate survives and the net saving
   exceeds the admission threshold, the plugin emits that native tool call
   directly instead of asking the model for the next step. A one-character
   selector picks among several surviving candidates; with a single survivor the
   decision
   is deterministic and costs nothing.
4. **Certify.** Every substitution is written as a receipt that binds the bank
   hash, the candidate, the bypassed callback and the exact native result. The
   graph exhausts into the ordinary slow path.

A substituted turn is a turn no model authored, so it carries a short synthetic
`reasoning` block beside its tool call. Thinking-mode endpoints reject an
assistant turn whose tool call has no sibling thinking block — DeepSeek's
Anthropic-compatible endpoint answers `400 The content[].thinking in the
thinking mode must be passed back to the API` — and it accepted an unsigned
block for a substituted turn in a live session, so the note is accepted and
replayed verbatim in later history. The note states what happened and never
quotes a plan tag, so it cannot be mistaken for an authored bank.

`tools/execute` re-checks every `chisel_*` call against the authored literal
action, so a mutated argument cannot reach the native executor even if it appears
in the stream.

## Desktop integration

The desktop plugin uses the native `bash` and `pwsh` tools. It hooks into the
system prompt, `llm/stream`, `tools/execute` and `tools/result`. The
[HumanEval reference configuration](../../docs/DEEPSEEK_REPRODUCTION.md) uses
the SDK terminal bridge.

- Guards read fields in the tool receipt: `ok`, `exit_code`, `stdout_contains`,
  `stdout_equals`, `stderr_empty` and `json_equals`.
- For a selection, the plugin uses the host's reported token usage and the
  `policy.admission_threshold_tokens` setting (default: net saving > 1024).
  It bounds selector cost with `FAST_CALL_UPPER_TOKENS` (512 tokens),
  independently of the author's `expected_local_cost` estimate.
- Each `harnessmm-desktop-certificate/v1` receipt identifies one bypassed
  callback in the desktop session.

## Configuration

The shipped row turns the controller on (`policy.enabled: true`). Set it to
`false` to fall back to the plain stock loop while keeping the row installed.
Edit the row in the profile patch layer:

```yaml
- insert:
    - id: harnessmm
      name: 'dsh-harnessmm'
      config:
        policy:
          enabled: true
          maximum_candidates: 16      # A-P labels, 1..16
          maximum_fast_steps: 8       # substitutions before the graph exhausts
          maximum_public_bytes: 65536 # selector payload ceiling
          admission_threshold_tokens: 1024 # paper default; see below
        selector:
          enabled: true
          maxTokens: 1024             # admission bound only; no real generation call
          timeoutMs: 2500             # HTTP budget for the decision-layer verdict
        shellTools: []                # [] = auto-detect bash/pwsh from the catalog
        planSection: true             # inject the CHISEL_PLAN authoring section
        receiptsFile: ''              # '' = <DSH_HOME or ~/.dsh>/harnessmm/receipts.jsonl
```

The selector rides the local typed-decide `choice` service on `:10300` — the same
verdict endpoint as the runtime gate. It is not a host model round trip: candidate
letters become `options`, the frozen payload becomes `state`, and the selector
prompt becomes `instructions`. There is no `provider`/`model` to configure and no
reverse-delegation loop back into the session model. The verdict is fail-closed: a
dead endpoint, timeout or unparseable answer yields `{ label: '?' }` and the slow
actor keeps control. Setting `selector.enabled: false` never spends a verdict: a
multi-candidate step goes straight back to the slow actor and the receipt records
`selector-abstain` with `reason: "selector-disabled"`.

The desktop host does not export `DSH_HOME`, so an empty `receiptsFile` falls back
to `~/.dsh/harnessmm/receipts.jsonl` rather than silently disabling receipts. A
`receiptsFile` that cannot be written never breaks a turn: durability is
best-effort by design.

### Admission threshold

A substitution is admitted only when the slow turn it replaces would have cost
more than the fast call that replaces it, by at least
`policy.admission_threshold_tokens`. Concretely, with `n` the slow turn's own
usage in tokens:

- one surviving candidate → committed deterministically, `n` is irrelevant;
- several surviving candidates → admitted when `n - selector upper bound > threshold`,
  where the selector upper bound is clamped to 512 tokens.

The paper's 1024 is the default. Raising it is the conservative direction; lowering
it accepts substitutions with a smaller expected saving. A single surviving
candidate is unaffected — the deterministic commit is what makes the controller
useful on steps that cost less than the threshold.

The public receipt carries only the objective of the turn being decided, not the
whole transcript. A long-lived session accumulates far more user text than
`maximum_public_bytes`; projecting all of it would veto every late-turn
substitution on byte size alone. History is also read leniently: a message that
merely quotes a `<CHISEL_PLAN>` fragment (a document, a bug report) is not a
declaration and never poisons later turns.

## Conditional access (runtime gate)

Always injecting the action-graph section charges every turn a fixed dialect tax
(measured ~858 input tokens per request) — including trivial one-call turns that
never produce a bank. On a real model, that tax is pure loss when the model
answers `No CHISEL_PLAN needed for a single trivial call.`

`gate.enabled: true` replaces the static section with a per-session runtime gate:

1. Before each step, a cheap typed-decide `noul` verdict (`gate.threshold`,
   default `0.5`) asks whether the task now has a predictable multi-step native
   call sequence whose arguments can be fixed up front and whose results are
   locally checkable.
2. Only on the first active verdict is the dialect injected once, as a
   `plan-mode` notice user message; later steps read that session's flag.
3. Once active the session is sticky (a frozen bank never rolls back), and the
   gate **stops being judged** — a verdict that can no longer flip is itself
   wasted spend. Inactive sessions are re-judged every step, so a task that
   grows complex mid-session can still turn the controller on.

Verdicts are fail-closed: if the decide service is unreachable or returns an
unparseable answer, the gate stays off and the stock loop runs. Measured
separation at threshold 0.5: open research 0.08 / trivial 0.10 / build-test-fix
0.19 (off); git-push flow 0.68 / plan-authored 0.75 / per-file lint 0.90 (on).
A verdict costs ~1.1e-5 USD, cold ~1.1 s, warm (cached) 27–53 ms.

The `gate.endpoint` / `gate.key` config fields are test overrides for pointing
the verdict at a local fake endpoint; in production both stay empty and the
plugin resolves the local decide service plus the master key from env/keychain.

## Model Experience

The controller is model-agnostic at the protocol level: any endpoint that can
emit a `<CHISEL_PLAN>` block alongside a native tool call can author a bank. In
practice the authoring model matters:

- **Reasoning / thinking models** are the intended authors. They can volume-plan
  a multi-step sequence and literalise every argument. The selector inherits the
  boundary request's own reasoning level so a real thinking control reaches the
  wire on endpoints that refuse non-thinking calls.
- **Fast / non-thinking models** rarely author a useful bank. On a single trivial
  call a real model answers that no plan is needed and pays the injection tax for
  nothing — this is the exact failure the runtime gate above removes.
- **Selector step**: a reasoning model spends hidden tokens before emitting the
  one-character label, so the paper's one-token ceiling starves it. The selector
  budget is clamped to 512 tokens independently of the author's estimate.

#### KV Cache effect

The saved cost is *not* mostly model compute — it is repeated prompt context.
In the paper's HumanEval reproduction, 85.35k of the 96.28k tokens per task were
replayed history; the controller cuts that by authoring the graph once and
serving later steps from receipt-local guards, so the long transcript is never
re-sent. Little of the win comes from skipping the model's own output tokens (a
0.70k *increase* in the paper). Practically: the longer and more repetitive the
session context, the larger the saving; on short single-turn tasks the gate
correctly keeps the controller off. With a prefix-caching provider the effective
saving shrinks because replayed history is billed cheaply already — in the
paper, switching the baseline to a stronger model cut the measured reduction
from 87.93% to 62.12%.

## Known Limitations and Deferred Work

- **Not a benchmark reproduction.** The paper's headline numbers need a pinned
  SDK + model + protected evaluator partition; this plugin verifies the
  mechanism (one native substitution, certificate chain, shell side effect) but
  does not reproduce those scores.
- **Semantic uncertainty defeats the graph.** Open-ended research, writing and
  code exploration have step sequences that cannot be fixed up front; the gate
  scores these low and leaves them on the stock loop by design.
- **One-time dialect tax when it flips.** The gate itself is cheap, but the first
  active turn still pays one injection. That cost only amortises over multiple
  subsequent substituted steps.
- **Decision service dependency in gate mode.** The runtime verdict calls the
  local typed-decide service; when it is down the gate fails closed to the stock
  loop (correct but unaccelerated).
- **Deferred**: certificate-chain audit trail enrichment and an offline
  validation-frozen optimiser for the dialect prompts (the paper's RSI idea)
  are not implemented here.

## Verified on a real desktop host

One live session, plan of a single candidate `A` whose root call had already
succeeded, produced this receipt sequence (abridged):

```json
{"type":"bank","candidates":1,"public_bytes":337}
{"type":"decision","kind":"commit","eligible":["A"],"rejected":[]}
{"type":"substitution-issued","call_id":"chisel_e6c66019cfa84ddd97a91ba8_A","tool":"pwsh","selector":"deterministic"}
{"type":"substitution","schema":"harnessmm-desktop-certificate/v1",
 "exact_arguments":"{\"description\":\"HMM15 substituted step\",\"command\":\"Write-Output 'HMM15-GUARD-MATCHED'\"}",
 "native_receipt":{"status":"PARSED","is_error":false,
   "value":{"tool":"pwsh","ok":true,"exit_code":0,"stdout":"HMM15-GUARD-MATCHED"}},
 "valid_substitution":true,"amount_substituted_slow_callbacks":1}
```

That plan's guard was `{"exit_code":0,"stdout_equals":"HMM15-ROOT-MARK"}` — it matched
the root call's output exactly, which only happens because the receipt is
canonicalised (`HMM15-ROOT-MARK\r\n` from the shell would never equal it). Two
neighbouring live turns bound the behaviour from both sides:

- a plan whose guard compared against the wrong string was correctly refused with
  `{"kind":"slow","reason":"no_eligible_candidate","rejected":[{"id":"A","reason":"guard_false"}]}`
  and the slow actor kept control;
- a plan whose command exits nonzero recorded `"exit_code":3` with
  `"stdout":"HMM13-FAIL-OUT"` — the renderer's own `[exit code: 3]` trailer is
  read for status and then dropped, so guards see program output only.

The native call ran through the ordinary `pwsh` tool and its output came back to
the loop; the next turn then projected to `no-candidates:position=A` and handed
control back to the slow actor.

### Desktop session results

| behaviour | evidence |
| --- | --- |
| deterministic commit on one surviving candidate | `decision {"kind":"commit","eligible":["A"]}` → `chisel_…_A`, no selector call |
| a wrong guard refuses cleanly | `{"kind":"slow","reason":"no_eligible_candidate","rejected":[{"id":"A","reason":"guard_false"}]}` |
| receipt fidelity for nonzero exits | `"exit_code":3`, `"stdout":"HMM13-FAIL-OUT"` (renderer trailer dropped) |
| multi-candidate step decided by the selector | `{"kind":"select","eligible":["A","B"]}` → `substitution-issued` with `"selector":"fast-selector"` and `"control_usage":{"inputTokens":912,"outputTokens":39,"totalTokens":951}` |
| chained substitution inside one turn | same `turn_id`: commit `A` (`predecessor_id":"root"`) then commit `B` (`predecessor_id":"A"`), 4 ms apart, both `deterministic` |
| two concurrent sessions stay separate | two sessions' roots released at a shared wall-clock barrier (`…T01:48:00Z`); their commits landed 74 ms apart and their certificates kept their own session id and marker |

The concurrency case, abridged from one receipts file:

```json
{"at":"…01:48:00.340Z","type":"decision","turn_id":"ac3fcd41-…:…","kind":"commit"}
{"at":"…01:48:00.341Z","type":"substitution-issued","turn_id":"ac3fcd41-…:…","candidate_id":"A"}
{"at":"…01:48:00.414Z","type":"decision","turn_id":"232cf615-…:…","kind":"commit"}
{"at":"…01:48:00.415Z","type":"substitution-issued","turn_id":"232cf615-…:…","candidate_id":"A"}
{"at":"…01:48:00.851Z","type":"substitution","turn_id":"ac3fcd41-…:…","native_receipt":{"value":{"stdout":"V3-MARK-SEVEN"}}}
{"at":"…01:48:00.930Z","type":"substitution","turn_id":"232cf615-…:…","native_receipt":{"value":{"stdout":"V3-MARK-EIGHT"}}}
```

Turn state is keyed by `sessionId`, so overlapping sessions never share a
pending bank, a step counter or a certificate.

## Live verification

The [DSH smoke test](test/live-session.md) checks the native substitution, its
certificate and the shell side effect. Run it with a scripted endpoint in a
headless profile or follow the steps for a desktop session.
Use `harnessmm_status` inside a session to read its in-memory bank, substitution
and error counters.

## Install

`dsh plugin add` (or the Plugin Manager) links this directory into a profile:

```sh
dsh plugin --profile web add /path/to/dsh-plugin/harnessmm-thin
```

A patch layer replaces a row's whole `config`; it never deep-merges. To change
one knob, restate the full `config` block shown above.

## Layout

| path | role |
| --- | --- |
| `lib/cli.mjs` | the single `spawnSync` bridge to `harnessmm-cli` (Rust) |
| `lib/controller.mjs` | thin wrappers: each pure primitive forwards to `cli.eval` |
| `lib/gate.mjs` | thin wrappers: `gate` / `choice` / `stateFromMessages` via `cli.eval` |
| `lib/index.js` | host plugin: `systemPrompt` section, `llm/stream`, `tools/execute`, `tools/result`, receipts — unchanged from desktop |
| `cordis.patch.yml` | the bundle row over the profile root |
| `locale/{en,zh}.json` | settings labels for the config fields |
| `test/*.test.mjs` | protocol tests plus a fake-host test; verdicts injected via the `cli.eval` seam |

## Receipts

One JSON object per line:

| type | meaning |
| --- | --- |
| `bank` | a slow turn declared a valid action bank |
| `decision` | the gate received a receipt; lists eligible and rejected candidates with reasons |
| `substitution-issued` | a native call was emitted in place of the slow callback |
| `substitution` | the certificate, bound to the exact native result |
| `boundary-error` | the stream controller failed and recorded the exception |
| `dispatch-rejected` | `tools/execute` refused a mutated or out-of-graph call |
| `selector-abstain` / `selector-unmapped` | the selector declined; the slow path resumed |

A receipt's `stdout` and `stderr` are canonicalised before a guard sees them:
CRLF becomes LF and one trailing newline is dropped, and the renderer's own
status trailer (`[exit code: N]`, `[output truncated; …]`) is removed after the
exit code has been decoded. Guards therefore compare program output, not shells.

## Tests

From the repository root, run the controller suite with Node.js 22 or later.

```sh
node --test dsh-plugin/harnessmm-thin/test/controller.test.mjs
```

The simulated-host suite also loads the plugin entry point and needs
`@deepseek-ai/schemastery`. From the repository root, install the dependency
and run both suites.

```sh
npm install --no-save --package-lock=false @deepseek-ai/schemastery@3.18.4
node --test dsh-plugin/harnessmm-thin/test/*.test.mjs
```

The controller suite checks the protocol. The simulated host drives the
plugin's stream, dispatch and result hooks, including deterministic
substitution, fallback and certificate generation. After dependency setup,
both suites run offline without a DSH session or a provider account.
