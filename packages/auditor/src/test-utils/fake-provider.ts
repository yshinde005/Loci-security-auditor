import type {
  Provider,
  ProviderRequest,
  ProviderStreamEvent,
  ToolCall,
  ToolChoice,
} from '@loci/engine';

export interface FakeStreamResult {
  text: string;
  toolCalls: ToolCall[];
  /** Input tokens reported in the usage event. */
  inputTokens: number;
  /** Output tokens reported in the usage event. Defaults to 0 when absent. */
  outputTokens?: number;
  /** If set, yields an error event (accumulateTurn throws "Provider stream error: <msg>"). */
  streamError?: string;
  /** If set, streamCompletion throws directly before yielding (non-stream error path). */
  throwError?: string;
  /** If set, throws this specific Error instance (overrides throwError). */
  throwSpecificError?: Error;
}

/**
 * Shared test double implementing the engine's Provider interface.
 *
 * Each enqueued FakeStreamResult is replayed as a stream of ProviderStreamEvents
 * in the order: textDelta (if non-empty) → toolCall events → usage → done.
 * This mirrors the real Anthropic provider's event ordering.
 */
export class FakeProvider implements Provider {
  private readonly queue: FakeStreamResult[] = [];
  private readonly _callLog: Array<{
    messages: ProviderRequest['messages'];
    tools: ProviderRequest['tools'];
    systemPrompt: string | undefined;
    toolChoice: ToolChoice | undefined;
  }> = [];

  constructor(responses: FakeStreamResult[] = []) {
    for (const r of responses) {
      this.queue.push(r);
    }
  }

  enqueue(response: FakeStreamResult): void {
    this.queue.push(response);
  }

  get callLog(): typeof this._callLog {
    return this._callLog;
  }

  async *streamCompletion(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const next = this.queue.shift();
    if (next === undefined) {
      throw new Error('FakeProvider queue exhausted');
    }

    this._callLog.push({
      messages: request.messages,
      tools: request.tools,
      systemPrompt: request.systemPrompt,
      toolChoice: request.toolChoice,
    });

    // throwSpecificError / throwError: simulate a hard error before any events.
    if (next.throwSpecificError !== undefined) {
      throw next.throwSpecificError;
    }
    if (next.throwError !== undefined) {
      throw new Error(next.throwError);
    }

    // streamError: simulate a mid-stream termination (accumulateTurn will throw).
    if (next.streamError !== undefined) {
      yield { type: 'error', message: next.streamError, recoverable: false };
      return;
    }

    if (next.text.length > 0) {
      yield { type: 'textDelta', delta: next.text };
    }
    for (const call of next.toolCalls) {
      yield { type: 'toolCall', toolCall: call };
    }
    yield { type: 'usage', usage: { inputTokens: next.inputTokens, outputTokens: next.outputTokens ?? 0 } };
    yield { type: 'done' };
  }
}
