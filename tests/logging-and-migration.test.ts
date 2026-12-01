import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CommandOwnershipStore, OutboundMessageStore } from '../src/features/multiBackend/api.js';
import { BotDatabase } from '../src/shared/db/database.js';
import { MIGRATION_001_INITIAL } from '../src/shared/db/migrations/001_initial.js';
import { MIGRATION_002_MULTI_BACKEND_OWNERSHIP } from '../src/shared/db/migrations/002_multi_backend_ownership.js';
import { logInteractionError } from '../src/shared/discord/interactionErrors.js';
import {
    ConfigurationError,
    createMemoryLogger,
    createWinstonLogger,
    logOperationError,
    redactSecrets,
    sanitizeForLog,
    UserActionError,
} from '../src/shared/logging/index.js';

describe('Logging Conventions, Typed Errors, Secret Redaction & SQLite v1->v2 Migration', () => {
    it('Maps Typed Errors strictly by class: UserActionError->INFO, ConfigurationError->WARN, unclassified->ERROR', () => {
        const log = createMemoryLogger();

        logOperationError(new UserActionError('無效輸入'), log);
        logOperationError(new ConfigurationError('缺少設定'), log);
        logOperationError(new TypeError('unexpected crash'), log);
        // Message text must NEVER downgrade an unclassified Error
        logOperationError(new Error('權限不足：需要管理員權限'), log);

        expect(log.entries.map(e => e.level)).toEqual(['info', 'warn', 'error', 'error']);
    });

    it('logInteractionError handles Discord error codes cleanly without exposing callback tokens', () => {
        const log = createMemoryLogger();
        const cases: Array<[string | number, 'info' | 'warn']> = [
            ['CommandInteractionOptionNotFound', 'info'],
            [10008, 'info'],
            [50001, 'warn'],
            [50013, 'warn'],
            [10062, 'warn'],
            [40060, 'warn'],
        ];

        for (const [code, expectedLevel] of cases) {
            log.entries.length = 0;
            const err = Object.assign(new Error('Discord callback failed'), {
                code,
                url: 'https://discord.com/api/v10/interactions/123456/secret-interaction-token/callback',
            });
            logInteractionError(err, log);
            expect(log.entries).toHaveLength(1);
            expect(log.entries[0]!.level).toBe(expectedLevel);
            expect(JSON.stringify(log.entries)).not.toContain('secret-interaction-token');
            expect(JSON.stringify(log.entries)).not.toContain('https://discord.com');
        }
    });

    it('Redacts Discord webhook/interaction URLs, embedded URL creds, query secrets, circular metadata & Error causes', () => {
        const urlWithCreds = 'https://admin:superpass@example.com/api?api_key=secret123456&ok=1';
        const webhookUrl = 'https://discord.com/api/v10/webhooks/123456789/very-secret-webhook-token';
        expect(redactSecrets(urlWithCreds)).toBe('https://[REDACTED]@example.com/api?api_key=[REDACTED]&ok=1');
        expect(redactSecrets(webhookUrl)).toBe('https://discord.com/api/v10/webhooks/123456789/[REDACTED]');

        const circular: Record<string, unknown> = {
            authorization: 'Bearer topsecretvalue12345',
            requestBody: { raw: 'sensitive' },
            nested: { safe: 'ok' },
        };
        circular.self = circular;
        const sanitized = sanitizeForLog(circular) as Record<string, unknown>;
        expect(sanitized.authorization).toBe('[REDACTED]');
        expect(sanitized.requestBody).toBe('[REDACTED]');
        expect(sanitized.self).toBe('[Circular]');

        const cause = new Error('upstream https://user:pw@db.local failed');
        const outer = new Error('wrapper error', { cause });
        const sanitizedErr = sanitizeForLog(outer) as Record<string, unknown>;
        expect(JSON.stringify(sanitizedErr)).not.toContain('user:pw');
    });

    it('Winston file transport initializes rotating logs/error.log and logs/combined.log cleanly', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-log-test-'));
        try {
            const log = createWinstonLogger({
                level: 'info',
                logDir: tmpDir,
                enableFile: true,
                enableConsole: false,
            });
            log.info('startup ok', { token: 'should-be-redacted' });
            log.error(new Error('failure with https://u:p@host.local'));
            await new Promise(resolve => setTimeout(resolve, 100));
            log.close();

            const combined = fs.readFileSync(path.join(tmpDir, 'combined.log'), 'utf8');
            const errors = fs.readFileSync(path.join(tmpDir, 'error.log'), 'utf8');
            expect(combined).toContain('startup ok');
            expect(combined).not.toContain('should-be-redacted');
            expect(errors).toContain('[REDACTED]@host.local');
            expect(errors).not.toContain('u:p@');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Upgrades an existing v1 SQLite database to v3 without data loss and activates ownership tables', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-mig-test-'));
        const dbPath = path.join(tmpDir, 'legacy-v1.sqlite');
        try {
            // 1. Seed a genuine v1-only SQLite database with existing session + memory data
            const legacy = new DatabaseSync(dbPath);
            legacy.exec(MIGRATION_001_INITIAL.sql);
            legacy
                .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)')
                .run('001_initial', '2026-11-29T00:00:00.000Z');
            legacy
                .prepare(
                    `INSERT INTO sessions
                     (scope_key, scope_type, guild_id, channel_id, generation, active_provider, last_active_at, created_at, updated_at)
                     VALUES ('guild:1:channel:2', 'channel', '1', '2', 3, 'antigravity', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
                )
                .run();
            legacy.close();

            // 2. Open with BotDatabase and run migrate()
            const db = new BotDatabase(dbPath);
            const applied = db.migrate();
            expect(applied).toEqual([2, 3, 4, 5, 6]);
            expect(db.getAppliedMigrationVersions()).toEqual([1, 2, 3, 4, 5, 6]);
            expect(db.checkFts5()).toBe(true);

            // 3. Existing v1 session row is completely intact
            const sessionRow = db.sqlite
                .prepare("SELECT generation, active_provider FROM sessions WHERE scope_key = 'guild:1:channel:2'")
                .get() as { generation: number; active_provider: string };
            expect(sessionRow).toEqual({ generation: 3, active_provider: 'antigravity' });

            // 4. New v2/v3 multi-backend ownership tables are live and operational
            const cmdStore = new CommandOwnershipStore(db);
            cmdStore.upsert({
                scopeKey: 'global',
                commandName: 'status',
                baseName: 'status',
                discordCommandId: 'cmd-1',
                ownerInstanceId: 'discord-bot-llm',
                applicationId: 'app-123',
                definitionHash: 'abc123',
            });
            expect(cmdStore.get('global', 'status')?.discordCommandId).toBe('cmd-1');
            expect(cmdStore.get('global', 'status')?.applicationId).toBe('app-123');

            const outStore = new OutboundMessageStore(db);
            outStore.recordSentMessage({
                discordMessageId: 'msg-999',
                scopeKey: 'guild:1:channel:2',
                channelId: '2',
                guildId: '1',
            });
            expect(outStore.isOwnedMessage('msg-999')).toBe(true);
            db.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Upgrades an existing v2 database to v3 preserving legacy command_ownership rows with empty application_id', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-mig-v2-'));
        const dbPath = path.join(tmpDir, 'legacy-v2.sqlite');
        try {
            const legacy = new DatabaseSync(dbPath);
            legacy.exec(MIGRATION_001_INITIAL.sql);
            legacy.exec(MIGRATION_002_MULTI_BACKEND_OWNERSHIP.sql);
            legacy
                .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?), (2, ?, ?)')
                .run('001_initial', '2026-11-29T00:00:00.000Z', '002_multi_backend_ownership', '2026-11-29T01:00:00.000Z');
            legacy
                .prepare(
                    `INSERT INTO command_ownership
                     (scope_key, command_name, base_name, discord_command_id, owner_instance_id, definition_hash, updated_at)
                     VALUES ('global', 'status', 'status', 'legacy-cmd-1', 'discord-bot-llm', 'hash1', '2026-11-29T01:00:00.000Z')`,
                )
                .run();
            legacy.close();

            const db = new BotDatabase(dbPath);
            expect(db.migrate()).toEqual([3, 4, 5, 6]);
            const cmdStore = new CommandOwnershipStore(db);
            const row = cmdStore.get('global', 'status');
            expect(row?.discordCommandId).toBe('legacy-cmd-1');
            expect(row?.applicationId).toBe('');
            // Legacy empty application_id remains compatible with runtime ownership check until next sync backfills it
            expect(
                cmdStore.isOwnedCommand({
                    commandId: 'legacy-cmd-1',
                    commandName: 'status',
                    scopeKey: 'global',
                    ownerInstanceId: 'discord-bot-llm',
                    applicationId: 'app-999',
                }),
            ).toBe(true);
            db.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
