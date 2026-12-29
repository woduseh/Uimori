import { expect, test, vi } from 'vitest';
import { sha256Hex } from '../core/sha256.js';
import { readerPresentationRevisions } from '../server/chat/reader-data.js';
import { inspectSceneBranchTree } from '../server/chat/scene-branch-ops.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { invokeHelperSceneSearch } from '../server/helper/helper-scene-tools.js';
import { readHelperChatIndex } from '../server/helper/helper-store-operations.js';
import { usageReport } from '../server/providers/usage-report.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore } from './fixtures/story.js';

function seed(count: number) {
  const store = createTestStore();
  const chat = createFixtureChat(store, '장면 읽기 비용');
  const insert =
    store.db.prepare(`INSERT INTO sources(id,chat_id,parent_revision,text,hash,created_at,request_text)
 VALUES(?,?,?,?,?,?,?)`);
  const ids: string[] = [];
  store.transaction(() => {
    for (let i = 0; i < count; i++) {
      const text = '등대 😀 ' + i;
      const id = 'scene-' + i;
      insert.run(
        id,
        chat.id,
        ids.at(-1) ?? null,
        text,
        sha256Hex(text),
        new Date(1700000000000 + i).toISOString(),
        '요청 ' + i
      );
      ids.push(id);
    }
    store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(ids.at(-1)!, chat.id);
  });
  return { store, chat, ids };
}

async function measured<T>(fn: () => T) {
  const usage = { statements: 0, elapsedMs: 0 };
  const result = await measureSql(usage, fn);
  return { result, count: usage.statements };
}

test.each([100, 1000])(
  'helper scene reads batch queries over %i scenes and page prose only for the index',
  async (count) => {
    const { store, chat, ids } = seed(count);
    const batch = vi.spyOn(store, 'sourcesBatch');
    const page = await measured(() => readHelperChatIndex(store, chat.id, { order: 'newest' }));
    expect(page.result.messages).toHaveLength(50);
    expect(page.result.messages[0]).toMatchObject({
      id: ids.at(-1),
      originalLength: ('등대 😀 ' + (count - 1)).length,
      translation: 'none',
    });
    expect(batch).toHaveBeenCalledWith(ids.slice(-50).reverse());
    const tree = await measured(() =>
      inspectSceneBranchTree(store, chat.id, { offset: 5, limit: 5, includePreviews: false })
    );
    expect(tree.result.totalScenes).toBe(count);
    expect(tree.result.nodes.map((n) => n.sourceId)).toEqual(ids.slice(5, 10));
    expect(batch).toHaveBeenLastCalledWith(ids.slice(5, 10));
    const search = (target: string, includeBranches = false) =>
      measured(() =>
        invokeHelperSceneSearch(store, chat.id, {
          patterns: ['등대'],
          limit: 1,
          target,
          includeBranches,
        })
      );
    const original = await search('original');
    const branches = await search('original', true);
    const noTranslation = await search('translation');
    expect(original.result).toMatchObject({
      scannedScenes: count,
      totalMatches: count,
      nextOffset: 1,
      matches: [{ editTarget: { sourceId: ids[0] } }],
    });
    expect(branches.result).toMatchObject({
      totalMatches: count,
      matches: [{ activeBranch: true }],
    });
    expect(noTranslation.result).toMatchObject({ unmatchedTranslations: count, scannedScenes: 0 });
    store.db
      .prepare(`INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,created_at,updated_at)
 SELECT 'job-' || id,chat_id,id,hash,'translation','failed',created_at,created_at FROM sources WHERE chat_id=?`)
      .run(chat.id);
    const failed = await search('translation');
    const withJobs = await measured(() => readHelperChatIndex(store, chat.id, { order: 'newest' }));
    expect(failed.result).toMatchObject({ unmatchedTranslations: count, scannedScenes: 0 });
    expect(withJobs.result.messages.every((m) => m.translation === 'failed')).toBe(true);
    const counts = [page, tree, original, branches, noTranslation, failed, withJobs].map(
      (r) => r.count
    );
    expect(Math.max(...counts)).toBeLessThanOrEqual(12);
  }
);

