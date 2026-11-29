import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { ConversationService, GroupChatterState } from '../../features/chat/api.js';
import type { MemoryRetriever } from '../../features/memory/api.js';
import type { ProviderManager } from '../../features/providers/api.js';
import type { SessionCoordinator, SessionStore } from '../../features/sessions/api.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import type { ConversationScope } from '../../shared/security/scope.js';

export interface ResetCommandContext {
    readonly db: BotDatabase;
    readonly providerManager: ProviderManager;
    readonly sessions: SessionStore;
    readonly coordinator: SessionCoordinator;
    readonly retriever: MemoryRetriever;
    readonly chatter: GroupChatterState;
    readonly conversation: ConversationService;
}

export function executeResetAction(
    ctx: ResetCommandContext,
    scope: ConversationScope,
    actorUserId: string,
): string {
    ctx.coordinator.cancelScope(scope.scopeKey);
    ctx.conversation.coalescer.clearScope(scope.scopeKey);
    const updated = ctx.sessions.resetSession(
        scope,
        ctx.providerManager.getPrimaryProviderId(),
    );
    ctx.retriever.ledger.clearScope(scope.scopeKey);
    ctx.chatter.clearScope(scope.scopeKey);
    ctx.db.recordAudit({
        actorUserId,
        action: 'session_reset',
        scopeKey: scope.scopeKey,
        details: { generation: updated.generation },
    });
    return `已重建目前對話 Session（第 ${updated.generation} 代），人格設定與所有長期記憶皆完整保留。`;
}

export const baseName = 'reset';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('重建目前對話的 Agent Session，並完整保留人格與長期記憶');
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: ResetCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const message = executeResetAction(ctx, scope, interaction.user.id);
    await interaction.reply({ content: message.slice(0, 1980) });
}

export default { baseName, buildData, execute } satisfies CommandDefinition<ResetCommandContext>;
