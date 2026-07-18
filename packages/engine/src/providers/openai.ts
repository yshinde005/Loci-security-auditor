import OpenAI from 'openai';
import type { Provider, ProviderRequest, ProviderStreamEvent } from './types.js';

const MAX_ERROR_MESSAGE_LENGTH = 500;

function truncate(s: string): string {
  return s.length > MAX_ERROR_MESSAGE_LENGTH
    ? s.slice(0, MAX_ERROR_MESSAGE_LENGTH) + '...'
    : s;
}

export class OpenAIProvider implements Provider {
  private readonly client: OpenAI;

  constructor(apiKey: string) {
    if (!apiKey) {
      throw new Error('OpenAIProvider: apiKey must be a non-empty string');
    }
    this.client = new OpenAI({ apiKey });
  }

  async *streamCompletion(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    try {
      // OpenAI expects system prompt as the first message in the array.
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

      if (request.systemPrompt !== undefined) {
        messages.push({ role: 'system', content: request.systemPrompt });
      }

      for (const msg of request.messages) {
        // MessageContent may be string | Block[]. OpenAI tool results require
        // role:'tool' messages (not content blocks), so array content is not
        // supported here. TODO: add OpenAI tool-result support when OpenAI
        // executor path is enabled.
        messages.push({
          role: msg.role,
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        } as OpenAI.Chat.ChatCompletionMessageParam);
      }

      const stream = await this.client.chat.completions.create({
        model: request.model,
        max_completion_tokens: request.maxTokens ?? 4096,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        messages,
        stream: true,
        // include_usage: true causes the final chunk to carry token counts.
        // Without this, OpenAI streaming provides no usage data.
        stream_options: { include_usage: true },
      });

      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta?.content;
        if (delta) {
          yield { type: 'textDelta', delta };
        }
        if (chunk.usage) {
          yield {
            type: 'usage',
            usage: {
              inputTokens: chunk.usage.prompt_tokens,
              outputTokens: chunk.usage.completion_tokens,
            },
          };
        }
      }
      yield { type: 'done' };
    } catch (error) {
      const isApiError = error instanceof OpenAI.APIError;
      const recoverable =
        isApiError && (error.status === 429 || error.status >= 500);
      const message = error instanceof Error ? error.message : String(error);
      yield { type: 'error', message: truncate(message), recoverable };
    }
  }
}
