import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { MemoryStore } from '../../features/memory/api.js';
import type { OutboundMessageStore } from '../../features/multiBackend/api.js';
import type { ProviderManager } from '../../features/providers/api.js';
import type { ConversationArchive, SessionStore } from '../../features/sessions/api.js';
import type { AppConfig } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import type { ConversationScope } from '../../shared/security/scope.js';

export interface StatusCommandContext {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly providerManager: ProviderManager;
    readonly sessions: SessionStore;
    readonly archive: ConversationArchive;
    readonly memoryStore: MemoryStore;
    readonly outboundMessages: OutboundMessageStore;
    readonly startedAtMs: number;
    readonly now: () => number;
}

export function executeStatusAction(ctx: StatusCommandContext, scope: ConversationScope): string {
    const uptimeSec = Math.max(0, Math.floor((ctx.now() - ctx.startedAtMs) / 1000));
    const session = ctx.sessions.get(scope.scopeKey);
    const visibleMemories = ctx.memoryStore.listVisible(scope, { limit: 500 });
    const undreamed = ctx.archive.countUndreamedByScope(scope.scopeKey);
    const providers = ctx.providerManager.getStatusSnapshot();

    const primaryProvider = ctx.providerManager.getPrimaryProviderId();
    const effectiveProvider = session?.activeProvider ?? primaryProvider;
    const effectiveModel =
        session?.model ?? ctx.providerManager.getDefaultModelFor(effectiveProvider) ?? 'default';
    const fallbackTag = session && session.activeProvider !== primaryProvider ? '（Fallback 中）' : '';
    const revPart = session?.personaRevision ? ` | 人格版本：\`${session.personaRevision}\`` : '';

    const lines = [
        `**系統狀態**（已運行 ${uptimeSec}s）`,
        `- 主 Provider：\`${primaryProvider}\`（Fallback：\`${ctx.config.providers.fallbackOrder.join(' -> ')}\`）`,
        `- 本 Scope 實際後端：\`${effectiveProvider}\` / \`${effectiveModel}\`${fallbackTag}${revPart}`,
        `- 本 Scope：\`${scope.scopeKey}\` | Session 世代：${session?.generation ?? 0} | 回合數：${session?.turnCount ?? 0}`,
        `- 可見長期記憶：${visibleMemories.length} 筆 | 待背景整理訊息：${undreamed} 條 | AI 訊息所有權紀錄：${ctx.outboundMessages.count()} 筆`,
        `- SQLite FTS5：${ctx.db.checkFts5() ? '✅ 啟用（trigram + unicode61）' : '❌ 異常'}`,
        `- 聯網與媒體選項：上網搜尋 ${ctx.config.tools.webSearch ? '✅ 開啟' : '⛔ 關閉'} | 讀取連結 ${ctx.config.tools.readLinks ? '✅ 開啟' : '⛔ 關閉'} | 圖片 ${ctx.config.tools.readImages ? '✅ 開啟' : '⛔ 關閉'} | 音訊 ${ctx.config.tools.readAudio ? '✅ 開啟' : '⛔ 關閉'} | 影片 ${ctx.config.tools.readVideo ? '✅ 開啟' : '⛔ 關閉'}`,
        `- Provider 健康：${providers.map(p => `${p.id}:${p.availability.available ? (p.cooldownUntilMs > ctx.now() ? 'cooldown' : 'ok') : 'down'}`).join(', ')}`,
    ];
    return lines.join('\n');
}

export const baseName = 'status';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('查看系統、Provider 健康度與記憶運作狀態');
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: StatusCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const message = executeStatusAction(ctx, scope);
    await interaction.reply({ content: message.slice(0, 1980), flags: MessageFlags.Ephemeral });
}

export default { baseName, ephemeral: true, buildData, execute } satisfies CommandDefinition<StatusCommandContext>;
