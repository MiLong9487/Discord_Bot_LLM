import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import winston from 'winston';
import { redactSecrets, sanitizeForLog } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppLogger {
    debug(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(messageOrError: string | unknown, metaOrError?: Record<string, unknown> | unknown): void;
    child(bindings: Record<string, unknown>): AppLogger;
}

export interface CreateWinstonLoggerOptions {
    level?: string;
    logDir?: string;
    enableFile?: boolean;
    enableConsole?: boolean;
    rootDir?: string;
}

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_LOG_FILES = 5;

function getCallerModule(rootDir: string): string {
    const originalPrepare = Error.prepareStackTrace;
    try {
        Error.prepareStackTrace = (_, stack) => stack;
        const err = new Error();
        const frames = err.stack as unknown as NodeJS.CallSite[] | undefined;
        if (!Array.isArray(frames)) return 'unknown';
        for (const frame of frames) {
            const fileName = frame.getFileName();
            if (!fileName) continue;
            if (fileName.includes('shared/logging/logger') || fileName.includes('node:')) continue;
            const resolved = fileName.startsWith('file://') ? fileURLToPath(fileName) : fileName;
            if (resolved.startsWith(rootDir)) {
                return `./${path.relative(rootDir, resolved).replaceAll('\\', '/')}`;
            }
            return path.basename(resolved);
        }
    } catch {
        return 'unknown';
    } finally {
        Error.prepareStackTrace = originalPrepare;
    }
    return 'unknown';
}

function buildFileFormat(): winston.Logform.Format {
    return winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
        winston.format.errors({ stack: true }),
        winston.format(info => {
            const sanitized = sanitizeForLog(info) as Record<string, unknown>;
            return Object.assign(info, sanitized);
        })(),
        winston.format.printf(({ level, message, timestamp, stack, ...metadata }) => {
            let line = `${String(timestamp)} [${String(level)}] ${String(message)}`;
            if (typeof stack === 'string' && stack.length > 0) {
                line += `\n${redactSecrets(stack)}`;
            }
            const restKeys = Object.keys(metadata).filter(k => !k.startsWith('Symbol('));
            if (restKeys.length > 0) {
                const restObj: Record<string, unknown> = {};
                for (const k of restKeys) restObj[k] = metadata[k];
                line += ` ${JSON.stringify(restObj)}`;
            }
            return line;
        }),
    );
}

function buildConsoleFormat(): winston.Logform.Format {
    return winston.format.combine(
        winston.format.colorize(),
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
        winston.format.printf(({ level, message, timestamp, stack, ...metadata }) => {
            let line = `${String(timestamp)} [${String(level)}] ${String(message)}`;
            if (typeof stack === 'string' && stack.length > 0) {
                line += `\n${redactSecrets(stack)}`;
            }
            const restKeys = Object.keys(metadata).filter(k => !k.startsWith('Symbol('));
            if (restKeys.length > 0) {
                const restObj: Record<string, unknown> = {};
                for (const k of restKeys) restObj[k] = metadata[k];
                line += ` ${JSON.stringify(restObj)}`;
            }
            return line;
        }),
    );
}

export class WinstonAppLogger implements AppLogger {
    private readonly winstonLogger: winston.Logger;
    private readonly bindings: Record<string, unknown>;
    private readonly rootDir: string;

    constructor(
        winstonLogger: winston.Logger,
        bindings: Record<string, unknown> = {},
        rootDir: string = DEFAULT_ROOT_DIR,
    ) {
        this.winstonLogger = winstonLogger;
        this.bindings = bindings;
        this.rootDir = rootDir;
    }

    public debug(message: string, meta?: Record<string, unknown>): void {
        this.log('debug', message, meta);
    }

    public info(message: string, meta?: Record<string, unknown>): void {
        this.log('info', message, meta);
    }

    public warn(message: string, meta?: Record<string, unknown>): void {
        this.log('warn', message, meta);
    }

    public error(messageOrError: string | unknown, metaOrError?: Record<string, unknown> | unknown): void {
        const mod = getCallerModule(this.rootDir);

        if (messageOrError instanceof Error) {
            const sanitizedErr = sanitizeForLog(messageOrError) as Record<string, unknown>;
            this.winstonLogger.error(`[${mod}] ${redactSecrets(messageOrError.message)}`, {
                ...this.sanitizedBindings(),
                ...sanitizedErr,
                ...(metaOrError && typeof metaOrError === 'object'
                    ? (sanitizeForLog(metaOrError) as Record<string, unknown>)
                    : {}),
            });
            return;
        }

        if (typeof messageOrError === 'string' && metaOrError instanceof Error) {
            const sanitizedErr = sanitizeForLog(metaOrError) as Record<string, unknown>;
            this.winstonLogger.error(
                `[${mod}] ${redactSecrets(messageOrError)}: ${redactSecrets(metaOrError.message)}`,
                {
                    ...this.sanitizedBindings(),
                    ...sanitizedErr,
                },
            );
            return;
        }

        const msg = typeof messageOrError === 'string'
            ? redactSecrets(messageOrError)
            : JSON.stringify(sanitizeForLog(messageOrError));
        const extra = metaOrError && typeof metaOrError === 'object'
            ? (sanitizeForLog(metaOrError) as Record<string, unknown>)
            : metaOrError !== undefined
                ? { detail: sanitizeForLog(metaOrError) }
                : {};

        this.winstonLogger.error(`[${mod}] ${msg}`, {
            ...this.sanitizedBindings(),
            ...extra,
        });
    }