test('helper search and index use the same translation snapshot as a single read after a failed replacement', async () => {
  const store = createTestStore();
  const { id } = createFixtureChat(store, '번역 이력');
  const a = completedSource(store, id, '이전 원고');
  const b = completedSource(store, id, '별도의 원고');
  const c = completedSource(store, id, '가려진 원고');
  updateSceneContext(store, c.id, { sceneEnabled: false, expectedRevision: 0 });
  for (const s of [a, b, c])
    store.editTranslation(s.id, {
      text: '등대의 불빛',
      expectedSourceHash: s.hash,
      expectedRevision: 0,
    });
  const insert =
    store.db.prepare(`INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,created_at,updated_at)
 VALUES(?,?,?,?,'translation','failed',?,?,?)`);
  insert.run('new-failed', id, a.id, a.hash, 2, a.createdAt, a.createdAt);
  insert.run('different-hash', id, a.id, sha256Hex('다른 원고'), 3, a.createdAt, a.createdAt);
  store.editSource(b.id, { text: '바뀐 원고', expectedRevision: 0 });
  const index = readHelperChatIndex(store, id, {});
  expect(index.messages).toMatchObject([
    { translation: 'current' },
    { translation: 'stale', hash: sha256Hex('바뀐 원고'), editRevision: 1 },
    { translation: 'current', sceneEnabled: false },
  ]);
  const args = { target: 'translation', patterns: ['불빛'] };
  const single = (await invokeHelperSceneSearch(store, id, { ...args, sourceId: a.id })) as {
    editTarget: unknown;
  };
  expect(single.editTarget).toMatchObject({ expectedRevision: 2, expectedSourceHash: a.hash });
  await expect(invokeHelperSceneSearch(store, id, args)).resolves.toMatchObject({
    totalMatches: 1,
    unmatchedTranslations: 1,
    excludedScenes: 1,
    matches: [{ editTarget: single.editTarget }],
  });
  await expect(
    invokeHelperSceneSearch(store, id, { ...args, includeDisabled: true, includeBranches: true })
  ).resolves.toMatchObject({
    totalMatches: 2,
    unmatchedTranslations: 1,
    excludedScenes: 0,
  });
});

test('a reader page hashes only its ancestor ledger and keeps fallback stamps across branches', () => {
  const { store, chat, ids } = seed(1000);
  const db = store.db;
  const active = ids.slice(0, 9);
  const targets = [ids[3]!, ids[1]!];
  const revisions = (chain?: string[], scope = targets) =>
    readerPresentationRevisions(store, chat.id, scope, undefined, undefined, chain);
  expect(revisions(active)).toEqual(revisions());
  db.prepare('UPDATE sources SET parent_revision=? WHERE id=?').run(ids[0]!, ids[9]!);
  const insert = db.prepare(`INSERT INTO narrative_ledger_events(
 id,chat_id,source_id,seq,kind,op,claim_id,status,origin,payload,created_at)
 VALUES(?,?,?,?,'fact','assert',?,'confirmed','author',?,?)`);
  const iso = new Date().toISOString();
  const append = (id: string, source: string | null, seq = 1) =>
    insert.run(id, chat.id, source, seq, id, JSON.stringify({ textMd: id }), iso);
  append('root', null);
  append('before', ids[0]!);
  append('visible', ids[2]!);
  append('visible-2', ids[2]!, 2);
  const before = revisions(active);
  expect(before).toEqual(revisions());
  store.transaction(() => {
    for (const id of ids.slice(4, 999)) append('later-' + id, id);
  });
  append('sibling', ids[9]!, 2);
  expect(revisions(active)).toEqual(before);
  expect(revisions(active, [ids[9]!])).toEqual(revisions(undefined, [ids[9]!]));
  const prepare = db.prepare.bind(db);
  let rows = 0;
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    const stmt = prepare(sql);
    if (sql.includes('FROM narrative_ledger_events') && sql.includes('payload')) {
      stmt.all = new Proxy(stmt.all, {
        apply(fn, receiver, args) {
          const result = Reflect.apply(fn, receiver, args);
          rows += result.length;
          return result;
        },
      });
    }
    return stmt;
  });
  try {
    expect(revisions(active)).toEqual(before);
  } finally {
    spy.mockRestore();
  }
  expect(rows).toBe(4);
  append('changed', ids[2]!, 3);
  const after = revisions(active);
  expect(after).toEqual(revisions());
  expect(after[ids[1]!]).toBe(before[ids[1]!]);
  expect(after[ids[3]!]).not.toBe(before[ids[3]!]);
});

test('daily usage reuses its date formatter across both occurrences of the DST hour', () => {
  const store = createTestStore();
  const add =
    store.db.prepare(`INSERT INTO attempts(id,role,connection_id,model_id,status,request,started_at,input_tokens,cost_usd)
 VALUES(?,'main','local','local','completed','{}',?,10,0.5)`);
  const at = [
    '2026-11-01T03:59:59.999Z',
    '2026-11-01T04:00:00.000Z',
    '2026-11-01T05:30:00.000Z',
    '2026-11-01T06:30:00.000Z',
    '2026-11-02T04:59:59.999Z',
    '2026-11-02T05:00:00.000Z',
  ];
  store.transaction(() => {
    for (let i = 0; i < 7500; i++) add.run(String(i), at[i % at.length]!);
  });
  const formatters = vi.spyOn(Intl, 'DateTimeFormat');
  try {
    const report = usageReport(store, {
      from: '2026-11-01',
      to: '2026-11-01',
      timeZone: 'America/New_York',
    });
    expect(report.days).toMatchObject([
      { day: '2026-11-01', calls: 5000, inputTokens: 50000, reportedUsd: 2500 },
    ]);
    expect(formatters.mock.calls.length).toBeLessThanOrEqual(3);
  } finally {
    formatters.mockRestore();
  }
});
