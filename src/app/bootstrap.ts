import {
    Client,
    Collection,
    Events,
    GatewayIntentBits,
    Partials,
} from 'discord.js';
import type { CommandSyncRestClient } from '../features/multiBackend/api.js';
import { loadConfig, type AppConfig } from '../shared/config/index.js';
import {
    ConfigurationError,
    createWinstonLogger,
    type AppLogger,
} from '../shared/logging/index.js';
import { loadCommands, syncApplicationCommands } from './commandLoader.js';
import { registerInteractions } from './interactions.js';
import { acquireLockfile } from './lockfile.js';
import { registerMessageRouter } from './messageRouter.js';
import { createAppRuntime, type AppRuntime } from './runtime.js';

export interface StartBotOptions {
    config?: AppConfig;
    logger?: AppLogger;
    runtime?: AppRuntime;
    clientFactory?: () => Client;
    restClient?: CommandSyncRestClient;
    handleSignals?: boolean;
    acquireLock?: boolean;
    syncCommands?: boolean;
    signal?: AbortSignal;
}

export interface StartedBot {
    client: Client;
    runtime: AppRuntime;
    stop: () => Promise<void>;
}

/**
 * Starts the Discord AI chat bot with abortable startup, idempotent graceful shutdown,
 * non-destructive command sync, and zero interference with shared-token Bot presence/voice.
 */
export async function startBot(options: StartBotOptions = {}): Promise<StartedBot> {
    options.signal?.throwIfAborted();

    const config = options.config ?? loadConfig();
    if (!config.discord.token) {
        throw new ConfigurationError('DISCORD_TOKEN is required to start the Discord bot.');
    }

    const logger =
        options.logger ??
        createWinstonLogger({
            level: config.logging.level,
            logDir: config.paths.logDir,
            enableFile: config.logging.enableFile,
        });

    const releaseLock = options.acquireLock === false ? () => {} : acquireLockfile(config.paths.dataDir);
    const runtime = options.runtime ?? createAppRuntime({ config, logger });

    // Minimal intents only — intentionally omits GuildVoiceStates and never modifies Presence/avatar/voice!
    const client =
        options.clientFactory?.() ??
        new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.MessageContent,
            ],
            partials: [Partials.Channel, Partials.Message],
        });
    client.commands = new Collection();

    const disposers: Array<() => Promise<void> | void> = [
        registerInteractions(client, runtime),
        registerMessageRouter(client, runtime),
    ];

    const onReady = (ready: Client<true>): void => {
        logger.info(`Ready! Logged in as ${ready.user.tag}`, {
            botId: ready.user.id,
            guildCount: ready.guilds.cache.size,
        });
    };
    client.once(Events.ClientReady, onReady);

    let stopped = false;
    let stopPromise: Promise<void> | null = null;
    let rejectStartup: ((reason: unknown) => void) | undefined;

    const stop = (): Promise<void> => {
        if (stopPromise) return stopPromise;
        stopped = true;
        options.signal?.removeEventListener('abort', onAbortSignal);
        client.off(Events.ClientReady, onReady);
        process.off('SIGTERM', onProcessSignal);
        process.off('SIGINT', onProcessSignal);

        rejectStartup?.(options.signal?.aborted ? options.signal.reason : new Error('Bot startup stopped.'));

        stopPromise = (async () => {
            const steps: Array<() => Promise<void> | void> = [
                ...disposers,
                () => runtime.stop(),
                async () => {
                    await client.destroy();
                },
                () => releaseLock(),
            ];
            for (const step of steps) {
                try {
                    await step();
                } catch (error) {
                    logger.error('Error during bot shutdown step', error);
                }
            }
        })();
        return stopPromise;
    };

    const onAbortSignal = (): void => {
        void stop();
    };
    const onProcessSignal = (): void => {
        void stop();
    };

    const interrupted = new Promise<never>((_resolve, reject) => {
        rejectStartup = reject;
    });
    options.signal?.addEventListener('abort', onAbortSignal, { once: true });
    if (options.handleSignals !== false) {
        process.once('SIGTERM', onProcessSignal);
        process.once('SIGINT', onProcessSignal);
    }

    const ensureRunning = (): void => {
        options.signal?.throwIfAborted();
        if (stopped) throw new Error('Bot startup stopped.');
    };

    const startup = async (): Promise<void> => {
        ensureRunning();
        await runtime.start();
        ensureRunning();

        const loadedCommands = await loadCommands(client, {
            commandPrefix: config.discord.commandPrefix,
        });
        ensureRunning();

        if (options.syncCommands !== false) {
            await syncApplicationCommands(runtime, loadedCommands, {
                restClient: options.restClient,
                signal: options.signal,
            });
        }
        ensureRunning();

        await client.login(config.discord.token);
        ensureRunning();
    };

    try {
        await Promise.race([startup(), interrupted]);
    } catch (error) {
        await stop();
        throw error;
    } finally {
        rejectStartup = undefined;
    }

    return { client, runtime, stop };
}
