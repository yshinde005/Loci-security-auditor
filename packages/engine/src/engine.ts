import type Database from 'better-sqlite3';
import { openDatabase } from './db/database.js';
import { Repository } from './db/repository.js';
import { EventEmitter } from './events/emitter.js';
import type {
  Node,
  NodeId,
  Role,
  SpanRef,
  Conversation,
  EngineEvent,
  Message,
  MessageRole,
  ContextOptions,
  StreamEvent,
  StreamCompletionOptions,
  ProviderId,
  Engine as IEngine,
  ToolCall,
  ToolResult,
} from './types.js';
import type { Provider, ProviderMessage, ProviderRequest } from './providers/types.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { OpenAIProvider } from './providers/openai.js';

/**
 * Wraps sentence-branch content in the standard framing prefix so the model
 * understands which passage the user is responding to.
 *
 * <span> tags are used rather than quotes to handle span text that itself
 * contains double-quote characters, and to maintain consistency with the
 * XML-tagged synthesis framing introduced in step 32.
 */
function frameSentenceBranch(spanText: string, userContent: string): string {
  return `[Following up specifically on this part of the previous response: <span>${spanText}</span>]\n\n${userContent}`;
}

// Per-provider default models: mid-tier choices that balance quality and cost.
// Callers opt into higher-capability tiers by passing options.model explicitly.
// claude-sonnet-4-6 is the current Anthropic Sonnet (mid-tier, not Opus).
// gpt-5 is the current stable OpenAI flagship alias (analogous to Sonnet in tier).
const DEFAULT_MODELS: Record<ProviderId, string> = {
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-5',
};

export class Engine implements IEngine {
  private readonly repo: Repository;
  private readonly db: Database.Database;
  private readonly emitter: EventEmitter<EngineEvent>;
  private readonly providers: Map<ProviderId, Provider>;
  private readonly defaultProvider: ProviderId;

  constructor(
    repo: Repository,
    db: Database.Database,
    emitter: EventEmitter<EngineEvent>,
    providers: Map<ProviderId, Provider>,
    defaultProvider: ProviderId,
  ) {
    this.repo = repo;
    this.db = db;
    this.emitter = emitter;
    this.providers = providers;
    this.defaultProvider = defaultProvider;
  }

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------

  createConversation(rootMessage: string): Conversation {
    const now = Date.now();
    const conversationId = crypto.randomUUID();
    const rootNodeId = crypto.randomUUID();

    const conversation: Conversation = {
      id: conversationId,
      rootId: rootNodeId,
      anchorNodeId: null,
      createdAt: now,
      updatedAt: now,
    };

    const rootNode: Node = {
      id: rootNodeId,
      parentId: null,
      role: 'user',
      content: rootMessage,
      createdAt: now,
      metadata: {},
      status: 'active',
      tokenSpend: 0,
    };

    this.db.transaction(() => {
      this.repo.insertConversation(conversation);
      this.repo.insertNode(rootNode, conversationId);
    })();

    this.emitter.emit({ type: 'conversationCreated', conversation });
    this.emitter.emit({ type: 'nodeAdded', conversationId: conversation.id, node: rootNode });

    return conversation;
  }

  appendChild(
    parentId: NodeId,
    role: Role,
    content: string,
    metadata?: Partial<Node['metadata']>,
    toolCalls?: ToolCall[],
  ): Node {
    const conversationId = this.repo.getConversationIdForNode(parentId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${parentId}`);
    }

    // FK constraint on nodes.conversation_id guarantees this exists.
    const conversation = this.repo.getConversation(conversationId)!;
    const now = Date.now();

    const node: Node = {
      id: crypto.randomUUID(),
      parentId,
      role,
      content,
      createdAt: now,
      metadata: metadata ?? {},
      status: 'active',
      tokenSpend: 0,
      ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
    };

    this.db.transaction(() => {
      this.repo.insertNode(node, conversationId);
      this.repo.updateConversation({ ...conversation, updatedAt: now });
    })();

    this.emitter.emit({ type: 'nodeAdded', conversationId, node });

    return node;
  }

  branchFrom(
    parentId: NodeId,
    content: string,
    branchedFrom?: SpanRef,
    metadata?: Partial<Node['metadata']>,
    branchHypothesis?: string,
  ): Node {
    const conversationId = this.repo.getConversationIdForNode(parentId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${parentId}`);
    }
    const conversation = this.repo.getConversation(conversationId)!;
    const now = Date.now();

