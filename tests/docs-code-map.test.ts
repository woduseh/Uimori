import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { NATIVE_TRANSFER_SUPPORTED_VERSIONS } from '../core/native-transfer.js';
import { getSettingsCategories } from '../web/features/settings/settings-categories.js';

const root = fileURLToPath(new URL('../', import.meta.url));

const LOCAL_FILE_REF =
  /(?<![a-zA-Z0-9_./-])((?:core|server|web|packages|scripts|tests|docs|fixtures|third_party)\/[a-zA-Z0-9_./<>*-]+\.(?:json|mjs|tsx|ts|css|js|md|svg|png|ttf|yml|yaml|py))/gu;

const NPM_RUN_REF = /\bnpm(?:\.cmd)?\s+run\s+([a-zA-Z0-9:_-]+)/gu;
const MARKDOWN_LINK_REF = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu;

function collectVerifiedDocs(): string[] {
  const docs: string[] = [
    join(root, 'AGENTS.md'),
    join(root, 'CHANGELOG.md'),
    join(root, 'README.md'),
    join(root, 'README.ko.md'),
    join(root, 'SECURITY.md'),
    join(root, 'THIRD_PARTY_NOTICES.md'),
  ].filter((file) => existsSync(file));
  const docsRoot = join(root, 'docs');
  for (const entry of readdirSync(docsRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      docs.push(join(docsRoot, entry.name));
    }
  }
  const devDir = join(docsRoot, 'dev');
  if (existsSync(devDir)) {
    for (const entry of readdirSync(devDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        docs.push(join(devDir, entry.name));
      }
    }
  }
  const walkSkills = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkSkills(full);
      else if (entry.isFile() && entry.name === 'SKILL.md') docs.push(full);
    }
  };
  walkSkills(join(docsRoot, 'skills'));
  return docs.sort();
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/u)) {
    if (/^\s*(?:`{3,}|~{3,})/u.test(line)) {
      inFence = !inFence;
      lines.push('');
      continue;
    }
    lines.push(inFence ? '' : line);
  }
  return lines.join('\n');
}

function githubHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (/^(?:`{3,}|~{3,})/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
    if (!match) continue;
    const heading = match[1]!
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/`([^`]*)`/gu, '$1')
      .replace(/[*~]/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_ -]/gu, '')
      .replace(/ /gu, '-');
    const seen = counts.get(heading) ?? 0;
    counts.set(heading, seen + 1);
    slugs.add(seen === 0 ? heading : `${heading}-${seen}`);
  }
  return slugs;
}

test('all README, AGENTS, docs/*.md, docs/dev/*.md and SKILL.md file paths, npm scripts, and relative links resolve', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  const validScripts = new Set(Object.keys(pkg.scripts ?? {}));
  const headingCache = new Map<string, Set<string>>();
  const getSlugs = (filePath: string) => {
    let cached = headingCache.get(filePath);
    if (!cached) {
      cached = githubHeadingSlugs(readFileSync(filePath, 'utf8'));
      headingCache.set(filePath, cached);
    }
    return cached;
  };

  const docFiles = collectVerifiedDocs();
  expect(docFiles.length).toBeGreaterThanOrEqual(45);
  const productGuides = docFiles.filter((file) => dirname(file) === join(root, 'docs'));
  const modelSettings = getSettingsCategories(true).filter(
    ({ key }) => key === 'models' || key === 'generation'
  );

  const problems: string[] = [];
  for (const filePath of docFiles) {
    const relDoc = relative(root, filePath).replaceAll('\\', '/');
    const raw = readFileSync(filePath, 'utf8');

    for (const match of raw.matchAll(LOCAL_FILE_REF)) {
      const ref = match[1]!;
      if (ref.includes('*') || ref.includes('<')) continue;
      if (!existsSync(join(root, ref))) {
        problems.push(`${relDoc}: missing file path ${ref}`);
      }
    }

    for (const match of raw.matchAll(NPM_RUN_REF)) {
      const script = match[1]!;
      if (!validScripts.has(script)) {
        problems.push(`${relDoc}: unknown npm script "npm run ${script}"`);
      }
    }

    const prose = stripFencedCodeBlocks(raw).replace(/`[^`\n]+`/gu, '');
    const linkedFiles = new Set<string>();
    for (const match of prose.matchAll(MARKDOWN_LINK_REF)) {
      const href = match[1]!;
      if (/^(?:https?:|mailto:|skill:)/iu.test(href)) continue;
      const hashIndex = href.indexOf('#');
      const targetPart = (hashIndex === -1 ? href : href.slice(0, hashIndex)).split('?')[0]!;
      const rawAnchor = hashIndex === -1 ? undefined : href.slice(hashIndex + 1);
      const targetPath = targetPart ? resolve(dirname(filePath), targetPart) : filePath;
      linkedFiles.add(targetPath);

      if (!existsSync(targetPath)) {
        problems.push(`${relDoc}: broken link target ${href}`);
        continue;
      }

      if (rawAnchor !== undefined && targetPath.endsWith('.md')) {
        const anchor = decodeURIComponent(rawAnchor);
        if (!getSlugs(targetPath).has(anchor)) {
          problems.push(`${relDoc}: missing heading anchor ${href}`);
        }
      }
    }

    if (relDoc === 'README.md' || relDoc === 'README.ko.md') {
      for (const guide of productGuides) {
        if (!linkedFiles.has(guide)) {
          problems.push(`${relDoc}: missing guide link to ${relative(root, guide)}`);
        }
      }
    }

    // Search aliases such as 작업 동작 can outlive the visible section they used to name.
    for (const [, page, section] of prose.matchAll(/\*\*설정 → ([^*\n]+?) → ([^*\n]+?)\*\*/gu)) {
      const category = modelSettings.find(({ label }) => label === page);
      if (!category) continue;
      const first = section!.split(' → ')[0];
      if (!category.destinations?.some(({ group, label }) => (group || label) === first)) {
        problems.push(`${relDoc}: unknown settings path ${page} → ${section}`);
      }
    }
  }

  expect(problems, `Broken references in repository docs:\n${problems.join('\n')}`).toEqual([]);
});

