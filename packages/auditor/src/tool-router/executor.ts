import { validateToolInput } from './validate.js';
import type { InputSchema } from './validate.js';
import { EXECUTOR_TOOLS } from '@loci/engine';
import { createExecutorTools } from '../executor-tools/index.js';
import type { ExecutorTools } from '../executor-tools/index.js';
import type { AuditConfig } from '../config.js';
import type {
  ReadFileInput,
  SearchCodebaseInput,
  ListDirectoryInput,
  GitLogInput,
  SearchMatch,
  DirectoryEntry,
  CommitInfo,
} from '../executor-tools/types.js';
import type { ToolCall, ToolResult } from '@loci/engine';

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ExecutorRouterDeps {
  config: AuditConfig;
}

// ---------------------------------------------------------------------------
// Input schemas — derived from the canonical EXECUTOR_TOOLS in @loci/engine.
// Single source of truth: no local copies.
// ---------------------------------------------------------------------------

const SCHEMAS: Record<string, InputSchema> = Object.fromEntries(
  EXECUTOR_TOOLS.map((t) => [t.name, t.input_schema as InputSchema]),
);

// ---------------------------------------------------------------------------
// Result serialization
// ---------------------------------------------------------------------------

const EXCERPT_MAX = 500;

function serializeSearchMatches(matches: SearchMatch[]): string {
  return JSON.stringify(
    matches.map((m) => ({
      file: m.file,
      line: m.line,
      // Cap excerpt to prevent context blowout on high-match searches.
      excerpt:
        m.excerpt.length > EXCERPT_MAX
          ? m.excerpt.slice(0, EXCERPT_MAX) + '…'
          : m.excerpt,
      context_before: m.context_before,
      context_after: m.context_after,
    })),
  );
}

function serializeDirectoryEntries(entries: DirectoryEntry[], truncated: boolean): string {
  const lines = entries.map((e) => {
    const prefix = e.type === 'directory' ? '[dir] ' : '[file] ';
    return prefix + e.path;
  });
  if (truncated) {
    lines.push('... (truncated at 200 entries)');
  }
  return lines.join('\n');
}

function serializeCommits(commits: CommitInfo[]): string {
  return commits
    .map((c) => {
      const sha = c.sha.slice(0, 8);
      const header = `${sha} ${c.date} ${c.author}: ${c.subject}`;
      if (c.body.trim().length === 0) return header;
      const body = c.body
        .split('\n')
        .map((l) => '  ' + l)
        .join('\n');
      return header + '\n' + body;
    })
    .join('\n');
}

function serializeError(error: string, message: string, context?: Record<string, unknown>): string {
  return JSON.stringify({ error, message, ...(context !== undefined ? { context } : {}) });
}

// ---------------------------------------------------------------------------
// ExecutorToolRouter
// ---------------------------------------------------------------------------

/**
 * Dispatches executor tool calls to file tool handlers built by createExecutorTools.
 *
 * Scope enforcement is handled inside the tool handlers — paths outside
 * allowed_roots are rejected before any filesystem access occurs.
 */
export class ExecutorToolRouter {
  private readonly tools: ExecutorTools;

  readonly toolNames: string[] = Object.keys(SCHEMAS);

  constructor(deps: ExecutorRouterDeps) {
    // createExecutorTools closes over config at construction time.
    // Scope enforcement is non-negotiable at the tool boundary.
    this.tools = createExecutorTools(deps.config);
  }

  /** Dispatch a tool call. Returns ToolResult to feed back to the executor model. */
  async dispatch(call: ToolCall): Promise<ToolResult> {
    const schema = SCHEMAS[call.name];
    if (schema === undefined) {
      return {
        toolUseId: call.id,
        content: `Unknown executor tool: ${call.name}`,
        isError: true,
      };
    }

    const validation = validateToolInput(call.name, schema, call.input);
    if (!validation.ok) {
      return {
        toolUseId: call.id,
        content: serializeError(
          'invalid_args',
          `Invalid input for ${call.name}: ${validation.errors.join('; ')}`,
        ),
        isError: true,
      };
    }

    return this.handle(call, validation.value);
  }

  private async handle(call: ToolCall, input: unknown): Promise<ToolResult> {
    switch (call.name) {
      case 'read_file': {
        const result = await this.tools.read_file(input as ReadFileInput);
        if (!result.ok) {
          return {
            toolUseId: call.id,
            content: serializeError(result.error, result.message, result.context),
            isError: true,
          };
        }
        // readFile already returns line-numbered text via formatLines().
        return { toolUseId: call.id, content: result.content, isError: false };
      }

      case 'search_codebase': {
        const result = await this.tools.search_codebase(input as SearchCodebaseInput);
        if (!result.ok) {
          return {
            toolUseId: call.id,
            content: serializeError(result.error, result.message, result.context),
            isError: true,
          };
        }
        // JSON array: executor model can extract file:line for citations reliably.
        const content = serializeSearchMatches(result.matches);
        return { toolUseId: call.id, content, isError: false };
      }

      case 'list_directory': {
        const result = await this.tools.list_directory(input as ListDirectoryInput);
        if (!result.ok) {
          return {
            toolUseId: call.id,
            content: serializeError(result.error, result.message, result.context),
            isError: true,
          };
        }
        // Tree-style text: more readable than JSON for reconnaissance browsing.
        const content = serializeDirectoryEntries(result.entries, result.truncated);
        return { toolUseId: call.id, content, isError: false };
      }

      case 'git_log': {
        const result = await this.tools.git_log(input as GitLogInput);
        if (!result.ok) {
          return {
            toolUseId: call.id,
            content: serializeError(result.error, result.message, result.context),
            isError: true,
          };
        }
        // Per-line format matching git log --oneline mental model.
        const content = serializeCommits(result.commits);
        return { toolUseId: call.id, content, isError: false };
      }

      default:
        return {
          toolUseId: call.id,
          content: `Unknown executor tool: ${call.name}`,
          isError: true,
        };
    }
  }
}
