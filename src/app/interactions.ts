import { Events, MessageFlags, type Client, type Interaction } from 'discord.js';
import { isOwnedCustomId } from '../shared/discord/command.js';
import {
    isInteractionResponseUnavailable,
    logInteractionError,
} from '../shared/discord/interactionErrors.js';
import { UserActionError } from '../shared/logging/operationErrors.js';
import type { AppRuntime } from './runtime.js';

const registrations = new WeakMap<Client, () => void>();

/**
 * Dispatches Discord interactions with strict multi-backend ownership isolation:
 * - Unknown Slash Commands -> silently ignored (zero reply/defer/side effects!)
 * - Unknown Autocomplete commands -> silently ignored (zero respond!)
 * - Component/Modal interactions without our owned customId namespace -> silently ignored!
 */
export async function dispatchInteraction(
    client: Client,
    runtime: AppRuntime,
    interaction: Interaction,
): Promise<boolean> {
    const commands = client.commands;
    if (!commands) return false;

    // 1. Slash command (ChatInput) — strictly owned by commandName
    if (interaction.isChatInputCommand()) {
        const command = commands.get(interaction.commandName);
        if (!command) {
            runtime.logger.debug('Ignoring unowned slash command interaction', {
                commandName: interaction.commandName,
            });
            return false;
        }
        await command.execute(interaction, runtime);
        runtime.logger.info(`execute command: /${command.name}, user: ${interaction.user.tag}`);
        return true;
    }

    // 2. Autocomplete — strictly owned by commandName
    if (interaction.isAutocomplete()) {
        const command = commands.get(interaction.commandName);
        if (!command || !command.handleAutocomplete) {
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
        for (const command of commands.values()) {
            if (command.handleComponentInteraction && (await command.handleComponentInteraction(interaction, runtime))) {
                return true;
            }
        }
        return false;
    }

    return false;
}

export function registerInteractions(client: Client, runtime: AppRuntime): () => void {
    const existing = registrations.get(client);
    if (existing) return existing;

    const listener = async (interaction: Interaction): Promise<void> => {
        try {
            await dispatchInteraction(client, runtime, interaction);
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
