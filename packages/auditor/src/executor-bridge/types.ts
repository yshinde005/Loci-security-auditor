export interface ExecutorBridgeRequest {
  /** The task the executor should accomplish (injected into user turn). */
  task: string;
  /** Identifier of the supervisor node that spawned this executor session. */
  parentNodeId: string;
}

export interface ExecutorBridgeResult {
  /** Plain-text summary produced by the executor model in its final assistant turn. */
  summary: string;
  /** Total input tokens consumed across all turns in this session. */
  inputTokens: number;
  /** Total output tokens consumed across all turns in this session. */
  outputTokens: number;
  /** Number of tool calls made during this session. */
  toolCallCount: number;
  /** True if the session was stopped due to a budget limit (tokens or tool calls). */
  budgetExceeded: boolean;
}