test('the transfer guide documents each supported payload version', () => {
  const guide = readFileSync(join(root, 'docs', 'NATIVE-TRANSFER.md'), 'utf8');
  const versions = Array.from(guide.matchAll(/^\s*- \*\*v(\d+)\*\*/gmu), (match) =>
    Number(match[1])
  );
  expect(versions).toEqual(NATIVE_TRANSFER_SUPPORTED_VERSIONS);
});

test('repository docs stay aligned with current schema version and db_query views', () => {
  const schemaSource = readFileSync(join(root, 'server', 'db', 'database-schema.ts'), 'utf8');
  const schemaVersion = /DATABASE_SCHEMA_VERSION\s*=\s*(\d+)/u.exec(schemaSource)?.[1];
  const minSchemaVersion = /MIN_SUPPORTED_SCHEMA_VERSION\s*=\s*(\d+)/u.exec(schemaSource)?.[1];
  expect(schemaVersion).toBeTruthy();
  expect(minSchemaVersion).toBeTruthy();

  const selfHostDocs = readFileSync(join(root, 'docs', 'SELF-HOST.md'), 'utf8');
  expect(selfHostDocs).toContain(`스키마 ${schemaVersion}`);
  const readmeKo = readFileSync(join(root, 'README.ko.md'), 'utf8');
  expect(readmeKo).toContain(`· DB 스키마 ${schemaVersion}`);
  expect(readmeKo).toContain(`(스키마 ${schemaVersion})`);
  expect(readmeKo).toContain(`스키마 ${minSchemaVersion}~${schemaVersion}`);
  const readmeEn = readFileSync(join(root, 'README.md'), 'utf8');
  expect(readmeEn).toContain(`· DB schema ${schemaVersion}`);
  expect(readmeEn).toContain(`(schema ${schemaVersion})`);
  expect(readmeEn).toContain(`schema ${minSchemaVersion}–${schemaVersion}`);
  const migrationsDoc = readFileSync(join(root, 'docs', 'DATA-MIGRATIONS.md'), 'utf8');
  expect(migrationsDoc).toContain(`스키마 **${schemaVersion}**`);
  expect(migrationsDoc).toContain(`스키마 ${minSchemaVersion}~${schemaVersion}`);
  const updatesDoc = readFileSync(join(root, 'docs', 'UPDATES.md'), 'utf8');
  expect(updatesDoc).toContain(`스키마 **${schemaVersion}**`);
  expect(updatesDoc).toContain(`| ${minSchemaVersion}~${schemaVersion} | 현재 버전 |`);
  const tailscaleDoc = readFileSync(join(root, 'docs', 'TAILSCALE-DEPLOY.md'), 'utf8');
  expect(tailscaleDoc).toContain(`스키마 ${schemaVersion}`);
  expect(tailscaleDoc).toContain(`스키마 ${minSchemaVersion}`);
  const deletionDoc = readFileSync(join(root, 'docs', 'DELETION.md'), 'utf8');
  expect(deletionDoc).toContain(`스키마 ${minSchemaVersion} → ${schemaVersion}`);
  const backupsDoc = readFileSync(join(root, 'docs', 'AUTOMATIC-BACKUPS.md'), 'utf8');
  expect(backupsDoc).toContain(`스키마 ${minSchemaVersion}~${schemaVersion}`);

  const dbQuerySource = readFileSync(join(root, 'server', 'db', 'db-query.ts'), 'utf8');
  const viewBlock = /VIEW_NAMES\s*=\s*\[([\s\S]*?)\]\s*as const/u.exec(dbQuerySource)?.[1] ?? '';
  const viewCount = [...viewBlock.matchAll(/'agent_[a-z_]+'/gu)].length;
  expect(viewCount).toBeGreaterThanOrEqual(10);
  const helperDocs = readFileSync(join(root, 'docs', 'HELPER-TOOLS.md'), 'utf8');
  expect(helperDocs).toContain(`${viewCount}개 임시 읽기 전용 뷰`);
});
