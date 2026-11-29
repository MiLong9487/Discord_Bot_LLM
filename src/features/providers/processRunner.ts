import { spawn } from 'node:child_process';
import { redactSecrets } from '../../shared/logging/redact.js';
import { killProcessGroup } from '../../shared/security/index.js';
import { ProviderError, type ProviderId } from './types.js';

export interface RunProcessOptions {
  provider: ProviderId;
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinData?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
}

export interface RunProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export async function runStreamingProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  if (options.signal?.aborted) {
    throw new ProviderError(options.provider, 'CANCELLED', 'Request aborted before launch');
  }

  return new Promise<RunProcessResult>((resolve, reject) => {
    const child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutFull = '';
    let stdoutBuf = '';
    let stderrTail = '';
    let settled = false;

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    };

    const finishOk = (result: RunProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = (): void => {
      void killProcessGroup(child);
      finishError(new ProviderError(options.provider, 'CANCELLED', 'Request cancelled by caller'));
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      void killProcessGroup(child);
      finishError(
        new ProviderError(
          options.provider,
          'TIMEOUT',
          `${options.provider} timed out after ${options.timeoutMs}ms`,
          true,
        ),
      );
    }, options.timeoutMs);
    timer.unref();

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'UNAVAILABLE' : 'INTERNAL_ERROR';
      finishError(new ProviderError(options.provider, code, redactSecrets(err.message)));
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutFull += chunk;
      if (options.onStdoutLine) {
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf('\n');
        while (idx !== -1) {
          const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.length > 0) {
            options.onStdoutLine(line);
          }
          idx = stdoutBuf.indexOf('\n');
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail += chunk;
      if (stderrTail.length > 8192) {
        stderrTail = stderrTail.slice(-8192);
      }
    });

    child.on('close', (code) => {
      if (options.onStdoutLine && stdoutBuf.trim().length > 0) {
        options.onStdoutLine(stdoutBuf.replace(/\r$/, ''));
      }
      finishOk({
        stdout: stdoutFull,
        stderr: redactSecrets(stderrTail),
        exitCode: code,
      });
    });

    if (options.stdinData !== undefined) {
      child.stdin.write(options.stdinData);
    }
    child.stdin.end();
  });
}

export async function probeBinaryVersion(
  binary: string,
  args: string[] = ['--version'],
  timeoutMs = 5000,
): Promise<{ ok: boolean; output: string }> {
  try {
    const res = await runStreamingProcess({
      provider: 'mock',
      binary,
      args,
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      timeoutMs,
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    return {
      ok: res.exitCode === 0,
      output: combined.split(/\r?\n/)[0]?.trim() ?? '',
    };
  } catch (err) {
    return {
      ok: false,
      output: err instanceof Error ? err.message : String(err),
    };
  }
}
