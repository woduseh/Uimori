import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { root } from './lib.mjs';

export function git(args, cwd = root) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function changedFiles(cwd = root) {
  const files = (args) => git(args, cwd).split('\0').filter(Boolean);
  // Keep deletions for checks that scan the tree, including both ends of a rename.
  const diff = (base) => files(['diff', '--name-only', '--no-renames', '-z', base, '--']);
  const local = [...diff('HEAD'), ...files(['ls-files', '--others', '--exclude-standard', '-z'])];
  if (local.length || git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim() === 'main') {
    return { base: 'HEAD', files: [...new Set(local)] };
  }
  const base = 'origin/main...HEAD';
  try {
    return { base, files: diff(base) };
  } catch (error) {
    console.warn('[git] Cannot compare with origin/main. ' + error.message);
    return { base: 'HEAD', files: [] };
  }
}

// Vitest related follows imports, not the files read by our repository guards.
export function checkTargets(files, cwd = root) {
  const inputs = new Set();
  const browser = [];
  for (const file of files) {
    if (
      /^(?:docs\/.*\.(?:md|ts)|(?:AGENTS|README(?:\.ko)?|THIRD_PARTY_NOTICES)\.md|package\.json)$/u.test(
        file
      )
    ) {
      inputs.add('tests/docs-code-map.test.ts');
    }
    if (/^web\/.*\.css$/u.test(file)) inputs.add('tests/web-style-tokens.test.ts');
    if (file === 'tests/feature-map.json' || file.endsWith('.spec.ts')) {
      inputs.add('tests/architecture-invariants.test.ts');
      if (file.endsWith('.spec.ts') && existsSync(path.join(cwd, file))) browser.push(file);
    } else if (
      /^(?:core|server|web|packages|scripts|tests)\/.*\.[cm]?[jt]sx?$/u.test(file) &&
      existsSync(path.join(cwd, file))
    ) {
      inputs.add(file);
    }
  }
  return { inputs: [...inputs], browser };
}
