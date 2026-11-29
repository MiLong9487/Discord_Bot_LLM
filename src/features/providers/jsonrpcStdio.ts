import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { redactSecrets } from '../../shared/logging/redact.js';
import { killProcessGroup } from '../../shared/security/index.js';
import { ProviderError, type ProviderId } from './types.js';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export type NotificationHandler = (method: string, params: Record<string, unknown>) => void;
export type ServerRequestHandler = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown> | unknown;

export class StdioJsonRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stdoutBuf = '';
  private stderrTail = '';
  private closed = false;

  constructor(
    private readonly provider: ProviderId,
    private readonly binary: string,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly onNotification: NotificationHandler,
    private readonly onServerRequest: ServerRequestHandler,
  ) {}

  public isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.closed;
  }

  public getStderrTail(): string {
    return redactSecrets(this.stderrTail);
  }

  public start(): void {
    if (this.isRunning()) return;
    this.closed = false;
    this.stdoutBuf = '';
    this.stderrTail = '';

    const child = spawn(this.binary, this.args, {
      cwd: this.cwd,
      env: this.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let idx = this.stdoutBuf.indexOf('\n');
      while (idx !== -1) {
        const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, '').trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        idx = this.stdoutBuf.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail += chunk;
      if (this.stderrTail.length > 4096) {
        this.stderrTail = this.stderrTail.slice(-4096);
      }
    });

    child.on('error', (err) => {
      this.rejectAll(
        new ProviderError(
          this.provider,
          (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'UNAVAILABLE' : 'INTERNAL_ERROR',
          redactSecrets(err.message),
        ),
      );
    });

    child.on('close', (code) => {
      this.closed = true;
      this.child = null;
      this.rejectAll(
        new ProviderError(
          this.provider,
          'INTERNAL_ERROR',
          `${this.provider} stdio server exited (code ${code ?? 'null'})`,
          true,
        ),
      );
    });
  }

  public request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<T> {
    if (!this.child || this.closed) {
      return Promise.reject(
        new ProviderError(this.provider, 'UNAVAILABLE', `${this.provider} JSON-RPC process not running`),
      );
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProviderError(this.provider, 'TIMEOUT', `${method} timed out`, true));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.child?.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new ProviderError(this.provider, 'INTERNAL_ERROR', redactSecrets(err.message), true));
        }
      });
    });
  }

  public notify(method: string, params: Record<string, unknown> = {}): void {
    if (!this.child || this.closed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.child.stdin.write(payload);
  }

  public async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.rejectAll(new ProviderError(this.provider, 'CANCELLED', 'JSON-RPC client closed'));
    if (child) {
      await killProcessGroup(child);
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to our request
    if (hasId && !hasMethod) {
      const numId = Number(msg.id);
      const pending = this.pending.get(numId);
      if (!pending) return;
      this.pending.delete(numId);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(
          new Error(`JSON-RPC ${errObj.code ?? -1}: ${redactSecrets(errObj.message ?? 'unknown error')}`),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server -> client request (e.g. approval prompt)
    if (hasId && hasMethod) {
      const method = msg.method as string;
      const params = (msg.params as Record<string, unknown> | undefined) ?? {};
      void Promise.resolve(this.onServerRequest(method, params))
        .then((result) => {
          this.child?.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n',
          );
        })
        .catch((err) => {
          this.child?.stdin.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32000,
                message: err instanceof Error ? redactSecrets(err.message) : 'Denied',
              },
            }) + '\n',
          );
        });
      return;
    }

    // Server notification
    if (hasMethod) {
      this.onNotification(msg.method as string, (msg.params as Record<string, unknown> | undefined) ?? {});
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }
}
