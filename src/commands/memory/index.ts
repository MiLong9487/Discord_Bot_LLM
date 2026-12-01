import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { ConversationService, GroupChatterState } from '../../features/chat/api.js';
import type { DreamingWorker } from '../../features/dreaming/api.js';
import type { MemoryRetriever, MemoryStore, UserProfileStore } from '../../features/memory/api.js';
import type { SessionCoordinator, SessionStore } from '../../features/sessions/api.js';
import type { AppConfig } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionAuth, resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import { UserActionError } from '../../shared/logging/operationErrors.js';
import { isGuildOrGlobalAdmin, type CommandAuthContext, type ConversationScope } from '../../shared/security/index.js';

export interface MemoryCommandContext {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly memoryStore: MemoryStore;
    readonly retriever: MemoryRetriever;
    readonly profiles: UserProfileStore;
    readonly sessions?: SessionStore;
    readonly coordinator?: SessionCoordinator;
    readonly dreaming?: DreamingWorker;
    readonly chatter?: GroupChatterState;
    readonly conversation?: ConversationService;
}

export function executeMemoryShow(ctx: MemoryCommandContext, scope: ConversationScope, limit = 15): string {
    const items = ctx.memoryStore.listVisible(scope, { limit });
    if (items.length === 0) {
        return '目前此範圍內還沒有可供檢視的長期記憶。';
    }
    const lines = items.map(
        m => `- \`${m.id.slice(0, 8)}\` [${m.tier}/${m.category}] (${m.updatedAt.slice(0, 10)}) ${m.content}`,
    );
    return `**本範圍可見記憶（共 ${items.length} 筆）**\n${lines.join('\n')}`;
}

export function executeMemoryAdd(
    ctx: MemoryCommandContext,
    scope: ConversationScope,
    userId: string,
    userName: string,
    content: string,
): string {
    const res = ctx.memoryStore.addExplicitMemory({
        scope,
        actorUserId: userId,
        actorName: userName,
        content,
    });
    if (res.action === 'rejected') {
        throw new UserActionError(`無法寫入記憶（原因：\`${res.reason}\`）。請勿存入密碼、Token 或敏感憑證。`);
    }
    return `已記住（ID：\`${res.memory?.id.slice(0, 8)}\`，動作：${res.action}）：${res.memory?.content}`;
}

export function executeMemoryForget(
    ctx: MemoryCommandContext,
    auth: CommandAuthContext,
    scope: ConversationScope,
    target: string,
): string {
    const isAdmin = isGuildOrGlobalAdmin(auth);
    const visible = ctx.memoryStore.listVisible(scope, { limit: 200 });
    const exactIdMatch = visible.find(m => m.id === target || m.id.startsWith(target));

    const result = ctx.memoryStore.forget({
        viewerScope: scope,
        actorUserId: auth.userId,
        isAdmin,
        memoryId: exactIdMatch?.id,
        keyword: exactIdMatch ? undefined : target,
        redactArchive: true,
    });

    const total = result.forgottenMemoryIds.length + result.forgottenSummaryIds.length;
    if (total === 0 && result.rebuiltProfileIds.length === 0) {
        throw new UserActionError(`找不到符合「${target}」且您有權刪除的記憶。`);
    }

    // Invalidate live provider sessions, Delta Ledgers, in-flight turns & Dreaming runs
    // across all affected scopes so deleted memories cannot linger in resumed sessions.
    let invalidatedSessions = 0;
    const invalidatedScopeKeys = new Set<string>(result.affectedScopeKeys);
    for (const guildId of result.affectedGuildIds) {
        const guildPrefix = `guild:${guildId}`;
        ctx.coordinator?.cancelMatching(guildPrefix);
        ctx.dreaming?.cancelScope(guildPrefix, true);
        ctx.retriever.ledger.clearMatching(guildPrefix);
        if (ctx.sessions) {
            for (const sk of ctx.sessions.invalidateGuild(guildId)) {
                invalidatedScopeKeys.add(sk);
                invalidatedSessions++;
            }
        }
    }
    for (const sk of invalidatedScopeKeys) {
        ctx.coordinator?.cancelScope(sk);
        ctx.dreaming?.cancelScope(sk, false);
        ctx.retriever.ledger.clearScope(sk);
        ctx.chatter?.clearScope(sk);
        ctx.conversation?.coalescer.clearScope(sk);
        if (ctx.sessions && !result.affectedGuildIds.some(gid => sk.startsWith(`guild:${gid}:`))) {
            if (ctx.sessions.invalidateScope(sk)) {
                invalidatedSessions++;
            }
        }
    }

    const sessionNote =
        invalidatedSessions > 0
            ? `已使 ${invalidatedSessions} 個受影響的對話 Session 失效（下次對話將重新啟動乾淨的後端 Session）。`
            : '';
    return `已遺忘 ${result.forgottenMemoryIds.length} 筆記憶、${result.forgottenSummaryIds.length} 筆衍生摘要、${result.forgottenEventIds.length} 筆事件，並同步更新 ${result.rebuiltProfileIds.length} 份人物檔案與索引。${sessionNote}（註：此操作清除本機 SQLite 與後續 Session 續接；第三方推理後端雲端留存受其服務條款規範。）`;
}

