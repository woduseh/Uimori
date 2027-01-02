import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { assertBrowserRuntime } from '../scripts/browser-runtime.mjs';
import { requireTargets } from '../scripts/browser-verification.mjs';
import { changedFiles, checkTargets, git } from '../scripts/change-set.mjs';
import { testSummary } from '../scripts/check-runner.mjs';
import { readFeatureMap } from '../scripts/feature-map.mjs';
import { killOwned, spawnVerificationServer } from '../scripts/lib.mjs';
import { planVerification } from '../scripts/verify.mjs';

const spec = 'tests/browser.spec.ts';

test('changedFiles tracks feature-branch diffs, untracked Unicode paths, and renames without losing deleted ends', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uimori-change-set-'));
  try {
    const run = (...args: string[]) => git(args, cwd);
    run('init', '-b', 'main');
    mkdirSync(join(cwd, 'web'));
    writeFileSync(join(cwd, 'web', '두 번째.tsx'), 'export const value = 1;\n');
    run('add', '.');
    run(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-m',
      'base'
    );
    run('update-ref', 'refs/remotes/origin/main', 'HEAD');
    run('switch', '-c', 'feature');

    writeFileSync(join(cwd, 'web', 'Panel.ts'), 'export const Panel = 1;\n');
    run('add', 'web/Panel.ts');
    run(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-m',
      'add panel'
    );
    expect(changedFiles(cwd)).toEqual({ base: 'origin/main...HEAD', files: ['web/Panel.ts'] });

    writeFileSync(join(cwd, 'web', '새 파일.ts'), 'export const local = "읽기 항목";\n');
    expect(changedFiles(cwd)).toEqual({
      base: 'HEAD',
      files: ['web/새 파일.ts'],
    });

    run('mv', 'web/두 번째.tsx', 'web/옮긴 파일.tsx');
    expect(changedFiles(cwd).files).toEqual(
      expect.arrayContaining(['web/두 번째.tsx', 'web/옮긴 파일.tsx', 'web/새 파일.ts'])
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('fast checks include on-disk guards, even on deletion, and disclose zero matching tests', () => {
  const targets = checkTargets([
    'docs/REMOVED.md',
    'web/styles/removed.css',
    'tests/feature-map.json',
    spec,
    'tests/deleted.spec.ts',
  ]);
  expect(targets.inputs).toEqual([
    'tests/docs-code-map.test.ts',
    'tests/web-style-tokens.test.ts',
    'tests/architecture-invariants.test.ts',
  ]);
  expect(targets.browser).toEqual([spec]);
  expect(testSummary('No affected test files found, exiting with code 0')).toContain('No affected');
  expect(testSummary('noise\n Test Files  2 passed\n Tests  9 passed\n')).toBe(
    'Test Files  2 passed | Tests  9 passed'
  );
});

test('registered targets preserve fixture and privacy rules, and partial collections cannot pass', () => {
  const map = readFeatureMap();
  const target = `${spec}:42`;
  const privateFile = 'tests/risu-native-samples-browser.spec.ts';
  const proxy = 'tests/self-host-browser.spec.ts';
  const plan = (names: string[], env = {}) => planVerification(map, names, { env });
  expect(plan([target, '.\\tests\\browser.spec.ts:42']).runs).toMatchObject([
    { files: [target], explicitTargets: true },
  ]);
  expect(plan(['browser-smoke']).runs).toMatchObject([
    { name: 'browser-smoke', files: [spec, 'tests/response-stream-browser.spec.ts'] },
  ]);
  expect(plan([proxy]).runs).toMatchObject([{ kind: 'script', name: 'self-host' }]);
  expect(() => plan([`${target}@123456abcdef`])).toThrow(/registered/u);
  expect(() => plan([`${proxy}:2`])).toThrow(/self-host --grep/u);
  for (const invalid of ['tests/.*', `${spec}:0`, `${spec}:-1`, 'chat', privateFile]) {
    expect(() => plan([target, invalid])).toThrow();
  }
  expect(plan([privateFile], { UIMORI_RISU_SAMPLE_ROOT: 'example' }).runs).toMatchObject([
    { privateMaterials: true },
  ]);
  expect(() => requireTargets([spec, target], [{ location: target }])).not.toThrow();
  expect(() => requireTargets([target, `${spec}:43`], [{ location: target }])).toThrow(
    `No matching test for ${spec}:43`
  );
});

test('a local verification server shuts itself down when the harness releases the IPC channel', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uimori-verification-'));
  try {
    mkdirSync(join(cwd, 'dist/server'), { recursive: true });
    writeFileSync(
      join(cwd, 'dist/server/index.js'),
      [
        'const fs = require("node:fs");',
        'process.once("SIGTERM", () => {',
        '  fs.writeFileSync("closed", String(process.connected));',
        '  process.exit(0);',
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n')
    );
    const child = spawnVerificationServer({}, cwd);
    try {
      await killOwned(child);
      expect(child.exitCode).toBe(0);
      expect(readFileSync(join(cwd, 'closed'), 'utf8')).toBe('false');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('assertBrowserRuntime uses a 30s launch timeout to tolerate cold CI browser startup', async () => {
  let receivedOptions: Record<string, unknown> | undefined;
  const result = await assertBrowserRuntime({
    executablePath: process.execPath,
    launch: async (options: Record<string, unknown>) => {
      receivedOptions = options;
      return {
        version: () => '159.0.0.0',
        newPage: async () => ({
          goto: async () => undefined,
          locator: () => ({
            innerText: async () => '로컬 실행 확인',
            evaluate: async () => ({ width: 120, height: 24 }),
          }),
        }),
        close: async () => undefined,
      };
    },
  });
  expect(receivedOptions?.timeout).toBe(30_000);
  expect(result?.name).toBe('chromium');
});
