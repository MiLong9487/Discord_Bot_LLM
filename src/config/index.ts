import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { AppConfigSchema, type AppConfig, type ProviderId } from './schema.js';

export { AppConfigSchema, type AppConfig, type ProviderId, type ReasoningEffort, type LogLevel } from './schema.js';

function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseIntEnv(raw: string | undefined): number | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof out[key] === 'object' &&
      out[key] !== null &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  cwd?: string;
  loadDotenv?: boolean;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const cwd = options.cwd ?? process.cwd();
  if (options.loadDotenv !== false) {
    dotenv.config({ path: path.join(cwd, '.env'), quiet: true });
  }
  const env = options.env ?? process.env;

  const configPath = options.configPath ?? env.CONFIG_FILE ?? path.join(cwd, 'config.json');
  let fileConfig: Record<string, unknown> = {};
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw) as Record<string, unknown>;
  }

  const adminIdsFromEnv = parseCsv(env.ADMIN_USER_IDS);
  const fallbackFromEnv = parseCsv(env.PROVIDER_FALLBACK_ORDER) as ProviderId[];

  const envOverlay: Record<string, unknown> = {
    discord: {
      token: env.DISCORD_TOKEN ?? '',
      clientId: env.DISCORD_CLIENT_ID ?? '',
      devGuildId: env.DISCORD_DEV_GUILD_ID ?? '',
    },
    paths: {
      dataDir: env.DATA_DIR,
      sqlitePath: env.SQLITE_PATH,
      personaDir: env.PERSONA_DIR,
      sandboxCwd: env.SANDBOX_CWD,
    },
    bot: {
      timezone: env.TIMEZONE,
    },
    providers: {
      primary: env.DEFAULT_PROVIDER || undefined,
      fallbackOrder: fallbackFromEnv.length > 0 ? fallbackFromEnv : undefined,
      antigravity: {
        binary: env.AGY_BINARY || undefined,
        mode: env.AGY_MODE || undefined,
        defaultModel: env.AGY_DEFAULT_MODEL || env.DEFAULT_MODEL || undefined,
        defaultEffort: env.DEFAULT_EFFORT || undefined,
        stripApiKeys: parseBoolEnv(env.AGY_STRIP_API_KEYS),
      },
      codex: {
        binary: env.CODEX_BINARY || undefined,
        mode: env.CODEX_MODE || undefined,
        defaultModel: env.CODEX_DEFAULT_MODEL || undefined,
        defaultEffort: env.DEFAULT_EFFORT || undefined,
      },
      claude: {
        binary: env.CLAUDE_BINARY || undefined,
        defaultModel: env.CLAUDE_DEFAULT_MODEL || undefined,
        defaultEffort: env.DEFAULT_EFFORT || undefined,
      },
    },
    dreaming: {
      enabled: parseBoolEnv(env.DREAMING_ENABLED),
      provider: env.DREAMING_PROVIDER !== undefined ? env.DREAMING_PROVIDER : undefined,
      model: env.DREAMING_MODEL || undefined,
      messageThreshold: parseIntEnv(env.DREAMING_MESSAGE_THRESHOLD),
      idleMinutes: parseIntEnv(env.DREAMING_IDLE_MINUTES),
      intervalMinutes: parseIntEnv(env.DREAMING_INTERVAL_MINUTES),
    },
    security: {
      adminUserIds: adminIdsFromEnv.length > 0 ? adminIdsFromEnv : undefined,
    },
    logging: {
      level: env.LOG_LEVEL || undefined,
    },
  };

  const merged = deepMerge(fileConfig, envOverlay);
  const parsed = AppConfigSchema.parse(merged);

  // Resolve relative paths against cwd
  const resolveRel = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(cwd, p));
  return {
    ...parsed,
    paths: {
      dataDir: resolveRel(parsed.paths.dataDir),
      sqlitePath:
        parsed.paths.sqlitePath === ':memory:' ? ':memory:' : resolveRel(parsed.paths.sqlitePath),
      personaDir: resolveRel(parsed.paths.personaDir),
      sandboxCwd: resolveRel(parsed.paths.sandboxCwd),
    },
  };
}
