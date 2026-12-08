import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { APP_VERSION } from '../app-version.js';

export type AcpJsonRpcNotificationHandler = (
  method: string,
  params: Record<string, unknown>
) => void;
export type AcpJsonRpcRequestHandler = (
  method: string,
  params: Record<string, unknown>
) => Promise<unknown> | unknown;

export type AcpProcessOptions = {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onNotification: AcpJsonRpcNotificationHandler;
  onRequest: AcpJsonRpcRequestHandler;
  onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;
};

export type AcpInitializeResult = {
  protocolVersion?: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  authMethods?: unknown[];
  agentCapabilities?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    this.data = data;
  }
}

export function isAcpAuthError(message: string): boolean {
  return /not authenticated|login required|acp --login|unauthorized|auth.*required|invalid.*token|sign in|authentication/iu.test(
    message
  );
}

function safeExists(filePath: string): boolean {
  try {
    return existsSync(filePath);
  } catch {
    return false;
  }
}

export function resolveAcpExecutable(
  executable: string,
  env: NodeJS.ProcessEnv = process.env
): { command: string; useShell: boolean; found: boolean } {
  if (isAbsolute(executable) || executable.includes('/') || executable.includes('\\')) {
    const found = safeExists(executable);
    const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executable);
    return { command: executable, useShell, found };
  }
  const pathEnv = env.PATH ?? env.Path ?? '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    const exts = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean);
    const hasExt = /\.[a-z0-9]+$/iu.test(executable);
    for (const dir of dirs) {
      if (hasExt) {
        const candidate = join(dir, executable);
        if (safeExists(candidate)) {
          return {
            command: candidate,
            useShell: /\.(?:cmd|bat)$/iu.test(candidate),
            found: true,
          };
        }
        continue;
      }
      for (const ext of exts) {
        const candidate = join(dir, `${executable}${ext}`);
        if (safeExists(candidate)) {
          return {
            command: candidate,
            useShell: /\.(?:cmd|bat)$/iu.test(candidate),
            found: true,
          };
        }
      }
    }
    return { command: executable, useShell: false, found: false };
  }
  for (const dir of dirs) {
    const candidate = join(dir, executable);
    if (safeExists(candidate)) {
      return { command: candidate, useShell: false, found: true };
    }
  }
  return { command: executable, useShell: false, found: false };
}

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

const MAX_STDERR_CHARS = 8_192;

export class AcpProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingCall>();
  private readonly onNotification: AcpJsonRpcNotificationHandler;
  private readonly onRequest: AcpJsonRpcRequestHandler;
  private readonly onExit: AcpProcessOptions['onExit'];
  private nextId = 1;
  private stderrBuffer = '';
  private exited = false;
  private closing = false;
  private exitPromise: Promise<void>;

  constructor(options: AcpProcessOptions) {
    this.onNotification = options.onNotification;
    this.onRequest = options.onRequest;
    this.onExit = options.onExit;
    const resolved = resolveAcpExecutable(options.executable, options.env);
    this.child = spawn(resolved.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: resolved.useShell,
      windowsHide: true,
    });

    this.exitPromise = new Promise<void>((resolveExit) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
        if (this.exited) return;
        this.exited = true;
        if (err) this.appendStderr(err.message);
        const detail = this.stderrBuffer.trim();
        const exitError = new Error(
          err?.message ||
            (detail
              ? `ACP process exited (${code ?? signal ?? 'unknown'}): ${detail}`
              : `ACP process exited (${code ?? signal ?? 'unknown'})`)
        );
        for (const call of this.pending.values()) {
          if (call.timer) clearTimeout(call.timer);
          call.reject(exitError);
        }
        this.pending.clear();
        if (!this.closing) {
          this.onExit({ code, signal, stderr: detail });
        }
        resolveExit();
      };
      this.child.on('error', (err) => finish(null, null, err));
      this.child.on('exit', (code, signal) => finish(code, signal));
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.appendStderr(chunk);
    });

    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      this.handleLine(line);
    });
  }

  get alive(): boolean {
    return !this.exited && !this.closing;
  }

  get stderrText(): string {
    return this.stderrBuffer.trim();
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > MAX_STDERR_CHARS) {
      this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_CHARS);
    }
  }

  private writeJson(message: unknown): void {
    if (this.exited || this.child.stdin.destroyed) {
      throw new Error('ACP process is not running');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const hasMethod = typeof message.method === 'string';
    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;

    if (!hasMethod && hasId && typeof message.id === 'number') {
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (call.timer) clearTimeout(call.timer);
      if (message.error && typeof message.error === 'object') {
        const err = message.error as { code?: unknown; message?: unknown; data?: unknown };
        call.reject(
          new AcpRpcError(
            typeof err.code === 'number' ? err.code : -32603,
            typeof err.message === 'string' ? err.message : 'ACP RPC error',
            err.data
          )
        );
      } else {
        call.resolve(message.result);
      }
      return;
    }

    if (hasMethod) {
      const method = String(message.method);
      const params =
        message.params && typeof message.params === 'object' && !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : {};
      if (!hasId) {
        try {
          this.onNotification(method, params);
        } catch {
          // Notification observers must not crash the stdio loop.
        }
        return;
      }
      const requestId = message.id;
      void Promise.resolve()
        .then(() => this.onRequest(method, params))
        .then(
          (result) => {
            if (!this.exited) {
              this.writeJson({ jsonrpc: '2.0', id: requestId, result: result ?? {} });
            }
          },
          (error: unknown) => {
            if (!this.exited) {
              this.writeJson({
                jsonrpc: '2.0',
                id: requestId,
                error: {
                  code: error instanceof AcpRpcError ? error.code : -32603,
                  message: error instanceof Error ? error.message : 'ACP request handler error',
                },
              });
            }
          }
        );
    }
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 120_000
  ): Promise<T> {
    if (this.exited) return Promise.reject(new Error('ACP process is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const call: PendingCall = {
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (timeoutMs > 0) {
        call.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request timed out: ${method}`));
        }, timeoutMs);
        call.timer.unref();
      }
      this.pending.set(id, call);
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        if (call.timer) clearTimeout(call.timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.exited) return;
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  async initialize(timeoutMs = 30_000): Promise<AcpInitializeResult> {
    const result = await this.request<AcpInitializeResult>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: 'uimori',
          title: 'Uimori',
          version: APP_VERSION,
        },
      },
      timeoutMs
    );
    return result ?? {};
  }

  async close(): Promise<void> {
    if (this.exited) return;
    this.closing = true;
    for (const call of this.pending.values()) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(new Error('ACP process closed'));
    }
    this.pending.clear();
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      if (!this.exited) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 3_000);
    killTimer.unref();
    await this.exitPromise;
    clearTimeout(killTimer);
  }
}
