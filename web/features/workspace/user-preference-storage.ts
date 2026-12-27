import type { UserPreferences } from '#contracts';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { emitPresentationSync } from '../../lib/presentation-settings.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { normalizeReadability } from '../reader/reading-preferences.js';
import { VISUAL_DENSITY_CHOICES, VISUAL_SCALE_CHOICES } from '../reader/visuals/visual-state.js';

type Preferences = Omit<UserPreferences, 'revision'>;
export type PreferenceName = keyof Preferences;

// Only workspace settings belong here. Layout and editor state stay on this device.
const keys = {
  readability: storageKeys.readability,
  readingLanguage: storageKeys.readingLanguage,
  responseDisplay: storageKeys.responseDisplay,
  illustrationsCollapsed: storageKeys.illustrationsCollapsed,
  visualDensity: storageKeys.visualDensity,
  visualScale: storageKeys.visualScale,
  workDesignEnabled: storageKeys.workDesignEnabled,
  favoriteThemes: storageKeys.favoriteThemes,
} satisfies Record<Exclude<PreferenceName, 'botTreeSort' | 'botTreeOrder'>, string>;

export function preferenceForKey(key: string) {
  return (Object.keys(keys) as (keyof typeof keys)[]).find((name) => keys[name] === key);
}

function ids(value: unknown, maxLength: number, count: number) {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((id): id is string => typeof id === 'string' && !!id.trim() && id.length <= maxLength)
    .slice(0, count);
}

function readTree() {
  const value = readOptionalJson('local', storageKeys.botTree, null);
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readLocalPreferences(): Preferences {
  const result: Preferences = {};
  const style = readOptionalJson('local', keys.readability, null);
  if (style && typeof style === 'object') result.readability = normalizeReadability(style);
  const language = readOptionalStorage('local', keys.readingLanguage);
  if (language === 'original' || language === 'translation') result.readingLanguage = language;
  const display = readOptionalStorage('local', keys.responseDisplay);
  if (display === 'complete' || display === 'stream') result.responseDisplay = display;
  for (const key of ['illustrationsCollapsed', 'workDesignEnabled'] as const) {
    const value = readOptionalStorage('local', keys[key]);
    if (value === 'true' || value === 'false') result[key] = value === 'true';
  }
  const density = readOptionalStorage('local', keys.visualDensity);
  const scale = readOptionalStorage('local', keys.visualScale);
  const validDensity = VISUAL_DENSITY_CHOICES.find((choice) => density === choice);
  const validScale = VISUAL_SCALE_CHOICES.find((choice) => scale === choice);
  if (validDensity) result.visualDensity = validDensity;
  if (validScale) result.visualScale = validScale;
  const favorites = ids(readOptionalJson('local', keys.favoriteThemes, null), 160, 64);
  if (favorites) result.favoriteThemes = favorites;
  const tree = readTree();
  if (tree.sort === 'recent' || tree.sort === 'manual') result.botTreeSort = tree.sort;
  const order = ids(tree.order, 200, 512);
  if (order) result.botTreeOrder = order;
  return result;
}

export function initialPreferences() {
  const local = readLocalPreferences();
  // The sidebar saves its expanded nodes even if the user has never chosen a sort order.
  if (local.botTreeSort === 'recent' && !local.botTreeOrder?.length) delete local.botTreeSort;
  if (!local.botTreeOrder?.length) delete local.botTreeOrder;
  return local;
}

export function applyRemoteUserPreferences(
  prefs: UserPreferences,
  pending: ReadonlySet<PreferenceName>
) {
  if (!prefs.revision) return;
  const changed: string[] = [];
  function update(key: string, next: string | null) {
    if (readOptionalStorage('local', key) === next) return;
    if (next === null) removeOptionalStorage('local', key);
    else if (!writeOptionalStorage('local', key, next)) return;
    changed.push(key);
  }
  for (const name of Object.keys(keys) as (keyof typeof keys)[]) {
    if (pending.has(name)) continue;
    const value = prefs[name];
    // Absence restores the setting's own fallback, including work-defined image sizes.
    update(
      keys[name],
      value == null ? null : typeof value === 'object' ? JSON.stringify(value) : String(value)
    );
  }
  const tree = readTree();
  if (Object.keys(tree).length || prefs.botTreeSort || prefs.botTreeOrder) {
    if (!pending.has('botTreeSort')) tree.sort = prefs.botTreeSort ?? 'recent';
    if (!pending.has('botTreeOrder')) tree.order = prefs.botTreeOrder ?? [];
    update(storageKeys.botTree, JSON.stringify(tree));
  }
  if (changed.length) emitPresentationSync(changed);
}

// Values already live under their own keys. Only remember which edits still need acknowledgement.
function names(value: unknown) {
  return new Set<PreferenceName>(
    Array.isArray(value)
      ? value.filter(
          (name) =>
            typeof name === 'string' &&
            (Object.hasOwn(keys, name) || name === 'botTreeSort' || name === 'botTreeOrder')
        )
      : []
  );
}

export function pendingPreferences() {
  const data = readOptionalJson('local', storageKeys.pendingPreferences, null) as Record<
    string,
    unknown
  > | null;
  return {
    revision: typeof data?.revision === 'number' ? data.revision : null,
    fields: names(data?.fields),
    review: names(data?.review),
  };
}

export function rememberPending({
  fields,
  review,
  revision,
}: ReturnType<typeof pendingPreferences>) {
  if (fields.size || review.size)
    return writeOptionalStorage(
      'local',
      storageKeys.pendingPreferences,
      JSON.stringify({ revision, fields: [...fields], review: [...review] })
    );
  removeOptionalStorage('local', storageKeys.pendingPreferences);
  return true;
}
