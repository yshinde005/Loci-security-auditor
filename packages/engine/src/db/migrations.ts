import type Database from 'better-sqlite3';
import {
  CREATE_CONVERSATIONS_TABLE,
  CREATE_NODES_TABLE,
  CREATE_IDX_NODES_CONVERSATION_ID,
  CREATE_IDX_NODES_PARENT_ID,
} from './schema.js';

export interface Migration {
  version: number;
  up: (db: Database.Database) => void;
}

/**
 * All schema migrations in ascending version order.
 * To add a migration: append a new entry. Never modify existing entries.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(CREATE_CONVERSATIONS_TABLE);
      db.exec(CREATE_NODES_TABLE);
      db.exec(CREATE_IDX_NODES_CONVERSATION_ID);
      db.exec(CREATE_IDX_NODES_PARENT_ID);
    },
  },
  {
    version: 2,
    up(db) {
      // Audit-specific fields. ALTER TABLE ADD COLUMN with NOT NULL requires a
      // DEFAULT so existing rows receive a valid value without a table rebuild.
      db.exec(
        `ALTER TABLE nodes ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
         CHECK(status IN ('active', 'abandoned', 'synthesized'))`,
      );
      db.exec(`ALTER TABLE nodes ADD COLUMN abandon_reason TEXT`);
      db.exec(`ALTER TABLE nodes ADD COLUMN branch_hypothesis TEXT`);
      db.exec(
        `ALTER TABLE nodes ADD COLUMN phase TEXT CHECK(phase IN ('recon', 'deep', 'chain'))`,
      );
      db.exec(`ALTER TABLE nodes ADD COLUMN subsystem TEXT`);
      db.exec(`ALTER TABLE nodes ADD COLUMN token_spend INTEGER NOT NULL DEFAULT 0`);
    },
  },
  {
    version: 3,
    up(db) {
      // Tool-use fields. Nullable: only set on nodes that carry tool calls
      // (assistant role) or tool results (user role from appendToolResults).
      db.exec(`ALTER TABLE nodes ADD COLUMN tool_calls_json TEXT`);
      db.exec(`ALTER TABLE nodes ADD COLUMN tool_results_json TEXT`);
    },
  },
];

/**
 * Bootstraps the schema_version table and runs any pending migrations.
 *
 * The schema_version table is managed entirely by this runner — no migration
 * touches it. The entire bootstrap + migration sequence runs in a single
 * transaction: if the process is interrupted, the database is left in its
 * prior state with no partial schema applied.
 *
 * Calling this on an already-current database is safe and has no effect.
 */
export function runMigrations(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
    db.exec(
      `INSERT INTO schema_version (version) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM schema_version)`,
    );

    const row = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    const currentVersion = row.version;

    for (const migration of MIGRATIONS) {
      if (migration.version <= currentVersion) continue;
      migration.up(db);
      db.prepare('UPDATE schema_version SET version = ?').run(migration.version);
    }
  })();
}
