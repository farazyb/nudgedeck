import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { chmodSync } from 'node:fs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cards(
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, tool TEXT NOT NULL, key TEXT,
  version INTEGER NOT NULL, spec TEXT NOT NULL, status TEXT NOT NULL, draft TEXT NOT NULL,
  answer TEXT, delivered_at INTEGER, received_note TEXT, closed_note TEXT, layout TEXT,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS cards_key ON cards(source, key);
CREATE TABLE IF NOT EXISTS messages(
  chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, card_id INTEGER, version INTEGER,
  role TEXT NOT NULL, data TEXT NOT NULL, origin TEXT, PRIMARY KEY(chat_id, message_id));
CREATE TABLE IF NOT EXISTS replies(
  id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, text TEXT NOT NULL,
  files TEXT NOT NULL, pending INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, lane TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, error TEXT,
  ahead INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS albums(
  group_id TEXT NOT NULL, message_id INTEGER NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL,
  choice INTEGER NOT NULL,
  PRIMARY KEY(group_id, message_id));
CREATE TABLE IF NOT EXISTS pairing_updates(
  id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, payload TEXT NOT NULL);
`;

export class Store {
  readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    // FULL: an answer or a queued send must survive power loss once it was reported.
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Nested calls join the outer transaction. The work must not await: the connection is shared. */
  tx<T>(work: () => T): T {
    if (this.depth > 0) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth = 0;
    }
  }

  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }

  run(sql: string, ...args: SQLInputValue[]): { id: number; changes: number } {
    const result = this.db.prepare(sql).run(...args);
    return { id: Number(result.lastInsertRowid), changes: Number(result.changes) };
  }

  meta(key: string): string | undefined {
    return this.get<{ value: string }>('SELECT value FROM meta WHERE key=?', key)?.value;
  }

  setMeta(key: string, value: string | undefined): void {
    if (value === undefined) this.run('DELETE FROM meta WHERE key=?', key);
    else this.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
  }
}
