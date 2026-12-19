import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export function readFeatureMap(directory = root) {
  return JSON.parse(readFileSync(path.join(directory, 'tests/feature-map.json'), 'utf8'));
}

export function browserSpecs(map) {
  return new Map(
    Object.values(map.domains).flatMap((domain) => domain.specs.map((entry) => [entry.file, entry]))
  );
}
