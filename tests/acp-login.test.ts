import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { AcpStatus } from '../core/acp.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import { AcpLoginCoordinator } from '../server/acp/acp-login.js';

const tempDirs: string[] = [];
const coordinators: AcpLoginCoordinator[] = [];

afterEach(() => {
  for (const coordinator of coordinators.splice(0)) coordinator.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 50 });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function syntheticStatus(state: AcpStatus['state']): AcpStatus {
  return {
    state,
    executable: 'agy',
    version: '1.6.4',
    accountTier: null,
    idleShutdownMs: 900_000,
    activeSessions: 0,
    configOptions: [],
    loginCommand: 'agy acp --login',
    customInstructions: '',
    error: null,
  };
}

describe('AcpLoginCoordinator interactive PKCE OAuth flow', () => {
  test('extracts Google OAuth URL from agy acp --login stdout and completes login via stdin code', async () => {
    const dir = makeTempDir('uimori-acp-login-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const scriptJs = join(dir, 'mock-agy.js');
    writeFileSync(
      scriptJs,
      [
        'const readline = require("node:readline");',
        'process.stdout.write("Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc123\\n\\nThen paste the authorization code:\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.once("line", (line) => {',
        '  rl.close();',
        '  process.exit(line.trim() === "VALID_AUTH_CODE" ? 0 : 1);',
        '});',
      ].join('\n'),
      'utf8'
    );

    let executable: string;
    if (process.platform === 'win32') {
      executable = join(dir, 'mock-agy.cmd');
      writeFileSync(executable, `@"${process.execPath}" "${scriptJs}" %*\r\n`, 'utf8');
    } else {
      executable = join(dir, 'mock-agy');
      writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      });
    }

    const coordinator = new AcpLoginCoordinator();
    coordinators.push(coordinator);

    const started = await coordinator.start(executable, paths);
    expect(started.authUrl).toBe(
      'https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc123'
    );

    let reconnected = false;
    const completed = await coordinator.complete('VALID_AUTH_CODE\r\n', {
      reconnect: async () => {
        reconnected = true;
        return syntheticStatus('idle');
      },
      status: async () => syntheticStatus('login_required'),
    });
    expect(completed.ok).toBe(true);
    expect(completed.error).toBeNull();
    expect(completed.status.state).toBe('idle');
    expect(reconnected).toBe(true);
  });

  test('reports failed code submission cleanly and supports explicit cancel', async () => {
    const dir = makeTempDir('uimori-acp-login-fail-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const scriptJs = join(dir, 'mock-agy.js');
    writeFileSync(
      scriptJs,
      [
        'const readline = require("node:readline");',
        'process.stdout.write("https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.once("line", () => { rl.close(); process.exit(2); });',
      ].join('\n'),
      'utf8'
    );

    let executable: string;
    if (process.platform === 'win32') {
      executable = join(dir, 'mock-agy.cmd');
      writeFileSync(executable, `@"${process.execPath}" "${scriptJs}" %*\r\n`, 'utf8');
    } else {
      executable = join(dir, 'mock-agy');
      writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      });
    }

    const coordinator = new AcpLoginCoordinator();
    coordinators.push(coordinator);

    await coordinator.start(executable, paths);
    const failed = await coordinator.complete('WRONG_CODE', {
      reconnect: async () => syntheticStatus('idle'),
      status: async () => syntheticStatus('login_required'),
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toBeTruthy();
    expect(failed.status.state).toBe('login_required');

    await coordinator.start(executable, paths);
    expect(coordinator.cancel()).toEqual({ cancelled: true });
    expect(coordinator.cancel()).toEqual({ cancelled: false });
  });
});
