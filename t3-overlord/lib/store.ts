import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Delivery {
  id: string;
  conversation: string;
  sender: string;
  text: string;
}

export interface Operation {
  id: string;
  project: string;
  thread: string | null;
  run: string | null;
  status: string;
  result: string | null;
  conversation: string;
  sender: string;
}

export interface Notice {
  id: string;
  conversation: string;
  sender: string;
  text: string;
  attemptedAt: number | null;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(dir: string) {
    if (!isAbsolute(dir)) throw new Error('T3_OVERLORD_STATE_DIR must be absolute');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(dir);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o077) {
      throw new Error('Use a private state directory owned by the service user (mode 0700)');
    }
    const path = join(dir, 'overlord.sqlite');
    const fd = openSync(path, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.uid !== directory.uid || file.mode & 0o077 || file.nlink !== 1) {
        throw new Error('Use a private Overlord database owned by the service user (mode 0600)');
      }
    } finally {
      closeSync(fd);
    }

    this.db = new DatabaseSync(path);
    try {
      // Hold the database lock for the lifetime of this local coordinator.
      this.db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK (id = 1), relay TEXT, environment TEXT);
        CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, sender TEXT NOT NULL, text TEXT);
        CREATE TABLE IF NOT EXISTS memory (project TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY (project, key));
        CREATE TABLE IF NOT EXISTS operations (
          id TEXT PRIMARY KEY, project TEXT NOT NULL, thread TEXT, run TEXT, conversation TEXT NOT NULL, sender TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_doubt', result TEXT, resultRun TEXT, settled INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS operations_thread ON operations (thread);
        CREATE INDEX IF NOT EXISTS operations_pending ON operations (settled);
        CREATE TABLE IF NOT EXISTS outbox (
          id TEXT PRIMARY KEY, conversation TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
          attemptedAt INTEGER, retryAt INTEGER DEFAULT 0
        );
        COMMIT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  bind(relay: string, environment: string): void {
    this.db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?, ?)').run(relay, environment);
    const binding = this.db.prepare('SELECT relay, environment FROM identity WHERE id = 1').get();
    if (binding?.relay !== relay || binding?.environment !== environment) {
      throw new Error('This database belongs to a different Relay agent or T3 environment');
    }
  }

  accept(delivery: Delivery): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO inbox VALUES (?, ?, ?, ?)')
      .run(delivery.id, delivery.conversation, delivery.sender, delivery.text).changes === 1;
  }

  next(): Delivery | undefined {
    return this.db.prepare('SELECT id, conversation, sender, text FROM inbox WHERE text IS NOT NULL ORDER BY rowid LIMIT 1')
      .get() as unknown as Delivery | undefined;
  }

  finish(delivery: Delivery, text: string, note?: { project: string; key: string; value: string }): void {
    this.transaction(() => {
      if (note) {
        this.db.prepare('INSERT OR REPLACE INTO memory VALUES (?, ?, ?)').run(note.project, note.key, note.value);
      }
      this.enqueue(`reply:${delivery.id}`, delivery, text);
      this.db.prepare('UPDATE inbox SET text = NULL WHERE id = ?').run(delivery.id);
    });
  }

  recall(project: string | null, after?: { project: string; key: string }) {
    return this.db.prepare(`
      SELECT project, key, value FROM memory
      WHERE (project = ? OR ? IS NULL) AND (project, key) > (?, ?)
      ORDER BY project, key LIMIT 6
    `).all(project, project, after?.project ?? '', after?.key ?? '') as { project: string; key: string; value: string }[];
  }

  reserve(id: string, project: string, thread: string | null, origin: Delivery): void {
    this.db.prepare('INSERT INTO operations (id, project, thread, conversation, sender) VALUES (?, ?, ?, ?, ?)')
      .run(id, project, thread, origin.conversation, origin.sender);
  }

  record(id: string, thread: string, run: string, status: string): void {
    this.db.prepare('UPDATE operations SET thread = ?, run = ?, status = ? WHERE id = ?').run(thread, run, status, id);
  }

  operation(id: string): Operation | undefined {
    return this.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as unknown as Operation | undefined;
  }

  projectForThread(thread: string): string | undefined {
    return this.db.prepare('SELECT project FROM operations WHERE thread = ? AND run IS NOT NULL LIMIT 1')
      .get(thread)?.project as string | undefined;
  }

  status(project: string | null, before: number | null) {
    return this.db.prepare(`
      SELECT rowid AS cursor, id, project, thread, run, resultRun, status FROM operations
      WHERE (project = ? OR ? IS NULL) AND (rowid < ? OR ? IS NULL)
      ORDER BY rowid DESC LIMIT 11
    `).all(project, project, before, before);
  }

  recentResults(project: string): { thread: string; status: string; result: string }[] {
    return this.db.prepare(`
      SELECT thread, status, result FROM operations
      WHERE project = ? AND settled = 1 AND result IS NOT NULL ORDER BY rowid DESC LIMIT 3
    `).all(project) as { thread: string; status: string; result: string }[];
  }

  pending(): Operation[] {
    return this.db.prepare('SELECT * FROM operations WHERE settled = 0 AND run IS NOT NULL').all() as unknown as Operation[];
  }

  observed(id: string, status: string): void {
    this.db.prepare('UPDATE operations SET status = ? WHERE id = ? AND settled = 0').run(status, id);
  }

  settle(operation: Operation, resultRun: string, status: string, result: string | null): void {
    this.transaction(() => {
      const updated = this.db.prepare('UPDATE operations SET settled = 1, resultRun = ?, status = ?, result = ? WHERE id = ? AND settled = 0')
        .run(resultRun, status, result, operation.id);
      if (updated.changes) {
        this.enqueue(
          `run:${operation.id}`, operation,
          `T3 Overlord · ${JSON.stringify({ thread: operation.thread, run: operation.run, resultRun, status, result })}`
        );
      }
    });
  }

  nextNotice(): Notice | undefined {
    return this.db.prepare('SELECT id, conversation, sender, text, attemptedAt FROM outbox WHERE retryAt <= ? ORDER BY rowid LIMIT 1')
      .get(Date.now()) as unknown as Notice | undefined;
  }

  nextRetry(): number | undefined {
    return this.db.prepare('SELECT MIN(retryAt) AS time FROM outbox').get()?.time as number | undefined;
  }

  attempting(id: string, now: number): void {
    this.db.prepare('UPDATE outbox SET attemptedAt = COALESCE(attemptedAt, ?) WHERE id = ?').run(now, id);
  }

  defer(id: string, retryAt: number | null): void {
    this.db.prepare('UPDATE outbox SET retryAt = ? WHERE id = ?').run(retryAt, id);
  }

  sent(id: string): void {
    this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
  }

  private enqueue(id: string, origin: Pick<Delivery, 'sender' | 'conversation'>, text: string): void {
    this.db.prepare('INSERT INTO outbox (id, conversation, sender, text) VALUES (?, ?, ?, ?)').run(id, origin.conversation, origin.sender, text);
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
