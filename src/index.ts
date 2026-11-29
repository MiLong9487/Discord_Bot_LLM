import fs from 'node:fs';
import path from 'node:path';
import { createProductionEngine } from './app/index.js';
import { loadConfig } from './config/index.js';
import { DiscordBot } from './discord/bot.js';
import { StructuredLogger } from './logger/index.js';

function acquireLockfile(dataDir: string): () => void {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, '.bot.lock');
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const existingPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
      let alive = false;
      if (Number.isFinite(existingPid) && existingPid > 0) {
        try {
          process.kill(existingPid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive) {
        throw new Error(`Another bot instance is already running (PID ${existingPid}).`);
      }
      // Stale lockfile from crashed process
      fs.rmSync(lockPath, { force: true });
      fs.writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
    } else {
      throw err;
    }
  }

  return () => {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = new StructuredLogger(config.logging.level);
  const releaseLock = acquireLockfile(config.paths.dataDir);

  const engine = createProductionEngine(config, logger);
  const bot = new DiscordBot(engine);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down gracefully', { signal });
    try {
      await bot.stop();
      engine.db.close();
    } finally {
      releaseLock();
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await bot.start();
  } catch (err) {
    logger.error('Fatal startup error', { err });
    engine.db.close();
    releaseLock();
    process.exit(1);
  }
}

void main();
