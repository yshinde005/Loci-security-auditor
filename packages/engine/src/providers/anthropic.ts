import Anthropic from '@anthropic-ai/sdk';
import type { Provider, ProviderRequest, ProviderStreamEvent, ToolCall } from './types.js';

export const STREAM_INACTIVITY_TIMEOUT_MS = 90_000;

export class StreamInactivityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamInactivityError';
  }
}

const MAX_ERROR_MESSAGE_LENGTH = 500;

function truncate(s: string): string {
  return s.length > MAX_ERROR_MESSAGE_LENGTH
    ? s.slice(0, MAX_ERROR_MESSAGE_LENGTH) + '...'
    : s;
}

interface ToolUseAccumulator {
  id: string;
  name: string;
  inputJson: string;
}

export class AnthropicProvider implements Provider {
  private readonly client: Anthropic;
  private readonly streamInactivityTimeoutMs: number;

  constructor(apiKey: string, opts?: { streamInactivityTimeoutMs?: number }) {
    if (!apiKey) {
      throw new Error('AnthropicProvider: apiKey must be a non-empty string');
    }
    this.client = new Anthropic({ apiKey, maxRetries: 2 });
    this.streamInactivityTimeoutMs =
      opts?.streamInactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS;
  }

  async *streamCompletion(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    // inputTokens arrives in message_start; outputTokens in message_delta.
    // We hold inputTokens until message_delta so we can emit a single combined
    // usage event rather than two partial ones.
    let inputTokens = 0;

    // Keyed by block index. Entries are created on content_block_start for
    // tool_use blocks and consumed (emitted + deleted) on content_block_stop.
    const toolAccumulators = new Map<number, ToolUseAccumulator>();

    try {
      const hasTools = request.tools !== undefined && request.tools.length > 0;

      // Validate tool_choice invariant at the provider boundary.
      if (request.toolChoice?.type === 'tool' && request.toolChoice.name === undefined) {
        throw new Error('AnthropicProvider: toolChoice.name is required when type is "tool"');
      }

      const controller = new AbortController();

      const stream = await this.client.messages.create(
        {
          model: request.model,
          max_tokens: request.maxTokens ?? 4096,
          ...(request.systemPrompt !== undefined ? { system: request.systemPrompt } : {}),
          // Cast required: our MessageContent union (string | Block[]) is structurally
          // compatible with Anthropic's MessageParam content but TypeScript cannot
          // verify this across the SDK's generated types without an explicit cast.
          messages: request.messages as unknown as Anthropic.MessageParam[],
          stream: true,
          // Cast required: our ToolDefinition shape is structurally compatible with
          // Anthropic's Tool type (name, description, input_schema), but TypeScript
          // can't verify structural compatibility across the SDK's nominal Tool type.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ...(hasTools ? { tools: request.tools as any } : {}),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ...(request.toolChoice !== undefined ? { tool_choice: request.toolChoice as any } : {}),
        },
        { signal: controller.signal },
      );

      const iter = stream[Symbol.asyncIterator]();
      while (true) {
        let timerHandle: ReturnType<typeof setTimeout> | undefined;
        const timeoutSentinel = { timedOut: true } as const;
        const timeoutPromise = new Promise<typeof timeoutSentinel>((resolve) => {
          timerHandle = setTimeout(() => resolve(timeoutSentinel), this.streamInactivityTimeoutMs);
        });

        const raceResult = await Promise.race([iter.next(), timeoutPromise]).finally(() => {
          clearTimeout(timerHandle);
        });

        if ('timedOut' in raceResult) {
          controller.abort();
          throw new StreamInactivityError(
            `Provider stream stalled: no event received in ${this.streamInactivityTimeoutMs}ms`,
          );
        }

        if (raceResult.done) break;
        const event = raceResult.value;

        if (event.type === 'message_start') {
          inputTokens = event.message.usage.input_tokens;
        } else if (event.type === 'content_block_start') {
          if (event.content_block.type === 'tool_use') {
            toolAccumulators.set(event.index, {
              id: event.content_block.id,
              name: event.content_block.name,
              inputJson: '',
            });
          }
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') {
            yield { type: 'textDelta', delta: event.delta.text };
          } else if (event.delta.type === 'input_json_delta') {
            const acc = toolAccumulators.get(event.index);
            if (acc !== undefined) {
              acc.inputJson += event.delta.partial_json;
            }
          }
        } else if (event.type === 'content_block_stop') {
          const acc = toolAccumulators.get(event.index);
          if (acc !== undefined) {
            toolAccumulators.delete(event.index);
            const toolCall = parseToolCall(acc);
            yield toolCall;
          }
        } else if (event.type === 'message_delta') {
          yield {
            type: 'usage',
            usage: { inputTokens, outputTokens: event.usage.output_tokens },
          };
        }
      }
      yield { type: 'done' };
    } catch (error) {
      // Inactivity timeouts must propagate so retry logic can catch them.
      if (error instanceof StreamInactivityError) throw error;
      const isApiError = error instanceof Anthropic.APIError;
      const recoverable =
        isApiError && (error.status === 429 || error.status >= 500);
      const message = error instanceof Error ? error.message : String(error);
      yield { type: 'error', message: truncate(message), recoverable };
    }
  }
}

function parseToolCall(
  acc: ToolUseAccumulator,
): Extract<ProviderStreamEvent, { type: 'toolCall' | 'toolCallParseError' }> {
  try {
    const input: unknown = acc.inputJson.length > 0 ? JSON.parse(acc.inputJson) : {};
    const toolCall: ToolCall = { id: acc.id, name: acc.name, input };
    return { type: 'toolCall', toolCall };
  } catch (err) {
    return {
      type: 'toolCallParseError',
      id: acc.id,
      name: acc.name,
      rawJson: acc.inputJson,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