export function executeMemoryTogglePersonal(
    ctx: MemoryCommandContext,
    scope: ConversationScope,
    userId: string,
    userName: string,
    disabled: boolean,
): string {
    ctx.profiles.setMemoryDisabled(scope, userId, userName, disabled);
    if (disabled) {
        if (scope.guildId) {
            const guildPrefix = `guild:${scope.guildId}`;
            ctx.coordinator?.cancelMatching(guildPrefix);
            ctx.dreaming?.cancelScope(guildPrefix, true);
            ctx.retriever.ledger.clearMatching(guildPrefix);
            ctx.sessions?.invalidateGuild(scope.guildId);
        } else {
            ctx.coordinator?.cancelScope(scope.scopeKey);
            ctx.dreaming?.cancelScope(scope.scopeKey, false);
            ctx.retriever.ledger.clearScope(scope.scopeKey);
            ctx.sessions?.invalidateScope(scope.scopeKey);
        }
    } else {
        ctx.retriever.ledger.clearScope(scope.scopeKey);
    }
    ctx.db.recordAudit({
        actorUserId: userId,
        action: disabled ? 'memory_disable_personal' : 'memory_enable_personal',
        scopeKey: scope.scopeKey,
    });
    return disabled
        ? '已停用您在此範圍的個人長期記憶提取、人物建模與召回，並使受影響的活躍後端 Session 失效（既有記憶與一般對話歸檔不會自動刪除，如需刪除請用 `/memory forget`；重新開啟請用 `/memory enable`）。'
        : '已重新啟用您在此範圍的個人長期記憶。';
}

export const baseName = 'memory';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('檢視、新增、遺忘或停用長期記憶')
        .addSubcommand(sub =>
            sub
                .setName('show')
                .setDescription('查看目前範圍授權可見的長期記憶')
                .addIntegerOption(opt =>
                    opt.setName('limit').setDescription('顯示筆數 (1-30)').setMinValue(1).setMaxValue(30),
                ),
        )
        .addSubcommand(sub =>
            sub
                .setName('add')
                .setDescription('明確新增一筆長期記憶')
                .addStringOption(opt =>
                    opt.setName('content').setDescription('要記住的內容（不可包含密碼或憑證）').setRequired(true),
                ),
        )
        .addSubcommand(sub =>
            sub
                .setName('forget')
                .setDescription('刪除指定記憶並級聯清理衍生摘要與人物檔案')
                .addStringOption(opt =>
                    opt.setName('target').setDescription('記憶 ID（或前 8 碼）或關鍵字').setRequired(true),
                ),
        )
        .addSubcommand(sub =>
            sub.setName('disable').setDescription('停用您在此範圍的個人長期記憶提取與召回'),
        )
        .addSubcommand(sub =>
            sub.setName('enable').setDescription('重新啟用您在此範圍的個人長期記憶'),
        );
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: MemoryCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const auth = resolveInteractionAuth(interaction, ctx.config.security.adminUserIds);
    const sub = interaction.options.getSubcommand();
    const displayName = interaction.user.displayName ?? interaction.user.username;

    let message: string;
    if (sub === 'show') {
        message = executeMemoryShow(ctx, scope, interaction.options.getInteger('limit') ?? 15);
    } else if (sub === 'add') {
        message = executeMemoryAdd(ctx, scope, interaction.user.id, displayName, interaction.options.getString('content', true));
    } else if (sub === 'forget') {
        message = executeMemoryForget(ctx, auth, scope, interaction.options.getString('target', true));
    } else if (sub === 'disable') {
        message = executeMemoryTogglePersonal(ctx, scope, interaction.user.id, displayName, true);
    } else {
        message = executeMemoryTogglePersonal(ctx, scope, interaction.user.id, displayName, false);
    }

    await interaction.reply({ content: message.slice(0, 1980), flags: MessageFlags.Ephemeral });
}

export default { baseName, ephemeral: true, buildData, execute } satisfies CommandDefinition<MemoryCommandContext>;
