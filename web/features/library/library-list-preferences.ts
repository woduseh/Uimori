import type { LibraryCategory } from '../../../core/library-organization.js';
import type { ContentKind } from '../../../core/product.js';
import { tryParseJson } from '../../lib/json.js';
import { readOptionalJson, writeOptionalStorage } from '../../lib/optional-storage.js';
import {
  readPresentationSetting,
  removePresentationSetting,
  writePresentationSetting,
} from '../settings/presentation-settings.js';
import { storageKeys } from '../../lib/storage-keys.js';

const collapsedFoldersKey = storageKeys.libraryCollapsedFolders;

export type PrimaryLibraryTab = 'bot' | 'persona' | 'module';
export type LibrarySort = 'name' | 'name-desc' | 'manual';
export type LibraryViewMode = 'cards' | 'list';
export type LibraryCardRatio = '1:1' | '2:3' | '3:4' | '9:16';

export const LIBRARY_CARD_RATIOS: LibraryCardRatio[] = ['1:1', '2:3', '3:4', '9:16'];
export const PRIMARY_LIBRARY_TABS: readonly PrimaryLibraryTab[] = ['bot', 'persona', 'module'];

export const contentLabelKeys: Record<ContentKind, string> = {
  bot: '봇',
  persona: '페르소나',
  module: '모듈',
};

function storedByTab(key: string) {
  return (readOptionalJson('local', key, null) ?? {}) as Record<string, unknown>;
}

export function savedLibraryViews(): Record<PrimaryLibraryTab, LibraryViewMode> {
  const defaults: Record<PrimaryLibraryTab, LibraryViewMode> = {
    bot: 'cards',
    persona: 'cards',
    module: 'list',
  };
  const stored = storedByTab(storageKeys.libraryViews);
  for (const id of PRIMARY_LIBRARY_TABS)
    if (stored[id] === 'cards' || stored[id] === 'list') defaults[id] = stored[id];
  return defaults;
}

export function savedLibraryCardRatios(): Record<PrimaryLibraryTab, LibraryCardRatio> {
  const defaults: Record<PrimaryLibraryTab, LibraryCardRatio> = {
    bot: '3:4',
    persona: '3:4',
    module: '1:1',
  };
  const stored = storedByTab(storageKeys.libraryCardRatios);
  for (const id of PRIMARY_LIBRARY_TABS)
    if (LIBRARY_CARD_RATIOS.includes(stored[id] as LibraryCardRatio))
      defaults[id] = stored[id] as LibraryCardRatio;
  return defaults;
}

export function savedLibrarySorts(): Record<PrimaryLibraryTab, LibrarySort> {
  const defaults: Record<PrimaryLibraryTab, LibrarySort> = {
    bot: 'name',
    persona: 'name',
    module: 'name',
  };
  const stored = storedByTab(storageKeys.librarySorts);
  for (const id of PRIMARY_LIBRARY_TABS)
    if (stored[id] === 'name' || stored[id] === 'name-desc' || stored[id] === 'manual')
      defaults[id] = stored[id];
  return defaults;
}

export function savedLibraryManualOrders(): Record<PrimaryLibraryTab, string[]> {
  const defaults: Record<PrimaryLibraryTab, string[]> = { bot: [], persona: [], module: [] };
  const stored = storedByTab(storageKeys.libraryManualOrders);
  for (const id of PRIMARY_LIBRARY_TABS)
    if (Array.isArray(stored[id]))
      defaults[id] = stored[id].filter((value): value is string => typeof value === 'string');
  return defaults;
}

function saveCategoryPreference(key: string, category: LibraryCategory, value: string | string[]) {
  const stored = readOptionalJson('local', key, null);
  const current = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  writeOptionalStorage('local', key, JSON.stringify({ ...current, [category]: value }));
}

export function saveLibrarySort(category: LibraryCategory, sort: LibrarySort) {
  saveCategoryPreference(storageKeys.librarySorts, category, sort);
}

export function saveLibraryView(category: LibraryCategory, view: string) {
  saveCategoryPreference(storageKeys.libraryViews, category, view);
}

export function saveLibraryCardRatio(category: LibraryCategory, ratio: string) {
  saveCategoryPreference(storageKeys.libraryCardRatios, category, ratio);
}

export function saveLibraryManualOrder(category: LibraryCategory, ids: string[]) {
  saveCategoryPreference(storageKeys.libraryManualOrders, category, ids);
}

export function readCollapsedFolders(): string[] {
  const stored = tryParseJson(readPresentationSetting(collapsedFoldersKey), []);
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
}

export function saveCollapsedFolders(ids: string[]) {
  if (ids.length) writePresentationSetting(collapsedFoldersKey, JSON.stringify(ids));
  else removePresentationSetting(collapsedFoldersKey);
}
