import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { requireCi } from './ci-gate.mjs';
import { root } from './lib.mjs';
import { isMain } from './release-common.mjs';

function parseArgs(argv) {
  const options = {
    version: '',
    notesFile: '',
    scaffold: false,
    push: false,
    deploy: false,
    fullTest: false,
    dryRun: false,
    config: '.local/oracle-release.json',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version') options.version = argv[++i] ?? '';
    else if (arg === '--notes-file') options.notesFile = argv[++i] ?? '';
    else if (arg === '--config') options.config = argv[++i] ?? options.config;
    else if (arg === '--scaffold') options.scaffold = true;
    else if (arg === '--push') options.push = true;
    else if (arg === '--deploy') options.deploy = true;
    else if (arg === '--full-test') options.fullTest = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function resolveNpmCli(env) {
  const fromEnv = env?.npm_execpath ?? process.env.npm_execpath;
  if (fromEnv && /\.[cm]?js$/iu.test(fromEnv) && existsSync(fromEnv)) {
    return fromEnv;
  }
  const bundled = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js'
  );
  return existsSync(bundled) ? bundled : null;
}

function run(command, args, { env = process.env, capture = false } = {}) {
  const options = {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  };
  if (command === 'npm') {
    const npmCli = resolveNpmCli(env);
    if (npmCli) {
      return execFileSync(process.execPath, [npmCli, ...args], options);
    }
    if (process.platform === 'win32') {
      return execFileSync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', 'npm.cmd', ...args],
        options
      );
    }
  }
  return execFileSync(command, args, options);
}

function readUtf8(relPath) {
  return readFileSync(path.join(root, relPath), 'utf8');
}

function writeUtf8(relPath, content) {
  writeFileSync(path.join(root, relPath), content.replaceAll('\r\n', '\n'), 'utf8');
}

function updateJsonVersion(relPath, version) {
  const data = JSON.parse(readUtf8(relPath));
  data.version = version;
  if (data.packages && typeof data.packages === 'object' && data.packages['']) {
    data.packages[''].version = version;
  }
  writeUtf8(relPath, `${JSON.stringify(data, null, 2)}\n`);
}

const SCHEMA_SYNC_DOCS = ['docs/DATA-MIGRATIONS.md', 'docs/UPDATES.md'];
const PRE_EDITABLE_RELEASE_DOCS = [
  'README.ko.md',
  'README.md',
  'CHANGELOG.md',
  ...SCHEMA_SYNC_DOCS,
];

function readDatabaseSchemaVersion() {
  const content = readUtf8('server/db/database-schema.ts');
  const match = /export const DATABASE_SCHEMA_VERSION = (\d+);/u.exec(content);
  if (!match) {
    throw new Error('Could not read DATABASE_SCHEMA_VERSION from server/db/database-schema.ts');
  }
  return Number(match[1]);
}

function assertSchemaDocsAligned(schemaVersion) {
  const expected = `스키마 **${schemaVersion}**`;
  for (const relPath of SCHEMA_SYNC_DOCS) {
    if (!readUtf8(relPath).includes(expected)) {
      throw new Error(
        `${relPath} must mention "${expected}" to match DATABASE_SCHEMA_VERSION=${schemaVersion}.`
      );
    }
  }
}

function parseDirtyPaths(porcelainOutput) {
  const lines = porcelainOutput
    .replace(/\r?\n$/u, '')
    .split(/\r?\n/u)
    .filter(Boolean);
  return lines.map((line) => line.slice(3).replaceAll('\\', '/'));
}

export const SEMVER_RELEASE_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
export function isPrereleaseVersion(version) {
  return version.includes('-');
}

const README_TAG_PATTERN = 'v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';

