/**
 * DDL for the conversations table.
 *
 * root_id is intentionally not declared as a FOREIGN KEY to nodes.id.
 * The application invariant is that createConversation inserts both the
 * conversation row and the root node row in a single transaction, so the
 * referential constraint is always satisfied. Enforcing it via a deferred
 * FK would add schema complexity for no practical benefit at this scale.
 */
export const CREATE_CONVERSATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS conversations (
    id             TEXT    PRIMARY KEY,
    root_id        TEXT    NOT NULL,
    anchor_node_id TEXT,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    title          TEXT
  )
` as const;

export const CREATE_NODES_TABLE = `
  CREATE TABLE IF NOT EXISTS nodes (
    id              TEXT    PRIMARY KEY,
    conversation_id TEXT    NOT NULL REFERENCES conversations(id),
    parent_id       TEXT    REFERENCES nodes(id),
    role            TEXT    NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'synthesis')),
    content         TEXT    NOT NULL,
    created_at      INTEGER NOT NULL,
    references_json TEXT,
    metadata_json   TEXT    NOT NULL
  )
` as const;

export const CREATE_IDX_NODES_CONVERSATION_ID = `
  CREATE INDEX IF NOT EXISTS idx_nodes_conversation_id ON nodes(conversation_id)
` as const;

export const CREATE_IDX_NODES_PARENT_ID = `
  CREATE INDEX IF NOT EXISTS idx_nodes_parent_id ON nodes(parent_id)
` as const;
