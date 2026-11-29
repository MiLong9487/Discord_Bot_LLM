import fs from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from '../shared/logging/operationErrors.js';

/**
 * Single-instance lockfile to avoid duplicate bot processes competing for the same
 * Discord Gateway session and SQLite database.
 */
export function acquireLockfile(dataDir: string): () => void {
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
                throw new ConfigurationError(
                    `Another bot instance is already running (PID ${existingPid}). Stop it before starting a new instance.`,
                );
            }
            fs.rmSync(lockPath, { force: true });
            fs.writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
        } else {
            throw err;
        }
    }

    let released = false;
    return () => {
        if (released) return;
        released = true;
        try {
            fs.rmSync(lockPath, { force: true });
        } catch {
            // Ignore cleanup failure
        }
    };
}