export function rewriteReadmeVersionRefs(content, nextVersion, schemaVersion) {
  const nextTag = `v${nextVersion}`;
  return content
    .replace(
      new RegExp(`\\*\\*현재 버전 \`${README_TAG_PATTERN}\``, 'gu'),
      `**현재 버전 \`${nextTag}\``
    )
    .replace(
      new RegExp(`\\*\\*Current version \`${README_TAG_PATTERN}\``, 'gu'),
      `**Current version \`${nextTag}\``
    )
    .replace(/· DB 스키마 \d+/gu, `· DB 스키마 ${schemaVersion}`)
    .replace(/· DB schema \d+/gu, `· DB schema ${schemaVersion}`)
    .replace(
      new RegExp(`\`${README_TAG_PATTERN}\` 릴리스가 공개됐는지`, 'gu'),
      `\`${nextTag}\` 릴리스가 공개됐는지`
    )
    .replace(
      new RegExp(`\`${README_TAG_PATTERN}\` release is published`, 'gu'),
      `\`${nextTag}\` release is published`
    )
    .replace(
      new RegExp(`git clone --branch ${README_TAG_PATTERN} `, 'gu'),
      `git clone --branch ${nextTag} `
    )
    .replace(
      new RegExp(`uimori-${README_TAG_PATTERN}-win-x64\\.zip`, 'gu'),
      `uimori-${nextTag}-win-x64.zip`
    );
}

