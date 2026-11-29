import {
    ChannelType,
    PermissionFlagsBits,
    type ChatInputCommandInteraction,
    type Message,
} from 'discord.js';
import {
    makeChannelScope,
    makeDmScope,
    makeThreadScope,
    type CommandAuthContext,
    type ConversationScope,
} from '../security/index.js';

export function resolveMessageScope(msg: Message): ConversationScope {
    if (!msg.guildId || msg.channel.type === ChannelType.DM) {
        return makeDmScope(msg.author.id);
    }
    if (msg.channel.isThread()) {
        return makeThreadScope(msg.guildId, msg.channelId, msg.channel.parentId ?? undefined);
    }
    return makeChannelScope(msg.guildId, msg.channelId);
}

export function resolveInteractionScope(interaction: ChatInputCommandInteraction): ConversationScope {
    if (!interaction.guildId || !interaction.channel || interaction.channel.type === ChannelType.DM) {
        return makeDmScope(interaction.user.id);
    }
    if (interaction.channel.isThread()) {
        return makeThreadScope(
            interaction.guildId,
            interaction.channelId,
            interaction.channel.parentId ?? undefined,
        );
    }
    return makeChannelScope(interaction.guildId, interaction.channelId);
}

export function resolveInteractionAuth(
    interaction: ChatInputCommandInteraction,
    adminUserIds: readonly string[],
): CommandAuthContext {
    const isGuildAdmin = Boolean(
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
            interaction.memberPermissions?.has(PermissionFlagsBits.Administrator),
    );
    return {
        userId: interaction.user.id,
        isGuildAdmin,
        adminUserIds,
    };
}
