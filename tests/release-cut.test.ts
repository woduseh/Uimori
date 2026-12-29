import { describe, expect, it } from 'vitest';
import {
  detectCommittedRelease,
  isPrereleaseVersion,
  mergeRelease,
  rewriteReadmeVersionRefs,
  SEMVER_RELEASE_RE,
  verifyManualPublication,
  verifyReleaseTarget,
  verifyResumedMerge,
  waitForMainQuality,
} from '../scripts/release-cut.mjs';

const nextTag = 'v1.2.3';
const branch = 'codex/release-v1.2.3';
const files = ['package.json', 'docs/releases/v1.2.3.md'];

function releasePr() {
  const calls: string[] = [];
  const scenario = {
    resume: false,
    existing: false,
    quality: ['SUCCESS'],
    head: 'head',
    base: 'base',
    tree: 'verified',
    merged: 'squash',
    remote: 'squash',
    beforeMerge: 'base',
    local: 'base',
  };
  let inspected = 0;
  let merged = false;
  const run = (command: string, args: string[]) => {
    const action = [command, ...args].join(' ');
    calls.push(action);
    const pr = {
      number: 42,
      state: merged ? 'MERGED' : 'OPEN',
      headRefOid: scenario.head,
      mergeCommit: merged ? { oid: scenario.merged } : null,
    };
    if (action.startsWith('gh pr list')) return JSON.stringify(scenario.existing ? [pr] : []);
    if (action.startsWith('gh pr view')) {
      const jobs =
        inspected++ === 0
          ? []
          : scenario.quality.map((conclusion) => ({ name: 'quality', conclusion }));
      return JSON.stringify({
        ...pr,
        isDraft: true,
        baseRefName: 'main',
        baseRefOid: scenario.base,
        statusCheckRollup: jobs,
      });
    }
    if (action.startsWith('gh pr merge')) merged = true;
    if (action.startsWith('git ls-remote'))
      return `${inspected ? scenario.beforeMerge : 'base'}\trefs/heads/main`;
    if (action.startsWith('git switch -c')) scenario.local = branch;
    if (action === 'git branch --show-current') return scenario.local === 'base' ? 'main' : branch;
    if (action === 'git rev-parse HEAD') return scenario.local === 'base' ? 'base' : 'head';
    if (action === 'git rev-parse HEAD^{tree}') return 'verified';
    if (action === 'git rev-parse HEAD^' || action === 'git rev-parse squash^') return 'base';
    if (action === 'git rev-parse squash^{tree}') return scenario.tree;
    if (action === 'git rev-parse origin/main') return scenario.remote;
    if (action.startsWith('git diff --name-only')) return files.join('\n');
    return '';
  };
  const execute = () =>
    mergeRelease(
      { nextTag, baseSha: 'base', files, resume: scenario.resume },
      { run, sleep: () => {} }
    );
  return { calls, execute, scenario };
}

