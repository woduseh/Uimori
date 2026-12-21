import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';

export function readSettingsLocation(
  key: string,
  available: readonly string[],
  fallback: string,
  normalize?: (saved: string) => string
) {
  const raw = readOptionalStorage('local', key);
  const saved = raw && normalize ? normalize(raw) : raw;
  return saved && available.includes(saved) ? saved : fallback;
}

export function rememberSettingsLocation(key: string, section: string) {
  writeOptionalStorage('local', key, section);
}
