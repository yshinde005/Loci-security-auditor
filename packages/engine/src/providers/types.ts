/**
 * The role values accepted by provider APIs. Narrower than MessageRole:
 * 'system' is passed via ProviderRequest.systemPrompt, never in the messages
 * array, so the type system prevents accidentally forwarding a system-role
 * Message to a provider that expects it elsewhere.
 */
export type ProviderMessageRole = 'user' | 'assistant';

/**
 * Structured content blocks for multi-turn tool-use conversations.
 *
 * Anthropic's protocol requires that when an assistant turn contains tool_use
 * blocks, the following user turn must contain matching tool_result blocks —
 * string-only content cannot represent this.
 *
 * Shapes are structurally compatible with the Anthropic SDK's corresponding
 * block types (TextBlockParam, ToolUseBlockParam, ToolResultBlockParam) so
 * they can be cast to SDK types at the provider boundary.
 */
export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error: boolean;
}

/**
 * Content of a provider message. Plain string is used for simple turns;
 * block array is required when the message contains tool calls or tool results.
 */
export type MessageContent = string | Array<TextBlock | ToolUseBlock | ToolResultBlock>;

export interface ProviderMessage {
  role: ProviderMessageRole;
  content: MessageContent;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * A tool definition the provider transmits to the model.
 * Loci's internal format mirrors Anthropic's tool schema.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

/**
 * A tool call the model emitted in its response.
 * Stored on the assistant node's toolCalls field.
 */
export interface ToolCall {
  id: string;    // model-supplied id, used to match the result
  name: string;
  input: unknown; // the model's argument object (validated by caller)
}

/**
 * A tool result the supervisor loop produced after dispatching a tool.
 * Stored on the next user-role node's toolResults field.
 */
export interface ToolResult {
  toolUseId: string; // matches ToolCall.id
  content: string;   // stringified result; binary not supported
  isError: boolean;  // true if the tool returned an error contract
}

/**
 * The normalized request shape passed to any Provider implementation.
 *
 * System prompts are a separate field, not a message in the array, because
 * each provider places them differently (Anthropic: top-level `system` field;
 * OpenAI: first message with role 'system'). Keeping them separate avoids
 * leaking provider API shapes into the engine.
 */
/**
 * Controls which tool (if any) the model must call.
 * Mirrors Anthropic's `tool_choice` parameter.
 * When `type` is `'tool'`, `name` must be present.
 */
export interface ToolChoice {
  type: 'auto' | 'any' | 'tool';
  name?: string;
}

export interface ProviderRequest {
  messages: ProviderMessage[];
  systemPrompt?: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
  tools?: ToolDefinition[];
  /** When set, constrains which tool the model must call. */
  toolChoice?: ToolChoice;
}

/**
 * The normalized event stream produced by a Provider.streamCompletion call.
 *
 * Errors are yielded as events rather than thrown so callers can treat the
 * async iterator uniformly without wrapping every for-await in try/catch.
 *
 * toolCall events carry a completed tool call, emitted after the model
 * finishes streaming the tool input. toolCallParseError events carry the
 * raw JSON that failed to parse — the stream continues in both cases.
 */
export type ProviderStreamEvent =
  | { type: 'textDelta'; delta: string }
  | { type: 'toolCall'; toolCall: ToolCall }
  | { type: 'toolCallParseError'; id: string; name: string; rawJson: string; message: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done' }
  | { type: 'error'; message: string; recoverable: boolean };

export interface Provider {
  streamCompletion(request: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
}
