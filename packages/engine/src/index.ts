export type {
  NodeId,
  Role,
  SpanRef,
  NodeStatus,
  NodePhase,
  Node,
  Conversation,
  MessageRole,
  Message,
  ProviderId,
  EngineEvent,
  StreamEvent,
  ContextOptions,
  StreamCompletionOptions,
} from './types.js';

// Engine interface is intentionally omitted from the type re-exports above.
// The Engine class below serves as both the constructor and the public type —
// callers annotate with `Engine` and it covers all interface methods.
export { Engine, createEngine } from './engine.js';
export type { EngineOptions } from './engine.js';

export type {
  ProviderMessageRole,
  ProviderMessage,
  MessageContent,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  TokenUsage,
  ToolDefinition,
  ToolCall,
  ToolResult,
  ToolChoice,
  ProviderRequest,
  ProviderStreamEvent,
  Provider,
} from './providers/index.js';
export { AnthropicProvider, OpenAIProvider, SUPERVISOR_TOOLS, EXECUTOR_TOOLS, RECORD_FINDING_TOOL, REJECT_HYPOTHESIS_TOOL, StreamInactivityError, STREAM_INACTIVITY_TIMEOUT_MS } from './providers/index.js';
