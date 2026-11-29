import type {
    AutocompleteInteraction,
    ChatInputCommandInteraction,
    Interaction,
    RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { ConfigurationError } from '../logging/operationErrors.js';

const DISCORD_COMMAND_NAME_RE = /^[-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;

export function resolveCommandName(baseName: string, prefix = ''): string {
    const fullName = `${prefix}${baseName}`.toLowerCase();
    if (!DISCORD_COMMAND_NAME_RE.test(fullName) || fullName.length > 32) {
        throw new ConfigurationError(
            `Invalid Discord command name "${fullName}" (base="${baseName}", prefix="${prefix}"). Must be 1-32 lowercase characters.`,
        );
    }
    return fullName;
}

/**
 * Generates an ownership-namespaced customId for Buttons, Select Menus, and Modals so
 * multiple backends sharing one Discord Bot Token never collide on component interactions.
 */
export function makeOwnedCustomId(namespace: string, feature: string, action: string, payload = ''): string {
    const base = `${namespace}:${feature}:${action}`;
    const full = payload ? `${base}:${payload}` : base;
    if (full.length > 100) {
        throw new ConfigurationError(`Discord customId exceeds 100 chars: ${base}`);
    }
    return full;
}

export function isOwnedCustomId(customId: string, namespace: string): boolean {
    return customId.startsWith(`${namespace}:`);
}

export interface CommandDefinition<TContext = unknown> {
    readonly baseName: string;
    readonly ephemeral?: boolean;
    buildData(commandName: string): { readonly name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
    execute(interaction: ChatInputCommandInteraction, context: TContext): Promise<void>;
    handleAutocomplete?(interaction: AutocompleteInteraction, context: TContext): Promise<void>;
    handleComponentInteraction?(interaction: Interaction, context: TContext): Promise<boolean>;
}

export interface LoadedBotCommand<TContext = unknown> {
    readonly baseName: string;
    readonly name: string;
    readonly ephemeral?: boolean;
    readonly data: { readonly name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
    execute(interaction: ChatInputCommandInteraction, context: TContext): Promise<void>;
    handleAutocomplete?(interaction: AutocompleteInteraction, context: TContext): Promise<void>;
    handleComponentInteraction?(interaction: Interaction, context: TContext): Promise<boolean>;
}

export function isCommandDefinition(value: unknown): value is CommandDefinition {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<CommandDefinition>;
    return (
        typeof candidate.baseName === 'string' &&
        candidate.baseName.length > 0 &&
        typeof candidate.buildData === 'function' &&
        typeof candidate.execute === 'function'
    );
}
