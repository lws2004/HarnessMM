/**
 * Type declarations for dsh-harnessmm.
 *
 * Host package imports are intentionally avoided: the checker runs `tsc` from
 * this plugin directory, where @deepseek-ai/* may not resolve to the same copy
 * the host uses. Structural types keep the declaration compilable standalone.
 */

/** A resolved-or-live config field. schemastery may hand back a `{ get() }` source. */
export type MaybeLive<T> = T | { get(): T };

export interface PolicyConfig {
  enabled: MaybeLive<boolean>;
  maximum_candidates?: MaybeLive<number>;
  maximum_fast_steps?: MaybeLive<number>;
  maximum_public_bytes?: MaybeLive<number>;
  admission_threshold_tokens?: MaybeLive<number>;
}

/**
 * Conditional-access gate. When enabled, the action-graph dialect is injected
 * per session only while the runtime gate verdict is active.
 */
export interface GateConfig {
  enabled: MaybeLive<boolean>;
  threshold?: MaybeLive<number>;
  timeoutMs?: MaybeLive<number>;
  stateMaxChars?: MaybeLive<number>;
  /** Test override: verdict endpoint. Empty uses the local decide service. */
  endpoint?: MaybeLive<string>;
  /** Test override: bearer key. Empty resolves from env / keychain. */
  key?: MaybeLive<string>;
}

export interface SelectorConfig {
  enabled?: MaybeLive<boolean>;
  /** Admission bound only; no longer caps a real generation call. */
  maxTokens?: MaybeLive<number>;
  /** HTTP budget for the local typed-decide verdict. */
  timeoutMs?: MaybeLive<number>;
}

export interface ConfigShape {
  policy?: PolicyConfig;
  gate?: GateConfig;
  selector?: SelectorConfig;
  shellTools?: MaybeLive<string[]>;
  planSection?: MaybeLive<boolean>;
  receiptsFile?: MaybeLive<string>;
  [key: string]: unknown;
}

/** The schemastery schema object used by the host to project the config. */
export declare const Config: { description(text: string): unknown } & Record<string, unknown>;

export declare const name: 'harnessmm';
export declare const inject: readonly ['systemPrompt', 'tools'];

/** Minimal cordis context shape the plugin relies on. */
export interface PluginContext {
  on(event: string, handler: (...args: any[]) => any): void;
  [key: string]: any;
}

/** Register all hooks on the host context. */
export declare function apply(ctx: PluginContext, config?: ConfigShape): void;

export interface OneTokenSelectionOptions {
  signal?: AbortSignal;
  [key: string]: unknown;
}

/** Resolve a multi-candidate step to a single label via the configured selector. */
export declare function oneTokenSelection(
  ctx: PluginContext,
  selectorConfig: SelectorConfig,
  payload: unknown,
  options?: OneTokenSelectionOptions,
): Promise<unknown>;
