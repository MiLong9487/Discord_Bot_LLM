import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { SessionCoordinator } from '../../features/sessions/api.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import type { ConversationScope } from '../../shared/security/scope.js';

export interface StopCommandContext {
    readonly coordinator: SessionCoordinator;
}

export function executeStopAction(ctx: StopCommandContext, scope: ConversationScope): string {
    const cancelled = ctx.coordinator.cancelScope(scope.scopeKey);
    return cancelled ? '已停止目前的回覆生成。' : '目前沒有正在執行中的生成任務。';
}

export const baseName = 'stop';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('停止目前頻道/私訊正在進行中的回覆生成');
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: StopCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const message = executeStopAction(ctx, scope);
    await interaction.reply({ content: message });
}

export default { baseName, buildData, execute } satisfies CommandDefinition<StopCommandContext>;
