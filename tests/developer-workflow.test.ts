import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { requireTargets } from '../scripts/browser-verification.mjs';
import { changedFiles, checkTargets, git } from '../scripts/change-set.mjs';
import { testSummary } from '../scripts/check-runner.mjs';
import { readFeatureMap } from '../scripts/feature-map.mjs';
import { focus } from '../scripts/focus.mjs';
import { impactLines } from '../scripts/focus-impact.mjs';
import { browserHints, matchingCases, resolveTargets } from '../scripts/browser-targets.mjs';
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
    expect(focus([], cwd)).toMatch(
      /npm run verify -- tests\/browser\.spec\.ts:2@[0-9a-f]{12} --visual/u
    );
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
    expect(label).toMatch(/npm run verify -- tests\/browser\.spec\.ts:3@[0-9a-f]{12} --visual/u);
    expect(focus(['읽기 항목', '--in', 'web'], cwd)).not.toContain('npm run verify');
    expect(focus(['--in', '.\\web\\', '읽기 항목'], cwd)).toContain('새 파일.ts');
    expect(() => focus(['--in', 'web/../docs'], cwd)).toThrow();
    write('web/A.ts', 'export const data = "Sample.Name";');
    write('web/Z.ts', 'export const data = "sample.name";');
    const ranked = focus(['sample.name'], cwd);
    expect(ranked.indexOf('web/Z.ts')).toBeGreaterThan(0);
    expect(ranked.indexOf('web/Z.ts')).toBeLessThan(ranked.indexOf('web/A.ts'));
    write('package.json', JSON.stringify({ imports: { '#base': './web/constant.js' } }));
    write('web/constant.ts', 'export const base = 1;');
    write('web/Panel.ts', "import {base} from '#base'; export const Panel = base;");
    write(
      'web/Widget.tsx',
      'import {Panel} from \'./Panel.js\'; export const Widget = <b className="widget-pane">{Panel}</b>;'
    );
    write('web/parent.ts', 'export {Widget} from "./Widget.js";');
    write('web/consumer.ts', 'export const load = () => import("./Widget.js");');
    write('web/other.ts', '// import "./Widget.js"');
    write('web/layout.css', '.widget-pane {display:block}');
    expect(focus(['widget-pane', '--in', 'web'], cwd)).not.toContain('web/parent.ts');
    const impact = focus(['Widget.tsx', '--impact'], cwd);
    expect(impact).toContain('web/parent.ts → Widget.tsx');
    expect(impact).toContain('web/consumer.ts → Widget.tsx');
    expect(impact).toContain('web/Panel.ts ← Widget.tsx');
    expect(impact).toContain('web/layout.css  .widget-pane');
    expect(impact).not.toContain('web/other.ts');
    expect(focus(['Panel.ts', '--impact'], cwd)).toContain('web/constant.ts ← Panel.ts');
    expect(focus(['[not.*a regex]'], cwd)).toContain('대상 파일 없음');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('impact follows specific collaborators, bounds shared hubs and separates symbol clues', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uimori-impact-'));
  try {
    const files = new Set<string>();
    const write = (name: string, text: string) => {
      files.add(name);
      writeFileSync(join(cwd, name), text);
    };
    write(
      'invoice.ts',
      [
        "import {persist} from './persist.js';",
        "import {log} from './log.js';",
        'export function submitInvoice(invoiceCurrency) { log();return persist(invoiceCurrency); }',
      ].join('\n')
    );
    write('persist.ts', "export {save as persist} from './storage.js';");
    write('storage.ts', 'export function save(){}');
    write('rates.ts', 'export const invoiceCurrency = 1;');
    write('log.ts', 'export function log(){}');
    for (let i = 0; i < 20; i++) write('unrelated' + i + '.ts', "import {log} from './log.js';");
    write('comment.ts', "// import './persist.js'");
    write('invalid.ts', "import {persist} from './persist.js'; const a =");
    const report = impactLines(['invoice.ts'], files, cwd, ['submitInvoice']).join('\n');
    expect(report.indexOf('persist.ts')).toBeLessThan(report.indexOf('log.ts'));
    expect(report).toContain('storage.ts ← persist.ts');
    expect(report).toContain('파싱 제외 invalid.ts');
    expect(report).not.toMatch(/unrelated|comment\.ts/u);
    expect(report).toMatch(/후속 검색어[\s\S]*invoiceCurrency[\s\S]*rates\.ts/u);
    expect(report.match(/storage\.ts/gu)).toHaveLength(1);
    files.delete('storage.ts');
    expect(impactLines(['invoice.ts'], files, cwd, ['submitInvoice']).join('\n')).not.toContain(
      'storage.ts'
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('gaps compares staged, unstaged and new sources with Git without changing them', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uimori-gaps-'));
  try {
    const run = (...args: string[]) => git(args, cwd);
    const write = (name: string, source: string) => writeFileSync(join(cwd, 'web', name), source);
    run('init', '-b', 'main');
    mkdirSync(join(cwd, 'web'));
    const old = 'export const row=<OldRow>{oldValue()}</OldRow>;';
    for (const file of ['first.tsx', '두 번째.tsx', 'missed.tsx']) write(file, old);
    write('option.tsx', "const label=<strong>{'신규 문구'}</strong>;");
    write('ignored.tsx', "const hint=<span aria-label={'신규 문구'} />; // oldValue()");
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
    const migrated = 'export const row=<NewRow>{newValue()}</NewRow>;';
    write('first.tsx', migrated);
    run('add', 'web/first.tsx');
    write('두 번째.tsx', migrated);
    write('labels.ts', "export const labels={option:['신규 문구','별칭'],theme:['다른 문구']};");
    const before = run('status', '--porcelain');
    const report = focus(['--gaps'], cwd);
    expect(report).toContain('web/missed.tsx:1');
    expect(report).toContain('<OldRow');
    expect(report).toContain('oldValue(');
    expect(report).toContain('web/option.tsx:1');
    expect(report).not.toContain('ignored.tsx');
    expect(run('status', '--porcelain')).toBe(before);
    expect(() => focus(['--gaps', '--impact'], cwd)).toThrow();
    write('missed.tsx', migrated);
    write('option.tsx', 'const label=<Field name="option"/>;');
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
      'complete'
    );
    expect(focus(['--gaps'], cwd)).toContain('일치 후보 없음');
    run('mv', 'web/두 번째.tsx', 'web/옮긴 파일.tsx');
    expect(changedFiles(cwd).files).toEqual(
      expect.arrayContaining(['web/두 번째.tsx', 'web/옮긴 파일.tsx'])
    );
    write('broken.ts', 'const unfinished =');
    expect(focus(['--gaps'], cwd)).toContain('파싱 제외 web/broken.ts');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('compares full declarations across insertions, blank lines and body-only deletions', () => {
  const inserted = ['test("added", () => {});', '', 'test("another", () => {});', ''].join('\n');
  const selected = (after: string) => matchingCases(after, spec, [], source).map((c) => c.title);
  const multiple = source.replace('test("second"', inserted + 'test("second"');
  expect(selected(multiple)).toEqual(['added', 'another']);
  expect(selected(multiple.replace('  await show("설정 항목");\n', ''))).toEqual([
    'first',
    'added',
    'another',
  ]);
  expect(selected(multiple.replace('"공통"', '"공통 변경"'))).toEqual([]);
  expect(selected(multiple.replace('"first"', '"renamed"'))).toEqual([]);
  expect(selected(multiple.replace('test("second", () => {});', ''))).toEqual([]);
  expect(selected(multiple.replace('"another"', '"added"'))).toEqual([]);
  expect(selected(multiple + '(')).toEqual([]);
  expect(selected('test.beforeEach(() => {});\n' + multiple)).toEqual([]);
  const reordered = multiple
    .replace('test("second", () => {});', '')
    .replace('test("first"', 'test("second", () => {});\ntest("first"');
  expect(selected(reordered)).toEqual([]);
});

test('batch compatible selectors and refuse a stale title even when its old line still runs', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uimori-titles-'));
  try {
    mkdirSync(join(cwd, 'tests'));
    const other = 'tests/alt-browser.spec.ts';
    const entry = new Map([
      [spec, { file: spec }],
      [other, { file: other }],
      ['private', { launch: { privateMaterials: true } }],
      ['https', { launch: { runner: 'self-host' } }],
    ]);
    writeFileSync(join(cwd, spec), source);
    writeFileSync(join(cwd, other), 'test("third", () => {});');
    const hints = browserHints([spec, other, 'private', 'https', 'missing'], entry, {
      terms: ['test('],
      cwd,
    });
    expect(hints.filter((line) => line.startsWith('npm run'))).toHaveLength(2);
    expect(hints).toContain('npm run verify -- self-host');
    expect(hints[0]).toMatch(
      /:2@\w{12} tests\/browser.spec.ts:6@\w{12} tests\/alt-browser.spec.ts:1@\w{12} --visual$/u
    );
    const targets = hints[0].split(' ').slice(4, -1);
    const { files, titles } = resolveTargets(targets, cwd);
    expect(files).toEqual([spec + ':2', spec + ':6', other + ':1']);
    expect(() =>
      requireTargets(
        files,
        files.map((location, i) => ({ location, caseTitle: ['first', 'second', 'third'][i] })),
        titles
      )
    ).not.toThrow();
    expect(() =>
      requireTargets([files[0]], [{ location: files[0], caseTitle: 'wrong title' }], titles)
    ).toThrow(/title changed/u);
    writeFileSync(join(cwd, spec), source.replace('"first"', '"different"'));
    expect(() => resolveTargets(targets, cwd)).toThrow(/Stale test target/u);
    expect(resolveTargets([spec + ':2'], cwd).files).toEqual([spec + ':2']);
    const common = 'x'.repeat(160);
    writeFileSync(join(cwd, spec), source.replace('"first"', '"' + common + 'A"'));
    const longTarget = browserHints([spec], entry, { terms: [common], cwd })[0].split(' ')[4];
    writeFileSync(join(cwd, spec), source.replace('"first"', '"' + common + 'B"'));
    expect(() => resolveTargets([longTarget], cwd)).toThrow(/Stale test target/u);
    const param = `test(\`width \${width} in \${locale} mode\`, () => {});`;
    writeFileSync(join(cwd, spec), param);
    const selection = resolveTargets(
      [matchingCases(param, spec, ['width'], undefined)[0].target],
      cwd
    );
    const check = (caseTitle: string) =>
      requireTargets(selection.files, [{ location: spec + ':1', caseTitle }], selection.titles);
    expect(() => check('width 800 in ko mode')).not.toThrow();
    expect(() => check('width 800 other mode')).toThrow(/title changed/u);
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
  expect(plan([target + '@123456abcdef']).runs).toMatchObject([
    { files: [target + '@123456abcdef'] },
  ]);
  expect(() => plan([target + '@oops'])).toThrow(/registered/u);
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
