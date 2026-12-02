import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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
const PRE_EDITABLE_RELEASE_DOCS = ['README.ko.md', 'README.md', ...SCHEMA_SYNC_DOCS];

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

function updateReadmeVersionRefs(relPath, prevVersion, nextVersion, schemaVersion) {
  const prevTag = `v${prevVersion}`;
  const nextTag = `v${nextVersion}`;
  const content = readUtf8(relPath);
  const updated = content
    .replaceAll(`**현재 버전 \`${prevTag}\``, `**현재 버전 \`${nextTag}\``)
    .replaceAll(`**Current version \`${prevTag}\``, `**Current version \`${nextTag}\``)
    .replace(/· DB 스키마 \d+/gu, `· DB 스키마 ${schemaVersion}`)
    .replace(/· DB schema \d+/gu, `· DB schema ${schemaVersion}`)
    .replaceAll(`\`${prevTag}\` 릴리스가 공개됐는지`, `\`${nextTag}\` 릴리스가 공개됐는지`)
    .replaceAll(`\`${prevTag}\` release is published`, `\`${nextTag}\` release is published`)
    .replaceAll(`git clone --branch ${prevTag} `, `git clone --branch ${nextTag} `);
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
    if (runs.length === 0) return latest;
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
    headSubject === `chore(release): ${nextTag}`
  );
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

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!/^\d+\.\d+\.\d+$/u.test(options.version)) {
    throw new Error('Specify --version X.Y.Z (semver)');
  }
  const nextVersion = options.version;
  const nextTag = `v${nextVersion}`;
  const pkg = JSON.parse(readUtf8('package.json'));
  const prevVersion = pkg.version;
  const schemaVersion = readDatabaseSchemaVersion();
  const prevTag = run('git', ['describe', '--tags', '--abbrev=0'], { capture: true }).trim();

  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
  if (branch !== 'main') {
    throw new Error(`release:cut must run on 'main' branch (current: ${branch})`);
  }
  const dirtyRaw = run('git', ['status', '--porcelain'], { capture: true });
  const dirtyPaths = parseDirtyPaths(dirtyRaw);
  const disallowedDirty = dirtyPaths.filter((p) => !PRE_EDITABLE_RELEASE_DOCS.includes(p));
  if (disallowedDirty.length > 0) {
    throw new Error(
      `Working tree is not clean (${disallowedDirty.join(', ')}). Only ${PRE_EDITABLE_RELEASE_DOCS.join(', ')} may be pre-edited before release:cut.`
    );
  }
  const modifiedSchemaDocs = dirtyPaths.filter((p) => SCHEMA_SYNC_DOCS.includes(p));
  assertSchemaDocsAligned(schemaVersion);

  const localTag = run('git', ['tag', '-l', nextTag], { capture: true }).trim();
  const remoteTag = run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${nextTag}`], {
    capture: true,
  }).trim();

  const headSha = run('git', ['rev-parse', 'HEAD'], { capture: true }).trim();
  const originSha = run('git', ['rev-parse', 'origin/main'], { capture: true }).trim();
  if (headSha !== originSha) {
    throw new Error(`HEAD (${headSha}) differs from origin/main (${originSha}). Sync main first.`);
  }

  const headSubject = run('git', ['log', '-1', '--pretty=%s', 'HEAD'], { capture: true }).trim();
  const releaseDocRel = `docs/releases/${nextTag}.md`;
  const releaseDocExists = existsSync(path.join(root, releaseDocRel));
  const isResume = detectCommittedRelease({
    prevVersion,
    nextVersion,
    nextTag,
    dirtyPaths,
    headSha,
    originSha,
    headSubject,
    releaseDocExists,
  });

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
          resume: isResume,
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
          modifiedSchemaDocs,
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

  const releaseEnv = { ...process.env, UIMORI_ALLOW_RELEASE: '1' };
  let releaseSha = headSha;

  if (isResume) {
    if (!options.push) {
      console.log(
        `Release ${nextTag} (${headSha}) is already committed on main. Re-run with --push (and optional --deploy) to finish CI verification, tagging, GitHub Release, and deployment.`
      );
      return;
    }
    console.log(`==> Resuming committed release ${nextTag} (${headSha})`);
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
    updateReadmeVersionRefs('README.ko.md', prevVersion, nextVersion, schemaVersion);
    updateReadmeVersionRefs('README.md', prevVersion, nextVersion, schemaVersion);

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

    run('git', [
      'add',
      'package.json',
      'package-lock.json',
      'README.ko.md',
      'README.md',
      releaseDocRel,
      ...modifiedSchemaDocs,
    ]);
    run('git', ['commit', '-m', `chore(release): ${nextTag}`]);
    releaseSha = run('git', ['rev-parse', 'HEAD'], { capture: true }).trim();
    console.log(`==> Pushing ${nextTag} (${releaseSha}) directly to main (single CI gate)`);
    run('git', ['push', 'origin', 'main'], { env: releaseEnv });
  }

  waitForMainQuality(releaseSha);

  if (!localTag) {
    run('git', ['tag', '-a', nextTag, '-m', nextTag]);
  } else {
    console.log(`==> Local tag ${nextTag} already exists`);
  }
  if (!remoteTag) {
    run('git', ['push', 'origin', nextTag], { env: releaseEnv });
  } else {
    console.log(`==> Remote tag ${nextTag} already exists on origin`);
  }
  if (!ghReleaseExists(nextTag)) {
    run('gh', [
      'release',
      'create',
      nextTag,
      '--title',
      nextTag,
      '--notes-file',
      path.join(root, releaseDocRel),
    ]);
  } else {
    console.log(`==> GitHub Release ${nextTag} already exists`);
  }

  if (options.deploy) {
    console.log(`==> Deploying ${nextTag} (${releaseSha}) to Oracle`);
    run('npm', ['run', 'release:oracle', '--', '--config', options.config, '--source-ref', 'main']);
  }
}

if (isMain(import.meta.url)) main();
