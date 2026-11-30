import crypto from 'node:crypto';
import {
    Routes,
    type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { CommandConflictPolicy } from '../../shared/config/schema.js';
import { ConfigurationError, type AppLogger } from '../../shared/logging/index.js';
import type { CommandOwnershipStore } from './commandOwnershipStore.js';

export interface RemoteApplicationCommand {
    id: string;
    name: string;
    description?: string;
}

export interface CommandSyncRestClient {
    get(route: `/${string}`): Promise<unknown>;
    post(route: `/${string}`, options: { body: unknown }): Promise<unknown>;
    patch(route: `/${string}`, options: { body: unknown }): Promise<unknown>;
    delete(route: `/${string}`): Promise<unknown>;
}

export interface DesiredCommandEntry {
    baseName: string;
    name: string;
    body: RESTPostAPIChatInputApplicationCommandsJSONBody;
}

export interface CommandOwnershipConflict {
    scopeKey: string;
    commandName: string;
    remoteCommandId: string;
    remoteDescription?: string;
    reason: 'unowned_remote_command_conflict';
    suggestion: string;
}

export interface CommandSyncReport {
    scopeKey: string;
    created: string[];
    updated: string[];
    unchanged: string[];
    deleted: string[];
    conflicts: CommandOwnershipConflict[];
}

export type CommandSyncTarget =
    | { type: 'global' }
    | { type: 'guild'; guildId: string };

export interface SyncOwnedCommandsOptions {
    rest: CommandSyncRestClient;
    clientId: string;
    target: CommandSyncTarget;
    ownerInstanceId: string;
    commands: DesiredCommandEntry[];
    ownershipStore: CommandOwnershipStore;
    conflictPolicy: CommandConflictPolicy;
    delayMs?: number;
    logger: AppLogger;
    signal?: AbortSignal;
}

function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys
        .filter(k => obj[k] !== undefined)
        .map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
    return `{${parts.join(',')}}`;
}

export function computeCommandDefinitionHash(body: RESTPostAPIChatInputApplicationCommandsJSONBody): string {
    return crypto.createHash('sha256').update(stableStringify(body)).digest('hex');
}

function targetScopeKey(target: CommandSyncTarget): string {
    return target.type === 'global' ? 'global' : `guild:${target.guildId}`;
}

function collectionRoute(clientId: string, target: CommandSyncTarget): `/${string}` {
    return target.type === 'global'
        ? Routes.applicationCommands(clientId)
        : Routes.applicationGuildCommands(clientId, target.guildId);
}

function itemRoute(clientId: string, target: CommandSyncTarget, commandId: string): `/${string}` {
    return target.type === 'global'
        ? Routes.applicationCommand(clientId, commandId)
        : Routes.applicationGuildCommand(clientId, target.guildId, commandId);
}

