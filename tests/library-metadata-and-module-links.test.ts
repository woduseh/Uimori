import { expect, test, vi } from 'vitest';
import {
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
} from '../core/content-model.js';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { listContents } from '../server/helper/helper-resource-tools.js';
import { readContentNarrativeGraph } from '../server/library/narrative-graph-store.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { createTestStore, reopenTestStore } from './fixtures/story.js';

test('content listings search metadata before pagination, preserving folders and legacy rows', () => {
  const store = createTestStore();
  const card = store.product.content(fixtureBotInput('ÉTÉ 항구', '본문'.repeat(50_000)));
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    title: 'Été 등대',
    work: createEmptyNativeWork(),
  });
  const hidden = store.product.content(fixtureBotInput('Été 여관'));
  const folder = store.libraryOrganization.createFolder({ category: 'bot', title: '여름' })
    .folders[0]!;
  store.libraryOrganization.move({
    category: 'bot',
    folderId: folder.id,
    items: [{ kind: 'content', id: card.id }],
  });
  store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(hidden.id);
  store.db
    .prepare(
      "UPDATE versions SET title=NULL, subkind=NULL, summary_json=NULL WHERE kind='content' AND id=?"
    )
    .run(work.id);

  const expected = [card, work]
    .map(({ id, title, kind, revision }) => ({
      id,
      title,
      kind,
      revision,
      folderId: id === card.id ? folder.id : null,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const hydrate = vi.spyOn(store.product, 'all');
  expect(listContents(store, { query: ' éTÉ ', limit: 1 })).toEqual({
    items: expected.slice(0, 1),
    total: 2,
    offset: 0,
    limit: 1,
    nextOffset: 1,
  });
  expect(listContents(store, { query: 'BOT', offset: 1, limit: 1 })).toEqual({
    items: expected.slice(1),
    total: 2,
    offset: 1,
    limit: 1,
    nextOffset: null,
  });
  expect(listContents(store, { query: work.id.toUpperCase() }).items).toEqual(
    expected.filter((item) => item.id === work.id)
  );
  expect(hydrate).not.toHaveBeenCalled();
});

test('opening a graph only needs the visible owner revision, even if the graph itself is cached', () => {
  const store = createTestStore();
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    title: '등대',
    work: createEmptyNativeWork(),
  });
  const stored = vi.spyOn(store.product, 'stored');
  expect(readContentNarrativeGraph(store, work.id).contentRevision).toBe(work.revision);
  store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(work.id);
  expect(() => readContentNarrativeGraph(store, work.id)).toThrow('LIBRARY_ITEM_DELETED');
  expect(stored).not.toHaveBeenCalled();
});

test('module changes notify each dependent chat once across formats, reopens and rollbacks', () => {
  const seed = createTestStore();
  const moduleInput = {
    format: NATIVE_MODULE_FORMAT,
    title: '공통',
    module: createEmptyNativeModule(),
  };
  const leaf = seed.product.content(moduleInput);
  const modules = [{ id: leaf.id, revision: leaf.revision }];
  const parent = seed.product.content({
    ...moduleInput,
    title: '하위 모듈',
    module: { ...moduleInput.module, modules },
  });
  const workInput = { format: NATIVE_WORK_FORMAT, title: '항구', work: createEmptyNativeWork() };
  const work = seed.product.content({
    ...workInput,
    work: { ...workInput.work, modules: [{ id: parent.id, revision: parent.revision }] },
  });
  const card = fixtureBotInput('여관');
  const legacy = seed.product.content({ ...card, package: { ...card.package, modules } });
  const persona = seed.product.content({
    format: NATIVE_PERSONA_FORMAT,
    title: '여행자',
    persona: { ...createEmptyNativePersona(), modules },
  });
  const plain = seed.product.content(fixtureBotInput('등대'));
  const throughWork = seed.createChat('전이', { botId: work.id });
  const throughLegacy = seed.createChat('레거시', { botId: legacy.id });
  const throughPersona = seed.createChat('페르소나', { botId: plain.id, persona });
  const multiple = seed.createChat('두 경로', { botId: legacy.id, persona });
  const direct = seed.createChat('직접', { botId: plain.id, modules });
  seed.createChat('무관', { botId: plain.id });
  seed.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(parent.id);
  // Simulate a pre-index workspace. Hidden modules remain usable in existing chats.
  seed.db.exec('DROP INDEX versions_content_modules');
  const store = reopenTestStore(seed);
  const affected = () => {
    const before = store.db.prepare('SELECT seq FROM event_sequence WHERE id=1').get()!;
    const current = store.product.stored('content', leaf.id);
    store.product.content(
      { ...moduleInput, title: '수정', expectedRevision: current.revision },
      leaf.id
    );
    return store.db
      .prepare("SELECT chat_id FROM events WHERE seq>? AND kind='profile.updated' ORDER BY chat_id")
      .all(before.seq)
      .map((row) => row.chat_id);
  };
  const always = [throughLegacy.id, throughPersona.id, multiple.id, direct.id].sort();
  const all = [...always, throughWork.id].sort();
  expect(affected()).toEqual(all);
  const unlink = () =>
    store.product.content({ ...workInput, expectedRevision: work.revision }, work.id);
  expect(() =>
    store.transaction(() => {
      unlink();
      expect(affected()).toEqual(always);
      throw new Error('roll back');
    })
  ).toThrow('roll back');
  expect(affected()).toEqual(all);
  unlink();
  expect(affected()).toEqual(always);
});
