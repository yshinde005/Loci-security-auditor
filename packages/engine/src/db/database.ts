// better-sqlite3 ^12.0.0 is required: v9 does not compile against Node 24+ due
// to a V8 C++ API break. Do not downgrade without verifying the target Node version.
import Database from 'better-sqlite3';
import { runMigrations } from './migrations.js';

/**
 * Opens a SQLite database backed by better-sqlite3.
 *
 * Synchronous: better-sqlite3 uses a native Node.js addon with no WASM
 * initialisation step, so the database is ready immediately on return.
 *
 * Pass ':memory:' for an ephemeral in-memory database (used in tests).
 * For a file-backed database, if the file exists it is opened; if it does
 * not exist, a new empty database is created automatically. Writes go
 * directly to disk — no explicit save step is required.
 */
export function openDatabase(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}
