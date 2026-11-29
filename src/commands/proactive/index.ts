import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { ConversationService } from '../../features/chat/api.js';
import type { AppConfig } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionAuth, resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import { UserActionError } from '../../shared/logging/operationErrors.js';
import { isGuildOrGlobalAdmin, type CommandAuthContext, type ConversationScope } from '../../shared/security/index.js';

export interface ProactiveCommandContext {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly conversation: ConversationService;
}

export function executeProactiveAction(
    ctx: ProactiveCommandContext,
    auth: CommandAuthContext,
    scope: ConversationScope,
    action: 'status' | 'on' | 'off',
): string {
    if (scope.scopeType === 'dm') {
        throw new UserActionError('主動發言僅支援伺服器公開頻道與討論串，不支援私訊。');
    }
    if (action === 'status') {
        const enabled = ctx.conversation.proactive
            .listEnabledPolicies()
            .find(p => p.scopeKey === scope.scopeKey);
        return enabled
            ? `本頻道主動發言：**開啟**（閒置 ${enabled.idleMinutes}m / 冷卻 ${enabled.cooldownMinutes}m / 每日上限 ${enabled.dailyMax} 次 / 時段 ${enabled.activeStartHour}:00-${enabled.activeEndHour}:00）`
            : '本頻道主動發言：**關閉**（預設關閉，管理員可用 `/proactive on` 開啟）。';
    }
    if (!isGuildOrGlobalAdmin(auth)) {
        throw new UserActionError('權限不足：需要管理員權限才能設定主動發言。');
    }
    const policy = ctx.conversation.proactive.setChannelProactive(scope, action === 'on');
    ctx.db.recordAudit({
        actorUserId: auth.userId,
        action: 'proactive_toggle',
        scopeKey: scope.scopeKey,
        details: { enabled: policy.enabled },
    });
    return `已將本頻道主動發言設為：**${policy.enabled ? '開啟' : '關閉'}**。`;
}

export const baseName = 'proactive';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('查看或設定本頻道的主動發言機制（預設關閉）')
        .addStringOption(opt =>
            opt
                .setName('action')
                .setDescription('操作')
                .addChoices(
                    { name: 'status', value: 'status' },
                    { name: 'on', value: 'on' },
                    { name: 'off', value: 'off' },
                )
                .setRequired(true),
        );
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: ProactiveCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const auth = resolveInteractionAuth(interaction, ctx.config.security.adminUserIds);
    const action = interaction.options.getString('action', true) as 'status' | 'on' | 'off';
    const message = executeProactiveAction(ctx, auth, scope, action);
    await interaction.reply({ content: message.slice(0, 1980), flags: MessageFlags.Ephemeral });
}

export default { baseName, ephemeral: true, buildData, execute } satisfies CommandDefinition<ProactiveCommandContext>;
