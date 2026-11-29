import type { LogLevel } from '../config/schema.js';
import { redactSecrets, sanitizeForLog } from './redact.js';

export { redactSecrets, sanitizeForLog } from './redact.js';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export class StructuredLogger implements Logger {
  constructor(
    private readonly level: LogLevel = 'info',
    private readonly bindings: Record<string, unknown> = {},
    private readonly sink: (line: string, level: LogLevel) => void = defaultSink,
  ) {}

  debug(message: string, meta?: Record<string, unknown>): void {
    this.emit('debug', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.emit('error', message, meta);
  }

  child(bindings: Record<string, unknown>): Logger {
    return new StructuredLogger(this.level, { ...this.bindings, ...bindings }, this.sink);
  }

  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg: redactSecrets(message),
      ...(sanitizeForLog({ ...this.bindings, ...meta }) as Record<string, unknown>),
    };
    this.sink(JSON.stringify(entry), level);
  }
}

function defaultSink(line: string, level: LogLevel): void {
  if (level === 'error' || level === 'warn') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export function createSilentLogger(): Logger {
  return new StructuredLogger('error', {}, () => {});
}
