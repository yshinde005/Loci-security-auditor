import type {
  Provider,
  ToolCall,
  ToolResult,
  ProviderMessage,
  ProviderStreamEvent,
} from '@loci/engine';
import { EXECUTOR_TOOLS } from '@loci/engine';
import { withRetry } from '../stream-errors.js';
import type { RetryConfig } from '../stream-errors.js';
import type { ResolvedExecutorConfig } from '../config.js';
import type { ExecutorToolRouter } from '../tool-router/executor.js';
import type { ExecutorBridgeRequest, ExecutorBridgeResult } from './types.js';
import { PLACEHOLDER_EXECUTOR_PROMPT } from './prompts.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';

export interface ExecutorBridgeDeps {
  provider: Provider;
  router: ExecutorToolRouter;
  config: ResolvedExecutorConfig;
  logger?: JsonLLogger;
  /** Optional retry tuning. Absent fields use withRetry defaults (3 attempts, 5s base). */
  retryConfig?: RetryConfig;
}

/**
 * Drives a single executor session: sends the task to the model, handles the
 * tool-use loop, enforces token and call-count budgets, and returns a result
 * summary once the model produces a text-only response or a budget limit trips.
 */
export class ExecutorBridge {
  private readonly provider: Provider;
  private readonly router: ExecutorToolRouter;
  private readonly config: ResolvedExecutorConfig;
  private readonly logger: JsonLLogger | undefined;
  private readonly retryConfig: RetryConfig | undefined;

  constructor(deps: ExecutorBridgeDeps) {
    this.provider = deps.provider;
    this.router = deps.router;
    this.config = deps.config;
    this.logger = deps.logger;
    this.retryConfig = deps.retryConfig;
  }

  async run(request: ExecutorBridgeRequest): Promise<ExecutorBridgeResult> {
    const systemPrompt = this.config.systemPrompt ?? PLACEHOLDER_EXECUTOR_PROMPT;
    const messages: ProviderMessage[] = [{ role: 'user', content: request.task }];

    let inputTokens = 0;
    let outputTokens = 0;
    let toolCallCount = 0;
    let budgetExceeded = false;
    let summary = '';

    this.logger?.log({
      type: 'executor_session_start',
      parentNodeId: request.parentNodeId,
      taskSnippet: request.task.slice(0, 120),
    });

    for (;;) {
      const events = await withRetry(
        () => this.consumeStream(systemPrompt, messages),
        {
          ...this.retryConfig,
          logger: this.logger,
          logEventType: 'executor_stream_retry',
        },
      );

      // Accumulate token usage.
      for (const event of events) {
        if (event.type === 'usage') {
          inputTokens += event.usage.inputTokens;
          outputTokens += event.usage.outputTokens;
        }
      }

      // Check token budget after accumulation.
      if (inputTokens + outputTokens > this.config.maxTokens) {
        budgetExceeded = true;
        summary = extractText(events) || summary;
        break;
      }

      const text = extractText(events);
      const calls = extractToolCalls(events);

      if (calls.length === 0) {
        // Model produced a text-only response: session complete.
        messages.push({ role: 'assistant', content: text });
        summary = text;
        break;
      }

      // Check tool call budget before dispatching.
      if (toolCallCount + calls.length > this.config.maxToolCalls) {
        budgetExceeded = true;
        summary = text || summary;
        break;
      }

      // Append assistant message with tool_use blocks.
      messages.push({
        role: 'assistant',
        content: [
          ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
          ...calls.map((c) => ({
            type: 'tool_use' as const,
            id: c.id,
            name: c.name,
            input: c.input,
          })),
        ],
      });

      // Dispatch all tool calls and gather results (Fix 3: per-call log events).
      const results: ToolResult[] = [];
      for (const call of calls) {
        this.logger?.log({
          type: 'executor_tool_dispatch',
          toolName: call.name,
          toolId: call.id,
          toolCallCount: toolCallCount + 1,
        });
        const r = await this.router.dispatch(call);
        this.logger?.log({
          type: 'executor_tool_result',
          toolName: call.name,
          toolId: call.id,
          isError: r.isError,
          contentExcerpt: r.content.slice(0, 500),
        });
        results.push(r);
      }
      toolCallCount += calls.length;

      // Append user message with tool_result blocks.
      messages.push({
        role: 'user',
        content: results.map((r) => ({
          type: 'tool_result' as const,
          tool_use_id: r.toolUseId,
          content: r.content,
          is_error: r.isError,
        })),
      });
    }

    const result: ExecutorBridgeResult = { summary, inputTokens, outputTokens, toolCallCount, budgetExceeded };
    this.logger?.log({
      type: 'executor_session_end',
      parentNodeId: request.parentNodeId,
      taskSnippet: request.task.slice(0, 120),
      inputTokens,
      outputTokens,
      toolCallCount,
      budgetExceeded,
    });
    return result;
  }

  private async consumeStream(
    systemPrompt: string,
    messages: ProviderMessage[],
  ): Promise<ProviderStreamEvent[]> {
    const events: ProviderStreamEvent[] = [];
    const stream = this.provider.streamCompletion({
      model: this.config.model,
      systemPrompt,
      messages,
      tools: EXECUTOR_TOOLS,
      maxTokens: 4096,
    });
    for await (const event of stream) {
      if (event.type === 'error') {
        throw new Error(`Provider stream error: ${event.message}`);
      }
      events.push(event);
    }
    return events;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractText(events: ProviderStreamEvent[]): string {
  const parts: string[] = [];
  for (const event of events) {
    if (event.type === 'textDelta') {
      parts.push(event.delta);
    }
  }
  return parts.join('');
}

function extractToolCalls(events: ProviderStreamEvent[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const event of events) {
    if (event.type === 'toolCall') {
      calls.push(event.toolCall);
    }
  }
  return calls;
}
