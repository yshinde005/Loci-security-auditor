import type Database from 'better-sqlite3';
import type { Conversation, Node, NodeId, Role, NodeStatus, NodePhase } from '../types.js';

// ---------------------------------------------------------------------------
// Internal row shapes
//
// better-sqlite3's .get() / .all() return plain objects typed as unknown.
// These interfaces describe the raw column layout so casts from unknown are
// explicit and auditable. The shapes are guaranteed by our own write path
// and by SQLite's NOT NULL / CHECK constraints on critical columns.
// ---------------------------------------------------------------------------

interface ConversationRow {
  id: string;
  root_id: string;
  anchor_node_id: string | null;
  created_at: number;
  updated_at: number;
  title: string | null;
}

interface NodeRow {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  role: string;
  content: string;
  created_at: number;
  references_json: string | null;
  metadata_json: string;
  // Step 2b audit columns (added in migration v2)
  status: string;
  abandon_reason: string | null;
  branch_hypothesis: string | null;
  phase: string | null;
  subsystem: string | null;
  token_spend: number;
  // Step 3 tool-use columns (added in migration v3)
  tool_calls_json: string | null;
  tool_results_json: string | null;
}

// ---------------------------------------------------------------------------
// Serialisation helpers (not exported — internal to this module)
// ---------------------------------------------------------------------------

function serializeMetadata(metadata: Node['metadata']): string {
  return JSON.stringify(metadata);
}

function deserializeMetadata(json: string): Node['metadata'] {
  // Safe cast: metadata_json is only ever written via serializeMetadata.
  return JSON.parse(json) as Node['metadata'];
}

function serializeToolCalls(toolCalls: Node['toolCalls']): string | null {
  if (toolCalls === undefined || toolCalls.length === 0) return null;
  return JSON.stringify(toolCalls);
}

function deserializeToolCalls(json: string | null): Node['toolCalls'] {
  if (json === null) return undefined;
  return JSON.parse(json) as Node['toolCalls'];
}

function serializeToolResults(toolResults: Node['toolResults']): string | null {
  if (toolResults === undefined || toolResults.length === 0) return null;
  return JSON.stringify(toolResults);
}

function deserializeToolResults(json: string | null): Node['toolResults'] {
  if (json === null) return undefined;
  return JSON.parse(json) as Node['toolResults'];
}

/**
 * Converts the in-memory references array to a JSON string for storage.
 *
 * Note: an empty array [] serialises to null and will deserialise as
 * undefined. This asymmetry is intentional — an empty references list has
 * the same semantics as no references at all, and null is the canonical
 * "not a synthesis node" marker in the database.
 */
function serializeReferences(references: NodeId[] | undefined): string | null {
  if (references === undefined || references.length === 0) return null;
  return JSON.stringify(references);
}

function deserializeReferences(json: string | null): NodeId[] | undefined {
  if (json === null) return undefined;
  return JSON.parse(json) as NodeId[];
}

// ---------------------------------------------------------------------------
// Row → domain type mappers
// ---------------------------------------------------------------------------

function rowToConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    rootId: row.root_id,
    anchorNodeId: row.anchor_node_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    title: row.title ?? undefined,
  };
}

