import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { isNativeWorkContent } from '../core/content-model.js';
import { readerDetail } from '../server/chat/reader.js';
import { listBookmarks } from '../server/chat/reading-state.js';
import {
  builtinStarterWorks,
  DEFAULT_STARTER_WORK_ID,
  installStarterWork,
} from '../server/library/builtin-starter-works.js';
import { readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import { Store } from '../server/store.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createTempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-starter-work-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

describe('built-in opt-in starter works', () => {
  test('never auto-seeds starter works on a fresh store and lists public-domain catalog', () => {
    const store = createTempStore();
    expect(store.product.library().contents).toHaveLength(0);
    const catalog = builtinStarterWorks();
    expect(catalog.map((item) => item.id)).toContain(DEFAULT_STARTER_WORK_ID);
    expect(catalog[0]!.sourceNotice).toMatch(/Public domain/u);
  });

  test('installs Sherlock Holmes starter work with full narrative graph, demo chat, ledger, and bookmark', async () => {
    const store = createTempStore();
    const installed = await installStarterWork(store, DEFAULT_STARTER_WORK_ID);

    expect(installed.work.title).toBe('셜록 홈즈: 베이커가의 기록');
    expect(installed.chat).not.toBeNull();
    expect(installed.chat!.title).toBe('주홍색 연구: 브릭스턴 가의 전보');

    const content = store.product.available('content', installed.work.id);
    expect(isNativeWorkContent(content)).toBe(true);
    if (isNativeWorkContent(content)) {
      expect(content.work.openings).toHaveLength(2);
      expect(content.work.controls).toHaveLength(2);
      expect(content.work.presentation?.reader?.prose?.surface).toBe('paper');
    }

    const graph = readNarrativeGraph(store.db, installed.work.id);
    expect(graph.entities).toHaveLength(3);
    expect(graph.relations).toHaveLength(1);
    expect(graph.voiceSeeds).toHaveLength(1);
    expect(graph.epistemics).toHaveLength(1);
    expect(graph.epistemics[0]!.holders).toHaveLength(2);

    const chatId = installed.chat!.id;
    const reader = readerDetail(store, chatId, {});
    expect(reader.reader.total).toBe(1);
    expect(reader.sources[0]!.text).toContain('로리스턴 가든 3번지');

    const ledger = store.narrativeLedger.readReplayedState(chatId, reader.sources[0]!.id).state;
    expect(ledger.facts).toHaveLength(2);
    expect(ledger.openThreads).toHaveLength(2);
    expect(Object.keys(ledger.epistemicStates)).toHaveLength(1);

    const bookmarks = listBookmarks(store, chatId);
    expect(bookmarks).toHaveLength(1);
    expect(bookmarks[0]!.title).toContain('그레그슨 경감');
  });

  test('supports openChat: false and rejects unknown starter work IDs with 404', async () => {
    const store = createTempStore();
    const workOnly = await installStarterWork(store, DEFAULT_STARTER_WORK_ID, { openChat: false });
    expect(workOnly.chat).toBeNull();
    expect(store.product.available('content', workOnly.work.id).title).toBe(
      '셜록 홈즈: 베이커가의 기록'
    );

    await expect(installStarterWork(store, 'non-existent-work')).rejects.toThrow(
      /Unknown starter work/u
    );
  });
});
