import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from '../shared/logging/operationErrors.js';

function parseLockPid(raw: string): number {
    const firstToken = raw.trim().split(/[:\s]/)[0] ?? '';
    return Number.parseInt(firstToken, 10);
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // EPERM means the process exists under another UID -> still alive!
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * Single-instance lockfile to avoid duplicate bot processes competing for the same
 * Discord Gateway session and SQLite database.
 * Uses exclusive `wx` creation with PID + unique owner token so stale-lock recovery
 * remains atomic and release() never removes a lock owned by another instance.
 */
export function acquireLockfile(dataDir: string): () => void {
    fs.mkdirSync(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, '.bot.lock');
    const ownerToken = `${process.pid}:${crypto.randomUUID()}`;
    const lockPayload = `${ownerToken}\n`;

    let acquired = false;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = fs.openSync(lockPath, 'wx', 0o600);
            try {
                fs.writeFileSync(fd, lockPayload, 'utf8');
            } finally {
                fs.closeSync(fd);
            }
            acquired = true;
            break;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw err;
            }

            let existingRaw = '';
            try {
                existingRaw = fs.readFileSync(lockPath, 'utf8');
            } catch (readErr) {
                if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
                    // Lock disappeared right between openSync and readFileSync; retry exclusive create
                    continue;
                }
                throw readErr;
            }

            const existingPid = parseLockPid(existingRaw);
            if (isProcessAlive(existingPid)) {
                throw new ConfigurationError(
                    `Another bot instance is already running (PID ${existingPid}). Stop it before starting a new instance.`,
                );
            }

            // Confirmed stale/corrupted lockfile from dead process: remove ONLY if unchanged, then retry atomic `wx`
            try {
                if (fs.readFileSync(lockPath, 'utf8') === existingRaw) {
                    fs.rmSync(lockPath, { force: true });
                }
            } catch {
                // Another contender may have already replaced or removed it; next `wx` attempt decides winner
            }
        }
    }

    if (!acquired) {
        throw new ConfigurationError(
            'Another bot instance acquired the lock concurrently. Stop competing instances before starting.',
        );
    }

    let released = false;
    return () => {
        if (released) return;
        released = true;
        try {
            // Ownership check: only remove the lockfile if it still holds our exact PID:token!
            const current = fs.readFileSync(lockPath, 'utf8').trim();
            if (current === ownerToken) {
                fs.rmSync(lockPath, { force: true });
            }
        } catch {
            // Ignore ENOENT or cleanup failure
        }
    };
}
