/**
 * Configuration for patch-diff auditing mode.
 * When present in AuditConfig, the orchestrator derives allowed_roots from the
 * patch commit's changed files instead of using the config's static allowed_roots.
 */
export interface PatchDiffConfig {
  /**
   * Git commit hash of the security patch (not a release tag). Should be the
   * specific fix commit, e.g., bc1dd9dc for nitro's GHSA-9phm-9p8f-hw5m.
   */
  patch_commit: string;
  /**
   * CVE or advisory ID (optional). Fed to the recon supervisor as context — pre-build
   * validation Test 1 confirmed CVE-ID inclusion does not cause training-data
   * contamination and may improve bypass hypothesis quality.
   */
  cve_id?: string;
  /**
   * Scope of files to include in allowed_roots. Default: 'patched_plus_callers'.
   * Pre-build validation Test 2 confirmed that expanding scope to callers eliminates
   * rediscovery hypotheses and improves bypass hypothesis rate (6/6 vs 4/6).
   */
  scope?: 'patched_only' | 'patched_plus_callers';
  /**
   * Additional file paths (relative to target.repo) appended to the patch-derived
   * scope after caller resolution. Used when automatic caller discovery (OQ4 text-search
   * limitation) misses a known-relevant sibling file — e.g., a parallel API surface that
   * implements the same operation as the patched file but wasn't imported by it.
   * Example: ['lib/internal/fs/promises.js'] for CVE-2024-36137 bypass variant.
   */
  extra_roots?: string[];
}

/**
 * Audit configuration loaded from audit.config.json before each run.
 * Defines the target repository, scope constraints, model selection,
 * token budget, and phase enablement.
 */
export interface AuditConfig {
  target: {
    /** Absolute local path to the cloned repository being audited. */
    repo: string;
    /** Human-readable label (e.g. "vercel/next.js"). */
    name: string;
    /** Exact git SHA being audited. Verified at audit init by verifyGitState. */
    commit: string;
  };
  scope: {
    /** Path prefixes relative to target.repo. At least one must match any accessed path. */
    allowed_roots: string[];
    /**
     * Overrides DEFAULT_IGNORE_PATTERNS if set (non-empty).
     * Optional — absent or empty means use the defaults.
     */
    ignore?: string[];
  };
  models: {
    supervisor: string;
    executor: string;
    /** Optional. Defaults to 'claude-haiku-4-5-20251001' at orchestrator use site. */
    verifier?: string;
  };
  budget: {
    total_input_tokens?: number;
    phase_recon_pct?: number;
    phase_deep_pct?: number;
    phase_chain_pct?: number;
    per_node_executor_calls?: number;
    per_finding_verifications?: number;
    /** Tokens reserved for the forced emit_hypothesis_list turn. Default: 8000. */
    termination_reserve_tokens?: number;
    /**
     * Caller-context depth for the verifier's prefetch step.
     * 0 (default) = disabled; 1 = fetch one hop of callers for each hypothesis symbol.
     * Set to 1 to reduce false positives caused by primitive-recognition without
     * source-side verification. See docs/design-passes/step-8-expanded-prefetch-v2.md.
     */
    prefetch_caller_depth?: number;
    /**
     * Maximum number of caller files fetched per hypothesis.
     * Defaults to 5 (same as the primary file cap). Ignored when prefetch_caller_depth is 0.
     */
    prefetch_caller_max_files?: number;
    /**
     * Maximum stream-retry attempts per provider call (supervisor, executor, verifier).
     * Defaults to 3 (initial attempt + 2 retries). Set to 1 to disable retries.
     */
    stream_retry_max_attempts?: number;
    /**
     * Base delay in ms for exponential backoff between stream retries.
     * Defaults to 5000 ms. Actual delays: base, 2×base (attempts 1, 2).
     */
    stream_retry_base_delay_ms?: number;
  };
  phases: {
    recon: boolean;
    deep: boolean;
    chain: boolean;
    /**
     * When true, the supervisor loop terminates after recon's
     * emit_hypothesis_list. The orchestrator's per-hypothesis verifier loop
     * handles what the deep phase used to do.
     * Defaults to false for backward compatibility with audits that still use
     * the supervisor's deep+chain phases.
     */
    use_canonical_verifier?: boolean;
  };
  languages: string[];
  /** Per-tool operational knobs. All fields optional; absent fields use DEFAULT_TOOL_CONFIG. */
  tools?: ToolConfig;
  /** Executor loop budget knobs. All fields optional; absent fields use DEFAULT_EXECUTOR_CONFIG. */
  executor?: ExecutorConfig;
  /**
   * Patch-diff auditing mode. When set, the orchestrator derives allowed_roots from
   * the patch commit's changed files (+ optional callers) instead of the static
   * allowed_roots field. The recon supervisor receives the patch context and uses the
   * patch-diff-recon prompt (Checkpoint 2).
   */
  patchDiff?: PatchDiffConfig;
}

