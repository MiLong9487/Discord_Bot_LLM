import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from '../shared/logging/operationErrors.js';

export interface AcquireLockfileOptions {
    /**
     * Conservative grace window for empty/unparseable lockfiles: if a lockfile has
     * unreadable/unparseable contents and is newer than this threshold, assume another
     * instance may still be initializing and refuse to delete it.
     */
    staleUnparseableGraceMs?: number;
}

const DEFAULT_STALE_UNPARSEABLE_GRACE_MS = 2_000;

function parseLockPid(raw: string): number {
    const firstToken = raw.trim().split(/[:\s]/)[0] ?? '';
    if (!/^\d+$/.test(firstToken)) return Number.NaN;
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
 *
 * Atomic creation strategy (zero native dependencies):
 * - Writes `PID:UUID` to a unique temporary file first, then atomically publishes it via
 *   POSIX `fs.linkSync(tmpPath, lockPath)` so `.bot.lock` NEVER exists as an empty file
 *   while initializing and `EEXIST` cleanly arbitrates concurrent contenders.
 * - Treats unparseable/fresh lockfiles conservatively (refuses to delete within grace window).
 * - Checks exact `PID:UUID` token & inode before deleting on `release()`.
 *
 * Residual POSIX limitation: pure-JS `stat/read -> unlink` still has a tiny theoretical TOCTOU
 * window during stale-lock cleanup; production Linux deployments should rely on systemd single-
 * service management or optional `flock -n` wrapper when strict kernel locking is required.
 */
export function acquireLockfile(dataDir: string, options: AcquireLockfileOptions = {}): () => void {
    fs.mkdirSync(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, '.bot.lock');
    const staleGraceMs = options.staleUnparseableGraceMs ?? DEFAULT_STALE_UNPARSEABLE_GRACE_MS;
    const ownerToken = `${process.pid}:${crypto.randomUUID()}`;
    const lockPayload = `${ownerToken}\n`;

    // Stage complete payload in a private temp file first so `.bot.lock` is never observable empty
    const tmpPath = path.join(dataDir, `.bot.lock.tmp.${process.pid}.${crypto.randomUUID()}`);
    let acquired = false;
    let acquiredIno: number | undefined;

    try {
        const fd = fs.openSync(tmpPath, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, lockPayload, 'utf8');
            acquiredIno = fs.fstatSync(fd).ino;
        } finally {
            fs.closeSync(fd);
        }

        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                fs.linkSync(tmpPath, lockPath);
                acquired = true;
                break;
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
                    throw err;
                }

                let existingStat: fs.Stats;
                let existingRaw: string;
                try {
                    existingStat = fs.statSync(lockPath);
                    existingRaw = fs.readFileSync(lockPath, 'utf8');
                } catch (readErr) {
                    if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
                        // Lock disappeared between linkSync and read; retry atomic link
                        continue;
                    }
                    throw readErr;
                }

                const existingPid = parseLockPid(existingRaw);
                if (Number.isFinite(existingPid)) {
                    if (isProcessAlive(existingPid)) {
                        throw new ConfigurationError(
                            `Another bot instance is already running (PID ${existingPid}). Stop it before starting a new instance.`,
                        );
                    }
                } else {
                    // Conservative policy: never delete an unparseable/empty lockfile that was just touched
                    const ageMs = Date.now() - existingStat.mtimeMs;
                    if (ageMs < staleGraceMs) {
                        throw new ConfigurationError(
                            'Lockfile owner cannot be verified (recently modified or still initializing). Refusing to remove lockfile.',
                        );
                    }
                }

                // Confirmed stale lock from dead PID or expired corrupted lockfile:
                // re-verify same inode & exact payload before unlinking, then retry atomic linkSync.
                try {
                    const recheckStat = fs.statSync(lockPath);
                    if (
                        recheckStat.ino === existingStat.ino &&
                        fs.readFileSync(lockPath, 'utf8') === existingRaw
                    ) {
                        fs.unlinkSync(lockPath);
                    }
                } catch {
                    // Another contender may have already replaced or removed it; next linkSync decides winner
                }
            }
        }
    } finally {
        try {
            fs.rmSync(tmpPath, { force: true });
        } catch {
            // Ignore temp cleanup failure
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
            // Conservative ownership verification: remove ONLY if inode (when known) and exact PID:UUID match!
            const currentStat = fs.statSync(lockPath);
            if (acquiredIno !== undefined && currentStat.ino !== acquiredIno) {
                return;
            }
            const current = fs.readFileSync(lockPath, 'utf8').trim();
            if (current === ownerToken) {
                fs.unlinkSync(lockPath);
            }
        } catch {
            // Ignore ENOENT or cleanup failure
        }
    };
}
