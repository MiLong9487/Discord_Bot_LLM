import { Events, MessageFlags, type Client, type Interaction } from 'discord.js';
import { isOwnedCustomId } from '../shared/discord/command.js';
import {
    isInteractionResponseUnavailable,
    logInteractionError,
} from '../shared/discord/interactionErrors.js';
import { resolveInteractionAuth, resolveInteractionScope } from '../shared/discord/scopeResolver.js';
import { UserActionError } from '../shared/logging/operationErrors.js';
import { evaluateScopePolicy, isGlobalAdmin } from '../shared/security/index.js';
import type { AppRuntime } from './runtime.js';

const registrations = new WeakMap<Client, () => void>();

export interface DispatchInteractionOptions {
    /**
     * When true (production default), slash/autocomplete commands MUST match a verified
     * `command_ownership` row (commandId + scope + ownerInstanceId + applicationId).
     */
    enforceCommandOwnership?: boolean;
}

function resolveCommandOwnershipScopeKey(interaction: { commandGuildId?: string | null }): string {
    return interaction.commandGuildId ? `guild:${interaction.commandGuildId}` : 'global';
}

function isVerifiedOwnedSlashInteraction(
    runtime: AppRuntime,
    interaction: {
        commandId?: string;
        commandName: string;
        commandGuildId?: string | null;
        applicationId?: string;
    },
    enforceOwnership: boolean,
): boolean {
    const configuredAppId = runtime.config.discord.clientId;
    if (configuredAppId && interaction.applicationId && interaction.applicationId !== configuredAppId) {
        return false;
    }

    // Real Discord interactions ALWAYS provide commandId. Whenever commandId is present OR
    // strict enforcement is active, verify against persistent SQLite command_ownership!
    if (enforceOwnership || Boolean(interaction.commandId)) {
        if (!interaction.commandId) return false;
        return runtime.commandOwnership.isOwnedCommand({
            commandId: interaction.commandId,
            commandName: interaction.commandName,
            scopeKey: resolveCommandOwnershipScopeKey(interaction),
            ownerInstanceId: runtime.config.discord.commandOwnerId,
            applicationId: configuredAppId || interaction.applicationId || undefined,
        });
    }

    return true;
}

function assertInteractionScopeAllowed(runtime: AppRuntime, interaction: Interaction): boolean {
    const scope = resolveInteractionScope(interaction);
    const policy = evaluateScopePolicy(scope, runtime.config.discord, runtime.config.security);
    if (policy.allowed) return true;

    const auth = resolveInteractionAuth(interaction, runtime.config.security.adminUserIds);
    return isGlobalAdmin(auth);
}

/**
 * Dispatches Discord interactions with strict multi-backend ownership isolation:
 * - Unknown OR unowned Slash Commands (conflicting commandId / scope / applicationId) -> silently ignored!
 * - Unknown OR unowned Autocomplete commands -> silently ignored!
 * - Component/Modal interactions without our owned customId namespace -> silently ignored!
 * - Owned interactions outside configured Guild/Channel/DM Scope Policy -> blocked for non-global-admins!
 */
export async function dispatchInteraction(
    client: Client,
    runtime: AppRuntime,
    interaction: Interaction,
    options: DispatchInteractionOptions = {},
): Promise<boolean> {
    const commands = client.commands;
    if (!commands) return false;
    const enforceOwnership = options.enforceCommandOwnership ?? true;

    // 1. Slash command (ChatInput) — strictly verified against local handler + persistent command_ownership
    if (interaction.isChatInputCommand()) {
        const command = commands.get(interaction.commandName);
        if (!command) {
            runtime.logger.debug('Ignoring unowned slash command interaction (no local handler)', {
                commandName: interaction.commandName,
            });
            return false;
        }

        if (!isVerifiedOwnedSlashInteraction(runtime, interaction, enforceOwnership)) {
            runtime.logger.debug('Ignoring foreign or unverified slash command interaction', {
                commandName: interaction.commandName,
                commandId: interaction.commandId,
                commandScope: resolveCommandOwnershipScopeKey(interaction),
            });
            return false;
        }

        if (!assertInteractionScopeAllowed(runtime, interaction)) {
            throw new UserActionError('此伺服器或頻道未開放使用本機器人。');
        }

        await command.execute(interaction, runtime);
        runtime.logger.info(`execute command: /${command.name}, user: ${interaction.user.tag}`);
        return true;
    }

    // 2. Autocomplete — strictly verified against local handler + persistent command_ownership
    if (interaction.isAutocomplete()) {
        const command = commands.get(interaction.commandName);
        if (!command || !command.handleAutocomplete) {
            return false;
        }

        if (!isVerifiedOwnedSlashInteraction(runtime, interaction, enforceOwnership)) {
            runtime.logger.debug('Ignoring foreign or unverified autocomplete interaction', {
                commandName: interaction.commandName,
                commandId: interaction.commandId,
            });
            return false;
        }

        if (!assertInteractionScopeAllowed(runtime, interaction)) {
            return false;
        }

        await command.handleAutocomplete(interaction, runtime);
        return true;
    }

    // 3. Buttons, Select Menus, Modals — strictly owned by customId namespace prefix
    if ('customId' in interaction && typeof interaction.customId === 'string') {
        const ns = runtime.config.discord.interactionNamespace;
        if (!isOwnedCustomId(interaction.customId, ns)) {
            runtime.logger.debug('Ignoring unowned component/modal interaction', {
                namespace: ns,
            });
            return false;
        }
        if (!assertInteractionScopeAllowed(runtime, interaction)) {
            throw new UserActionError('此伺服器或頻道未開放使用本機器人。');
        }
        for (const command of commands.values()) {
            if (command.handleComponentInteraction && (await command.handleComponentInteraction(interaction, runtime))) {
                return true;
            }
        }
        return false;
    }

    return false;
}

export function registerInteractions(
    client: Client,
    runtime: AppRuntime,
    options: DispatchInteractionOptions = {},
): () => void {
    const existing = registrations.get(client);
    if (existing) return existing;

    const listener = async (interaction: Interaction): Promise<void> => {
        try {
            await dispatchInteraction(client, runtime, interaction, options);
        } catch (error) {
            logInteractionError(error, runtime.logger);
            if (isInteractionResponseUnavailable(error) || !interaction.isRepliable()) return;

            const content =
                error instanceof UserActionError
                    ? error.message.slice(0, 1980)
                    : '執行指令時發生內部錯誤，請稍後再試或請管理員查看日誌。';

            const payload = { content, flags: MessageFlags.Ephemeral as const };
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp(payload);
                } else {
                    await interaction.reply(payload);
                }
            } catch (responseError) {
                logInteractionError(responseError, runtime.logger);
            }
        }
    };

    client.on(Events.InteractionCreate, listener);

    let disposed = false;
    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        client.off(Events.InteractionCreate, listener);
        registrations.delete(client);
    };

    registrations.set(client, dispose);
    return dispose;
}
