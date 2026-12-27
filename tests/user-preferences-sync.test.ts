import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { UpdateUserPreferences, UserPreferences } from '#contracts';
import { createPreferenceSync } from '../web/features/workspace/user-preferences-sync.js';
import {
  readLocalPreferences,
  pendingPreferences,
} from '../web/features/workspace/user-preference-storage.js';
import { DEFAULT_READABILITY } from '../web/features/reader/reading-preferences.js';
import { storageKeys as keys } from '../web/lib/storage-keys.js';
import { ApiError } from '../web/lib/api.js';
import { writePresentationSetting } from '../web/lib/presentation-settings.js';

const disconnect: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  const values = new Map<string, string>();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
afterEach(() => {
  while (disconnect.length) disconnect.pop()!();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function tab() {
  const save = vi.fn<(patch: UpdateUserPreferences) => Promise<UserPreferences>>();
  const refresh = vi.fn<() => Promise<UserPreferences>>();
  const cache = vi.fn();
  const report = vi.fn();
  const sync = createPreferenceSync({ save, refresh, cache, report });
  const close = sync.connect();
  disconnect.push(close);
  return { sync, save, refresh, cache, report, close };
}
const tick = () => vi.advanceTimersByTimeAsync(300);

test('a slow or failed first read cannot publish a stale device snapshot', async () => {
  localStorage.setItem(keys.readingLanguage, 'original');
  const { sync, save, report } = tab();
  writePresentationSetting(keys.responseDisplay, 'complete');
  await tick();
  sync.readFailed();
  expect(report).toHaveBeenLastCalledWith('read');
  expect(save).not.toHaveBeenCalled();
  save.mockResolvedValueOnce({
    revision: 5,
    responseDisplay: 'complete',
    readingLanguage: 'translation',
  });
  sync.receive({ revision: 4, readingLanguage: 'translation', responseDisplay: 'stream' });
  expect(readLocalPreferences()).toMatchObject({
    readingLanguage: 'translation',
    responseDisplay: 'complete',
  });
  await tick();
  expect(save.mock.calls).toEqual([[{ responseDisplay: 'complete' }]]);
  expect(pendingPreferences().fields.size).toBe(0);
});

test('initial import is guarded, excludes device settings and never promotes an untouched sidebar', async () => {
  localStorage.setItem(
    keys.botTree,
    JSON.stringify({ open: { foo: true }, mode: 'activity', sort: 'recent', order: [] })
  );
  localStorage.setItem(keys.fontSize, '23');
  localStorage.setItem(keys.readingWidth, '880');
  const empty = tab();
  empty.sync.receive({ revision: 0 });
  await tick();
  expect(empty.save).not.toHaveBeenCalled();
  empty.close();
  localStorage.setItem(keys.readingLanguage, 'original');
  localStorage.setItem(keys.favoriteThemes, '["one"]');
  const { sync, save } = tab();
  save.mockResolvedValue({ revision: 1, readingLanguage: 'original', favoriteThemes: ['one'] });
  sync.receive({ revision: 0 });
  await tick();
  sync.receive({ revision: 0 });
  await tick();
  expect(save.mock.calls).toEqual([
    [{ expectedRevision: 0, readingLanguage: 'original', favoriteThemes: ['one'] }],
  ]);
});

test('losing a simultaneous initial import retries only actual edits against the winner', async () => {
  localStorage.setItem(keys.readingLanguage, 'original');
  const { sync, save, refresh } = tab();
  save.mockRejectedValueOnce(new ApiError('conflict', 409)).mockResolvedValueOnce({
    revision: 2,
    readingLanguage: 'translation',
    responseDisplay: 'complete',
  });
  refresh.mockResolvedValue({ revision: 1, readingLanguage: 'translation' });
  sync.receive({ revision: 0 });
  writePresentationSetting(keys.responseDisplay, 'complete');
  await tick();
  await tick();
  expect(save.mock.calls).toEqual([
    [{ expectedRevision: 0, readingLanguage: 'original', responseDisplay: 'complete' }],
    [{ responseDisplay: 'complete' }],
  ]);
  expect(localStorage.getItem(keys.readingLanguage)).toBe('translation');
});

test('newer remote fields and edits made mid-save survive delayed replies without echoing changes', async () => {
  const { sync, save, cache } = tab();
  let finish!: (saved: UserPreferences) => void;
  const first = new Promise<UserPreferences>((resolve) => {
    finish = resolve;
  });
  save.mockReturnValueOnce(first).mockResolvedValueOnce({
    revision: 4,
    readingLanguage: 'translation',
    workDesignEnabled: false,
  });
  sync.receive({ revision: 1 });
  writePresentationSetting(keys.readingLanguage, 'original');
  await tick();
  writePresentationSetting(keys.readingLanguage, 'translation');
  sync.receive({ revision: 3, readingLanguage: 'original', workDesignEnabled: false });
  finish({ revision: 2, readingLanguage: 'original' });
  await tick();
  await tick();
  expect(cache).toHaveBeenCalledTimes(1);
  expect(save.mock.calls).toEqual([
    [{ readingLanguage: 'original' }],
    [{ readingLanguage: 'translation' }],
  ]);
  expect(readLocalPreferences()).toMatchObject({
    readingLanguage: 'translation',
    workDesignEnabled: false,
  });
});

test('a sparse workspace uses implicit defaults, keeping geometry and tree expansion local', async () => {
  const { sync, save } = tab();
  const tree = { open: { 'bot:one': true }, mode: 'activity' };
  localStorage.setItem(keys.botTree, JSON.stringify(tree));
  localStorage.setItem(keys.fontSize, '22');
  localStorage.setItem(keys.theme, 'dark');
  const prefs = {
    readability: DEFAULT_READABILITY,
    readingLanguage: 'original',
    visualScale: 'lg',
    visualDensity: 'vn',
    illustrationsCollapsed: true,
    workDesignEnabled: false,
    responseDisplay: 'complete',
    favoriteThemes: ['frame'],
    botTreeSort: 'manual',
    botTreeOrder: ['bot:one'],
  } as const;
  sync.receive({
    revision: 3,
    ...prefs,
    favoriteThemes: [...prefs.favoriteThemes],
    botTreeOrder: [...prefs.botTreeOrder],
  });
  expect(readLocalPreferences()).toEqual(prefs);
  sync.receive({ revision: 4, visualScale: null, favoriteThemes: [], botTreeOrder: [] });
  expect(readLocalPreferences()).toEqual({
    favoriteThemes: [],
    botTreeSort: 'recent',
    botTreeOrder: [],
  });
  expect(JSON.parse(localStorage.getItem(keys.botTree)!)).toMatchObject(tree);
  expect(localStorage.getItem(keys.fontSize)).toBe('22');
  expect(localStorage.getItem(keys.theme)).toBe('dark');
  await tick();
  expect(save).not.toHaveBeenCalled();
});

test('failed changes survive reload, and an offline browser cannot silently overwrite a newer workspace', async () => {
  const first = tab();
  first.sync.receive({ revision: 3, readingLanguage: 'translation' });
  first.save.mockRejectedValueOnce(new Error('offline'));
  writePresentationSetting(keys.readingLanguage, 'original');
  await tick();
  expect(first.report).toHaveBeenLastCalledWith('save');
  first.close();
  const next = tab();
  next.sync.receive({ revision: 4, readingLanguage: 'translation' });
  await tick();
  expect(next.report).toHaveBeenLastCalledWith(['readingLanguage']);
  expect(next.save).not.toHaveBeenCalled();
  expect(localStorage.getItem(keys.readingLanguage)).toBe('original');
  next.sync.resolveReview(false);
  expect(localStorage.getItem(keys.readingLanguage)).toBe('translation');
  expect(pendingPreferences().fields.size).toBe(0);
});

test('a lost successful response is reconciled on reconnect without a repeated write', async () => {
  const { sync, save, refresh, report } = tab();
  sync.receive({ revision: 9 });
  save.mockRejectedValueOnce(new Error('offline'));
  writePresentationSetting(keys.responseDisplay, 'complete');
  await tick();
  refresh.mockResolvedValue({ revision: 10, responseDisplay: 'complete' });
  window.dispatchEvent(new Event('online'));
  await tick();
  expect(save).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenLastCalledWith(null);
  expect(pendingPreferences().fields.size).toBe(0);
});

test('a first visit never drops or auto-uploads local lists absent from an established workspace', async () => {
  localStorage.setItem(keys.favoriteThemes, '["theme"]');
  localStorage.setItem(keys.botTree, JSON.stringify({ sort: 'manual', order: ['bot:one'] }));
  const { sync, save, report } = tab();
  sync.receive({ revision: 8 });
  await tick();
  expect(save).not.toHaveBeenCalled();
  expect(report).toHaveBeenLastCalledWith(['favoriteThemes', 'botTreeOrder']);
  save.mockResolvedValue({ revision: 9, favoriteThemes: ['theme'], botTreeOrder: ['bot:one'] });
  sync.resolveReview(true);
  await tick();
  expect(save).toHaveBeenCalledWith({ favoriteThemes: ['theme'], botTreeOrder: ['bot:one'] });
});

test('choosing the server list cannot discard a simultaneous reading edit', async () => {
  localStorage.setItem(keys.favoriteThemes, '["theme"]');
  const { sync, save } = tab();
  sync.receive({ revision: 8 });
  writePresentationSetting(keys.readingLanguage, 'original');
  sync.resolveReview(false);
  save.mockResolvedValue({ revision: 9, readingLanguage: 'original' });
  await tick();
  expect(save.mock.calls).toEqual([[{ readingLanguage: 'original' }]]);
  expect(localStorage.getItem(keys.favoriteThemes)).toBeNull();
});

test('reconnect checks server changes before retrying a failed offline write', async () => {
  const { sync, save, refresh, report } = tab();
  sync.receive({ revision: 1, readingLanguage: 'translation' });
  save.mockRejectedValueOnce(new Error('offline'));
  writePresentationSetting(keys.readingLanguage, 'original');
  await tick();
  refresh.mockResolvedValue({ revision: 2, readingLanguage: 'translation' });
  window.dispatchEvent(new Event('online'));
  await tick();
  expect(save).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenLastCalledWith(['readingLanguage']);
  expect(localStorage.getItem(keys.readingLanguage)).toBe('original');
});
