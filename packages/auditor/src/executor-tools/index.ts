import type { AuditConfig } from '../config.js';
import { resolveToolConfig } from '../config.js';
import { readFile } from './read-file.js';
import { searchCodebase } from './search-codebase.js';
import { listDirectory } from './list-directory.js';
import { gitLog } from './git-log.js';
import type {
  ReadFileHandler,
  SearchCodebaseHandler,
  ListDirectoryHandler,
  GitLogHandler,
} from './types.js';

export type { ReadFileInput, SearchCodebaseInput, ListDirectoryInput, GitLogInput } from './types.js';
export type {
  ReadFileResult,
  SearchCodebaseResult,
  ListDirectoryResult,
  GitLogResult,
  SearchMatch,
  DirectoryEntry,
  CommitInfo,
  ToolFailure,
  ErrorCode,
  ReadFileHandler,
  SearchCodebaseHandler,
  ListDirectoryHandler,
  GitLogHandler,
} from './types.js';
export { verifyRipgrep } from './search-codebase.js';
export { verifyGitState } from './git-log.js';
export type { ToolConfig, ResolvedToolConfig } from '../config.js';
export { DEFAULT_TOOL_CONFIG, resolveToolConfig } from '../config.js';

export interface ExecutorTools {
  read_file: ReadFileHandler;
  search_codebase: SearchCodebaseHandler;
  list_directory: ListDirectoryHandler;
  git_log: GitLogHandler;
}

/**
 * Create executor tool handlers bound to the supplied audit config.
 * Scope enforcement is closed over config at construction time — the LLM
 * cannot influence scope parameters on a per-call basis.
 */
export function createExecutorTools(config: AuditConfig): ExecutorTools {
  const tools = resolveToolConfig(config);
  return {
    read_file: (input) => readFile(input, config, tools.readFile),
    search_codebase: (input) => searchCodebase(input, config, tools.searchCodebase),
    list_directory: (input) => listDirectory(input, config, tools.listDirectory),
    git_log: (input) => gitLog(input, config, tools.gitLog),
  };
}
