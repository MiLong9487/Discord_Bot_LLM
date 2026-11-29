import { glob, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Collection, REST, type Client } from 'discord.js';
import {
    syncOwnedCommands,
    type CommandSyncReport,
    type CommandSyncRestClient,
    type CommandSyncTarget,
    type DesiredCommandEntry,
} from '../features/multiBackend/api.js';
import type { AppConfig } from '../shared/config/schema.js';
import {
    isCommandDefinition,
    resolveCommandName,
    type LoadedBotCommand,
} from '../shared/discord/command.js';
import { ConfigurationError } from '../shared/logging/operationErrors.js';
import type { AppRuntime } from './runtime.js';

export async function loadCommands(
    client?: Pick<Client, 'commands'>,
    options: { commandPrefix?: string; commandsDir?: string } = {},
): Promise<Collection<string, LoadedBotCommand>> {
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const cwd = options.commandsDir ?? fileURLToPath(new URL('../commands/', import.meta.url));
    const files: string[] = [];

    for await (const file of glob(`*/index.${extension}`, { cwd })) {
        const fullPath = resolve(cwd, file);
        if ((await stat(fullPath)).isFile()) {
            files.push(fullPath);
        }
    }

    const prefix = options.commandPrefix ?? '';
    const loaded = new Collection<string, LoadedBotCommand>();

    for (const file of files.sort()) {
        const url = pathToFileURL(file);
        const mod = (await import(url.href)) as Record<string, unknown>;
        const candidate = mod.default ?? mod;
        if (!isCommandDefinition(candidate)) {
            throw new ConfigurationError(`Invalid command module entry: ${file}`);
        }
        const resolvedName = resolveCommandName(candidate.baseName, prefix);
        if (loaded.has(resolvedName)) {
            throw new ConfigurationError(`Duplicate command name detected: /${resolvedName}`);
        }
        const data = candidate.buildData(resolvedName);
        loaded.set(resolvedName, {
            baseName: candidate.baseName,
            name: resolvedName,
            ephemeral: candidate.ephemeral,
            data,
            execute: candidate.execute,
            handleAutocomplete: candidate.handleAutocomplete,
            handleComponentInteraction: candidate.handleComponentInteraction,
        });
    }

    if (client) {
        client.commands = loaded;
    }
    return loaded;
}

export function resolveCommandSyncTargets(config: AppConfig): CommandSyncTarget[] {
    const guildIds = new Set<string>(config.discord.commandGuildIds);
    if (config.discord.devGuildId) {
        guildIds.add(config.discord.devGuildId);
    }

    if (config.discord.commandScope === 'global') {
        return [{ type: 'global' }];
    }
    if (config.discord.commandScope === 'guild') {
        if (guildIds.size === 0) {
            throw new ConfigurationError(
                'DISCORD_COMMAND_SCOPE=guild requires DISCORD_DEV_GUILD_ID or DISCORD_COMMAND_GUILD_IDS.',
            );
        }
        return [...guildIds].map(guildId => ({ type: 'guild' as const, guildId }));
    }

    // 'auto': guild scope if devGuildId/commandGuildIds configured, otherwise global
    if (guildIds.size > 0) {
        return [...guildIds].map(guildId => ({ type: 'guild' as const, guildId }));
    }
    return [{ type: 'global' }];
}

/**
 * Non-destructively synchronizes ONLY commands owned by this backend on Discord.
 * Never calls bulk REST.put, preserving commands belonging to other shared-token backends.
 */
export async function syncApplicationCommands(
    runtime: AppRuntime,
    commands: Collection<string, LoadedBotCommand>,
    options: { restClient?: CommandSyncRestClient; signal?: AbortSignal } = {},
): Promise<CommandSyncReport[]> {
    const clientId = runtime.config.discord.clientId;
    if (!clientId) {
        runtime.logger.warn('DISCORD_CLIENT_ID not set; skipping slash command synchronization.');
        return [];
    }

    const rest: CommandSyncRestClient =
        options.restClient ??
        (new REST({ version: '10' }).setToken(runtime.config.discord.token) as unknown as CommandSyncRestClient);

    const desired: DesiredCommandEntry[] = [...commands.values()].map(cmd => ({
        baseName: cmd.baseName,
        name: cmd.name,
        body: cmd.data.toJSON(),
    }));

    const targets = resolveCommandSyncTargets(runtime.config);
    const reports: CommandSyncReport[] = [];

    for (const target of targets) {
        const report = await syncOwnedCommands({
            rest,
            clientId,
            target,
            ownerInstanceId: runtime.config.discord.commandOwnerId,
            commands: desired,
            ownershipStore: runtime.commandOwnership,
            conflictPolicy: runtime.config.discord.commandConflictPolicy,
            delayMs: runtime.config.discord.commandSyncDelayMs,
            logger: runtime.logger.child({ mod: 'commandSync' }),
            signal: options.signal,
        });
        reports.push(report);
    }

    return reports;
}
