import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { ConversationService } from '../../features/chat/api.js';
import type { MemoryRetriever } from '../../features/memory/api.js';
import type { ProviderManager } from '../../features/providers/api.js';
import type { SessionCoordinator, SessionStore } from '../../features/sessions/api.js';
import type { AppConfig, ProviderId } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { CommandDefinition } from '../../shared/discord/command.js';
import { resolveInteractionAuth, resolveInteractionScope } from '../../shared/discord/scopeResolver.js';
import { UserActionError } from '../../shared/logging/operationErrors.js';
import { isGlobalAdmin, isGuildOrGlobalAdmin, type CommandAuthContext, type ConversationScope } from '../../shared/security/index.js';

export interface ProviderCommandContext {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly providerManager: ProviderManager;
    readonly sessions: SessionStore;
    readonly coordinator?: SessionCoordinator;
    readonly retriever: MemoryRetriever;
    readonly conversation: ConversationService;
    readonly now: () => number;
}

export function executeProviderAction(
    ctx: ProviderCommandContext,
    auth: CommandAuthContext,
    scope: ConversationScope,
    targetProvider?: ProviderId,
    globalSwitch = false,
): string {
    if (!targetProvider) {
        const states = ctx.providerManager.getStatusSnapshot();
        const session = ctx.sessions.get(scope.scopeKey);
        const lines = [
            `全域主 Provider：\`${ctx.providerManager.getPrimaryProviderId()}\``,
            `本頻道 Provider：\`${session?.activeProvider ?? ctx.providerManager.getPrimaryProviderId()}\`（模型：\`${session?.model ?? 'default'}\`）`,
            '',
            ...states.map(state => {
                const badge = !state.availability.available
                    ? '❌ 不可用'
                    : state.cooldownUntilMs > ctx.now()
                        ? `⏳ 冷卻中 (${state.cooldownReason})`
                        : '✅ 就緒';
                return `- **${state.displayName}** (\`${state.id}\`): ${badge}${state.availability.version ? ` v${state.availability.version}` : ''}`;
            }),
        ];
        return lines.join('\n');
    }

    if (globalSwitch ? !isGlobalAdmin(auth) : !isGuildOrGlobalAdmin(auth)) {
        throw new UserActionError('權限不足：需要管理員權限才能切換 Provider。');
    }

    if (!ctx.providerManager.get(targetProvider)) {
        throw new UserActionError(`找不到 Provider：\`${targetProvider}\`。`);
    }

    if (globalSwitch) {
        ctx.providerManager.setPrimaryProvider(targetProvider);
    }

    // Cancel any in-flight turn on the old provider before switching so it cannot overwrite the new provider
    ctx.coordinator?.cancelScope(scope.scopeKey);
    const handoff = ctx.conversation.buildHandoffSummary(scope);
    ctx.sessions.switchProvider(scope, targetProvider, {
        model: ctx.providerManager.getDefaultModelFor(targetProvider),
        effort: ctx.providerManager.getDefaultEffortFor(targetProvider),
        handoffSummary: handoff,
    });
    ctx.retriever.ledger.clearScope(scope.scopeKey);
    ctx.db.recordAudit({
        actorUserId: auth.userId,
        action: 'provider_switch',
        scopeKey: scope.scopeKey,
        details: { targetProvider, globalSwitch },
    });

    return `已切換至 \`${targetProvider}\`${globalSwitch ? '（全域預設）' : '（本對話範圍）'}，長期記憶與人格已無縫保留。`;
}

export const baseName = 'provider';

export function buildData(commandName: string) {
    return new SlashCommandBuilder()
        .setName(commandName)
        .setDescription('查看或切換 AI Agent Provider（Antigravity / Claude Code / Codex）')
        .addStringOption(opt =>
            opt
                .setName('name')
                .setDescription('欲切換的 Provider')
                .addChoices(
                    { name: 'Google Antigravity', value: 'antigravity' },
                    { name: 'Anthropic Claude Code', value: 'claude' },
                    { name: 'OpenAI Codex', value: 'codex' },
                )
                .setRequired(false),
        )
        .addBooleanOption(opt =>
            opt.setName('global').setDescription('是否同步設為全域預設（需全域管理員）').setRequired(false),
        );
}

export async function execute(
    interaction: ChatInputCommandInteraction,
    ctx: ProviderCommandContext,
): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const auth = resolveInteractionAuth(interaction, ctx.config.security.adminUserIds);
    const name = interaction.options.getString('name') as ProviderId | null;
    const globalSwitch = interaction.options.getBoolean('global') ?? false;
    const message = executeProviderAction(ctx, auth, scope, name ?? undefined, globalSwitch);
    await interaction.reply({ content: message.slice(0, 1980), flags: MessageFlags.Ephemeral });
}

export default { baseName, ephemeral: true, buildData, execute } satisfies CommandDefinition<ProviderCommandContext>;
