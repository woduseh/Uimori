import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { requireTargets } from '../scripts/browser-verification.mjs';
import { changedFiles, checkTargets, git } from '../scripts/change-set.mjs';
import { testSummary } from '../scripts/check-runner.mjs';
import { readFeatureMap } from '../scripts/feature-map.mjs';
import { focus, matchingCases } from '../scripts/focus.mjs';
import { killOwned, spawnVerificationServer } from '../scripts/lib.mjs';
import { planVerification } from '../scripts/verify.mjs';

const spec = 'tests/browser.spec.ts';
const source = [
  'const shared = "공통";',
  'test("first", async () => {',
  '  await show("설정 항목");',
  '  if (visualReview) await snap();',
  '});',
  'test("second", () => {});',
].join('\n');

test('focus uses current files, labels historical hints, and keeps changed case locations current', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uimori-focus-'));
  try {
    const run = (...args: string[]) => git(args, cwd);
    run('init', '-b', 'main');
    const commit = (message: string) =>
      run(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-m',
        message
      );
    for (const dir of ['web', 'docs', 'tests']) mkdirSync(join(cwd, dir));
    const write = (file: string, data: string) => writeFileSync(join(cwd, file), data);
    write('web/Panel.ts', 'export const Panel = 1;');
    write('docs/NOTES.md', '사용 안내');
    write('tests/old.test.ts', 'test("old", () => {});');
    write(spec, source);
    write(
      'tests/feature-map.json',
      JSON.stringify({ domains: { demo: { specs: [{ file: spec }] } } })
    );
    run('add', '.');
    commit('add panel');
    run('update-ref', 'refs/remotes/origin/main', 'HEAD');
    run('switch', '-c', 'feature');
    write(spec, source.replace('설정 항목', '읽기 항목'));
    run('add', spec);
    commit('rename label');
    expect(changedFiles(cwd)).toEqual({ base: 'origin/main...HEAD', files: [spec] });
    expect(focus([], cwd)).toContain('npm run verify -- tests/browser.spec.ts:2 --visual');
    write('web/새 파일.ts', 'export const local = "읽기 항목";');
    rmSync(join(cwd, 'tests/old.test.ts'));
    write(spec, '\n' + source.replace('설정 항목', '읽기 항목'));
    expect(changedFiles(cwd).files).toContain('web/새 파일.ts');
    const report = focus(['Panel'], cwd);
    expect(report).toContain('web/Panel.ts:1');
    expect(report).toContain('docs/NOTES.md  ↳ 함께 변경');
    expect(report).not.toContain('old.test.ts');
    const label = focus(['읽기 항목'], cwd);
    expect(label).toContain('새 파일.ts:1');
    expect(label).toContain('npm run verify -- tests/browser.spec.ts:3 --visual');
    expect(focus(['[not.*a regex]'], cwd)).toContain('대상 파일 없음');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('only suggests individual cases for edits wholly inside a test', () => {
  const selected = (patch: string) => matchingCases(source, spec, [], patch).map((c) => c.line);
  expect(selected('@@ -3 +3 @@\n@@ -4 +4 @@')).toEqual([2]);
  expect(selected('@@ -3 +3 @@\n@@ -6 +6 @@')).toEqual([2, 6]);
  expect(selected('@@ -1 +1 @@\n@@ -4 +4 @@')).toEqual([]);
  expect(selected('@@ -3 +2,0 @@')).toEqual([]);
  expect(selected('@@ -4 +4,3 @@')).toEqual([]);
  expect(matchingCases(source + '(', spec, ['first'])).toEqual([]);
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
  const target = spec + ':42';
  const privateFile = 'tests/risu-native-samples-browser.spec.ts';
  const proxy = 'tests/self-host-browser.spec.ts';
  const plan = (names: string[], env = {}) => planVerification(map, names, { env });
  expect(plan([target, '.\\tests\\browser.spec.ts:42']).runs).toMatchObject([
    { files: [target], providerFixture: true, explicitTargets: true },
  ]);
  expect(plan(['browser-smoke']).runs).toMatchObject([
    { name: 'browser-smoke', files: [spec, 'tests/response-stream-browser.spec.ts'] },
  ]);
  expect(plan([proxy]).runs).toMatchObject([{ kind: 'script', name: 'self-host' }]);
  expect(() => plan([proxy + ':2'])).toThrow(/self-host --grep/u);
  for (const invalid of ['tests/.*', spec + ':0', spec + ':-1', 'chat', privateFile]) {
    expect(() => plan([target, invalid])).toThrow();
  }
  expect(plan([privateFile], { UIMORI_RISU_SAMPLE_ROOT: 'example' }).runs).toMatchObject([
    { privateMaterials: true },
  ]);
  expect(() => requireTargets([spec, target], [{ location: target }])).not.toThrow();
  expect(() => requireTargets([target, spec + ':43'], [{ location: target }])).toThrow(
    'No matching test for ' + spec + ':43'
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
