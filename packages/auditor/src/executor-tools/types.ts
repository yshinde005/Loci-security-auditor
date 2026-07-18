/** Error codes returned by all executor file tools. */
export type ErrorCode =
  | 'out_of_scope'
  | 'not_found'
  | 'too_large'
  | 'invalid_args'
  | 'ignored';

/** Common error shape for all tool failures. Always carries ok: false. */
export type ToolFailure = {
  ok: false;
  error: ErrorCode;
  message: string;
  context?: Record<string, unknown>;
};

// ─── Input types (match EXECUTOR_TOOLS JSON schemas) ───────────────────────

export type ReadFileInput = {
  path: string;
  start_line?: number;
  end_line?: number;
};

export type SearchCodebaseInput = {
  pattern: string;
  path_filter?: string;
  context_lines?: number;
  max_results?: number;
};

export type ListDirectoryInput = {
  path: string;
  recursive?: boolean;
};

export type GitLogInput = {
  path: string;
  max_commits?: number;
};

// ─── Result types ───────────────────────────────────────────────────────────

export type ReadFileResult =
  | { ok: true; path: string; content: string; lineCount: number }
  | ToolFailure;

export type SearchMatch = {
  file: string;
  line: number;
  excerpt: string;
  context_before: string[];
  context_after: string[];
};

export type SearchCodebaseResult =
  | { ok: true; matches: SearchMatch[]; truncated: boolean }
  | ToolFailure;

export type DirectoryEntry = {
  name: string;
  type: 'file' | 'directory';
  /** Repo-relative path. */
  path: string;
};

export type ListDirectoryResult =
  | { ok: true; entries: DirectoryEntry[]; truncated: boolean }
  | ToolFailure;

export type CommitInfo = {
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
};

export type GitLogResult =
  | { ok: true; commits: CommitInfo[] }
  | ToolFailure;

// ─── Handler types ──────────────────────────────────────────────────────────

export type ReadFileHandler = (input: ReadFileInput) => Promise<ReadFileResult>;
export type SearchCodebaseHandler = (input: SearchCodebaseInput) => Promise<SearchCodebaseResult>;
export type ListDirectoryHandler = (input: ListDirectoryInput) => Promise<ListDirectoryResult>;
export type GitLogHandler = (input: GitLogInput) => Promise<GitLogResult>;