function rowToNode(row: NodeRow): Node {
  const toolCalls = deserializeToolCalls(row.tool_calls_json);
  const toolResults = deserializeToolResults(row.tool_results_json);
  return {
    id: row.id,
    parentId: row.parent_id,
    // The CHECK constraint on nodes.role guarantees this cast is safe.
    role: row.role as Role,
    content: row.content,
    createdAt: row.created_at,
    references: deserializeReferences(row.references_json),
    metadata: deserializeMetadata(row.metadata_json),
    // Step 2b audit fields. CHECK constraints on status/phase guarantee safe casts.
    // Nullable columns use conditional spread so absent-at-null fields are truly
    // absent (not undefined-keyed), keeping toEqual comparisons predictable.
    status: row.status as NodeStatus,
    ...(row.abandon_reason !== null ? { abandonReason: row.abandon_reason } : {}),
    ...(row.branch_hypothesis !== null ? { branchHypothesis: row.branch_hypothesis } : {}),
    ...(row.phase !== null ? { phase: row.phase as NodePhase } : {}),
    ...(row.subsystem !== null ? { subsystem: row.subsystem } : {}),
    tokenSpend: row.token_spend,
    // Step 3 tool-use fields. Conditional spread keeps absent fields truly absent.
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(toolResults !== undefined ? { toolResults } : {}),
  };
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

/**
 * Synchronous storage layer wrapping a better-sqlite3 Database instance.
 *
 * Handles all serialisation between the in-memory Node/Conversation types
 * and their SQL row representations. Contains no business logic — callers
 * are responsible for semantic correctness (e.g. synthesis nodes having
 * references, root nodes having null parentId).
 *
 * SQLite errors propagate as-is. The repository does not translate them
 * into application-specific error types.
 */
export class Repository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  // -------------------------------------------------------------------------
  // Conversations
  // -------------------------------------------------------------------------

  /**
   * Inserts a new conversation row.
   * Throws if a conversation with this id already exists.
   */
  insertConversation(conversation: Conversation): void {
    this.db.prepare(
      `INSERT INTO conversations (id, root_id, anchor_node_id, created_at, updated_at, title)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      conversation.id,
      conversation.rootId,
      conversation.anchorNodeId,
      conversation.createdAt,
      conversation.updatedAt,
      conversation.title ?? null,
    );
  }

  /**
   * Updates the mutable fields of a conversation: anchor_node_id, updated_at,
   * and title. Does not modify id, root_id, or created_at — those are
   * write-once.
   */
  updateConversation(conversation: Conversation): void {
    this.db.prepare(
      `UPDATE conversations
       SET anchor_node_id = ?, updated_at = ?, title = ?
       WHERE id = ?`,
    ).run(
      conversation.anchorNodeId,
      conversation.updatedAt,
      conversation.title ?? null,
      conversation.id,
    );
  }

  /** Returns the conversation with the given id, or null if not found. */
  getConversation(id: string): Conversation | null {
    const row = this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(id) as
      | ConversationRow
      | undefined;
    return row !== undefined ? rowToConversation(row) : null;
  }

  /** Returns all conversations ordered by created_at ascending. */
  getAllConversations(): Conversation[] {
    const rows = this.db
      .prepare(`SELECT * FROM conversations ORDER BY created_at ASC`)
      .all() as ConversationRow[];
    return rows.map(rowToConversation);
  }

  // -------------------------------------------------------------------------
  // Nodes
  // -------------------------------------------------------------------------

  /**
   * Inserts a new node row.
   *
   * conversationId is taken as an explicit parameter because Node does not
   * carry it — the repository is the boundary where we bind a node to its
   * conversation.
   *
   * Throws on FK violations: non-existent conversationId or parentId.
   */
  insertNode(node: Node, conversationId: string): void {
    this.db.prepare(
      `INSERT INTO nodes
         (id, conversation_id, parent_id, role, content, created_at, references_json, metadata_json,
          status, abandon_reason, branch_hypothesis, phase, subsystem, token_spend,
          tool_calls_json, tool_results_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      node.id,
      conversationId,
      node.parentId,
      node.role,
      node.content,
      node.createdAt,
      serializeReferences(node.references),
      serializeMetadata(node.metadata),
      node.status,
      node.abandonReason ?? null,
      node.branchHypothesis ?? null,
      node.phase ?? null,
      node.subsystem ?? null,
      node.tokenSpend,
      serializeToolCalls(node.toolCalls),
      serializeToolResults(node.toolResults),
    );
  }

  /**
   * Updates the mutable fields of a node: content, metadata_json,
   * references_json, and tool_calls_json.
   *
   * tool_results_json is intentionally excluded: it is set at insert time only
   * (via appendToolResults) and never mutated after creation.
   *
   * Does NOT modify id, conversation_id, parent_id, role, or created_at —
   * those are write-once.
   */
  updateNode(node: Node): void {
    this.db.prepare(
      `UPDATE nodes
       SET content = ?, metadata_json = ?, references_json = ?, tool_calls_json = ?
       WHERE id = ?`,
    ).run(
      node.content,
      serializeMetadata(node.metadata),
      serializeReferences(node.references),
      serializeToolCalls(node.toolCalls),
      node.id,
    );
  }

  /**
   * Returns the conversation_id of the node with the given id, or null if
   * the node does not exist.
   */
  getConversationIdForNode(nodeId: NodeId): string | null {
    const row = this.db
      .prepare(`SELECT conversation_id FROM nodes WHERE id = ?`)
      .get(nodeId) as { conversation_id: string } | undefined;
    return row !== undefined ? row.conversation_id : null;
  }

  /** Returns the node with the given id, or null if not found. */
  getNode(id: NodeId): Node | null {
    const row = this.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) as
      | NodeRow
      | undefined;
    return row !== undefined ? rowToNode(row) : null;
  }

  /**
   * Returns all nodes belonging to the given conversation, ordered by
   * created_at ascending.
   */
  getNodesByConversation(conversationId: string): Node[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE conversation_id = ? ORDER BY created_at ASC`)
      .all(conversationId) as NodeRow[];
    return rows.map(rowToNode);
  }

  /** Returns the immediate children of the given node, ordered by created_at ascending. */
  getChildren(parentId: NodeId): Node[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE parent_id = ? ORDER BY created_at ASC`)
      .all(parentId) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Returns the single root node of a conversation (the node with
   * parent_id IS NULL), or null if the conversation has no nodes yet.
   *
   * A separate method rather than getChildren(null, conversationId) because
   * SQL's = operator does not match NULL — the WHERE clause must use IS NULL,
   * which cannot be expressed as a parameterised equality check.
   */
  getRootNode(conversationId: string): Node | null {
    const row = this.db
      .prepare(`SELECT * FROM nodes WHERE conversation_id = ? AND parent_id IS NULL`)
      .get(conversationId) as NodeRow | undefined;
    return row !== undefined ? rowToNode(row) : null;
  }

  /**
   * Updates only the status and abandon_reason columns of a node.
   * Intentionally narrow: does not touch content, metadata, or any other column.
   */
  updateNodeStatus(nodeId: NodeId, status: NodeStatus, abandonReason: string | null): void {
    this.db
      .prepare(`UPDATE nodes SET status = ?, abandon_reason = ? WHERE id = ?`)
      .run(status, abandonReason, nodeId);
  }

  /**
   * Returns all nodes in a conversation that have more than one direct child —
   * the structural branch points in the exploration tree.
   * Ordered by created_at ascending.
   */
  getBranchPointNodes(conversationId: string): Node[] {
    const rows = this.db
      .prepare(
        `SELECT n.* FROM nodes n
         WHERE n.conversation_id = ?
           AND (SELECT COUNT(*) FROM nodes c WHERE c.parent_id = n.id) > 1
         ORDER BY n.created_at ASC`,
      )
      .all(conversationId) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Returns all nodes in a conversation with the given status,
   * ordered by created_at ascending.
   */
  getNodesByConversationAndStatus(conversationId: string, status: NodeStatus): Node[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes WHERE conversation_id = ? AND status = ? ORDER BY created_at ASC`,
      )
      .all(conversationId, status) as NodeRow[];
    return rows.map(rowToNode);
  }
}
