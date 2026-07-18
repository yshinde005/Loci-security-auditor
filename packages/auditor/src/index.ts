export const AUDITOR_VERSION = '0.0.1';

export type { AuditConfig, ToolConfig, ResolvedToolConfig } from './config.js';
export { DEFAULT_IGNORE_PATTERNS, DEFAULT_TOOL_CONFIG, resolveToolConfig } from './config.js';
export {
  createExecutorTools,
  verifyRipgrep,
  verifyGitState,
} from './executor-tools/index.js';
export type {
  ExecutorTools,
  ReadFileHandler,
  SearchCodebaseHandler,
  ListDirectoryHandler,
  GitLogHandler,
  ReadFileInput,
  SearchCodebaseInput,
  ListDirectoryInput,
  GitLogInput,
  ReadFileResult,
  SearchCodebaseResult,
  ListDirectoryResult,
  GitLogResult,
  SearchMatch,
  DirectoryEntry,
  CommitInfo,
  ToolFailure,
  ErrorCode,
} from './executor-tools/index.js';
