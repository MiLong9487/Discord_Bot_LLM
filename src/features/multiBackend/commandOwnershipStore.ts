import type { BotDatabase } from '../../shared/db/database.js';

export interface CommandOwnershipRecord {
    scopeKey: string;
    commandName: string;
    baseName: string;
    discordCommandId: string;
    ownerInstanceId: string;
    definitionHash: string;
    updatedAt: string;
}

export class CommandOwnershipStore {
    constructor(private readonly db: BotDatabase) {}

    public get(scopeKey: string, commandName: string): CommandOwnershipRecord | null {
        const row = this.db.sqlite
            .prepare(
                `SELECT * FROM command_ownership
                 WHERE scope_key = ? AND command_name = ?`,
            )
            .get(scopeKey, commandName) as Record<string, unknown> | undefined;
        return row ? mapRow(row) : null;
    }

    public listByScopeAndOwner(scopeKey: string, ownerInstanceId: string): CommandOwnershipRecord[] {
        const rows = this.db.sqlite
            .prepare(
                `SELECT * FROM command_ownership
                 WHERE scope_key = ? AND owner_instance_id = ?
                 ORDER BY command_name ASC`,
            )
            .all(scopeKey, ownerInstanceId) as Array<Record<string, unknown>>;
        return rows.map(mapRow);
    }

    public upsert(input: Omit<CommandOwnershipRecord, 'updatedAt'> & { updatedAt?: string }): void {
        const updatedAt = input.updatedAt ?? new Date().toISOString();
        this.db.sqlite
            .prepare(
                `INSERT INTO command_ownership
                 (scope_key, command_name, base_name, discord_command_id, owner_instance_id, definition_hash, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(scope_key, command_name) DO UPDATE SET
                   base_name = excluded.base_name,
                   discord_command_id = excluded.discord_command_id,
                   owner_instance_id = excluded.owner_instance_id,
                   definition_hash = excluded.definition_hash,
                   updated_at = excluded.updated_at`,
            )
            .run(
                input.scopeKey,
                input.commandName,
                input.baseName,
                input.discordCommandId,
                input.ownerInstanceId,
                input.definitionHash,
                updatedAt,
            );
    }

    public remove(scopeKey: string, commandName: string): boolean {
        const res = this.db.sqlite
            .prepare('DELETE FROM command_ownership WHERE scope_key = ? AND command_name = ?')
            .run(scopeKey, commandName);
        return Number(res.changes) > 0;
    }
}

function mapRow(row: Record<string, unknown>): CommandOwnershipRecord {
    return {
        scopeKey: String(row.scope_key),
        commandName: String(row.command_name),
        baseName: String(row.base_name),
        discordCommandId: String(row.discord_command_id),
        ownerInstanceId: String(row.owner_instance_id),
        definitionHash: String(row.definition_hash),
        updatedAt: String(row.updated_at),
    };
}