    public child(bindings: Record<string, unknown>): AppLogger {
        return new WinstonAppLogger(
            this.winstonLogger,
            { ...this.bindings, ...bindings },
            this.rootDir,
        );
    }

    public close(): void {
        this.winstonLogger.close();
    }

    private log(level: 'debug' | 'info' | 'warn', message: string, meta?: Record<string, unknown>): void {
        const mod = getCallerModule(this.rootDir);
        const safeMeta = meta ? (sanitizeForLog(meta) as Record<string, unknown>) : {};
        this.winstonLogger.log(level, `[${mod}] ${redactSecrets(message)}`, {
            ...this.sanitizedBindings(),
            ...safeMeta,
        });
    }

    private sanitizedBindings(): Record<string, unknown> {
        return sanitizeForLog(this.bindings) as Record<string, unknown>;
    }
}

export function createWinstonLogger(options: CreateWinstonLoggerOptions = {}): WinstonAppLogger {
    const envLevel = options.level ?? process.env.LOG_LEVEL;
    const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
    const enableFile = options.enableFile ?? (process.env.LOG_TO_FILE !== 'false' && !isTestEnv);
    const enableConsole = options.enableConsole ?? true;
    const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR;
    const logDir = options.logDir ?? path.join(rootDir, 'logs');

    const transports: winston.transport[] = [];

    if (enableConsole) {
        transports.push(
            new winston.transports.Console({
                format: buildConsoleFormat(),
                level: envLevel || 'debug',
            }),
        );
    }

    if (enableFile) {
        fs.mkdirSync(logDir, { recursive: true });
        transports.push(
            new winston.transports.File({
                filename: path.join(logDir, 'error.log'),
                level: 'error',
                maxsize: MAX_LOG_FILE_BYTES,
                maxFiles: MAX_LOG_FILES,
            }),
            new winston.transports.File({
                filename: path.join(logDir, 'combined.log'),
                level: envLevel || 'info',
                maxsize: MAX_LOG_FILE_BYTES,
                maxFiles: MAX_LOG_FILES,
            }),
        );
    }

    if (transports.length === 0) {
        transports.push(new winston.transports.Console({ silent: true }));
    }

    const base = winston.createLogger({
        level: envLevel || 'debug',
        format: buildFileFormat(),
        transports,
    });

    return new WinstonAppLogger(base, {}, rootDir);
}

export interface RecordedLogEntry {
    level: LogLevel;
    message: string;
    meta?: Record<string, unknown>;
}

export function createMemoryLogger(entries: RecordedLogEntry[] = []): AppLogger & { entries: RecordedLogEntry[] } {
    const make = (bindings: Record<string, unknown>): AppLogger & { entries: RecordedLogEntry[] } => ({
        entries,
        debug(message, meta) {
            entries.push({
                level: 'debug',
                message: redactSecrets(message),
                meta: sanitizeForLog({ ...bindings, ...meta }) as Record<string, unknown>,
            });
        },
        info(message, meta) {
            entries.push({
                level: 'info',
                message: redactSecrets(message),
                meta: sanitizeForLog({ ...bindings, ...meta }) as Record<string, unknown>,
            });
        },
        warn(message, meta) {
            entries.push({
                level: 'warn',
                message: redactSecrets(message),
                meta: sanitizeForLog({ ...bindings, ...meta }) as Record<string, unknown>,
            });
        },
        error(messageOrError, metaOrError) {
            const msg = messageOrError instanceof Error
                ? redactSecrets(messageOrError.message)
                : typeof messageOrError === 'string'
                    ? redactSecrets(messageOrError)
                    : JSON.stringify(sanitizeForLog(messageOrError));
            entries.push({
                level: 'error',
                message: msg,
                meta: sanitizeForLog({
                    ...bindings,
                    ...(messageOrError instanceof Error ? { error: messageOrError } : {}),
                    ...(metaOrError && typeof metaOrError === 'object' ? (metaOrError as Record<string, unknown>) : {}),
                }) as Record<string, unknown>,
            });
        },
        child(extra) {
            return make({ ...bindings, ...extra });
        },
    });
    return make({});
}

export function createSilentLogger(): AppLogger {
    const noop = (): void => {};
    const silent: AppLogger = {
        debug: noop,
        info: noop,
        warn: noop,
        error: noop,
        child: () => silent,
    };
    return silent;
}

const defaultLogger: AppLogger = createWinstonLogger();
export default defaultLogger;