/** Optional overrides for executor tool operational parameters. */
export interface ToolConfig {
  readFile?: {
    /** Maximum file size in bytes before read_file returns too_large. */
    maxBytes?: number;
  };
  searchCodebase?: {
    /** Milliseconds before search_codebase kills rg and returns a timeout error. */
    timeoutMs?: number;
    /** Maximum total matches returned across all files. */
    maxResults?: number;
  };
  listDirectory?: {
    /** Maximum total entries returned in a recursive listing before truncation. */
    recursiveCap?: number;
  };
  gitLog?: {
    /** Milliseconds before git_log kills git and returns a timeout error. */
    timeoutMs?: number;
    /** Characters at which commit bodies are truncated (adds "..."). */
    bodyTruncate?: number;
    /** Characters at which commit subjects are truncated. */
    subjectTruncate?: number;
  };
}

/**
 * All-required variant of ToolConfig. Used as handler parameter types so
 * handlers never need to re-check for undefined after resolveToolConfig.
 */
export interface ResolvedToolConfig {
  readFile: Required<NonNullable<ToolConfig['readFile']>>;
  searchCodebase: Required<NonNullable<ToolConfig['searchCodebase']>>;
  listDirectory: Required<NonNullable<ToolConfig['listDirectory']>>;
  gitLog: Required<NonNullable<ToolConfig['gitLog']>>;
}

/** Default operational values for all executor tools. */
export const DEFAULT_TOOL_CONFIG = {
  readFile: { maxBytes: 100_000 },
  searchCodebase: { timeoutMs: 30_000, maxResults: 100 },
  listDirectory: { recursiveCap: 200 },
  gitLog: { timeoutMs: 10_000, bodyTruncate: 500, subjectTruncate: 200 },
} as const satisfies ResolvedToolConfig;

/**
 * Merge config.tools over DEFAULT_TOOL_CONFIG.
 * Uses nullish coalescing so explicit 0 is preserved as a valid override.
 */
export function resolveToolConfig(config: AuditConfig): ResolvedToolConfig {
  const t = config.tools;
  return {
    readFile: {
      maxBytes: t?.readFile?.maxBytes ?? DEFAULT_TOOL_CONFIG.readFile.maxBytes,
    },
    searchCodebase: {
      timeoutMs: t?.searchCodebase?.timeoutMs ?? DEFAULT_TOOL_CONFIG.searchCodebase.timeoutMs,
      maxResults: t?.searchCodebase?.maxResults ?? DEFAULT_TOOL_CONFIG.searchCodebase.maxResults,
    },
    listDirectory: {
      recursiveCap: t?.listDirectory?.recursiveCap ?? DEFAULT_TOOL_CONFIG.listDirectory.recursiveCap,
    },
    gitLog: {
      timeoutMs: t?.gitLog?.timeoutMs ?? DEFAULT_TOOL_CONFIG.gitLog.timeoutMs,
      bodyTruncate: t?.gitLog?.bodyTruncate ?? DEFAULT_TOOL_CONFIG.gitLog.bodyTruncate,
      subjectTruncate: t?.gitLog?.subjectTruncate ?? DEFAULT_TOOL_CONFIG.gitLog.subjectTruncate,
    },
  };
}

/** Optional overrides for executor loop budget behaviour. */
export interface ExecutorConfig {
  /** Maximum total input+output tokens per executor session. */
  maxTokens?: number;
  /** Maximum tool calls the executor may make before the bridge force-stops it. */
  maxToolCalls?: number;
  /** Override the placeholder executor system prompt. */
  systemPrompt?: string;
}

/** All-required variant of ExecutorConfig. */
export interface ResolvedExecutorConfig {
  model: string;
  maxTokens: number;
  maxToolCalls: number;
  systemPrompt: string | undefined;
}

export const DEFAULT_EXECUTOR_CONFIG = {
  model: '',
  maxTokens: 50_000,
  maxToolCalls: 15,
  systemPrompt: undefined,
} as const satisfies ResolvedExecutorConfig;

/** Merge config.executor over DEFAULT_EXECUTOR_CONFIG. */
export function resolveExecutorConfig(config: AuditConfig): ResolvedExecutorConfig {
  const e = config.executor;
  return {
    model: config.models.executor,
    maxTokens: e?.maxTokens ?? DEFAULT_EXECUTOR_CONFIG.maxTokens,
    maxToolCalls: e?.maxToolCalls ?? DEFAULT_EXECUTOR_CONFIG.maxToolCalls,
    systemPrompt: e?.systemPrompt ?? DEFAULT_EXECUTOR_CONFIG.systemPrompt,
  };
}

/**
 * Default list of path segments and basename globs excluded from all
 * executor file tool operations unless overridden by audit config.
 *
 * Matching rules (applied in checkScope):
 * - Plain strings (no `*`): matched against every **segment** of the resolved
 *   path. `node_modules` blocks any path containing a `node_modules`
 *   directory at any depth.
 * - Patterns containing `*`: matched against the **basename only** using
 *   simple glob matching where `*` means any sequence of characters.
 *   `*.min.js` blocks any file whose basename ends in `.min.js`.
 */
export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  '.git',
  'node_modules',
  'vendor',
  'dist',
  'build',
  '*.min.js',
  'testdata',
  '__fixtures__',
];
