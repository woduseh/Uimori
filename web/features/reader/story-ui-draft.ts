import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';

export function readStoryUiDraft(key: string): Record<string, string> {
  const stored = readOptionalJson('session', key, null);
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof v === 'string') result[k] = v;
  }
  return result;
}

export function writeStoryUiDraft(key: string, values: Record<string, string>): boolean {
  const hasAny = Object.values(values).some((v) => v.length > 0);
  if (hasAny) return writeOptionalStorage('session', key, JSON.stringify(values));
  removeOptionalStorage('session', key);
  return true;
}