    const node: Node = {
      id: crypto.randomUUID(),
      parentId,
      role: 'user',
      content,
      createdAt: now,
      metadata: {
        ...(metadata ?? {}),
        ...(branchedFrom !== undefined ? { branchedFrom } : {}),
      },
      status: 'active',
      tokenSpend: 0,
      ...(branchHypothesis !== undefined && branchHypothesis.length > 0
        ? { branchHypothesis }
        : {}),
    };

    this.db.transaction(() => {
      this.repo.insertNode(node, conversationId);
      this.repo.updateConversation({ ...conversation, updatedAt: now });
    })();

    this.emitter.emit({ type: 'nodeAdded', conversationId, node });
    return node;
  }

  createSynthesisNode(parentId: NodeId, content: string, references: NodeId[]): Node {
    const conversationId = this.repo.getConversationIdForNode(parentId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${parentId}`);
    }

    // Validate all references exist before opening the transaction.
    for (const refId of references) {
      if (this.repo.getConversationIdForNode(refId) === null) {
        throw new Error(`Reference node not found: ${refId}`);
      }
    }

    // FK constraint guarantees this exists.
    const conversation = this.repo.getConversation(conversationId)!;
    const now = Date.now();

    const node: Node = {
      id: crypto.randomUUID(),
      parentId,
      role: 'synthesis',
      content,
      createdAt: now,
      // Empty references array is allowed (semantically marginal but valid).
      // Note: after a db round-trip, references: [] deserialises to undefined
      // (see serializeReferences in repository.ts). The returned in-memory
      // object preserves the caller's [] value.
      references,
      metadata: {},
      status: 'active',
      tokenSpend: 0,
    };

    this.db.transaction(() => {
      this.repo.insertNode(node, conversationId);
      this.repo.updateConversation({ ...conversation, updatedAt: now });
    })();

    this.emitter.emit({ type: 'nodeAdded', conversationId, node });

    return node;
  }

  setAnchor(conversationId: string, nodeId: NodeId | null): void {
    const conversation = this.repo.getConversation(conversationId);
    if (conversation === null) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }

    if (nodeId !== null) {
      const nodeConversationId = this.repo.getConversationIdForNode(nodeId);
      if (nodeConversationId === null) {
        throw new Error(`Node not found: ${nodeId}`);
      }
      if (nodeConversationId !== conversationId) {
        throw new Error(
          `Node ${nodeId} does not belong to conversation ${conversationId}`,
        );
      }
    }

    const now = Date.now();
    const updated: Conversation = { ...conversation, anchorNodeId: nodeId, updatedAt: now };

    this.db.transaction(() => {
      this.repo.updateConversation(updated);
    })();

    this.emitter.emit({ type: 'anchorChanged', conversationId, anchorNodeId: nodeId });
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  getConversation(id: string): Conversation {
    const conversation = this.repo.getConversation(id);
    if (conversation === null) {
      throw new Error(`Conversation not found: ${id}`);
    }
    return conversation;
  }

  getNode(id: NodeId): Node {
    const node = this.repo.getNode(id);
    if (node === null) {
      throw new Error(`Node not found: ${id}`);
    }
    return node;
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  on(handler: (event: EngineEvent) => void): () => void {
    return this.emitter.on(handler);
  }

  // ---------------------------------------------------------------------------
  // Tree queries — load-all-then-walk strategy
  //
  // All three non-trivial tree methods issue one SQL query (getNodesByConversation)
  // and then traverse in memory. Repeated per-level SQL queries would be O(depth ×
  // query_overhead); a single load is always faster at this scale.
  // ---------------------------------------------------------------------------

  /**
   * Loads all nodes for the conversation that contains nodeId, and builds the
   * data structures shared by getAncestry and getDescendants.
   *
   * @throws if nodeId does not exist.
   */
  private loadConversationNodes(nodeId: NodeId): {
    conversationId: string;
    anchorNodeId: NodeId | null;
    nodeMap: Map<NodeId, Node>;
    childMap: Map<NodeId, Node[]>;
  } {
    const conversationId = this.repo.getConversationIdForNode(nodeId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    // getNodesByConversation returns rows ordered by created_at ASC, so children
    // are pushed into each bucket in the right order as we iterate.
    const allNodes = this.repo.getNodesByConversation(conversationId);
    // FK on nodes.conversation_id guarantees the conversation exists.
    const anchorNodeId = this.repo.getConversation(conversationId)!.anchorNodeId;

    const nodeMap = new Map<NodeId, Node>(allNodes.map((n) => [n.id, n]));

    const childMap = new Map<NodeId, Node[]>();
    for (const node of allNodes) {
      if (node.parentId !== null) {
        let children = childMap.get(node.parentId);
        if (children === undefined) {
          children = [];
          childMap.set(node.parentId, children);
        }
        children.push(node);
      }
    }

    // Defensive sort: getNodesByConversation already orders by created_at ASC so
    // this is currently a no-op. Made explicit so getDescendants visit-order
    // remains correct if that ORDER BY ever changes.
    for (const children of childMap.values()) {
      children.sort((a, b) => a.createdAt - b.createdAt);
    }

    return { conversationId, anchorNodeId, nodeMap, childMap };
  }

  getAncestry(nodeId: NodeId): Node[] {
    const { anchorNodeId, nodeMap } = this.loadConversationNodes(nodeId);

    const collected: Node[] = [];
    let currentId: NodeId | null = nodeId;

    // Walk upward from nodeId. Stop when we hit the anchor (inclusive) or
    // exhaust parentId pointers at the root. If the requested node is above
    // the anchor in the tree, we never encounter the anchor and walk to root.
    while (currentId !== null) {
      // Safe: currentId is either the initial nodeId (validated above) or a
      // parentId that must reference another node in the same conversation.
      const node: Node = nodeMap.get(currentId)!;
      collected.push(node);
      if (node.id === anchorNodeId) break;
      currentId = node.parentId;
    }

    collected.reverse();
    return collected;
  }

  getCurrentPath(nodeId: NodeId): Node[] {
    return this.getAncestry(nodeId);
  }

  getDescendants(nodeId: NodeId): Node[] {
    const { childMap } = this.loadConversationNodes(nodeId);

    const descendants: Node[] = [];

    // Depth-first: within each parent, children are visited in createdAt ascending
    // order (guaranteed by the defensive sort in loadConversationNodes).
    const dfs = (id: NodeId): void => {
      for (const child of childMap.get(id) ?? []) {
        descendants.push(child);
        dfs(child.id);
      }
    };

    dfs(nodeId);
    return descendants;
  }

  getChildren(nodeId: NodeId): Node[] {
    if (this.repo.getNode(nodeId) === null) {
      throw new Error(`Node not found: ${nodeId}`);
    }
    return this.repo.getChildren(nodeId);
  }

  abandonBranch(nodeId: NodeId, reason: string): void {
    if (reason.length === 0) {
      throw new Error('abandon reason must not be empty');
    }

    const conversationId = this.repo.getConversationIdForNode(nodeId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    const node = this.repo.getNode(nodeId)!;
    if (node.status !== 'active') {
      if (node.status === 'abandoned') {
        throw new Error(`Node ${nodeId} is already abandoned`);
      }
      throw new Error(`Cannot abandon node ${nodeId}: status is '${node.status}'`);
    }

    this.repo.updateNodeStatus(nodeId, 'abandoned', reason);

    const updatedNode = this.repo.getNode(nodeId)!;
    this.emitter.emit({ type: 'branchAbandoned', conversationId, nodeId, node: updatedNode });
  }

  getBranchPoints(conversationId: string): Node[] {
    if (this.repo.getConversation(conversationId) === null) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    return this.repo.getBranchPointNodes(conversationId);
  }

  getAbandonedBranches(conversationId: string): Node[] {
    if (this.repo.getConversation(conversationId) === null) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    return this.repo.getNodesByConversationAndStatus(conversationId, 'abandoned');
  }

  assembleContext(nodeId: NodeId, options?: ContextOptions): Message[] {
    if ((options?.additionalReferences?.length ?? 0) > 0) {
      throw new Error(
        'additionalReferences not yet implemented; will be added in step 32 (synthesis assembly)',
      );
    }
    // maxTokens is accepted and ignored: forward-looking budget hint, not yet enforced.

    // Load all conversation nodes once. The nodeMap is used both for the
    // ancestry walk below and for resolving branchedFrom parent nodes without
    // additional SQL queries.
    const { anchorNodeId, nodeMap } = this.loadConversationNodes(nodeId);

    // Ancestry walk: intentionally duplicates getAncestry's logic to avoid a
    // second full load of conversation nodes.
    const collected: Node[] = [];
    let currentId: NodeId | null = nodeId;
    while (currentId !== null) {
      const node: Node = nodeMap.get(currentId)!;
      collected.push(node);
      if (node.id === anchorNodeId) break;
      currentId = node.parentId;
    }
    collected.reverse();
    const ancestry = collected;

    const systemContents: string[] = [];
    const messages: Message[] = [];

    for (const node of ancestry) {
      if (node.role === 'system') {
        systemContents.push(node.content);
        continue;
      }

      // synthesis nodes act as assistant turns in the linear path; their
      // references are not walked until step 32.
      const role: MessageRole = node.role === 'synthesis' ? 'assistant' : node.role;
      let content = node.content;

      if (node.role === 'user' && node.metadata.branchedFrom !== undefined) {
        const { start, end } = node.metadata.branchedFrom;
        // node.parentId is non-null: branchFrom always creates a child node,
        // never the root. The parent is in nodeMap because loadConversationNodes
        // loaded every node in this conversation, and branchFrom always appends
        // to a node in the same conversation.
        const parent: Node = nodeMap.get(node.parentId!)!;
        if (start < 0 || end > parent.content.length || start > end) {
          throw new Error(
            `branchedFrom offsets out of range: start=${start}, end=${end}, parent content length=${parent.content.length}`,
          );
        }
        content = frameSentenceBranch(parent.content.slice(start, end), node.content);
      }

      messages.push({ role, content });
    }

    if (systemContents.length > 0) {
      return [{ role: 'system', content: systemContents.join('\n') }, ...messages];
    }
    return messages;
  }

  // ---------------------------------------------------------------------------
  // Streaming
  // ---------------------------------------------------------------------------

  async *streamCompletion(options: StreamCompletionOptions): AsyncGenerator<StreamEvent> {
    // Validate before creating any state so failures are always clean.
    const conversationId = this.repo.getConversationIdForNode(options.parentNodeId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${options.parentNodeId}`);
    }

    const providerId = options.provider ?? this.defaultProvider;
    const provider = this.providers.get(providerId);
    if (provider === undefined) {
      throw new Error(`Provider not configured: ${providerId}`);
    }

    const model = options.model ?? DEFAULT_MODELS[providerId];
    const now = Date.now();

    const userNode: Node = {
      id: crypto.randomUUID(),
      parentId: options.parentNodeId,
      role: 'user',
      content: options.userContent,
      createdAt: now,
      metadata: {
        ...(options.clientRequestId !== undefined
          ? { clientRequestId: options.clientRequestId }
          : {}),
        ...(options.branchedFrom !== undefined ? { branchedFrom: options.branchedFrom } : {}),
      },
      status: 'active',
      tokenSpend: 0,
    };

    const assistantNode: Node = {
      id: crypto.randomUUID(),
      parentId: userNode.id,
      role: 'assistant',
      content: '',
      createdAt: now,
      metadata: {},
      status: 'active',
      // TODO(step 6): wire tokenSpend from usage events once the supervisor loop lands
      tokenSpend: 0,
    };

    // Persist both nodes in a single transaction, then update the conversation
    // timestamp. Rollback on any failure — no partial state leaks.
    const conversation = this.repo.getConversation(conversationId)!;

    this.db.transaction(() => {
      this.repo.insertNode(userNode, conversationId);
      this.repo.insertNode(assistantNode, conversationId);
      this.repo.updateConversation({ ...conversation, updatedAt: now });
    })();

    this.emitter.emit({ type: 'nodeAdded', conversationId, node: userNode });
    this.emitter.emit({ type: 'nodeAdded', conversationId, node: assistantNode });

    // assembleContext(userNode.id): the user node is the final message in the
    // context. The assistantNode is a child of userNode and therefore NOT in
    // userNode's ancestry — the model only sees up to the user's message.
    const assembled = this.assembleContext(userNode.id);

    // Split assembled messages into systemPrompt + ProviderMessage[].
    // assembleContext guarantees at most one system message and always places
    // it first, so a single scan suffices.
    let systemPrompt: string | undefined;
    const providerMessages: ProviderMessage[] = [];
    for (const msg of assembled) {
      if (msg.role === 'system') {
        systemPrompt = msg.content;
      } else {
        // TypeScript narrows msg.role to 'user' | 'assistant' after the system check.
        providerMessages.push({ role: msg.role, content: msg.content });
      }
    }

    const request: ProviderRequest = {
      model,
      messages: providerMessages,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(options.tools !== undefined && options.tools.length > 0
        ? { tools: options.tools }
        : {}),
    };

    yield { type: 'streamStarted', conversationId, nodeId: assistantNode.id };

    let accumulatedText = '';
    const accumulatedToolCalls: ToolCall[] = [];
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let sawDone = false;
    let finalized = false;

    // finalize is idempotent: the guard ensures it runs at most once regardless
    // of whether completion, error, or cancellation triggered it.
    const finalize = (finalContent: string): void => {
      if (finalized) return;
      finalized = true;
      const metadata: Node['metadata'] = {
        model,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
      };
      const finalNode: Node = {
        ...assistantNode,
        content: finalContent,
        metadata,
        ...(accumulatedToolCalls.length > 0 ? { toolCalls: accumulatedToolCalls } : {}),
      };
      this.repo.updateNode(finalNode);
      this.emitter.emit({
        type: 'nodeUpdated',
        conversationId,
        nodeId: assistantNode.id,
        node: finalNode,
      });
    };

    try {
      for await (const event of provider.streamCompletion(request)) {
        if (event.type === 'textDelta') {
          accumulatedText += event.delta;
          yield {
            type: 'streamChunk',
            conversationId,
            nodeId: assistantNode.id,
            delta: event.delta,
          };
        } else if (event.type === 'toolCall') {
          accumulatedToolCalls.push(event.toolCall);
        } else if (event.type === 'usage') {
          inputTokens = event.usage.inputTokens;
          outputTokens = event.usage.outputTokens;
        } else if (event.type === 'done') {
          sawDone = true;
        } else if (event.type === 'error') {
          finalize(accumulatedText);
          yield {
            type: 'streamFailed',
            conversationId,
            nodeId: assistantNode.id,
            error: event.message,
          };
          return;
        }
        // toolCallParseError events are intentionally not accumulated into
        // the assistant node — only valid tool calls are persisted.
      }

      // Provider stream ended. If it signalled clean completion via 'done', yield
      // streamFinished. If it ended silently (provider misbehaviour), treat as
      // failure so callers never silently lose content.
      if (sawDone) {
        finalize(accumulatedText);
        yield {
          type: 'streamFinished',
          conversationId,
          nodeId: assistantNode.id,
          finalContent: accumulatedText,
          toolCalls: accumulatedToolCalls,
        };
      } else {
        finalize(accumulatedText);
        yield {
          type: 'streamFailed',
          conversationId,
          nodeId: assistantNode.id,
          error: 'Stream ended unexpectedly',
        };
      }
    } finally {
      // Runs when the consumer breaks out of the for-await before we finalized
      // (cancellation). Persists whatever text had accumulated up to that point.
      if (!finalized) {
        finalize(accumulatedText);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Tool results
  // ---------------------------------------------------------------------------

  appendToolResults(parentNodeId: NodeId, results: ToolResult[]): Node {
    if (results.length === 0) {
      throw new Error('appendToolResults: results must not be empty');
    }
    for (const result of results) {
      if (result.toolUseId.length === 0) {
        throw new Error('appendToolResults: each result must have a non-empty toolUseId');
      }
    }

    const conversationId = this.repo.getConversationIdForNode(parentNodeId);
    if (conversationId === null) {
      throw new Error(`Node not found: ${parentNodeId}`);
    }

    const conversation = this.repo.getConversation(conversationId)!;
    const now = Date.now();

    const node: Node = {
      id: crypto.randomUUID(),
      parentId: parentNodeId,
      role: 'user',
      // content is empty: the structured toolResults field is the data.
      content: '',
      createdAt: now,
      metadata: {},
      status: 'active',
      tokenSpend: 0,
      toolResults: results,
    };

    this.db.transaction(() => {
      this.repo.insertNode(node, conversationId);
      this.repo.updateConversation({ ...conversation, updatedAt: now });
    })();

    this.emitter.emit({ type: 'nodeAdded', conversationId, node });

    return node;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface EngineOptions {
  providers?: {
    anthropic?: { apiKey: string };
    openai?: { apiKey: string };
  };
  defaultProvider?: ProviderId;
}

/**
 * Convenience factory: opens (or creates) the database at the given path,
 * wires up a Repository and EventEmitter, and returns a ready Engine.
 *
 * Returns synchronously — better-sqlite3 has no async initialisation step.
 *
 * Pass ':memory:' for an ephemeral in-memory engine (used in tests).
 * Omitting options creates an engine with no providers configured; calling
 * streamCompletion on such an engine will throw at the provider-lookup step.
 */
export function createEngine(dbPath: string, options?: EngineOptions): Engine {
  const db = openDatabase(dbPath);
  const repo = new Repository(db);
  const emitter = new EventEmitter<EngineEvent>();

  const providerMap = new Map<ProviderId, Provider>();
  if (options?.providers?.anthropic !== undefined) {
    providerMap.set('anthropic', new AnthropicProvider(options.providers.anthropic.apiKey));
  }
  if (options?.providers?.openai !== undefined) {
    providerMap.set('openai', new OpenAIProvider(options.providers.openai.apiKey));
  }

  return new Engine(repo, db, emitter, providerMap, options?.defaultProvider ?? 'anthropic');
}
