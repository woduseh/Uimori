import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AcpStatus } from '../../core/acp.js';
import { AppError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';
import {
  ACP_APP_DATA_DIR,
  buildAcpEnvironment,
  ensureAcpWorkspace,
  type AcpPaths,
} from './acp-environment.js';
import { resolveAcpExecutable } from './acp-process.js';

const AUTH_URL_RE = /(https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+)/u;
const START_TIMEOUT_MS = 15_000;
const COMPLETE_TIMEOUT_MS = 25_000;
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 16_384;

type ActiveLoginProcess = {
  child: ChildProcessWithoutNullStreams;
  authUrl: string;
  output: string;
  ttlTimer: ReturnType<typeof setTimeout>;
};

function spawnLoginProcess(
  resolved: { command: string; useShell: boolean },
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
): ChildProcessWithoutNullStreams {
  if (resolved.useShell) {
    const quoteArg = (arg: string) => `"${arg.replaceAll('"', '""')}"`;
    const commandLine = `""${resolved.command.replaceAll('"', '')}" ${args.map(quoteArg).join(' ')}"`;
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  return spawn(resolved.command, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function killLoginProcess(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.destroy();
  } catch {}
  if (child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref();
    } catch {}
  }
  try {
    if (!child.killed) child.kill();
  } catch {}
}

export class AcpLoginCoordinator {
  private active: ActiveLoginProcess | null = null;
  private closed = false;

  private terminateActive(): boolean {
    const current = this.active;
    if (!current) return false;
    this.active = null;
    clearTimeout(current.ttlTimer);
    killLoginProcess(current.child);
    return true;
  }

  async start(executable: string, paths: AcpPaths): Promise<{ authUrl: string }> {
    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    this.terminateActive();

    const resolved = resolveAcpExecutable(executable);
    if (!resolved.found) {
      throw new AppError(503, 'ACP_UNAVAILABLE');
    }

    ensureAcpWorkspace(paths);
    const env = {
      ...buildAcpEnvironment(paths),
      BROWSER: 'echo',
    };
    const args = [
      'acp',
      '--login',
      '--gemini-dir',
      paths.geminiDir,
      '--app-data-dir',
      ACP_APP_DATA_DIR,
      '--disable-telemetry',
    ];

    const child = spawnLoginProcess(resolved, args, {
      cwd: paths.workDir,
      env,
    });

    const state: { output: string } = { output: '' };
    const authUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killLoginProcess(child);
        rejectUrl(
          new HttpError(
            504,
            'Google 로그인 주소를 준비하는 시간이 초과됐어요. 잠시 후 다시 시도해 주세요.'
          )
        );
      }, START_TIMEOUT_MS);

      const onChunk = (chunk: Buffer) => {
        if (state.output.length < MAX_OUTPUT_CHARS) {
          state.output += chunk.toString('utf8');
        }
        const match = AUTH_URL_RE.exec(state.output);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolveUrl(match[1]!);
        }
      };

      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.once('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectUrl(new AppError(503, 'ACP_UNAVAILABLE'));
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectUrl(
          new HttpError(
            502,
            `Antigravity 로그인 프로세스가 예상보다 일찍 종료됐어요 (종료 코드 ${String(code ?? '알 수 없음')}).`
          )
        );
      });
    });

    if (this.closed) {
      killLoginProcess(child);
      throw new AppError(503, 'ACP_UNAVAILABLE');
    }

    const ttlTimer = setTimeout(() => {
      if (this.active?.child === child) {
        this.terminateActive();
      }
    }, SESSION_TTL_MS);
    ttlTimer.unref();

    const record: ActiveLoginProcess = {
      child,
      authUrl,
      output: state.output,
      ttlTimer,
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (record.output.length < MAX_OUTPUT_CHARS) record.output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (record.output.length < MAX_OUTPUT_CHARS) record.output += chunk.toString('utf8');
    });
    child.once('exit', () => {
      if (this.active === record) {
        clearTimeout(record.ttlTimer);
        this.active = null;
      }
    });

    this.active = record;
    return { authUrl };
  }

  async complete(
    rawCode: string,
    callbacks: {
      reconnect: () => Promise<AcpStatus>;
      status: () => Promise<AcpStatus>;
    }
  ): Promise<{ ok: boolean; error: string | null; status: AcpStatus }> {
    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    const clean = rawCode.replace(/[\r\n]+/gu, '').trim();
    if (!clean) {
      return {
        ok: false,
        error: '인증 코드 또는 로그인 완료 주소를 입력해 주세요.',
        status: await callbacks.status(),
      };
    }

    const current = this.active;
    if (!current || current.child.exitCode !== null || current.child.killed) {
      this.terminateActive();
      return {
        ok: false,
        error: '진행 중인 로그인 세션이 만료됐어요. Google 계정으로 로그인을 다시 눌러 주세요.',
        status: await callbacks.status(),
      };
    }

    this.active = null;
    clearTimeout(current.ttlTimer);

    const exitCode = await new Promise<number | null>((resolveExit) => {
      let settled = false;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveExit(code);
      };
      const timer = setTimeout(() => {
        killLoginProcess(current.child);
        finish(null);
      }, COMPLETE_TIMEOUT_MS);

      current.child.once('exit', (code) => finish(code));
      current.child.once('error', () => finish(null));
      try {
        current.child.stdin.write(`${clean}\n`, 'utf8');
        current.child.stdin.end();
      } catch {
        finish(null);
      }
    });

    if (exitCode === 0) {
      const status = await callbacks.reconnect();
      const connected = status.state === 'idle' || status.state === 'running';
      return {
        ok: connected,
        error: connected
          ? null
          : '로그인 명령은 끝났지만 연결을 확인하지 못했어요. 인증 코드를 다시 확인해 주세요.',
        status,
      };
    }

    return {
      ok: false,
      error:
        'Google 인증을 완료하지 못했어요. 로그인 후 표시된 인증 코드나 완료 페이지 주소 전체를 정확히 붙여넣어 주세요.',
      status: await callbacks.status(),
    };
  }

  cancel(): { cancelled: boolean } {
    return { cancelled: this.terminateActive() };
  }

  close(): void {
    this.closed = true;
    this.terminateActive();
  }
}