function updateReadmeVersionRefs(relPath, nextVersion, schemaVersion) {
  const content = readUtf8(relPath);
  const updated = rewriteReadmeVersionRefs(content, nextVersion, schemaVersion);
  if (updated !== content) {
    writeUtf8(relPath, updated);
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const ELIGIBLE_QUALITY_EVENTS = new Set(['push', 'workflow_dispatch']);

function sortQualityRuns(runs) {
  return runs
    .filter((runItem) => !runItem.event || ELIGIBLE_QUALITY_EVENTS.has(runItem.event))
    .sort((a, b) => {
      const timeDiff = (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0);
      if (timeDiff !== 0) return timeDiff;
      return Number(b.databaseId ?? 0) - Number(a.databaseId ?? 0);
    });
}

export function waitForMainQuality(sha, deps = {}) {
  const exec = deps.run ?? run;
  const wait = deps.sleep ?? sleep;
  const log = deps.log ?? console.log;
  const maxPolls = deps.maxPolls ?? 48;
  const pollMs = deps.pollMs ?? 5000;
  const dispatchAfterPolls = deps.dispatchAfterPolls ?? 6;
  const watchIntervalSec = deps.watchIntervalSec ?? 5;
  const maxWatchPasses = deps.maxWatchPasses ?? 5;

  const listRuns = () => {
    const raw = exec(
      'gh',
      [
        'run',
        'list',
        '--branch',
        'main',
        '--workflow',
        'quality.yml',
        '--commit',
        sha,
        '--json',
        'databaseId,status,conclusion,event,createdAt',
      ],
      { capture: true }
    );
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? sortQualityRuns(parsed) : [];
  };

  let runs = [];
  let dispatched = false;
  for (let i = 0; i < maxPolls; i++) {
    runs = listRuns();
    if (runs.length > 0) break;
    if (!dispatched && i + 1 >= dispatchAfterPolls) {
      const waitedSec = Math.round(((i + 1) * pollMs) / 1000);
      log(
        `==> No Quality run registered for main@${sha} after ${waitedSec}s; dispatching quality.yml on main`
      );
      exec('gh', ['workflow', 'run', 'quality.yml', '--ref', 'main']);
      dispatched = true;
    }
    if (i + 1 < maxPolls) wait(pollMs);
  }
  if (runs.length === 0) {
    throw new Error(`Could not locate Quality workflow run for main@${sha}`);
  }

  for (let pass = 0; pass < maxWatchPasses; pass++) {
    const latest = runs[0];
    const runId = String(latest.databaseId);
    if (latest.status === 'completed') {
      if (latest.conclusion === 'success') {
        if (pass === 0) {
          log(`==> Quality CI run #${runId} already passed for main@${sha}`);
        }
        return latest;
      }
      throw new Error(
        `Quality CI run #${runId} for main@${sha} failed (conclusion: ${latest.conclusion ?? 'unknown'})`
      );
    }
    log(`==> Watching Quality CI run #${runId} for main@${sha}`);
    exec('gh', ['run', 'watch', runId, '--exit-status', '--interval', String(watchIntervalSec)]);
    runs = listRuns();
    if (runs.length === 0) throw new Error(`Lost Quality workflow for main@${sha}`);
    const newest = runs[0];
    if (newest.status === 'completed' && newest.conclusion === 'success') {
      return newest;
    }
  }

  throw new Error(
    `Quality workflow runs for main@${sha} did not settle to a successful latest run`
  );
}

export function detectCommittedRelease({
  prevVersion,
  nextVersion,
  nextTag,
  dirtyPaths,
  headSha,
  originSha,
  headSubject,
  releaseDocExists,
}) {
  return (
    prevVersion === nextVersion &&
    dirtyPaths.length === 0 &&
    headSha === originSha &&
    releaseDocExists &&
    headSubject.replace(/ \(#\d+\)$/u, '') === `chore(release): ${nextTag}`
  );
}

function capture(exec, command, ...args) {
  return exec(command, args, { capture: true }).trim();
}

function remoteRefs(tag, exec = run) {
  const ref = `refs/tags/${tag}`;
  const refs = new Map(
    capture(exec, 'git', 'ls-remote', 'origin', 'refs/heads/main', ref, `${ref}^{}`)
      .split(/\r?\n/u)
      .map((line) => line.split(/\s+/u).reverse())
  );
  return { main: refs.get('refs/heads/main'), tag: refs.get(`${ref}^{}`) ?? refs.get(ref) };
}

// Re-publishing an older release is valid even after main has advanced.
export function verifyManualPublication(env = process.env, deps = {}) {
  const tag = env.RELEASE_TAG;
  const sha = env.GITHUB_SHA;
  const version = deps.version ?? JSON.parse(readUtf8('package.json')).version;
  if (!SEMVER_RELEASE_RE.test(version) || tag !== `v${version}`) {
    throw new Error(`수동 게시 태그가 빌드한 패키지 버전(v${version})과 일치해야 해요.`);
  }
  const exec = deps.run ?? run;
  if (
    !sha ||
    capture(exec, 'git', 'rev-parse', 'HEAD') !== sha ||
    remoteRefs(tag, exec).tag !== sha
  ) {
    throw new Error(`원격 태그 ${tag}와 빌드한 커밋(${sha})이 일치하는지 확인할 수 없어요.`);
  }
}

export function verifyReleaseTarget(tag, sha, deps = {}) {
  const exec = deps.run ?? run;
  const remote = remoteRefs(tag, exec);
  const git = (...args) => capture(exec, 'git', ...args);
  if (
    remote.main !== sha ||
    git('branch', '--show-current') !== 'main' ||
    git('rev-parse', 'HEAD') !== sha ||
    git('status', '--porcelain')
  )
    throw new Error(`Release target changed. Expected a clean main and origin/main at ${sha}.`);
  const local = git('tag', '-l', tag);
  if (
    (local && git('rev-parse', `refs/tags/${tag}^{commit}`) !== sha) ||
    (remote.tag && remote.tag !== sha)
  )
    throw new Error(`Existing ${tag} does not point to ${sha}.`);
  return { local, remote: remote.tag };
}

export function verifyResumedMerge(subject, sha, deps = {}) {
  const number = subject.match(/ \(#(\d+)\)$/u)?.[1];
  if (!number) return;
  const exec = deps.run ?? run;
  const merged = capture(
    exec,
    'gh',
    'pr',
    'view',
    number,
    '--json',
    'mergeCommit',
    '--jq',
    '.mergeCommit.oid'
  );
  if (sha !== merged) throw new Error(`Release commit differs from PR #${number}.`);
  exec('git', ['fetch', '--no-tags', 'origin', `refs/pull/${number}/head`]);
  const snapshot = (ref) => capture(exec, 'git', 'rev-parse', `${ref}^`, `${ref}^{tree}`);
  if (snapshot(sha) !== snapshot('FETCH_HEAD'))
    throw new Error(`Release base or contents differ from PR #${number}.`);
}

export function mergeRelease({ nextTag, baseSha, files, resume }, deps = {}) {
  const exec = deps.run ?? run;
  const wait = deps.sleep ?? sleep;
  const git = (...args) => capture(exec, 'git', ...args);
  const gh = (...args) => JSON.parse(capture(exec, 'gh', 'pr', ...args));
  const branch = `codex/release-${nextTag}`;
  const title = `chore(release): ${nextTag}`;
  if (!resume) {
    if (git('branch', '--show-current') !== 'main' || git('rev-parse', 'HEAD') !== baseSha)
      throw new Error('Local main changed during release checks.');
    exec('git', ['switch', '-c', branch]);
    exec('git', ['add', '--', ...files]);
    exec('git', ['commit', '-m', title, '--only', '--', ...files]);
  }
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  if (
    git('branch', '--show-current') !== branch ||
    git('status', '--porcelain') ||
    git('rev-parse', 'HEAD^') !== baseSha ||
    git('diff', '--name-only', baseSha, head)
      .split(/\r?\n/u)
      .some((file) => !files.includes(file))
  )
    throw new Error(`Expected a clean release commit on ${branch}.`);

  const fields = 'number,state,headRefOid,isCrossRepository,mergeCommit';
  let [pr] = gh('list', '--base', 'main', '--head', branch, '--state', 'all', '--json', fields);
  if (!pr) {
    if (remoteRefs(nextTag, exec).main !== baseSha)
      throw new Error('Remote main changed during release checks.');
    exec('git', ['push', '-u', 'origin', branch]);
    exec('gh', [
      'pr',
      'create',
      '--draft',
      '--base',
      'main',
      '--head',
      branch,
      '--title',
      title,
      '--body-file',
      `docs/releases/${nextTag}.md`,
    ]);
    pr = gh('view', branch, '--json', fields);
  }
  if (pr.headRefOid !== head || pr.isCrossRepository || pr.state === 'CLOSED')
    throw new Error(`PR #${pr.number} is not the expected release PR.`);
  const number = String(pr.number);
  if (pr.state === 'OPEN') {
    const inspect = () => {
      const view = gh(
        'view',
        number,
        '--json',
        'baseRefName,baseRefOid,headRefOid,isDraft,statusCheckRollup'
      );
      if (view.baseRefName !== 'main' || view.baseRefOid !== baseSha || view.headRefOid !== head)
        throw new Error(`PR #${number} changed during release checks.`);
      return view;
    };
    const quality = (view) =>
      (view.statusCheckRollup ?? []).filter((job) => job.name === 'quality');
    let view = inspect();
    for (let poll = 0; !quality(view).length && poll < 36; poll++) {
      wait(5000);
      view = inspect();
    }
    if (!quality(view).length) throw new Error(`PR #${number} did not register quality.`);
    exec('gh', ['pr', 'checks', number, '--watch', '--fail-fast', '--interval', '5']);
    view = inspect();
    const jobs = quality(view);
    if (jobs.length !== 1 || jobs[0].conclusion !== 'SUCCESS')
      throw new Error(`PR #${number} requires a successful quality job.`);
    if (view.isDraft) exec('gh', ['pr', 'ready', number]);
    if (
      git('branch', '--show-current') !== branch ||
      git('rev-parse', 'HEAD') !== head ||
      git('status', '--porcelain') ||
      remoteRefs(nextTag, exec).main !== baseSha
    )
      throw new Error(`Checkout or main changed while waiting for PR #${number}.`);
    exec('gh', [
      'pr',
      'merge',
      number,
      '--squash',
      '--match-head-commit',
      head,
      '--subject',
      `${title} (#${number})`,
      '--delete-branch',
    ]);
    pr = gh('view', number, '--json', fields);
  }
  const sha = pr.mergeCommit?.oid;
  if (pr.state !== 'MERGED' || pr.headRefOid !== head || !sha)
    throw new Error(`PR #${number} has no confirmed squash merge.`);
  exec('git', ['fetch', 'origin', 'main']);
  if (
    git('rev-parse', 'origin/main') !== sha ||
    git('rev-parse', `${sha}^`) !== baseSha ||
    git('rev-parse', `${sha}^{tree}`) !== tree
  )
    throw new Error(`Merged main differs from the verified release PR #${number}.`);
  const checkout = git('branch', '--show-current');
  if (checkout === branch) exec('git', ['switch', 'main']);
  else if (checkout !== 'main') throw new Error('Checkout changed during release merge.');
  exec('git', ['merge', '--ff-only', sha]);
  return sha;
}

function ghReleaseExists(tag, exec = run) {
  try {
    exec('gh', ['release', 'view', tag, '--json', 'tagName'], { capture: true });
    return true;
  } catch {
    return false;
  }
}

function buildScaffoldNotes(prevTag, nextTag, commits, schemaVersion) {
  const lines = commits.map((line) => `- ${line}`).join('\n');
  return [
    `# ${nextTag}`,
    '',
    '<!-- 릴리스 요약을 여기에 작성하세요. -->',
    '',
    `**데이터 호환성 및 유의사항:** SQLite 스키마 **${schemaVersion}**을 그대로 사용하며 별도 마이그레이션 없이 \`${prevTag}\` 이후 작업실 DB를 즉시 열어요. [데이터 호환성](../DATA-MIGRATIONS.md#현재-버전) · [업데이트 안내](../UPDATES.md)`,
    '',
    '<details>',
    '<summary>변경 근거</summary>',
    '',
    `- 범위: \`${prevTag}..${nextTag}\``,
    lines || '- (변경 커밋 없음)',
    '',
    '</details>',
    '',
  ].join('\n');
}

export function releaseChecks({ fullTest }) {
  return [
    ['run', 'quality'],
    ['run', 'build'],
    ...(fullTest ? [['test']] : []),
    ['run', 'verify', '--', 'browser-smoke'],
  ].map((args) => `npm ${args.join(' ')}`);
}

export function runReleaseChecks(checks, execute, { headSha, nextTag }) {
  for (const check of checks) {
    console.log(`==> ${check}`);
    try {
      execute(check.split(' ').slice(1));
    } catch {
      throw new Error(
        [
          `Release gate failed: \`${check}\` did not pass on ${headSha} with the ${nextTag} version bump.`,
          `Fix it, confirm with \`${checks.join(' && ')}\`, then restore the bump (git checkout -- package.json package-lock.json README.md README.ko.md) and run release:cut again.`,
        ].join('\n')
      );
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!SEMVER_RELEASE_RE.test(options.version)) {
    throw new Error('Specify --version X.Y.Z or X.Y.Z-rc.N (semver)');
  }
  const nextVersion = options.version;
  const isPrerelease = isPrereleaseVersion(nextVersion);
  const nextTag = `v${nextVersion}`;
  const pkg = JSON.parse(readUtf8('package.json'));
  const prevVersion = pkg.version;
  const schemaVersion = readDatabaseSchemaVersion();
  const prevTag = run('git', ['describe', '--tags', '--abbrev=0'], { capture: true }).trim();

  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
  const resumeBranch = branch === `codex/release-${nextTag}`;
  if (branch !== 'main' && !resumeBranch) {
    throw new Error(`Start release:cut on 'main' (current: ${branch})`);
  }
  const dirtyRaw = run('git', ['status', '--porcelain'], { capture: true });
  const dirtyPaths = parseDirtyPaths(dirtyRaw);
  const disallowedDirty = dirtyPaths.filter((p) => !PRE_EDITABLE_RELEASE_DOCS.includes(p));
  if (disallowedDirty.length > 0) {
    throw new Error(
      `Working tree is not clean (${disallowedDirty.join(', ')}). Only ${PRE_EDITABLE_RELEASE_DOCS.join(', ')} may be pre-edited before release:cut.`
    );
  }
  assertSchemaDocsAligned(schemaVersion);

  const localTag = run('git', ['tag', '-l', nextTag], { capture: true }).trim();
  const { main: originSha, tag: remoteTag } = remoteRefs(nextTag);

  const headSha = run('git', ['rev-parse', 'HEAD'], { capture: true }).trim();
  if (!resumeBranch && headSha !== originSha) {
    throw new Error(`HEAD (${headSha}) differs from origin/main (${originSha}). Sync main first.`);
  }

  const headSubject = run('git', ['log', '-1', '--pretty=%s', 'HEAD'], { capture: true }).trim();
  const releaseDocRel = `docs/releases/${nextTag}.md`;
  const releaseDocExists = existsSync(path.join(root, releaseDocRel));
  const isResume =
    !resumeBranch &&
    detectCommittedRelease({
      prevVersion,
      nextVersion,
      nextTag,
      dirtyPaths,
      headSha,
      originSha,
      headSubject,
      releaseDocExists,
    });

  if (
    resumeBranch &&
    (prevVersion !== nextVersion ||
      dirtyPaths.length ||
      !releaseDocExists ||
      headSubject !== `chore(release): ${nextTag}`)
  )
    throw new Error(`Cannot resume ${branch} without its clean version commit.`);

  if (!isResume) {
    if (localTag) {
      throw new Error(`Tag ${nextTag} already exists locally.`);
    }
    if (remoteTag) {
      throw new Error(`Tag ${nextTag} already exists on origin.`);
    }
  }

  const commitsRaw = run('git', ['log', `${prevTag}..HEAD`, '--oneline'], { capture: true }).trim();
  const commits = commitsRaw ? commitsRaw.split(/\r?\n/u) : [];

  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          status: 'DRY_RUN',
          resume: isResume || resumeBranch,
          prevVersion,
          prevTag,
          nextVersion,
          nextTag,
          schemaVersion,
          headSha,
          hasLocalTag: Boolean(localTag),
          hasRemoteTag: Boolean(remoteTag),
          commitCount: commits.length,
          commits,
          releaseDoc: releaseDocRel,
          modifiedSchemaDocs: dirtyPaths.filter((p) => SCHEMA_SYNC_DOCS.includes(p)),
          checks: isResume ? [] : releaseChecks(options),
          push: options.push,
          deploy: options.deploy,
        },
        null,
        2
      )
    );
    return;
  }

  let releaseSha = headSha;

  if (isResume || resumeBranch) {
    if (!options.push) {
      console.log(
        `Release ${nextTag} (${headSha}) is already committed on ${branch}. Re-run with --push (and optional --deploy) to finish CI verification, tagging, GitHub Release, and deployment.`
      );
      return;
    }
    console.log(`==> Resuming committed release ${nextTag} (${headSha})`);
    if (isResume) verifyResumedMerge(headSubject, headSha);
  } else {
    if (options.notesFile) {
      const absNotes = path.resolve(options.notesFile);
      if (!existsSync(absNotes)) {
        throw new Error(`Notes file not found: ${absNotes}`);
      }
      writeUtf8(releaseDocRel, readFileSync(absNotes, 'utf8'));
    } else if (options.scaffold) {
      writeUtf8(releaseDocRel, buildScaffoldNotes(prevTag, nextTag, commits, schemaVersion));
    } else if (!releaseDocExists) {
      throw new Error(
        `Provide --notes-file <path>, pass --scaffold, or pre-create ${releaseDocRel}.`
      );
    }

    updateJsonVersion('package.json', nextVersion);
    updateJsonVersion('package-lock.json', nextVersion);
    if (!isPrerelease) {
      updateReadmeVersionRefs('README.ko.md', nextVersion, schemaVersion);
      updateReadmeVersionRefs('README.md', nextVersion, schemaVersion);
    }
  }

  if (!isResume) {
    runReleaseChecks(releaseChecks(options), (args) => run('npm', args), { headSha, nextTag });
    if (!options.push) {
      console.log(
        `Prepared ${nextTag} locally (${releaseDocRel}, package.json, package-lock.json, README*.md; DB schema ${schemaVersion}). Review README summary banners, then commit or re-run with --push.`
      );
      return;
    }

    if (options.scaffold && !options.notesFile) {
      throw new Error('Refusing --push with unedited --scaffold release notes; write notes first.');
    }
    releaseSha = mergeRelease({
      nextTag,
      baseSha: resumeBranch ? capture(run, 'git', 'rev-parse', 'HEAD^') : headSha,
      files: ['package.json', 'package-lock.json', ...PRE_EDITABLE_RELEASE_DOCS, releaseDocRel],
      resume: resumeBranch,
    });
  }

  waitForMainQuality(releaseSha);
  await requireCi({ commit: releaseSha, branch: 'main' });

  const tags = verifyReleaseTarget(nextTag, releaseSha);
  if (!tags.local) {
    run('git', ['tag', '-a', nextTag, releaseSha, '-m', nextTag]);
  } else {
    console.log(`==> Local tag ${nextTag} already exists`);
  }
  if (!tags.remote) {
    run('git', ['push', 'origin', `refs/tags/${nextTag}`]);
  } else {
    console.log(`==> Remote tag ${nextTag} already exists on origin`);
  }
  if (!ghReleaseExists(nextTag)) {
    run('gh', [
      'release',
      'create',
      nextTag,
      '--verify-tag',
      ...(isPrerelease ? ['--prerelease'] : []),
      '--title',
      nextTag,
      '--notes-file',
      path.join(root, releaseDocRel),
    ]);
  } else {
    console.log(`==> GitHub Release ${nextTag} already exists`);
  }

  if (options.deploy) {
    if (!verifyReleaseTarget(nextTag, releaseSha).remote)
      throw new Error(`Missing remote tag ${nextTag}.`);
    console.log(`==> Deploying ${nextTag} (${releaseSha}) to Oracle`);
    run('npm', ['run', 'release:oracle', '--', '--config', options.config, '--source-ref', 'main']);
  }
}

if (isMain(import.meta.url)) await main();
