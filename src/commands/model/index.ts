import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { ProviderManager } from '../../features/providers/api.js';
import type { SessionStore } from '../../features/sessions/api.js';
import type { AppConfig, ReasoningEffort } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionAuth, resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import { UserActionError } from '../../shared/logging/operationErrors.js';
import { isGuildOrGlobalAdmin, type CommandAuthContext, type ConversationScope } from '../../shared/security/index.js';

export interface ModelCommandContext {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly providerManager: ProviderManager;
    readonly sessions: SessionStore;
}

export async function executeModelAction(
    ctx: ModelCommandContext,
    auth: CommandAuthContext,
    scope: ConversationScope,
    model?: string,
    effort?: ReasoningEffort,
): Promise<string> {
    const currentProvider =
        ctx.sessions.get(scope.scopeKey)?.activeProvider ??
        ctx.providerManager.getPrimaryProviderId();

    if (!model && !effort) {
        const models = await ctx.providerManager.listModels(currentProvider);
        const session = ctx.sessions.get(scope.scopeKey);
        const list = models.slice(0, 15).map(m => `- \`${m.id}\` — ${m.label}`).join('\n');
        return `目前 Provider：\`${currentProvider}\` | 模型：\`${session?.model ?? 'default'}\` | 推理強度：\`${session?.effort ?? 'medium'}\`\n可用模型：\n${list}`;
    }

    if (!isGuildOrGlobalAdmin(auth)) {
        throw new UserActionError('權限不足：需要管理員權限才能變更模型或推理強度。');
    }

    ctx.sessions.setModelAndEffort(scope, currentProvider, model, effort);
    ctx.db.recordAudit({
        actorUserId: auth.userId,
        action: 'model_update',
        scopeKey: scope.scopeKey,
        details: { model, effort },
    });
    return `已更新本對話設定：模型=\`${model ?? '維持不變'}\`，推理強度=\`${effort ?? '維持不變'}\`。`;
}

export const baseName = 'model';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('查看或選擇目前對話的模型與推理強度')
        .addStringOption(opt => opt.setName('name').setDescription('模型 ID').setRequired(false))
        .addStringOption(opt =>
            opt
                .setName('effort')
                .setDescription('推理強度')
                .addChoices(
                    { name: 'low', value: 'low' },
                    { name: 'medium', value: 'medium' },
                    { name: 'high', value: 'high' },
                    { name: 'xhigh', value: 'xhigh' },
                    { name: 'max', value: 'max' },
                )
                .setRequired(false),
        );
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: ModelCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const auth = resolveInteractionAuth(interaction, ctx.config.security.adminUserIds);
    const model = interaction.options.getString('name') ?? undefined;
    const effort = (interaction.options.getString('effort') as ReasoningEffort | null) ?? undefined;
    const message = await executeModelAction(ctx, auth, scope, model, effort);
    await interaction.reply({ content: message.slice(0, 1980), flags: MessageFlags.Ephemeral });
}

export default { baseName, ephemeral: true, buildData, execute } satisfies CommandDefinition<ModelCommandContext>;
