import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  releaseOracle,
  remoteCommand,
  remoteCommandArgs,
  remoteFiles,
  stageLocalFiles,
  validateConfig,
} from '../scripts/release-oracle.mjs';

const COMMIT = 'a'.repeat(40);
const BUILD_ID = 'b'.repeat(64);
const ORIGIN = 'https://uimori.example.ts.net';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('validateConfig', () => {
  it('defaults omitted transport to ssh and resolves key paths', () => {
    const config = validateConfig(
      {
        host: 'ubuntu@oracle.example',
        identityFile: './keys/id_ed25519',
        knownHostsFile: './keys/known_hosts',
        expectedOrigin: ORIGIN,
      },
      '/tmp/cfg'
    );
    expect(config).toEqual({
      transport: 'ssh',
      host: 'ubuntu@oracle.example',
      identityFile: path.resolve('/tmp/cfg', './keys/id_ed25519'),
      knownHostsFile: path.resolve('/tmp/cfg', './keys/known_hosts'),
      appDirectory: '/opt/uimori/app',
      releaseRoot: '/opt/uimori/releases',
      expectedOrigin: ORIGIN,
      sourceRef: 'main',
    });
  });

  it('accepts local transport without ssh credentials', () => {
    const config = validateConfig({
      transport: 'local',
      expectedOrigin: ORIGIN,
    });
    expect(config).toEqual({
      transport: 'local',
      host: 'local',
      appDirectory: '/opt/uimori/app',
      releaseRoot: '/opt/uimori/releases',
      expectedOrigin: ORIGIN,
      sourceRef: 'main',
    });
  });

  it.each([
    { host: 'ubuntu@oracle.example' },
    { identityFile: '/tmp/key' },
    { knownHostsFile: '/tmp/known_hosts' },
  ])('rejects ssh-only fields in local transport: %o', (extra) => {
    expect(() =>
      validateConfig({
        transport: 'local',
        expectedOrigin: ORIGIN,
        ...extra,
      })
    ).toThrow(/Local Oracle transport does not accept/u);
  });

  it('rejects unknown transport values and invalid release roots', () => {
    expect(() =>
      validateConfig({
        transport: 'docker',
        expectedOrigin: ORIGIN,
      })
    ).toThrow(/Invalid Oracle transport/u);
    expect(() =>
      validateConfig({
        transport: 'local',
        releaseRoot: '/tmp/other',
        expectedOrigin: ORIGIN,
      })
    ).toThrow(/dedicated release root/u);
  });
});

describe('remoteCommandArgs and remoteCommand', () => {
  const config = validateConfig({ transport: 'local', expectedOrigin: ORIGIN });

  it('builds argv for direct execution and quoted string for ssh', () => {
    const params = {
      config,
      commit: COMMIT,
      build: { buildId: BUILD_ID },
      releaseDirectory: '/opt/uimori/releases/run-1',
      origin: ORIGIN,
      sourceRef: 'main',
      checkOnly: true,
    };
    const args = remoteCommandArgs(params);
    expect(args).toEqual([
      'sh',
      '/opt/uimori/releases/run-1/deploy/oracle-update.sh',
      '--app-dir',
      '/opt/uimori/app',
      '--commit',
      COMMIT,
      '--build-id',
      BUILD_ID,
      '--source-ref',
      'main',
      '--release-dir',
      '/opt/uimori/releases/run-1',
      '--expected-origin',
      ORIGIN,
      '--check-only',
    ]);
    expect(remoteCommand(params)).toBe(args.map((arg) => `'${arg}'`).join(' '));
  });
});

describe('stageLocalFiles', () => {
  it('stages runner files into a fresh directory and refuses to overwrite an existing one', async () => {
    const base = await makeTempDir('uimori-stage-');
    const releaseDir = path.join(base, 'run-1');
    await stageLocalFiles(releaseDir, ['deploy/oracle-update.sh', 'scripts/oracle-smoke.mjs']);
    expect(await readFile(path.join(releaseDir, 'deploy/oracle-update.sh'), 'utf8')).toContain(
      'oracle-update.py'
    );
    expect(await readFile(path.join(releaseDir, 'scripts/oracle-smoke.mjs'), 'utf8')).toContain(
      'smoke'
    );
    await expect(stageLocalFiles(releaseDir, ['deploy/oracle-update.sh'])).rejects.toMatchObject({
      code: 'EEXIST',
    });
  });
});

