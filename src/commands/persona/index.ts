import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { ConversationService } from '../../features/chat/api.js';
import type { MemoryRetriever } from '../../features/memory/api.js';
import type { PersonaFileName, PersonaManager } from '../../features/persona/api.js';
import type { SessionCoordinator, SessionStore } from '../../features/sessions/api.js';
import type { AppConfig } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionAuth } from '../../shared/discord/scopeResolver.js';
import { UserActionError } from '../../shared/logging/operationErrors.js';
import { isGlobalAdmin, type CommandAuthContext } from '../../shared/security/index.js';

export interface PersonaCommandContext {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly persona: PersonaManager;
    readonly sessions?: SessionStore;
    readonly coordinator?: SessionCoordinator;
    readonly retriever?: MemoryRetriever;
    readonly conversation?: ConversationService;
}

function syncSessionsAfterPersonaChange(
    ctx: PersonaCommandContext,
    prevRevision: string,
    nextRevision: string,
): number {
    if (prevRevision === nextRevision || !ctx.sessions) {
        return 0;
    }
    const invalidatedScopes = ctx.sessions.invalidateStalePersonaSessions(nextRevision);
    for (const sk of invalidatedScopes) {
        ctx.coordinator?.cancelScope(sk);
        ctx.conversation?.coalescer.clearScope(sk);
        ctx.retriever?.ledger.clearScope(sk);
    }
    return invalidatedScopes.length;
}

export function executePersonaAction(
    ctx: PersonaCommandContext,
    auth: CommandAuthContext,
    action: 'show' | 'reload' | 'set',
    file?: PersonaFileName,
    content?: string,
): string {
    if (action === 'show') {
        const snap = ctx.persona.getSnapshot();
        return [
            `**目前人格設定**（版本 \`${snap.revision}\`，載入於 ${snap.loadedAt}）`,
            `### IDENTITY.md\n${snap.identity.slice(0, 450)}`,
            `### SOUL.md\n${snap.soul.slice(0, 450)}`,
            `### BEHAVIOR.md\n${snap.behavior.slice(0, 450)}`,
            snap.warnings.length > 0 ? `\n⚠️ 警告：${snap.warnings.join(' | ')}` : '',
        ]
            .filter(Boolean)
            .join('\n\n');
    }

    if (!isGlobalAdmin(auth)) {
        throw new UserActionError('權限不足：僅全域管理員可重載或修改人格設定。');
    }

    if (action === 'reload') {
        const prevRevision = ctx.persona.getSnapshot().revision;
        const snap = ctx.persona.reload();
        const invalidatedCount = syncSessionsAfterPersonaChange(ctx, prevRevision, snap.revision);
        const warningText = snap.warnings.length > 0 ? `（警告：${snap.warnings.join('; ')}）` : '（無警告）';
        if (snap.revision === prevRevision) {
            return `已檢查人格設定檔${warningText}；內容未變更（版本 \`${snap.revision}\`），既有對話 Session 維持不變。`;
        }
        ctx.db.recordAudit({
            actorUserId: auth.userId,
            action: 'persona_reload',
            details: { prevRevision, nextRevision: snap.revision, invalidatedSessions: invalidatedCount },
        });
        const sessionNote =
            invalidatedCount > 0
                ? `已自動刷新 ${invalidatedCount} 個舊人格 Session（保留全部長期記憶並於下輪注入銜接摘要）。`
                : '尚無受影響的活躍 Session。';
        return `已重新載入人格設定檔（版本 \`${snap.revision}\`）${warningText}。${sessionNote}`;
    }

    if (!file || !content) {
        throw new UserActionError('請提供欲更新的人格檔案名稱（SOUL.md / IDENTITY.md / BEHAVIOR.md）與內容。');
    }
    const prevRevision = ctx.persona.getSnapshot().revision;
    const snap = ctx.persona.updateFile(file, content);
    const invalidatedCount = syncSessionsAfterPersonaChange(ctx, prevRevision, snap.revision);
    ctx.db.recordAudit({
        actorUserId: auth.userId,
        action: 'persona_update',
        targetId: file,
        details: { prevRevision, nextRevision: snap.revision, invalidatedSessions: invalidatedCount },
    });
    const sessionNote =
        snap.revision === prevRevision
            ? '內容未實質變更，既有 Session 維持不變。'
            : invalidatedCount > 0
                ? `已自動刷新 ${invalidatedCount} 個舊人格 Session（保留全部長期記憶）。`
                : '';
    return `已更新 \`${file}\` 並重新載入（版本 \`${snap.revision}\`）${snap.warnings.length > 0 ? `（警告：${snap.warnings.join('; ')}）` : ''}。${sessionNote}`;
}

export const baseName = 'persona';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('檢視或管理機器人人格設定（SOUL / IDENTITY / BEHAVIOR）')
        .addSubcommand(sub => sub.setName('show').setDescription('檢視目前人格設定'))
        .addSubcommand(sub => sub.setName('reload').setDescription('重新載入磁碟上的人格設定檔（全域管理員）'))
        .addSubcommand(sub =>
            sub
                .setName('set')
                .setDescription('更新指定人格設定檔（全域管理員）')
                .addStringOption(opt =>
                    opt
                        .setName('file')
                        .setDescription('人格設定檔')
                        .addChoices(
                            { name: 'SOUL.md', value: 'SOUL.md' },
                            { name: 'IDENTITY.md', value: 'IDENTITY.md' },
                            { name: 'BEHAVIOR.md', value: 'BEHAVIOR.md' },
                        )
                        .setRequired(true),
                )
                .addStringOption(opt => opt.setName('content').setDescription('新內容').setRequired(true)),
        );
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: PersonaCommandContext,
): Promise<void> {
    const auth = resolveInteractionAuth(interaction, ctx.config.security.adminUserIds);
    const sub = interaction.options.getSubcommand() as 'show' | 'reload' | 'set';
    const file = (interaction.options.getString('file') as PersonaFileName | null) ?? undefined;
    const content = interaction.options.getString('content') ?? undefined;
    const message = executePersonaAction(ctx, auth, sub, file, content);
    await interaction.reply({ content: message.slice(0, 1980), flags: MessageFlags.Ephemeral });
}

export default { baseName, ephemeral: true, buildData, execute } satisfies CommandDefinition<PersonaCommandContext>;
