import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ALL_MIGRATIONS } from './migrations/001_initial.js';

export class BotDatabase {
  public readonly sqlite: DatabaseSync;
  public readonly filePath: string;
  private closed = false;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (filePath !== ':memory:') {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(filePath);
    this.configurePragmas();
  }

  private configurePragmas(): void {
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
    this.sqlite.exec('PRAGMA busy_timeout = 5000;');
    this.sqlite.exec('PRAGMA temp_store = MEMORY;');
    if (this.filePath !== ':memory:') {
      this.sqlite.exec('PRAGMA journal_mode = WAL;');
      this.sqlite.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  public migrate(): number[] {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.sqlite
      .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
      .all() as Array<{ version: number }>;
    const appliedSet = new Set(appliedRows.map((r) => r.version));
    const newlyApplied: number[] = [];

    for (const migration of ALL_MIGRATIONS) {
      if (appliedSet.has(migration.version)) continue;
      this.transaction(() => {
        this.sqlite.exec(migration.sql);
        this.sqlite
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      });
      newlyApplied.push(migration.version);
    }

    return newlyApplied;
  }

  public transaction<T>(fn: () => T): T {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if already rolled back
      }
      throw err;
    }
  }

  public checkFts5(): boolean {
    try {
      const row = this.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts_trigram'")
        .get() as { name?: string } | undefined;
      return Boolean(row?.name);
    } catch {
      return false;
    }
  }

  public recordAudit(entry: {
    actorUserId: string;
    action: string;
    scopeKey?: string;
    targetId?: string;
    details?: Record<string, unknown>;
  }): void {
    this.sqlite
      .prepare(
        `INSERT INTO audit_logs (actor_user_id, action, scope_key, target_id, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.actorUserId,
        entry.action,
        entry.scopeKey ?? null,
        entry.targetId ?? null,
        JSON.stringify(entry.details ?? {}),
        new Date().toISOString(),
      );
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sqlite.close();
  }
}