describe('releaseOracle local and ssh transports', () => {
  async function writeLocalConfig(dir: string) {
    const configPath = path.join(dir, 'oracle-release.json');
    await writeFile(
      configPath,
      JSON.stringify({
        transport: 'local',
        expectedOrigin: ORIGIN,
      })
    );
    return configPath;
  }

  it('runs --status and --cleanup-plan directly with python3 in local transport', async () => {
    const dir = await makeTempDir('uimori-local-status-');
    const configPath = await writeLocalConfig(dir);
    const calls: Array<{ executable: string; args: string[] }> = [];
    const execute = async (executable: string, args: string[]) => {
      calls.push({ executable, args });
      return {
        code: 0,
        output: JSON.stringify(
          args[0].endsWith('oracle_gc.py')
            ? { status: 'PLAN', images: [], directories: [] }
            : { status: 'STATUS', lockBusy: false }
        ),
      };
    };

    const status = await releaseOracle(
      { config: configPath, status: true, runId: 'run-42' },
      { execute, python: 'python3-test' }
    );
    expect(status).toEqual({ status: 'STATUS', lockBusy: false });
    expect(calls[0].executable).toBe('python3-test');
    expect(calls[0].args[0].replaceAll('\\', '/')).toMatch(/deploy\/oracle-status\.py$/u);
    expect(calls[0].args.slice(1)).toEqual(['/opt/uimori/app', '/opt/uimori/releases', 'run-42']);

    const cleanup = await releaseOracle(
      { config: configPath, 'cleanup-plan': true },
      { execute, python: 'python3-test' }
    );
    expect(cleanup).toEqual({ status: 'PLAN', images: [], directories: [] });
    expect(calls[1].args[0].replaceAll('\\', '/')).toMatch(/deploy\/oracle_gc\.py$/u);
    expect(calls[1].args.slice(1)).toEqual(['/opt/uimori/app', '/opt/uimori/releases', '']);
  });

  it('stages locally and executes deploy/oracle-update.sh without ssh/scp', async () => {
    const dir = await makeTempDir('uimori-local-deploy-');
    const configPath = await writeLocalConfig(dir);
    const outputRoot = path.join(dir, 'output');
    const calls: Array<{ executable: string; args: string[] }> = [];
    const staged: Array<{ releaseDirectory: string; files: string[] }> = [];

    const execute = async (executable: string, args: string[]) => {
      calls.push({ executable, args });
      if (executable === 'git' && args[0] === 'rev-parse')
        return { code: 0, output: `${COMMIT}\n` };
      if (executable === 'git' && args[0] === 'status') return { code: 0, output: '' };
      if (executable === 'git' && args[0] === 'ls-remote')
        return { code: 0, output: `${COMMIT}\trefs/heads/main\n` };
      if (executable === 'sh') {
        const remote = {
          status: 'PASS',
          commit: COMMIT,
          sourceRef: 'main',
          buildId: BUILD_ID,
          mode: 'update',
          checkOnly: false,
          publicOrigin: ORIGIN,
          writes: 'OPEN',
          smoke: { status: 'PASS' },
        };
        return {
          code: 0,
          output: `ORACLE_STAGE deploy\nORACLE_SUMMARY ${JSON.stringify(remote)}\n`,
        };
      }
      throw new Error(`Unexpected command: ${executable} ${args.join(' ')}`);
    };

    const summary = await releaseOracle(
      { config: configPath },
      {
        execute,
        checkCi: async () => ({ status: 'PASS', commit: COMMIT }),
        fingerprint: async () => ({ hash: BUILD_ID }),
        stageLocal: async (releaseDirectory: string, files: string[]) => {
          staged.push({ releaseDirectory, files: [...files] });
        },
        outputRoot,
        log: () => {},
      }
    );

    expect(summary.status).toBe('PASS');
    expect(summary.transport).toBe('local');
    expect(summary.host).toBe('local');
    expect(summary.smoke).toEqual({ status: 'PASS' });
    expect(staged).toHaveLength(1);
    expect(staged[0].releaseDirectory).toBe(summary.releaseDirectory);
    expect(staged[0].files).toEqual(remoteFiles);
    const runnerCall = calls.find((call) => call.executable === 'sh');
    expect(runnerCall?.args).toContain(`${summary.releaseDirectory}/deploy/oracle-update.sh`);
    expect(calls.some((call) => call.executable === 'ssh' || call.executable === 'scp')).toBe(
      false
    );
  });

  it('marks remoteState UNKNOWN when local runner exits without ORACLE_SUMMARY', async () => {
    const dir = await makeTempDir('uimori-local-fail-');
    const configPath = await writeLocalConfig(dir);
    const execute = async (executable: string, args: string[]) => {
      if (executable === 'git' && args[0] === 'rev-parse')
        return { code: 0, output: `${COMMIT}\n` };
      if (executable === 'git' && args[0] === 'status') return { code: 0, output: '' };
      if (executable === 'git' && args[0] === 'ls-remote')
        return { code: 0, output: `${COMMIT}\trefs/heads/main\n` };
      if (executable === 'sh') return { code: 1, output: 'aborted mid-flight' };
      throw new Error(`Unexpected command: ${executable}`);
    };

    const summary = await releaseOracle(
      { config: configPath },
      {
        execute,
        checkCi: async () => ({ status: 'PASS', commit: COMMIT }),
        fingerprint: async () => ({ hash: BUILD_ID }),
        stageLocal: async () => {},
        outputRoot: path.join(dir, 'output'),
        log: () => {},
      }
    );

    expect(summary.status).toBe('FAIL');
    expect(summary.remoteState).toBe('UNKNOWN');
  });

  it('preserves ssh transport for --status when transport is omitted', async () => {
    const dir = await makeTempDir('uimori-ssh-status-');
    const keyPath = path.join(dir, 'id_ed25519');
    const knownHostsPath = path.join(dir, 'known_hosts');
    const configPath = path.join(dir, 'oracle-release.json');
    await writeFile(keyPath, 'dummy-key');
    await writeFile(knownHostsPath, 'oracle.example ssh-ed25519 AAAA');
    await writeFile(
      configPath,
      JSON.stringify({
        host: 'ubuntu@oracle.example',
        identityFile: keyPath,
        knownHostsFile: knownHostsPath,
        expectedOrigin: ORIGIN,
      })
    );
    const calls: Array<{ executable: string; args: string[] }> = [];
    const status = await releaseOracle(
      { config: configPath, status: true },
      {
        ssh: 'ssh-test',
        execute: async (executable: string, args: string[]) => {
          calls.push({ executable, args });
          return { code: 0, output: JSON.stringify({ status: 'STATUS', lockBusy: false }) };
        },
      }
    );

    expect(status).toEqual({ status: 'STATUS', lockBusy: false });
    expect(calls[0].executable).toBe('ssh-test');
    expect(calls[0].args).toContain('ubuntu@oracle.example');
    expect(calls[0].args.at(-1)).toContain("'python3' '-c'");
  });
});
