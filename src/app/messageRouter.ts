import { Events, type Client, type Message, type SendableChannels } from 'discord.js';
import {
    analyzeIncomingTriggers,
    evaluateScopePolicy,
    type OutboundReplyAdapter,
} from '../features/chat/api.js';
import { resolveMessageScope } from '../shared/discord/scopeResolver.js';
import type { AppRuntime } from './runtime.js';

const registrations = new WeakMap<Client, () => void>();

export function createChannelAdapter(channel: SendableChannels): OutboundReplyAdapter {
    return {
        startTyping: () => {
            void channel.sendTyping().catch(() => {});
            const timer = setInterval(() => {
                void channel.sendTyping().catch(() => {});
            }, 8500);
            timer.unref();
            return () => clearInterval(timer);
        },
        sendBubble: async (text, options) => {
            const sent = await channel.send({
                content: text,
                reply: options.replyToMessageId
                    ? { messageReference: options.replyToMessageId, failIfNotExists: false }
                    : undefined,
                allowedMentions: { parse: [] },
            });
            return sent.id;
        },
    };
}

export async function routeIncomingDiscordMessage(
    client: Client,
    runtime: AppRuntime,
    msg: Message,
): Promise<boolean> {
    const botId = client.user?.id;
    if (!botId) return false;
    if (msg.author.bot || msg.author.id === botId) return false;

    const scope = resolveMessageScope(msg);

    // Pre-archive & pre-REST scope allowlist check
    const policy = evaluateScopePolicy(scope, runtime.config.discord, runtime.config.security);
    if (!policy.allowed) {
        return false;
    }

    const attachmentHints =
        msg.attachments.size > 0
            ? `\n[附件: ${[...msg.attachments.values()].map(a => a.name ?? 'file').join(', ')}]`
            : '';
    const cleanContent = `${msg.content}${attachmentHints}`.trim();

    let replyAuthorId: string | undefined;
    let replyToSummary: string | undefined;
    const replyToMessageId = msg.reference?.messageId;

    if (replyToMessageId) {
        try {
            const ref = await msg.fetchReference();
            replyAuthorId = ref.author.id;
            replyToSummary = `${ref.member?.displayName ?? ref.author.displayName}: ${ref.content.slice(0, 80)}`;
        } catch {
            // Referenced message may be deleted or inaccessible; fallback cleanly
        }
    }

    const mentionedUsers = [...msg.mentions.users.values()];
    const mentionedUserIds = mentionedUsers.map(u => u.id);
    const mentionedHumanIds = mentionedUsers.filter(u => !u.bot).map(u => u.id);

    const triggers = analyzeIncomingTriggers({
        content: msg.content,
        botId,
        mentionedUserIds,
        mentionedHumanIds,
        replyToMessageId,
        replyAuthorId,
        isOwnedOutboundMessage: id => runtime.outboundMessages.isOwnedMessage(id),
    });

    const channel = msg.channel as SendableChannels;
    const adapter = createChannelAdapter(channel);
    const channelName =
        'name' in msg.channel && typeof msg.channel.name === 'string'
            ? msg.channel.name
            : undefined;

    await runtime.conversation.handleIncomingMessage({
        messageId: msg.id,
        scope,
        authorId: msg.author.id,
        authorName: msg.member?.displayName ?? msg.author.displayName ?? msg.author.username,
        authorIsBot: msg.author.bot,
        content: cleanContent,
        mentionsBot: triggers.explicitBotMention,
        mentionsOtherHumans: triggers.mentionsOtherHumans,
        repliesToBot: triggers.repliesToOwnedAi,
        suppressImplicitTrigger: triggers.suppressImplicitTrigger,
        mentionedUserIds,
        replyToMessageId,
        replyToSummary,
        guildName: msg.guild?.name,
        channelName,
        nowMs: msg.createdTimestamp || runtime.now(),
        adapter,
    });

    return true;
}

export function registerMessageRouter(client: Client, runtime: AppRuntime): () => void {
    const existing = registrations.get(client);
    if (existing) return existing;

    let disposed = false;
    const listener = (msg: Message): void => {
        if (disposed) return;
        void routeIncomingDiscordMessage(client, runtime, msg).catch(error => {
            if (!disposed) {
                runtime.logger.error('Unhandled error in MessageCreate router', error);
            }
        });
    };

    client.on(Events.MessageCreate, listener);

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        client.off(Events.MessageCreate, listener);
        registrations.delete(client);
    };

    registrations.set(client, dispose);
    return dispose;
}