async function pace(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (delayMs <= 0) return;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error('Command sync aborted'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Non-destructive per-command synchronization for shared Discord Application IDs.
 *
 * Invariants:
 * 1. NEVER calls REST.put bulk overwrite (preserves commands belonging to other backends).
 * 2. Only PATCHes or DELETEs commands whose ownership is verified in `command_ownership`.
 * 3. Refuses to overwrite any existing remote command whose ownership cannot be verified.
 * 4. Skips unchanged commands via SHA-256 definition hash to conserve shared REST rate limits.
 */
export async function syncOwnedCommands(options: SyncOwnedCommandsOptions): Promise<CommandSyncReport> {
    options.signal?.throwIfAborted();
    const scopeKey = targetScopeKey(options.target);
    const delayMs = options.delayMs ?? 0;

    const report: CommandSyncReport = {
        scopeKey,
        created: [],
        updated: [],
        unchanged: [],
        deleted: [],
        conflicts: [],
    };

    const rawRemote = await options.rest.get(collectionRoute(options.clientId, options.target));
    const remoteList: RemoteApplicationCommand[] = Array.isArray(rawRemote)
        ? (rawRemote as RemoteApplicationCommand[])
        : [];
    const remoteByName = new Map<string, RemoteApplicationCommand>();
    const remoteById = new Map<string, RemoteApplicationCommand>();
    for (const remote of remoteList) {
        if (typeof remote?.name === 'string' && typeof remote?.id === 'string') {
            remoteByName.set(remote.name, remote);
            remoteById.set(remote.id, remote);
        }
    }

    const desiredNames = new Set(options.commands.map(c => c.name));

    // Phase 1: Create or update desired commands belonging to this backend
    for (const cmd of options.commands) {
        options.signal?.throwIfAborted();
        const hash = computeCommandDefinitionHash(cmd.body);
        const existingRemote = remoteByName.get(cmd.name);
        const ownership = options.ownershipStore.get(scopeKey, cmd.name);

        if (!existingRemote) {
            // Safe to create individual command via POST
            const created = (await options.rest.post(
                collectionRoute(options.clientId, options.target),
                { body: cmd.body },
            )) as { id?: string } | undefined;

            const newId = created?.id;
            if (!newId) {
                throw new Error(`Discord REST POST for /${cmd.name} did not return a command ID.`);
            }
            options.ownershipStore.upsert({
                scopeKey,
                commandName: cmd.name,
                baseName: cmd.baseName,
                discordCommandId: newId,
                ownerInstanceId: options.ownerInstanceId,
                applicationId: options.clientId,
                definitionHash: hash,
            });
            report.created.push(cmd.name);
            await pace(delayMs, options.signal);
            continue;
        }

        const isVerifiedOwner =
            ownership !== null &&
            ownership.ownerInstanceId === options.ownerInstanceId &&
            ownership.discordCommandId === existingRemote.id &&
            (!ownership.applicationId || ownership.applicationId === options.clientId);

        if (!isVerifiedOwner) {
            const conflict: CommandOwnershipConflict = {
                scopeKey,
                commandName: cmd.name,
                remoteCommandId: existingRemote.id,
                remoteDescription: existingRemote.description,
                reason: 'unowned_remote_command_conflict',
                suggestion:
                    `Command "/${cmd.name}" already exists on Discord (${scopeKey}, id=${existingRemote.id}) without verified ownership by "${options.ownerInstanceId}". ` +
                    'Refused to overwrite. Set DISCORD_COMMAND_PREFIX (e.g. "ai-") or remove the conflicting command manually.',
            };
            report.conflicts.push(conflict);
            options.logger.warn(conflict.suggestion, {
                scopeKey,
                commandName: cmd.name,
                remoteCommandId: existingRemote.id,
                ownerInstanceId: options.ownerInstanceId,
            });
            continue;
        }

        if (ownership.definitionHash === hash) {
            // Backfill application_id on legacy v2 ownership rows once verified
            if (!ownership.applicationId && options.clientId) {
                options.ownershipStore.upsert({
                    scopeKey,
                    commandName: cmd.name,
                    baseName: cmd.baseName,
                    discordCommandId: existingRemote.id,
                    ownerInstanceId: options.ownerInstanceId,
                    applicationId: options.clientId,
                    definitionHash: hash,
                });
            }
            report.unchanged.push(cmd.name);
            continue;
        }

        await options.rest.patch(itemRoute(options.clientId, options.target, existingRemote.id), {
            body: cmd.body,
        });
        options.ownershipStore.upsert({
            scopeKey,
            commandName: cmd.name,
            baseName: cmd.baseName,
            discordCommandId: existingRemote.id,
            ownerInstanceId: options.ownerInstanceId,
            applicationId: options.clientId,
            definitionHash: hash,
        });
        report.updated.push(cmd.name);
        await pace(delayMs, options.signal);
    }

    // Phase 2: Delete obsolete commands strictly owned by THIS backend (never touch foreign commands!)
    const ownedRecords = options.ownershipStore.listByScopeAndOwner(scopeKey, options.ownerInstanceId);
    for (const record of ownedRecords) {
        if (desiredNames.has(record.commandName)) continue;
        options.signal?.throwIfAborted();

        const stillRemote = remoteById.get(record.discordCommandId);
        if (stillRemote && stillRemote.name === record.commandName) {
            await options.rest.delete(itemRoute(options.clientId, options.target, record.discordCommandId));
            report.deleted.push(record.commandName);
            await pace(delayMs, options.signal);
        }
        options.ownershipStore.remove(scopeKey, record.commandName);
    }

    options.logger.info('Non-destructive command sync completed', {
        scopeKey,
        created: report.created.length,
        updated: report.updated.length,
        unchanged: report.unchanged.length,
        deleted: report.deleted.length,
        conflicts: report.conflicts.length,
    });

    if (report.conflicts.length > 0 && options.conflictPolicy === 'abort') {
        const names = report.conflicts.map(c => `/${c.commandName}`).join(', ');
        throw new ConfigurationError(
            `Aborted command sync on ${scopeKey} due to unowned command conflict(s): ${names}. Set DISCORD_COMMAND_PREFIX or switch DISCORD_COMMAND_CONFLICT_POLICY=skip.`,
        );
    }

    return report;
}
