import { EventEmitter } from 'node:events';
import { ChannelType, Collection, Events, type Client, type Interaction, type Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { loadCommands, syncApplicationCommands } from '../src/app/commandLoader.js';
import { registerInteractions } from '../src/app/interactions.js';
import { routeIncomingDiscordMessage } from '../src/app/messageRouter.js';
import { analyzeIncomingTriggers } from '../src/features/chat/api.js';
import {
    syncOwnedCommands,
    type CommandSyncRestClient,
    type RemoteApplicationCommand,
} from '../src/features/multiBackend/api.js';
import { MockProvider } from '../src/features/providers/api.js';
import { isOwnedCustomId, makeOwnedCustomId } from '../src/shared/discord/command.js';
import { ConfigurationError, createMemoryLogger } from '../src/shared/logging/index.js';
import { makeChannelScope } from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

function createFakeDiscordRest(initialRemote: RemoteApplicationCommand[] = []): {
    rest: CommandSyncRestClient & { put?: ReturnType<typeof vi.fn> };
    remote: Map<string, RemoteApplicationCommand>;
    calls: Array<{ method: string; route: string }>;
} {
    const remote = new Map<string, RemoteApplicationCommand>();
    for (const cmd of initialRemote) remote.set(cmd.id, { ...cmd });
    const calls: Array<{ method: string; route: string }> = [];
    let nextId = 1000;

    const rest: CommandSyncRestClient & { put?: ReturnType<typeof vi.fn> } = {
        get: vi.fn(async (route: `/${string}`) => {
            calls.push({ method: 'GET', route });
            return [...remote.values()];
        }),
        post: vi.fn(async (route: `/${string}`, options: { body: unknown }) => {
            calls.push({ method: 'POST', route });
            const body = options.body as { name: string; description?: string };
            const id = String(++nextId);
            const created: RemoteApplicationCommand = { id, name: body.name, description: body.description };
            remote.set(id, created);
            return created;
        }),
        patch: vi.fn(async (route: `/${string}`, options: { body: unknown }) => {
            calls.push({ method: 'PATCH', route });
            const id = route.split('/').at(-1)!;
            const body = options.body as { name: string; description?: string };
            const updated: RemoteApplicationCommand = { id, name: body.name, description: body.description };
            remote.set(id, updated);
            return updated;
        }),
        delete: vi.fn(async (route: `/${string}`) => {
            calls.push({ method: 'DELETE', route });
            const id = route.split('/').at(-1)!;
            remote.delete(id);
            return undefined;
        }),
        put: vi.fn(() => {
            throw new Error('Forbidden bulk REST.put called!');
        }),
    };

    return { rest, remote, calls };
}

describe('Multi-Backend Shared Discord Bot Token Coexistence', () => {
    it('Non-destructive command sync preserves foreign commands, supports prefix, skips unchanged, and only deletes owned commands', async () => {
        const h = createTestHarness({
            discordOverrides: {
                clientId: '999999999999999999',
                commandScope: 'global',
                commandOwnerId: 'ai-chat-backend',
                commandSyncDelayMs: 0,
            },
        });
        const foreignCommands: RemoteApplicationCommand[] = [
            { id: 'foreign-1', name: 'play', description: 'External backend command A' },
            { id: 'foreign-2', name: 'queue', description: 'External backend command B' },
        ];
        const fake = createFakeDiscordRest(foreignCommands);
        const commands = await loadCommands(undefined, { commandPrefix: '' });

        // First sync: creates all 8 AI commands without touching foreign-1 or foreign-2 and without calling REST.put
        const [report1] = await syncApplicationCommands(h.runtime, commands, { restClient: fake.rest });
        expect(fake.rest.put).not.toHaveBeenCalled();
        expect(report1!.created).toHaveLength(8);
        expect(report1!.conflicts).toHaveLength(0);
        expect(fake.remote.has('foreign-1')).toBe(true);
        expect(fake.remote.has('foreign-2')).toBe(true);

        // Second sync with identical definitions: ZERO PATCH/POST/DELETE calls (conserves shared REST rate limit!)
        fake.calls.length = 0;
        const [report2] = await syncApplicationCommands(h.runtime, commands, { restClient: fake.rest });
        expect(report2!.unchanged).toHaveLength(8);
        expect(report2!.created).toHaveLength(0);
        expect(report2!.updated).toHaveLength(0);
        expect(fake.calls.map(c => c.method)).toEqual(['GET']);

        // Third sync removing one of our commands (e.g. 'proactive') and updating one ('status'):
        // deletes ONLY our removed command, patches ONLY our updated command, NEVER touches foreign-1/foreign-2!
        const subset = new Collection(commands);
        subset.delete('proactive');
        const statusCmd = subset.get('status')!;
        const modifiedStatus = {
            ...statusCmd,
            data: {
                name: 'status',
                toJSON: () => ({ ...statusCmd.data.toJSON(), description: 'Updated description' }),
            },
        };
        subset.set('status', modifiedStatus);

        const [report3] = await syncApplicationCommands(h.runtime, subset, { restClient: fake.rest });
        expect(report3!.updated).toEqual(['status']);
        expect(report3!.deleted).toEqual(['proactive']);
        expect(fake.remote.has('foreign-1')).toBe(true);
        expect(fake.remote.has('foreign-2')).toBe(true);

        // Optional commandPrefix avoids naming collisions cleanly
        const prefixed = await loadCommands(undefined, { commandPrefix: 'ai-' });
        expect(prefixed.has('ai-status')).toBe(true);
        expect(prefixed.has('ai-memory')).toBe(true);

        await h.cleanup();
    });

    it('Refuses to overwrite same-name unowned remote commands and reports diagnostics (skip & abort modes)', async () => {
        const h = createTestHarness({
            discordOverrides: {
                clientId: '999999999999999999',
                devGuildId: '555555555555555555',
                commandScope: 'guild',
                commandOwnerId: 'ai-chat-backend',
                commandConflictPolicy: 'skip',
                commandSyncDelayMs: 0,
            },
        });

        // Another backend already owns `/status` and `/stop` on this guild!
        const fake = createFakeDiscordRest([
            { id: 'ext-status-id', name: 'status', description: 'Other backend status' },
            { id: 'ext-stop-id', name: 'stop', description: 'Other backend stop' },
        ]);
        const memLogger = createMemoryLogger();
        const commands = await loadCommands(undefined, { commandPrefix: '' });
        const desired = [...commands.values()].map(c => ({
            baseName: c.baseName,
            name: c.name,
            body: c.data.toJSON(),
        }));

        // Policy = 'skip': refuses to overwrite `/status` and `/stop`, creates remaining 6 cleanly!
        const report = await syncOwnedCommands({
            rest: fake.rest,
            clientId: '999999999999999999',
            target: { type: 'guild', guildId: '555555555555555555' },
            ownerInstanceId: 'ai-chat-backend',
            commands: desired,
            ownershipStore: h.runtime.commandOwnership,
            conflictPolicy: 'skip',
            logger: memLogger,
        });

        expect(report.conflicts.map(c => c.commandName).sort()).toEqual(['status', 'stop']);
        expect(report.created).toHaveLength(6);
        // Foreign commands were NOT overwritten!
        expect(fake.remote.get('ext-status-id')?.description).toBe('Other backend status');
        expect(fake.remote.get('ext-stop-id')?.description).toBe('Other backend stop');
        expect(memLogger.entries.some(e => e.level === 'warn' && e.message.includes('DISCORD_COMMAND_PREFIX'))).toBe(true);

        // Policy = 'abort': refuses to overwrite AND throws ConfigurationError with diagnostics!
        await expect(
            syncOwnedCommands({
                rest: fake.rest,
                clientId: '999999999999999999',
                target: { type: 'guild', guildId: '555555555555555555' },
                ownerInstanceId: 'ai-chat-backend',
                commands: desired,
                ownershipStore: h.runtime.commandOwnership,
                conflictPolicy: 'abort',
                logger: memLogger,
            }),
        ).rejects.toThrow(ConfigurationError);

        await h.cleanup();
    });

    it('Unknown Slash Commands, Autocomplete, Buttons, Select Menus, and Modals produce ZERO side effects', async () => {
        const h = createTestHarness();
        const client = new EventEmitter() as unknown as Client;
        client.commands = await loadCommands(undefined, { commandPrefix: '' });
        const dispose = registerInteractions(client, h.runtime);
        const flush = () => new Promise(resolve => setImmediate(resolve));

        // 1. Unknown Slash Command belonging to another backend (e.g., /externalcmd)
        const unknownSlash = {
            commandName: 'externalcmd',
            user: { id: 'u1', tag: 'user#0001' },
            isChatInputCommand: () => true,
            isAutocomplete: () => false,
            isRepliable: () => true,
            replied: false,
            deferred: false,
            reply: vi.fn(async () => {}),
            deferReply: vi.fn(async () => {}),
            followUp: vi.fn(async () => {}),
        };
        client.emit(Events.InteractionCreate, unknownSlash as unknown as Interaction);
        await flush();
        expect(unknownSlash.reply).not.toHaveBeenCalled();
        expect(unknownSlash.deferReply).not.toHaveBeenCalled();
        expect(unknownSlash.followUp).not.toHaveBeenCalled();

        // 2. Unknown Autocomplete belonging to another backend
        const unknownAuto = {
            commandName: 'externalcmd',
            isChatInputCommand: () => false,
            isAutocomplete: () => true,
            isRepliable: () => false,
            respond: vi.fn(async () => {}),
        };
        client.emit(Events.InteractionCreate, unknownAuto as unknown as Interaction);
        await flush();
        expect(unknownAuto.respond).not.toHaveBeenCalled();

        // 3. Unknown Button / Select Menu / Modal with foreign customId prefix
        const unknownButton = {
            customId: 'otherbackend:panel:next',
            isChatInputCommand: () => false,
            isAutocomplete: () => false,
            isRepliable: () => true,
            replied: false,
            deferred: false,
            reply: vi.fn(async () => {}),
            deferUpdate: vi.fn(async () => {}),
            update: vi.fn(async () => {}),
        };
        client.emit(Events.InteractionCreate, unknownButton as unknown as Interaction);
        await flush();
        expect(unknownButton.reply).not.toHaveBeenCalled();
        expect(unknownButton.deferUpdate).not.toHaveBeenCalled();
        expect(unknownButton.update).not.toHaveBeenCalled();

        // Owned customId helper sanity check
        const ownedId = makeOwnedCustomId(h.config.discord.interactionNamespace, 'memory', 'confirm', '123');
        expect(isOwnedCustomId(ownedId, h.config.discord.interactionNamespace)).toBe(true);
        expect(isOwnedCustomId('otherbackend:panel:next', h.config.discord.interactionNamespace)).toBe(false);

        // 4. Owned Slash Command (`/status`) with verified persistent ownership executes cleanly
        h.runtime.commandOwnership.upsert({
            scopeKey: 'global',
            commandName: 'status',
            baseName: 'status',
            discordCommandId: 'owned-status-id',
            ownerInstanceId: h.config.discord.commandOwnerId,
            applicationId: h.config.discord.clientId || 'app-owned',
            definitionHash: 'hash-status',
        });
        const ownedSlash = {
            commandId: 'owned-status-id',
            commandName: 'status',
            commandGuildId: null,
            applicationId: h.config.discord.clientId || 'app-owned',
            guildId: '100000000000000001',
            channelId: '200000000000000001',
            channel: { type: ChannelType.GuildText, isThread: () => false },
            user: { id: 'u1', tag: 'user#0001' },
            memberPermissions: null,
            isChatInputCommand: () => true,
            isAutocomplete: () => false,
            isRepliable: () => true,
            replied: false,
            deferred: false,
            reply: vi.fn(async () => {}),
            followUp: vi.fn(async () => {}),
        };
        client.emit(Events.InteractionCreate, ownedSlash as unknown as Interaction);
        await flush();
        expect(ownedSlash.reply).toHaveBeenCalledTimes(1);

        dispose();
        await h.cleanup();
    });

    it('Runtime Interaction Router strictly verifies commandId, scope, applicationId, and scope policy (zero execution on foreign same-name commands)', async () => {
        const h = createTestHarness({
            discordOverrides: {
                clientId: 'app-primary',
                devGuildId: 'guild-1',
                commandScope: 'guild',
                commandOwnerId: 'ai-backend-1',
                commandConflictPolicy: 'skip',
                commandSyncDelayMs: 0,
                allowedGuildIds: ['guild-1'],
                allowedChannelIds: ['chan-allowed'],
            },
            adminUserIds: ['global-admin'],
        });
        const client = new EventEmitter() as unknown as Client;
        const commands = await loadCommands(undefined, { commandPrefix: '' });
        client.commands = commands;

        // Simulate another backend owning `/status` on guild-1 while we sync the remaining commands
        const fake = createFakeDiscordRest([
            { id: 'foreign-status-id', name: 'status', description: 'Foreign status command' },
        ]);
        const [report] = await syncApplicationCommands(h.runtime, commands, { restClient: fake.rest });
        expect(report!.conflicts.map(c => c.commandName)).toEqual(['status']);
        const ourStopId = h.runtime.commandOwnership.get('guild:guild-1', 'stop')?.discordCommandId;
        expect(ourStopId).toBeTruthy();

        const dispose = registerInteractions(client, h.runtime);
        const flush = () => new Promise(resolve => setImmediate(resolve));

        const makeSlash = (overrides: Record<string, unknown>) => ({
            commandId: ourStopId,
            commandName: 'stop',
            commandGuildId: 'guild-1',
            applicationId: 'app-primary',
            guildId: 'guild-1',
            channelId: 'chan-allowed',
            channel: { type: ChannelType.GuildText, isThread: () => false },
            user: { id: 'u1', tag: 'user#0001' },
            memberPermissions: null,
            isChatInputCommand: () => true,
            isAutocomplete: () => false,
            isRepliable: () => true,
            replied: false,
            deferred: false,
            reply: vi.fn(async () => {}),
            deferReply: vi.fn(async () => {}),
            followUp: vi.fn(async () => {}),
            ...overrides,
        });

        // 1. Conflicting skipped `/status` invoked with foreign commandId -> ZERO reply, ZERO execution!
        const foreignStatus = makeSlash({
            commandId: 'foreign-status-id',
            commandName: 'status',
            commandGuildId: 'guild-1',
        });
        client.emit(Events.InteractionCreate, foreignStatus as unknown as Interaction);
        await flush();
        expect(foreignStatus.reply).not.toHaveBeenCalled();
        expect(foreignStatus.deferReply).not.toHaveBeenCalled();

        // 2. Same commandName & commandId but WRONG scope (global instead of guild:guild-1) -> ZERO reply!
        const wrongScopeStop = makeSlash({
            commandId: ourStopId,
            commandName: 'stop',
            commandGuildId: null,
        });
        client.emit(Events.InteractionCreate, wrongScopeStop as unknown as Interaction);
        await flush();
        expect(wrongScopeStop.reply).not.toHaveBeenCalled();

        // 3. Same commandName & commandId but WRONG applicationId -> ZERO reply!
        const wrongAppStop = makeSlash({
            commandId: ourStopId,
            commandName: 'stop',
            applicationId: 'app-different',
        });
        client.emit(Events.InteractionCreate, wrongAppStop as unknown as Interaction);
        await flush();
        expect(wrongAppStop.reply).not.toHaveBeenCalled();

        // 4. Autocomplete for same-name command with foreign commandId -> ZERO respond!
        const autoHandler = vi.fn(async () => {});
        const statusDef = commands.get('status')!;
        commands.set('status', { ...statusDef, handleAutocomplete: autoHandler });
        const foreignAuto = {
            commandId: 'foreign-status-id',
            commandName: 'status',
            commandGuildId: 'guild-1',
            applicationId: 'app-primary',
            guildId: 'guild-1',
            channelId: 'chan-allowed',
            channel: { type: ChannelType.GuildText, isThread: () => false },
            user: { id: 'u1', tag: 'user#0001' },
            memberPermissions: null,
            isChatInputCommand: () => false,
            isAutocomplete: () => true,
            isRepliable: () => false,
            respond: vi.fn(async () => {}),
        };
        client.emit(Events.InteractionCreate, foreignAuto as unknown as Interaction);
        await flush();
        expect(autoHandler).not.toHaveBeenCalled();

        // 5. Owned `/stop` in DISALLOWED channel -> blocked for regular user, allowed for Global Admin!
        const disallowedChanUser = makeSlash({ channelId: 'chan-other', user: { id: 'u1', tag: 'u1#0001' } });
        client.emit(Events.InteractionCreate, disallowedChanUser as unknown as Interaction);
        await flush();
        expect(disallowedChanUser.reply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('未開放') }),
        );

        const disallowedChanAdmin = makeSlash({
            channelId: 'chan-other',
            user: { id: 'global-admin', tag: 'admin#0001' },
        });
        client.emit(Events.InteractionCreate, disallowedChanAdmin as unknown as Interaction);
        await flush();
        expect(disallowedChanAdmin.reply).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('生成任務') }),
        );

        // 6. Owned `/stop` in allowed channel executes cleanly!
        const allowedStop = makeSlash({});
        client.emit(Events.InteractionCreate, allowedStop as unknown as Interaction);
        await flush();
        expect(allowedStop.reply).toHaveBeenCalledTimes(1);

        dispose();
        await h.cleanup();
    });

    it('Distinguishes active @mention vs reply auto-mention and ignores replies to other shared-token backends', async () => {
        const codex = new MockProvider({
            id: 'codex',
            responder: (_req, meta) =>
                meta.callIndex === 0 ? '嗨嗨我在喔，找我有什麼事？' : '今晚推薦去吃博多豚骨拉麵！',
        });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            rng: () => 0.99,
        });

        const sharedBotId = '888888888888888888';
        const guildId = '100000000000000050';
        const channelId = '200000000000000050';

        // Pure trigger analysis verification
        const replyToForeign = analyzeIncomingTriggers({
            content: '這則訊息不是對 AI 說的',
            botId: sharedBotId,
            mentionedUserIds: [sharedBotId], // Discord auto-adds sharedBotId because user replied with ping ON!
            mentionedHumanIds: [],
            replyToMessageId: 'foreign-backend-msg-1',
            replyAuthorId: sharedBotId,
            isOwnedOutboundMessage: id => h.runtime.outboundMessages.isOwnedMessage(id),
        });
        expect(replyToForeign.explicitBotMention).toBe(false);
        expect(replyToForeign.repliesToOwnedAi).toBe(false);
        expect(replyToForeign.repliesToForeignSharedBot).toBe(true);
        expect(replyToForeign.suppressImplicitTrigger).toBe(true);

        // End-to-end MessageRouter test: user replies to foreign backend's message (sharing same botId!)
        const sentPayloads: string[] = [];
        const fakeClient = { user: { id: sharedBotId } } as unknown as Client;
        const makeDiscordMsg = (opts: {
            id: string;
            content: string;
            replyToId?: string;
            replyAuthorId?: string;
            mentionedUsers?: Array<{ id: string; bot: boolean }>;
        }): Message => {
            const usersMap = new Map((opts.mentionedUsers ?? []).map(u => [u.id, u]));
            return {
                id: opts.id,
                guildId,
                channelId,
                guild: { name: 'SharedGuild' },
                channel: {
                    type: ChannelType.GuildText,
                    name: 'general',
                    isThread: () => false,
                    sendTyping: async () => {},
                    send: async (payload: { content: string }) => {
                        sentPayloads.push(payload.content);
                        return { id: `ai-sent-${sentPayloads.length}` };
                    },
                },
                author: { id: 'user-1', bot: false, displayName: '阿明', username: 'aming' },
                member: { displayName: '阿明' },
                content: opts.content,
                attachments: new Map(),
                mentions: { users: usersMap },
                reference: opts.replyToId ? { messageId: opts.replyToId } : null,
                fetchReference: async () => ({
                    author: { id: opts.replyAuthorId ?? sharedBotId, displayName: 'SharedBot' },
                    member: { displayName: 'SharedBot' },
                    content: 'Some message from another backend',
                }),
                createdTimestamp: 1_700_000_000_000,
            } as unknown as Message;
        };

        // Case 1: User replies to foreign backend message (same Bot ID, reply ping ON, NO explicit <@botId>)
        await routeIncomingDiscordMessage(
            fakeClient,
            h.runtime,
            makeDiscordMsg({
                id: 'u-msg-1',
                content: '好的收到，幫我切下一首',
                replyToId: 'foreign-backend-msg-1',
                replyAuthorId: sharedBotId,
                mentionedUsers: [{ id: sharedBotId, bot: true }],
            }),
        );
        expect(codex.calls.length).toBe(0);
        expect(sentPayloads.length).toBe(0);

        // Case 2: User explicitly @mentions bot in text -> AI responds AND persists its outbound message ID!
        await routeIncomingDiscordMessage(
            fakeClient,
            h.runtime,
            makeDiscordMsg({
                id: 'u-msg-2',
                content: `<@${sharedBotId}> 哈囉小光你在嗎`,
                mentionedUsers: [{ id: sharedBotId, bot: true }],
            }),
        );
        expect(codex.calls.length).toBe(1);
        expect(sentPayloads.length).toBe(1);
        expect(h.runtime.outboundMessages.isOwnedMessage('ai-sent-1')).toBe(true);

        // Case 3: User replies to OUR AI message (`ai-sent-1`) even WITHOUT explicit <@botId> -> AI replies!
        await routeIncomingDiscordMessage(
            fakeClient,
            h.runtime,
            makeDiscordMsg({
                id: 'u-msg-3',
                content: '順便問一下今晚吃什麼好？',
                replyToId: 'ai-sent-1',
                replyAuthorId: sharedBotId,
                mentionedUsers: [],
            }),
        );
        expect(codex.calls.length).toBe(2);
        expect(sentPayloads.length).toBe(2);

        // Case 4: Even during active 1:1 follow-up window, replying to a FOREIGN backend message stays silent!
        await routeIncomingDiscordMessage(
            fakeClient,
            h.runtime,
            makeDiscordMsg({
                id: 'u-msg-4',
                content: '小光也不要理這句，這是回覆別的後端的',
                replyToId: 'foreign-backend-msg-2',
                replyAuthorId: sharedBotId,
                mentionedUsers: [{ id: sharedBotId, bot: true }],
            }),
        );
        expect(codex.calls.length).toBe(2);

        await h.cleanup();
    });

    it('Enforces Guild/Channel Allowlist and configurable non-chat filters BEFORE archive, memory, and inference', async () => {
        const codex = new MockProvider({ id: 'codex' });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            discordOverrides: {
                allowedGuildIds: ['guild-allowed'],
                allowedChannelIds: ['chan-allowed'],
                ignoreMessagePrefixes: ['!', '??'],
                ignoreMessagePatterns: ['^\\$admin\\b'],
            },
        });
        const out = createMemoryAdapter();

        // 1. Disallowed guild -> blocked BEFORE archive & memory & inference
        const disallowedGuildScope = makeChannelScope('guild-other', 'chan-allowed');
        const r1 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'allow-1',
            scope: disallowedGuildScope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '@小光 幫我記住我住在台北',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        expect(r1.accepted).toBe(false);
        expect(r1.reason).toBe('guild_not_in_allowlist');
        expect(h.runtime.archive.getRecentByScope(disallowedGuildScope.scopeKey)).toHaveLength(0);
        expect(h.runtime.memoryStore.listVisible(disallowedGuildScope)).toHaveLength(0);

        // 2. Disallowed channel inside allowed guild -> blocked BEFORE archive & memory & inference
        const disallowedChanScope = makeChannelScope('guild-allowed', 'chan-other');
        const r2 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'allow-2',
            scope: disallowedChanScope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '@小光 幫我記住我住在台中',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_001_000,
            adapter: out.adapter,
        });
        expect(r2.accepted).toBe(false);
        expect(r2.reason).toBe('channel_not_in_allowlist');
        expect(h.runtime.archive.getRecentByScope(disallowedChanScope.scopeKey)).toHaveLength(0);

        // 3. Configurable non-chat prefix / regex inside allowed channel -> blocked BEFORE archive & memory & inference
        const allowedScope = makeChannelScope('guild-allowed', 'chan-allowed');
        const r3 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'allow-3',
            scope: allowedScope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '!customcontrol arg1',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_002_000,
            adapter: out.adapter,
        });
        expect(r3.accepted).toBe(false);
        expect(r3.reason).toBe('ignored_message_prefix');

        const r4 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'allow-4',
            scope: allowedScope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '$admin reload',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_003_000,
            adapter: out.adapter,
        });
        expect(r4.accepted).toBe(false);
        expect(r4.reason).toBe('ignored_message_pattern');
        expect(h.runtime.archive.getRecentByScope(allowedScope.scopeKey)).toHaveLength(0);
        expect(codex.calls.length).toBe(0);

        // 4. Normal chat inside allowed guild + allowed channel works!
        const r5 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'allow-5',
            scope: allowedScope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '@小光 哈囉今天過得好嗎',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_004_000,
            adapter: out.adapter,
        });
        expect(r5.accepted).toBe(true);
        expect(codex.calls.length).toBe(1);

        await h.cleanup();
    });
});
