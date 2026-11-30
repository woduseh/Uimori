import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { splitSource } from '../core/auxiliary.js';
import { countTextTokens, textTokenExcerpt } from '../core/text-tokens.js';
import { createApp, type App } from '../server/app.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const directories: string[] = [];
const stores: Store[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-hotpaths-'));
  directories.push(directory);
  const store = new Store(join(directory, 'story.sqlite'));
  stores.push(store);
  return { store, directory };
}

test('ProductStore snapshot cache invalidates on profile/version writes and isolates caller mutations', () => {
  const { store } = createStore();
  const chat = createFixtureChat(store, 'snapshot-cache');

  const first = store.product.snapshot(chat.id, 'inspect');
  const readOnly1 = store.product.snapshotReadOnly(chat.id, 'inspect');
  const readOnly2 = store.product.snapshotReadOnly(chat.id, 'inspect');
  expect(readOnly1).toBe(readOnly2);

  // Mutating caller's snapshot copy must not pollute cache
  first.authorNote = 'MUTATED_LOCAL';
  expect(store.product.snapshotReadOnly(chat.id, 'inspect').authorNote).not.toBe('MUTATED_LOCAL');

  // Updating chat profile invalidates cache via TEMP trigger
  const current = store.product.profile(chat.id);
  store.product.updateProfile(chat.id, {
    expectedRevision: current.revision,
    image: current.image,
    authorNote: 'Updated note',
  });
  const afterUpdate = store.product.snapshotReadOnly(chat.id, 'inspect');
  expect(afterUpdate).not.toBe(readOnly1);
  expect(afterUpdate.authorNote).toBe('Updated note');
});

test('hasNativeRisuAttachments matches snapshot without full build and splitSource cache rejects tampered text', () => {
  const { store } = createStore();
  const nativeChat = createFixtureChat(store, 'native-flag');
  const snapshotSpy = vi.spyOn(store.product, 'snapshot');
  const readOnlySpy = vi.spyOn(store.product, 'snapshotReadOnly');
  expect(store.product.hasNativeRisuAttachments(nativeChat.id)).toBe(true);
  expect(snapshotSpy).not.toHaveBeenCalled();
  expect(readOnlySpy).not.toHaveBeenCalled();
  snapshotSpy.mockRestore();
  readOnlySpy.mockRestore();

  const nativeSnap = store.product.snapshot(nativeChat.id, 'inspect');
  const expectedNative =
    !!nativeSnap.packages?.some((pkg) => pkg.nativeRisu) ||
    Object.values(nativeSnap.promptPresets ?? {}).some(
      (preset) => preset?.program.nativeRisuPreset
    );
  expect(store.product.hasNativeRisuAttachments(nativeChat.id)).toBe(expectedNative);

  const s1 = completedSource(store, nativeChat.id, 'First paragraph.\n\nSecond paragraph.');
  const s2 = completedSource(store, nativeChat.id, 'Third paragraph.\n\nFourth paragraph.');
  const batched = store.sourcesBatch([s1.id, s2.id]);
  expect(batched.map((s) => s.id)).toEqual([s1.id, s2.id]);
  expect(batched[0].blocks?.length).toBe(2);

  // Tampered text with old hash must still throw SOURCE_IDENTITY_INVALID
  const validHash = createHash('sha256').update(s1.text).digest('hex');
  expect(
    splitSource({ id: s1.id, chatId: nativeChat.id, text: s1.text, hash: validHash })
  ).toHaveLength(2);
  expect(() =>
    splitSource({ id: s1.id, chatId: nativeChat.id, text: 'Tampered!', hash: validHash })
  ).toThrow('SOURCE_IDENTITY_INVALID');
});

test('textTokenExcerpt handles long texts from start and end within exact token budget', () => {
  const longText = Array.from(
    { length: 400 },
    (_, i) => `장면 ${i + 1}: 어두운 복도 끝에서 은빛 랜턴이 흔들렸다. `
  ).join('\n');
  expect(longText.length).toBeGreaterThan(12000);

  for (const side of ['start', 'end'] as const) {
    const out = textTokenExcerpt(longText, 300, { side, marker: '…' });
    expect(out.truncated).toBe(true);
    expect(out.tokens).toBeLessThanOrEqual(300);
    expect(out.tokens).toBe(countTextTokens(out.text));
    expect(out.tokens).toBeGreaterThan(250);
  }
});

test('package presentation uses deterministic ETag across app restarts and persists L2 disk cache', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-pres-cache-'));
  directories.push(directory);
  const dbPath = join(directory, 'app.sqlite');

  const app1 = await createApp({ dbPath, buildId: 'b1', testMode: true });
  apps.push(app1);
  const chat = createFixtureChat(app1.store, 'pres-cache');
  const src = completedSource(app1.store, chat.id, 'Deterministic presentation prose.');
  const res1 = await app1.inject({
    method: 'GET',
    url: `/api/chats/${chat.id}/sources/${src.id}/presentation`,
  });
  expect(res1.statusCode).toBe(200);
  const etag1 = String(res1.headers.etag ?? '');
  expect(etag1).toMatch(/^W\/"v\d+\./);
  const cacheDir = `${dbPath}.presentation-cache`;
  expect(existsSync(cacheDir)).toBe(true);
  expect(readdirSync(cacheDir).some((name) => name.endsWith('.json'))).toBe(true);
  await app1.close();
  apps.pop();

  // Second app instance with a new process boot gets identical ETag and 304 hit
  const app2 = await createApp({ dbPath, buildId: 'b2', testMode: true });
  apps.push(app2);
  const res2 = await app2.inject({
    method: 'GET',
    url: `/api/chats/${chat.id}/sources/${src.id}/presentation`,
    headers: { 'if-none-match': etag1 },
  });
  expect(res2.statusCode).toBe(304);
  expect(res2.headers.etag).toBe(etag1);
});