describe('release PR', () => {
  it('pushes only a release branch, pins the checked head and syncs only its squash commit', () => {
    const { calls, execute } = releasePr();
    expect(execute()).toBe('squash');
    expect(calls.filter((command) => command.startsWith('git push'))).toEqual([
      `git push -u origin ${branch}`,
    ]);
    const flow = calls.filter((command) =>
      /^(gh pr (create|checks|ready|merge)|git merge)/u.test(command)
    );
    expect(flow).toEqual([
      expect.stringContaining(`gh pr create --draft --base main --head ${branch}`),
      expect.stringContaining('gh pr checks 42 --watch'),
      'gh pr ready 42',
      expect.stringContaining('gh pr merge 42 --squash --match-head-commit head'),
      'git merge --ff-only squash',
    ]);
    expect(calls.join('\n')).not.toMatch(/--admin|--force/u);
  });

  it('resumes a matching release PR without pushing again or creating a new PR', () => {
    const { calls, execute, scenario } = releasePr();
    Object.assign(scenario, { resume: true, existing: true, local: branch });
    expect(execute()).toBe('squash');
    expect(calls.join('\n')).not.toMatch(/git push|git commit|gh pr create/u);
  });

  it.each([
    { quality: [] },
    { quality: ['SKIPPED'] },
    { quality: ['FAILURE'] },
    { quality: ['SUCCESS', 'SUCCESS'] },
    { head: 'other' },
    { base: 'new-main' },
    { beforeMerge: 'new-main' },
  ])('does not merge if the PR or its checks changed %o', (changes) => {
    const { calls, execute, scenario } = releasePr();
    Object.assign(scenario, changes);
    expect(execute).toThrow(/PR #42/u);
    expect(calls.join('\n')).not.toContain('gh pr merge');
  });

  it.each([{ tree: 'different' }, { remote: 'other' }, { merged: 'unexpected' }])(
    'rejects a squash result that does not match the checked tree and main %o',
    (changes) => {
      const { calls, execute, scenario } = releasePr();
      Object.assign(scenario, changes);
      expect(execute).toThrow(/Merged main/u);
      expect(calls.join('\n')).not.toContain('git merge --ff-only');
    }
  );
});

describe('publication target', () => {
  const refs =
    (main = 'squash', tag = 'squash', local = 'squash') =>
    (command: string, args: string[]) => {
      if (command !== 'git') throw new Error(command);
      if (args[0] === 'ls-remote')
        return `${main}\trefs/heads/main\nobject\trefs/tags/${nextTag}\n${tag}\trefs/tags/${nextTag}^{}\n`;
      if (args[0] === 'tag') return nextTag;
      if (args[0] === 'branch') return 'main';
      if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? 'squash' : local;
      return '';
    };
  it('uses the peeled annotated tag commit on resume', () => {
    expect(verifyReleaseTarget(nextTag, 'squash', { run: refs() }).remote).toBe('squash');
  });
  it('allows manual publication from either tag type after main advances', () => {
    const env = { RELEASE_TAG: nextTag, GITHUB_SHA: 'squash' };
    const version = '1.2.3';
    const lightweight = (command: string, args: string[]) =>
      args[0] === 'ls-remote' ? `squash\trefs/tags/${nextTag}\n` : refs()(command, args);
    for (const run of [refs('newer-main'), lightweight]) {
      expect(() => verifyManualPublication(env, { run, version })).not.toThrow();
    }
  });
  it('rejects missing, moved or mismatched manual publication targets', () => {
    const env = { RELEASE_TAG: nextTag, GITHUB_SHA: 'squash' };
    const version = '1.2.3';
    const missing = (command: string, args: string[]) =>
      args[0] === 'ls-remote' ? 'squash\trefs/heads/main\n' : refs()(command, args);
    for (const run of [missing, refs('squash', 'moved')]) {
      expect(() => verifyManualPublication(env, { version, run })).toThrow(/v1\.2\.3/u);
    }
    expect(() =>
      verifyManualPublication(
        { ...env, GITHUB_SHA: 'other' },
        { version, run: refs('main', 'other') }
      )
    ).toThrow(/v1\.2\.3/u);
    for (const tag of ['', 'v1.2.4', 'latest']) {
      expect(() =>
        verifyManualPublication({ ...env, RELEASE_TAG: tag }, { version, run: refs() })
      ).toThrow(/v1\.2\.3/u);
    }
  });
  it('stops publication after a concurrent main update or divergent tags', () => {
    expect(() => verifyReleaseTarget(nextTag, 'squash', { run: refs('other') })).toThrow(/main/u);
    expect(() => verifyReleaseTarget(nextTag, 'squash', { run: refs('squash', 'other') })).toThrow(
      /v1.2.3/u
    );
    expect(() =>
      verifyReleaseTarget(nextTag, 'squash', { run: refs('squash', 'squash', 'other') })
    ).toThrow(/v1.2.3/u);
  });
});

describe('release cut', () => {
  it('rechecks the exact squash commit and its tree when restarting after a merge', () => {
    const subject = 'chore(release): v1.2.3 (#42)';
    const resume = (merged: string, tree: string) => () =>
      verifyResumedMerge(subject, 'squash', {
        run: (command: string, args: string[]) => {
          if (command === 'gh') return merged;
          if (args[0] === 'fetch') {
            expect(args.at(-1)).toBe('refs/pull/42/head');
            return '';
          }
          return args[1] === 'squash^' ? 'parent\ntree' : tree;
        },
      });
    expect(resume('squash', 'parent\ntree')).not.toThrow();
    expect(resume('other', 'parent\ntree')).toThrow(/PR #42/u);
    expect(resume('squash', 'new-parent\ntree')).toThrow(/PR #42/u);
    expect(resume('squash', 'parent\nother')).toThrow(/PR #42/u);
  });

  it('resumes a clean synchronized release after squash or an older direct commit', () => {
    const release = {
      prevVersion: '1.2.3',
      nextVersion: '1.2.3',
      nextTag: 'v1.2.3',
      headSha: 'merged',
      originSha: 'merged',
      dirtyPaths: [],
      headSubject: 'chore(release): v1.2.3 (#42)',
      releaseDocExists: true,
    };
    expect(detectCommittedRelease(release)).toBe(true);
    expect(detectCommittedRelease({ ...release, headSubject: 'chore(release): v1.2.3' })).toBe(
      true
    );
    expect(
      detectCommittedRelease({ ...release, headSubject: 'chore(release): v1.2.30 (#42)' })
    ).toBe(false);
    expect(detectCommittedRelease({ ...release, originSha: 'other' })).toBe(false);
    expect(detectCommittedRelease({ ...release, dirtyPaths: ['README.md'] })).toBe(false);
  });

  it('refuses to publish when the exact main CI run disappears after watching', () => {
    const responses = ['[{"event":"push","status":"in_progress","databaseId":17}]', '', '[]'];
    expect(() =>
      waitForMainQuality('merged', { run: () => responses.shift(), log: () => {} })
    ).toThrow(/Quality/u);
  });

  it('supports semver prerelease tags and advances README version refs cleanly from prior stable tags', () => {
    expect(SEMVER_RELEASE_RE.test('1.0.0')).toBe(true);
    expect(SEMVER_RELEASE_RE.test('1.0.0-rc.1')).toBe(true);
    expect(SEMVER_RELEASE_RE.test('1.0.0-')).toBe(false);
    expect(isPrereleaseVersion('1.0.0-rc.1')).toBe(true);
    expect(isPrereleaseVersion('1.0.0')).toBe(false);

    const sample = [
      '> **현재 버전 `v0.73.1` · DB 스키마 30**',
      '1. `v0.73.1` 릴리스가 공개됐는지 확인해요.',
      'uimori-v0.73.1-win-x64.zip',
      'git clone --branch v0.73.1 --single-branch https://github.com/woduseh/Uimori.git',
    ].join('\n');
    const updated = rewriteReadmeVersionRefs(sample, '1.0.0', 31);
    expect(updated).toContain('**현재 버전 `v1.0.0` · DB 스키마 31**');
    expect(updated).toContain('`v1.0.0` 릴리스가 공개됐는지');
    expect(updated).toContain('uimori-v1.0.0-win-x64.zip');
    expect(updated).toContain('git clone --branch v1.0.0 ');
  });
});
