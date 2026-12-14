import { spawn } from 'node:child_process';

export interface RunProcessResult {
  code: number;
  /** Tail of the process stderr, up to 4000 characters. */
  stderr: string;
  /** True when the caller's AbortSignal stopped the process. */
  aborted: boolean;
}

/**
 * Run a command and wait for it to exit.
 *
 * The argument list is passed as-is (no shell), so user text can never be run as
 * a command. The child gets its own process group because yt-dlp starts ffmpeg;
 * killing the group stops both, and the promise resolves only after that.
 */
export function runProcess(
  command: string,
  args: string[],
  { timeoutMs, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RunProcessResult> {
  return new Promise<RunProcessResult>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    let stderr = '';
    let aborted = false;

    const killTree = (graceMs = 0) => {
      const send = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          // Already gone.
        }
      };
      send('SIGTERM');
      if (graceMs > 0) setTimeout(() => send('SIGKILL'), graceMs).unref();
    };

    const timer = timeoutMs ? setTimeout(() => killTree(), timeoutMs) : null;
    const onAbort = () => {
      aborted = true;
      killTree(2000);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code: code ?? 1, stderr, aborted });
    });
  });
}
