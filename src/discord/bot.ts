import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  REST,
  Routes,
  type ChatInputCommandInteraction,
  type Message,
  type SendableChannels,
} from 'discord.js';
import type { BotEngine, OutboundReplyAdapter } from '../app/bot-engine.js';
import type { ProviderId, ReasoningEffort } from '../config/schema.js';
import type { PersonaFileName } from '../persona/persona-manager.js';
import {
  makeChannelScope,
  makeDmScope,
  makeThreadScope,
  type ConversationScope,
} from '../security/scope.js';
import { buildSlashCommands } from './commands.js';

export class DiscordBot {
  public readonly client: Client;

  constructor(private readonly engine: BotEngine) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    this.bindEvents();
  }

  public async start(): Promise<void> {
    if (!this.engine.config.discord.token) {
      throw new Error('DISCORD_TOKEN is required to start the Discord bot.');
    }
    await this.engine.start();
    if (this.engine.config.discord.clientId) {
      await this.registerSlashCommands();
    }
    await this.client.login(this.engine.config.discord.token);
  }

  public async stop(): Promise<void> {
    await this.engine.stop();
    await this.client.destroy();
  }

  public async registerSlashCommands(): Promise<void> {
    const rest = new REST({ version: '10' }).setToken(this.engine.config.discord.token);
    const body = buildSlashCommands();
    const clientId = this.engine.config.discord.clientId;
    const devGuildId = this.engine.config.discord.devGuildId;

    if (devGuildId) {
      await rest.put(Routes.applicationGuildCommands(clientId, devGuildId), { body });
      this.engine.logger.info('Registered guild slash commands', { devGuildId, count: body.length });
    } else {
      await rest.put(Routes.applicationCommands(clientId), { body });
      this.engine.logger.info('Registered global slash commands', { count: body.length });
    }
  }

  private bindEvents(): void {
    this.client.once(Events.ClientReady, (readyClient) => {
      this.engine.logger.info('Discord client logged in', {
        botTag: readyClient.user.tag,
        botId: readyClient.user.id,
        guildCount: readyClient.guilds.cache.size,
      });
    });

    this.client.on(Events.MessageCreate, (msg) => {
      void this.handleMessageCreate(msg).catch((err) => {
        this.engine.logger.error('Unhandled error in MessageCreate', { err });
      });
    });

    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      void this.handleSlashCommand(interaction).catch((err) => {
        this.engine.logger.error('Unhandled error in SlashCommand', { err });
      });
    });
  }

  private async handleMessageCreate(msg: Message): Promise<void> {
    const botId = this.client.user?.id;
    if (!botId) return;
    if (msg.author.bot || msg.author.id === botId) return;

    const scope = resolveMessageScope(msg);
    const mentionsBot = msg.mentions.users.has(botId);
    const mentionsOtherHumans = msg.mentions.users.some(
      (u) => u.id !== botId && !u.bot,
    );

    let repliesToBot = false;
    let replyToSummary: string | undefined;
    if (msg.reference?.messageId) {
      try {
        const ref = await msg.fetchReference();
        repliesToBot = ref.author.id === botId;
        replyToSummary = `${ref.member?.displayName ?? ref.author.displayName}: ${ref.content.slice(0, 80)}`;
      } catch {
        // Referenced message deleted or inaccessible
      }
    }

    const channel = msg.channel as SendableChannels;
    const adapter = createChannelAdapter(channel);

    const attachmentHints =
      msg.attachments.size > 0
        ? `\n[附件: ${[...msg.attachments.values()].map((a) => a.name ?? 'file').join(', ')}]`
        : '';

    const cleanContent = `${msg.content}${attachmentHints}`.trim();
    const channelName = 'name' in msg.channel && typeof msg.channel.name === 'string'
      ? msg.channel.name
      : undefined;

    await this.engine.handleIncomingMessage({
      messageId: msg.id,
      scope,
      authorId: msg.author.id,
      authorName: msg.member?.displayName ?? msg.author.displayName ?? msg.author.username,
      authorIsBot: msg.author.bot,
      content: cleanContent,
      mentionsBot,
      mentionsOtherHumans,
      repliesToBot,
      mentionedUserIds: [...msg.mentions.users.keys()],
      replyToMessageId: msg.reference?.messageId,
      replyToSummary,
      guildName: msg.guild?.name,
      channelName,
      nowMs: msg.createdTimestamp || Date.now(),
      adapter,
    });
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const scope = resolveInteractionScope(interaction);
    const isGuildAdmin = Boolean(
      interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.Administrator),
    );
    const auth = {
      userId: interaction.user.id,
      isGuildAdmin,
      adminUserIds: this.engine.config.security.adminUserIds,
    };

    const ephemeralCommands = new Set(['memory', 'persona', 'status']);
    const flags = ephemeralCommands.has(interaction.commandName)
      ? MessageFlags.Ephemeral
      : undefined;

    let result: { ok: boolean; message: string };

    switch (interaction.commandName) {
      case 'provider': {
        const name = interaction.options.getString('name') as ProviderId | null;
        const globalSwitch = interaction.options.getBoolean('global') ?? false;
        result = this.engine.cmdProvider(auth, scope, name ?? undefined, globalSwitch);
        break;
      }
      case 'model': {
        const name = interaction.options.getString('name') ?? undefined;
        const effort = (interaction.options.getString('effort') as ReasoningEffort | null) ?? undefined;
        result = await this.engine.cmdModel(auth, scope, name, effort);
        break;
      }
      case 'status': {
        result = this.engine.cmdStatus(scope);
        break;
      }
      case 'reset': {
        result = this.engine.cmdReset(scope, interaction.user.id);
        break;
      }
      case 'stop': {
        result = this.engine.cmdStop(scope);
        break;
      }
      case 'memory': {
        const sub = interaction.options.getSubcommand();
        if (sub === 'show') {
          const limit = interaction.options.getInteger('limit') ?? 15;
          result = this.engine.cmdMemoryShow(scope, limit);
        } else if (sub === 'add') {
          const content = interaction.options.getString('content', true);
          result = this.engine.cmdMemoryAdd(
            scope,
            interaction.user.id,
            interaction.user.displayName ?? interaction.user.username,
            content,
          );
        } else if (sub === 'forget') {
          const target = interaction.options.getString('target', true);
          result = this.engine.cmdMemoryForget(auth, scope, target);
        } else if (sub === 'disable') {
          result = this.engine.cmdMemoryTogglePersonal(
            scope,
            interaction.user.id,
            interaction.user.displayName ?? interaction.user.username,
            true,
          );
        } else {
          result = this.engine.cmdMemoryTogglePersonal(
            scope,
            interaction.user.id,
            interaction.user.displayName ?? interaction.user.username,
            false,
          );
        }
        break;
      }
      case 'persona': {
        const sub = interaction.options.getSubcommand() as 'show' | 'reload' | 'set';
        const file = (interaction.options.getString('file') as PersonaFileName | null) ?? undefined;
        const content = interaction.options.getString('content') ?? undefined;
        result = this.engine.cmdPersona(auth, sub, file, content);
        break;
      }
      case 'proactive': {
        const action = interaction.options.getString('action', true) as 'status' | 'on' | 'off';
        result = this.engine.cmdProactive(auth, scope, action);
        break;
      }
      default:
        result = { ok: false, message: '未知的指令。' };
    }

    await interaction.reply({
      content: result.message.slice(0, 1980),
      flags,
    });
  }
}

function createChannelAdapter(channel: SendableChannels): OutboundReplyAdapter {
  return {
    startTyping: () => {
      void channel.sendTyping().catch(() => {});
      const timer = setInterval(() => {
        void channel.sendTyping().catch(() => {});
      }, 8000);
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

function resolveMessageScope(msg: Message): ConversationScope {
  if (!msg.guildId || msg.channel.type === ChannelType.DM) {
    return makeDmScope(msg.author.id);
  }
  if (msg.channel.isThread()) {
    return makeThreadScope(msg.guildId, msg.channelId, msg.channel.parentId ?? undefined);
  }
  return makeChannelScope(msg.guildId, msg.channelId);
}

function resolveInteractionScope(interaction: ChatInputCommandInteraction): ConversationScope {
  if (!interaction.guildId || !interaction.channel || interaction.channel.type === ChannelType.DM) {
    return makeDmScope(interaction.user.id);
  }
  if (interaction.channel.isThread()) {
    return makeThreadScope(
      interaction.guildId,
      interaction.channelId,
      interaction.channel.parentId ?? undefined,
    );
  }
  return makeChannelScope(interaction.guildId, interaction.channelId);
}
