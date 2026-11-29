import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const CODE_MAP_PATH = join(root, 'docs', 'dev', 'CODE-MAP.md');

const LOCAL_FILE_REF =
  /(?<![a-zA-Z0-9_./-])((?:core|server|web|packages|runner|scripts|tests)\/[a-zA-Z0-9_./<>*-]+\.(?:json|mjs|tsx|ts|css|js))/gu;

test('every concrete source file path referenced in docs/dev/CODE-MAP.md exists on disk', () => {
  const doc = readFileSync(CODE_MAP_PATH, 'utf8');
  const seen = new Set<string>();
  const missing: string[] = [];

  for (const match of doc.matchAll(LOCAL_FILE_REF)) {
    const ref = match[1]!;
    if (ref.includes('*') || ref.includes('<') || seen.has(ref)) continue;
    seen.add(ref);
    if (!existsSync(join(root, ref))) {
      missing.push(ref);
    }
  }

  expect(seen.size).toBeGreaterThan(100);
  expect(missing, `Missing paths in docs/dev/CODE-MAP.md:\n${missing.join('\n')}`).toEqual([]);
});
