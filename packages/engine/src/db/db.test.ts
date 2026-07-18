/**
 * Tests for the db layer: schema, migrations, Repository, and persistence.
 *
 * Each test opens a fresh ':memory:' database via openDatabase so there is
 * no state leakage between tests. With better-sqlite3, openDatabase is
 * synchronous — no async beforeEach required.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, unlinkSync } from 'node:fs';
import Database from 'better-sqlite3';
import { openDatabase } from './database.js';
import { runMigrations, MIGRATIONS } from './migrations.js';
import { Repository } from './repository.js';
import type { Conversation, Node } from '../types.js';

// ---------------------------------------------------------------------------
// Fixture factories
// ---------------------------------------------------------------------------

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-1',
    rootId: 'node-1',
    anchorNodeId: null,
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    title: undefined,
    ...overrides,
  };
}

function makeNode(overrides: Partial<Node> = {}): Node {
  return {
    id: 'node-1',
    parentId: null,
    role: 'user',
    content: 'Hello',
    createdAt: 1_000_000,
    metadata: {},
    status: 'active',
    tokenSpend: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Schema and migrations
// ---------------------------------------------------------------------------

describe('openDatabase', () => {
  it('creates schema and sets schema_version to 3 on a fresh database', () => {
    const db = openDatabase(':memory:');
    const row = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    expect(row.version).toBe(3);
    db.close();
  });

  it('runMigrations is idempotent — calling it again on a current database has no effect', () => {
    const db = openDatabase(':memory:');

    const readVersion = (): number => {
      return (db.prepare('SELECT version FROM schema_version').get() as { version: number }).version;
    };

    expect(readVersion()).toBe(3);
    runMigrations(db);
    expect(readVersion()).toBe(3);
    db.close();
  });

  it('enforces foreign key constraints on nodes.conversation_id', () => {
    const db = openDatabase(':memory:');
    expect(() => {
      db.prepare(
        `INSERT INTO nodes
           (id, conversation_id, parent_id, role, content, created_at, references_json, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('node-x', 'nonexistent-conv', null, 'user', 'Hello', 1000, null, '{}');
    }).toThrow();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

describe('Repository — conversations', () => {
  let db: ReturnType<typeof openDatabase>;
  let repo: Repository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = new Repository(db);
  });

  afterEach(() => {
    db.close();
  });

  it('round-trips a conversation with all fields set', () => {
    const conv = makeConversation({ title: 'My conversation', anchorNodeId: 'node-2' });
    repo.insertConversation(conv);
    expect(repo.getConversation('conv-1')).toEqual(conv);
  });

  it('round-trips a conversation with no title and no anchor', () => {
    const conv = makeConversation();
    repo.insertConversation(conv);
    const result = repo.getConversation('conv-1');
    expect(result).toEqual(conv);
    expect(result?.title).toBeUndefined();
    expect(result?.anchorNodeId).toBeNull();
  });

  it('returns null for a nonexistent conversation id', () => {
    expect(repo.getConversation('does-not-exist')).toBeNull();
  });

  it('updates mutable fields: title, anchorNodeId, updatedAt', () => {
    repo.insertConversation(makeConversation());
    const updated: Conversation = {
      ...makeConversation(),
      title: 'Updated title',
      anchorNodeId: 'node-anchor',
      updatedAt: 2_000_000,
    };
    repo.updateConversation(updated);
    const result = repo.getConversation('conv-1');
    expect(result?.title).toBe('Updated title');
    expect(result?.anchorNodeId).toBe('node-anchor');
    expect(result?.updatedAt).toBe(2_000_000);
    // Immutable fields are unchanged
    expect(result?.id).toBe('conv-1');
    expect(result?.rootId).toBe('node-1');
    expect(result?.createdAt).toBe(1_000_000);
  });

  it('getAllConversations returns rows ordered by createdAt ascending', () => {
    repo.insertConversation(makeConversation({ id: 'conv-b', rootId: 'n-b', createdAt: 3000 }));
    repo.insertConversation(makeConversation({ id: 'conv-a', rootId: 'n-a', createdAt: 1000 }));
    repo.insertConversation(makeConversation({ id: 'conv-c', rootId: 'n-c', createdAt: 2000 }));
    const all = repo.getAllConversations();
    expect(all.map((c) => c.id)).toEqual(['conv-a', 'conv-c', 'conv-b']);
  });

  it('getAllConversations returns an empty array when there are no conversations', () => {
    expect(repo.getAllConversations()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

describe('Repository — nodes', () => {
  let db: ReturnType<typeof openDatabase>;
  let repo: Repository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = new Repository(db);
    repo.insertConversation(makeConversation());
  });

  afterEach(() => {
    db.close();
  });

  it('round-trips a node with all metadata fields populated', () => {
    const node = makeNode({
      metadata: {
        model: 'claude-opus-4-5',
        inputTokens: 512,
        outputTokens: 1024,
        branchedFrom: { start: 10, end: 25 },
        clientRequestId: 'req-abc',
      },
    });
    repo.insertNode(node, 'conv-1');
    expect(repo.getNode('node-1')).toEqual(node);
  });

  it('round-trips a node with empty metadata', () => {
    const node = makeNode({ metadata: {} });
    repo.insertNode(node, 'conv-1');
    expect(repo.getNode('node-1')?.metadata).toEqual({});
  });

  it('round-trips a node with only some metadata fields set', () => {
    const node = makeNode({ metadata: { model: 'claude-opus-4-5', inputTokens: 200 } });
    repo.insertNode(node, 'conv-1');
    const result = repo.getNode('node-1');
    expect(result?.metadata.model).toBe('claude-opus-4-5');
    expect(result?.metadata.inputTokens).toBe(200);
    expect(result?.metadata.outputTokens).toBeUndefined();
    expect(result?.metadata.branchedFrom).toBeUndefined();
    expect(result?.metadata.clientRequestId).toBeUndefined();
  });

  it('round-trips a synthesis node with references', () => {
    const node = makeNode({
      role: 'synthesis',
      references: ['node-ref-1', 'node-ref-2'],
      metadata: { model: 'claude-opus-4-5' },
    });
    repo.insertNode(node, 'conv-1');
    expect(repo.getNode('node-1')?.references).toEqual(['node-ref-1', 'node-ref-2']);
  });

  it('returns references as undefined (not null, not []) for a non-synthesis node', () => {
    repo.insertNode(makeNode(), 'conv-1');
    const result = repo.getNode('node-1');
    expect(result?.references).toBeUndefined();
    expect(result?.references).not.toBeNull();
  });

  it('getNode returns null for a nonexistent id', () => {
    expect(repo.getNode('ghost')).toBeNull();
  });

  it('updateNode updates content, metadata, and references; immutable fields are unchanged', () => {
    const original = makeNode({ content: 'initial', metadata: {} });
    repo.insertNode(original, 'conv-1');
    const updated: Node = {
      ...original,
      content: 'final content after streaming',
      metadata: { model: 'claude-opus-4-5', inputTokens: 100, outputTokens: 200 },
    };
    repo.updateNode(updated);
    const result = repo.getNode('node-1');
    expect(result?.content).toBe('final content after streaming');
    expect(result?.metadata.outputTokens).toBe(200);
    // Immutable fields unchanged
    expect(result?.id).toBe('node-1');
    expect(result?.parentId).toBeNull();
    expect(result?.role).toBe('user');
    expect(result?.createdAt).toBe(1_000_000);
  });
});

// ---------------------------------------------------------------------------
// Tree queries
// ---------------------------------------------------------------------------

describe('Repository — tree queries', () => {
  let db: ReturnType<typeof openDatabase>;
  let repo: Repository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = new Repository(db);
    repo.insertConversation(makeConversation());
    repo.insertNode(makeNode({ id: 'root', parentId: null }), 'conv-1');
  });

  afterEach(() => {
    db.close();
  });

  it('getChildren returns all immediate children ordered by createdAt', () => {
    repo.insertNode(makeNode({ id: 'child-a', parentId: 'root', createdAt: 1001 }), 'conv-1');
    repo.insertNode(makeNode({ id: 'child-b', parentId: 'root', createdAt: 1002 }), 'conv-1');
    repo.insertNode(makeNode({ id: 'child-c', parentId: 'root', createdAt: 1003 }), 'conv-1');
    const children = repo.getChildren('root');
    expect(children).toHaveLength(3);
    expect(children.map((n) => n.id)).toEqual(['child-a', 'child-b', 'child-c']);
  });

  it('getChildren returns an empty array when the node has no children', () => {
    expect(repo.getChildren('root')).toEqual([]);
  });

  it('getNodesByConversation returns all nodes belonging to the conversation', () => {
    repo.insertNode(makeNode({ id: 'child-1', parentId: 'root', createdAt: 2000 }), 'conv-1');
    repo.insertNode(makeNode({ id: 'child-2', parentId: 'child-1', createdAt: 3000 }), 'conv-1');
    const nodes = repo.getNodesByConversation('conv-1');
    expect(nodes).toHaveLength(3);
    expect(nodes.map((n) => n.id)).toContain('root');
    expect(nodes.map((n) => n.id)).toContain('child-1');
    expect(nodes.map((n) => n.id)).toContain('child-2');
  });

  it('getNodesByConversation does not return nodes from other conversations', () => {
    repo.insertConversation(makeConversation({ id: 'conv-2', rootId: 'other-root' }));
    repo.insertNode(makeNode({ id: 'other-root', parentId: null }), 'conv-2');
    const conv1Nodes = repo.getNodesByConversation('conv-1');
    expect(conv1Nodes.every((n) => n.id !== 'other-root')).toBe(true);
  });

  it('getRootNode returns the root node of a conversation', () => {
    const root = repo.getRootNode('conv-1');
    expect(root?.id).toBe('root');
    expect(root?.parentId).toBeNull();
  });

  it('getRootNode returns null when a conversation has no nodes', () => {
    repo.insertConversation(makeConversation({ id: 'empty-conv', rootId: 'unused' }));
    expect(repo.getRootNode('empty-conv')).toBeNull();
  });

  it('inserting a node with a nonexistent parent_id throws (FK enforcement)', () => {
    expect(() => {
      repo.insertNode(makeNode({ id: 'orphan', parentId: 'ghost-parent' }), 'conv-1');
    }).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('Repository — edge cases', () => {
  let db: ReturnType<typeof openDatabase>;
  let repo: Repository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = new Repository(db);
    repo.insertConversation(makeConversation());
  });

  afterEach(() => {
    db.close();
  });

  it('SpanRef in branchedFrom round-trips correctly as a nested object in metadata', () => {
    const node = makeNode({ metadata: { branchedFrom: { start: 42, end: 87 } } });
    repo.insertNode(node, 'conv-1');
    expect(repo.getNode('node-1')?.metadata.branchedFrom).toEqual({ start: 42, end: 87 });
  });

  it('a node with very long content (10k chars) round-trips correctly', () => {
    const longContent = 'x'.repeat(10_000);
    repo.insertNode(makeNode({ content: longContent }), 'conv-1');
    expect(repo.getNode('node-1')?.content.length).toBe(10_000);
  });

  it('a synthesis node with a single reference round-trips correctly', () => {
    const node = makeNode({ role: 'synthesis', references: ['node-ref'] });
    repo.insertNode(node, 'conv-1');
    expect(repo.getNode('node-1')?.references).toEqual(['node-ref']);
  });

  it('all four node roles are stored and retrieved correctly', () => {
    const roles = ['user', 'assistant', 'system', 'synthesis'] as const;
    for (const role of roles) {
      repo.insertNode(makeNode({ id: `node-${role}`, role }), 'conv-1');
      expect(repo.getNode(`node-${role}`)?.role).toBe(role);
    }
  });

  it('unicode content round-trips without corruption', () => {
    const content = '思考ツール 🌳 Loci — branching thoughts\n\t"quoted"';
    repo.insertNode(makeNode({ content }), 'conv-1');
    expect(repo.getNode('node-1')?.content).toBe(content);
  });
});

// ---------------------------------------------------------------------------
// getConversationIdForNode
// ---------------------------------------------------------------------------

describe('Repository — getConversationIdForNode', () => {
  let db: ReturnType<typeof openDatabase>;
  let repo: Repository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = new Repository(db);
    repo.insertConversation(makeConversation());
    repo.insertNode(makeNode({ id: 'node-1', parentId: null }), 'conv-1');
  });

  afterEach(() => {
    db.close();
  });

  it('returns the conversation_id for an existing node', () => {
    expect(repo.getConversationIdForNode('node-1')).toBe('conv-1');
  });

  it('returns null for a node id that does not exist', () => {
    expect(repo.getConversationIdForNode('ghost-node')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Persistence: data survives across database open/close
// ---------------------------------------------------------------------------

describe('openDatabase persistence', () => {
  it('data written by one db instance is readable by a second instance on the same file', () => {
    const tmpPath = join(tmpdir(), `loci-test-${Date.now()}.db`);

    try {
      const db1 = openDatabase(tmpPath);
      const repo1 = new Repository(db1);
      repo1.insertConversation(makeConversation({ title: 'saved conversation' }));
      repo1.insertNode(makeNode({ content: 'root message' }), 'conv-1');
      repo1.insertNode(
        makeNode({
          id: 'node-2',
          parentId: 'node-1',
          role: 'assistant',
          content: 'reply',
          createdAt: 2_000_000,
        }),
        'conv-1',
      );
      db1.close();

      const db2 = openDatabase(tmpPath);
      const repo2 = new Repository(db2);

      const conv = repo2.getConversation('conv-1');
      expect(conv?.title).toBe('saved conversation');

      const nodes = repo2.getNodesByConversation('conv-1');
      expect(nodes).toHaveLength(2);
      expect(nodes.find((n) => n.id === 'node-1')?.content).toBe('root message');
      expect(nodes.find((n) => n.id === 'node-2')?.role).toBe('assistant');

      const children = repo2.getChildren('node-1');
      expect(children).toHaveLength(1);
      expect(children[0]?.id).toBe('node-2');

      db2.close();
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
  });

  it('openDatabase on a nonexistent path creates a new empty database', () => {
    const tmpPath = join(tmpdir(), `loci-new-${Date.now()}.db`);
    expect(existsSync(tmpPath)).toBe(false);

    const db = openDatabase(tmpPath);
    const row = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    expect(row.version).toBe(3);
    db.close();

    if (existsSync(tmpPath)) unlinkSync(tmpPath);
  });
});

// ---------------------------------------------------------------------------
// Migration v2 — audit columns
// ---------------------------------------------------------------------------

describe('Migration v2 — audit columns', () => {
  it('adds all six audit columns with correct defaults on pre-existing rows', () => {
    // Build a v1-only database by hand (raw better-sqlite3, not openDatabase,
    // because openDatabase applies all migrations including v2).
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');

    // Bootstrap schema_version table and apply migration 1 only.
    db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
    db.exec(`INSERT INTO schema_version (version) VALUES (1)`);
    MIGRATIONS[0]!.up(db);

    // Insert a row using the v1 schema (no audit columns).
    db.prepare(
      `INSERT INTO conversations (id, root_id, anchor_node_id, created_at, updated_at)
       VALUES ('c1', 'n1', null, 1000, 1000)`,
    ).run();
    db.prepare(
      `INSERT INTO nodes
         (id, conversation_id, parent_id, role, content, created_at, references_json, metadata_json)
       VALUES ('n1', 'c1', null, 'user', 'hello', 1000, null, '{}')`,
    ).run();

    // Apply migration 2.
    MIGRATIONS[1]!.up(db);

    const row = db.prepare('SELECT * FROM nodes WHERE id = ?').get('n1') as Record<
      string,
      unknown
    >;
    expect(row['status']).toBe('active');
    expect(row['abandon_reason']).toBeNull();
    expect(row['branch_hypothesis']).toBeNull();
    expect(row['phase']).toBeNull();
    expect(row['subsystem']).toBeNull();
    expect(row['token_spend']).toBe(0);
    // Verify original data is intact
    expect(row['content']).toBe('hello');
    expect(row['role']).toBe('user');

    db.close();
  });

  it('new audit columns are writable and survive a read-back round-trip', () => {
    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    const conv = makeConversation();
    repo.insertConversation(conv);
    repo.insertNode(makeNode(), 'conv-1');

    // Set all new fields to non-default values via direct SQL to simulate
    // future engine mutations that will write these fields.
    db.prepare(
      `UPDATE nodes
       SET status = 'abandoned', abandon_reason = 'dead end',
           branch_hypothesis = 'auth bypass via X', phase = 'deep',
           subsystem = 'auth', token_spend = 42
       WHERE id = 'node-1'`,
    ).run();

    const node = repo.getNode('node-1');
    expect(node?.status).toBe('abandoned');
    expect(node?.abandonReason).toBe('dead end');
    expect(node?.branchHypothesis).toBe('auth bypass via X');
    expect(node?.phase).toBe('deep');
    expect(node?.subsystem).toBe('auth');
    expect(node?.tokenSpend).toBe(42);

    db.close();
  });

  it('node with all-null optional audit fields reads back with those fields absent', () => {
    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    repo.insertConversation(makeConversation());
    repo.insertNode(makeNode(), 'conv-1');

    const node = repo.getNode('node-1');
    // Required fields have correct defaults
    expect(node?.status).toBe('active');
    expect(node?.tokenSpend).toBe(0);
    // Nullable optional fields are absent (not undefined-keyed)
    expect(node?.abandonReason).toBeUndefined();
    expect(node?.branchHypothesis).toBeUndefined();
    expect(node?.phase).toBeUndefined();
    expect(node?.subsystem).toBeUndefined();
    expect('abandonReason' in node!).toBe(false);
    expect('phase' in node!).toBe(false);

    db.close();
  });
});
