import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATION_001_INITIAL, type Migration } from './migrations/001_initial.js';
import { MIGRATION_002_MULTI_BACKEND_OWNERSHIP } from './migrations/002_multi_backend_ownership.js';
import { MIGRATION_003_COMMAND_OWNERSHIP_APP_ID } from './migrations/003_command_ownership_app_id.js';
import { MIGRATION_004_MESSAGE_REPLY_SOURCES } from './migrations/004_message_reply_sources.js';
import { MIGRATION_005_SESSION_PERSONA_REVISION } from './migrations/005_session_persona_revision.js';
import { MIGRATION_006_FTS_CJK_BIGRAM } from './migrations/006_fts_cjk_bigram.js';

export const ALL_MIGRATIONS: readonly Migration[] = [
    MIGRATION_001_INITIAL,
    MIGRATION_002_MULTI_BACKEND_OWNERSHIP,
    MIGRATION_003_COMMAND_OWNERSHIP_APP_ID,
    MIGRATION_004_MESSAGE_REPLY_SOURCES,
    MIGRATION_005_SESSION_PERSONA_REVISION,
    MIGRATION_006_FTS_CJK_BIGRAM,
];

export class BotDatabase {
    public readonly sqlite: DatabaseSync;
    public readonly filePath: string;
    private closed = false;
    private txDepth = 0;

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
        const appliedSet = new Set(appliedRows.map(row => row.version));
        const newlyApplied: number[] = [];

        for (const migration of ALL_MIGRATIONS) {
            if (appliedSet.has(migration.version)) continue;
            this.transaction(() => {
                this.sqlite.exec(migration.sql);
                migration.run?.(this.sqlite);
                this.sqlite
                    .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
                    .run(migration.version, migration.name, new Date().toISOString());
            });
            newlyApplied.push(migration.version);
        }

        return newlyApplied;
    }

    public getAppliedMigrationVersions(): number[] {
        const rows = this.sqlite
            .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
            .all() as Array<{ version: number }>;
        return rows.map(row => Number(row.version));
    }

    public transaction<T>(fn: () => T): T {
        if (this.txDepth > 0) {
            const spName = `sp_${this.txDepth}`;
            this.txDepth++;
            this.sqlite.exec(`SAVEPOINT ${spName}`);
            try {
                const result = fn();
                this.sqlite.exec(`RELEASE SAVEPOINT ${spName}`);
                return result;
            } catch (err) {
                try {
                    this.sqlite.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
                    this.sqlite.exec(`RELEASE SAVEPOINT ${spName}`);
                } catch {
                    // Already rolled back
                }
                throw err;
            } finally {
                this.txDepth--;
            }
        }

        this.txDepth++;
        this.sqlite.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            this.sqlite.exec('COMMIT');
            return result;
        } catch (err) {
            try {
                this.sqlite.exec('ROLLBACK');
            } catch {
                // Already rolled back
            }
            throw err;
        } finally {
            this.txDepth--;
        }
    }

    public checkFts5(): boolean {
        try {
            const rows = this.sqlite
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memories_fts_trigram', 'memories_fts_unicode', 'memories_fts_cjk')",
                )
                .all() as Array<{ name: string }>;
            return rows.length === 3;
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
