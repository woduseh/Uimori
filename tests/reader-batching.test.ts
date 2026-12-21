import { createHash } from 'node:crypto';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { describe, expect, test, vi } from 'vitest';
import type { Content } from '../core/product.js';
import { readerDetail } from '../server/chat/reader.js';
import { readerPresentationRevisions } from '../server/chat/reader-data.js';
import { setSceneTitle } from '../server/chat/scene-titles.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';
import { createTestStore, queued, reopenTestStore } from './fixtures/story.js';

function recordSql<T>(store: Store, fn: () => T): { result: T; queries: string[] } {
  const queries: string[] = [];
  const originalPrepare = store.db.prepare.bind(store.db);

  const dbSpy = vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
    const stmt = originalPrepare(sql);
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (
          typeof value === 'function' &&
          (prop === 'all' || prop === 'get' || prop === 'run' || prop === 'iterate')
        ) {
          return (...args: unknown[]) => {
            queries.push(sql);
            return value.apply(target, args);
          };
        }
        return value;
      },
    });
  });

  try {
    const usage = { statements: 0, elapsedMs: 0 };
    const result = measureSql(usage, fn);
    return { result, queries };
  } finally {
    dbSpy.mockRestore();
  }
}

function createBotWithStart(store: Store, id: string): Content {
  return store.product.content({
    kind: 'bot',
    title: `Bot ${id}`,
    description: 'Synthetic test bot',
    text: 'Bot prompt body',
    loading: 'pinned',
    relatedIds: [],
    package: nativeContent(
      {
        name: `Bot ${id}`,
        description: 'Synthetic test bot',
        first_mes: 'Opening scene prose.',
        alternate_greetings: ['Alternate opening scene prose.'],
      },
      { id }
    ),
  }) as Content;
}

function createExtraPackage(store: Store, id: string): Content {
  return store.product.content({
    kind: 'module',
    title: `Module ${id}`,
    description: 'Synthetic module',
    text: `Module body ${id}`,
    loading: 'pinned',
    relatedIds: [],
    package: nativeContent(
      {
        name: `Module ${id}`,
        description: 'Synthetic module',
      },
      { id }
    ),
  }) as Content;
}

function commitScene(store: Store, chatId: string, request: string, text: string) {
  const run = queued(store, chatId, request);
  store.startRun(run.id);
  const source = store.completeRun(run.id, text, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 20,
    costUsd: 0.001,
  });
  return { run: store.run(run.id), source };
}

function createCompletedThenFailedTranslation(
  store: Store,
  source: { id: string; hash: string },
  translatedText: string
) {
  const first = store.requestTranslation(source.id);
  store.claimJob(first.id, 'worker-1', {});
  store.finishAuxiliary(first.id, 1, 'worker-1', {
    status: 'completed',
    result: {
      mock: false,
      text: translatedText,
      sourceRevision: source.id,
      sourceHash: source.hash,
    },
    error: null,
  });
  const retry = store.retranslate(source.id);
  store.claimJob(retry.id, 'worker-1', {});
  store.failJob(retry.id, 1, 'worker-1', 'PROVIDER_FAILED');
  return { completedId: first.id, failedId: retry.id };
}

test('manuscript search keeps reader anchors before and after indexing, including the last successful translation', async () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Search anchors');
  const { source } = commitScene(
    store,
    chat.id,
    'Begin',
    'Lantern\r\n\r\n~~~\r\na\r\n\r\nb\r\n~~~\r\n\r\nLantern river'
  );
  createCompletedThenFailedTranslation(store, source, '등불\n\n등불 강가');
  const search = new ManuscriptSearch(store);
  const prefix = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 10);
  const anchor = (index: number, text: string) => `b-${prefix(source.id)}-${index}-${prefix(text)}`;
  const find = async (query: string, kind: 'original' | 'translation') => {
    const { items } = await search.search({ query, scope: 'workspace', kinds: [kind] });
    return items.map((item) => item.target.blockAnchor);
  };
  const verify = async () => {
    expect(await find('Lantern river', 'original')).toEqual([anchor(2, 'Lantern river')]);
    expect(await find('등불 강가', 'translation')).toEqual([anchor(1, '등불 강가')]);
    expect(await find('등불', 'translation')).toEqual([anchor(0, '등불')]);
  };
  try {
    await verify();
    await search.refreshBatch();
    expect(store.db.prepare('SELECT 1 FROM search_dirty_sources').get()).toBeUndefined();
    await verify();
  } finally {
    await search.close();
  }
});

describe('reader batching and preloaded context threading', () => {
  test('canChangePackageStart matches prior behavior in O(1) without calling SourceStore.history', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-starts');
    const startId = (bot as import('../core/product.js').LegacyRisuContent).package!.starts![0]!.id;
    const historySpy = vi.spyOn(store.sources, 'history');

    // 0-scene chat
    const emptyChat = createFixtureChat(store, 'Empty chat', { botId: bot.id });
    const emptyProfile = store.product.profile(emptyChat.id, emptyChat);
    expect(canChangePackageStart(store, emptyChat.id)).toBe(true);
    expect(
      canChangePackageStart(store, emptyChat.id, {
        chat: emptyChat,
        profile: emptyProfile,
        chain: [],
      })
    ).toBe(true);

    // 1-scene authored opening
    const authoredChat = createFixtureChat(store, 'Authored opening', { botId: bot.id });
    const authoredProfile = store.product.profile(authoredChat.id, authoredChat);
    createPackageStart(store, authoredChat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId,
      expectedSettingsRevision: authoredChat.settingsRevision,
      expectedProfileRevision: authoredProfile.revision,
      idempotencyKey: 'start-authored-1',
    });
    const refreshedAuthored = store.chat(authoredChat.id);
    expect(canChangePackageStart(store, authoredChat.id)).toBe(true);
    expect(
      canChangePackageStart(store, authoredChat.id, {
        chat: refreshedAuthored,
        profile: authoredProfile,
        chain: [refreshedAuthored.headRevision!],
      })
    ).toBe(true);

    // 1-scene non-authored opening
    const nonAuthoredChat = createFixtureChat(store, 'Non-authored opening', { botId: bot.id });
    commitScene(store, nonAuthoredChat.id, 'Hello', 'First normal scene.');
    const refreshedNonAuthored = store.chat(nonAuthoredChat.id);
    historySpy.mockClear();
    expect(canChangePackageStart(store, nonAuthoredChat.id)).toBe(false);
    expect(
      canChangePackageStart(store, nonAuthoredChat.id, {
        chat: refreshedNonAuthored,
        profile: store.product.profile(nonAuthoredChat.id, refreshedNonAuthored),
        chain: [refreshedNonAuthored.headRevision!],
      })
    ).toBe(false);

    // Multi-scene chat (2 scenes vs 20 scenes should execute identical O(1) SQL count)
    const multiChat = createFixtureChat(store, 'Multi scene', { botId: bot.id });
    for (let i = 0; i < 2; i++) {
      commitScene(store, multiChat.id, `Turn ${i}`, `Scene text ${i}.`);
    }
    historySpy.mockClear();
    const twoSceneRun = recordSql(store, () => canChangePackageStart(store, multiChat.id));
    expect(twoSceneRun.result).toBe(false);

    for (let i = 2; i < 20; i++) {
      commitScene(store, multiChat.id, `Turn ${i}`, `Scene text ${i}.`);
    }
    historySpy.mockClear();
    const twentySceneRun = recordSql(store, () => canChangePackageStart(store, multiChat.id));
    expect(twentySceneRun.result).toBe(false);
    expect(twentySceneRun.queries.length).toBe(twoSceneRun.queries.length);

    // With preloaded chain.length > 1, skips even the sources JOIN runs query
    const refreshedMulti = store.chat(multiChat.id);
    const multiProfile = store.product.profile(multiChat.id, refreshedMulti);
    const preloadedRun = recordSql(store, () =>
      canChangePackageStart(store, multiChat.id, {
        chat: refreshedMulti,
        profile: multiProfile,
        chain: ['s1', 's2'],
      })
    );
    expect(preloadedRun.result).toBe(false);
    expect(preloadedRun.queries).toHaveLength(0);

    expect(historySpy).not.toHaveBeenCalled();
  });

  test('ProductStore.profile executes one versions query regardless of packageAttachments count', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-attach');
    const modules = Array.from({ length: 5 }, (_, i) => createExtraPackage(store, `mod-${i}`));

    const chat = createFixtureChat(store, 'Attachments chat', { botId: bot.id });
    const initial = store.product.profile(chat.id, chat);
    const updated = store.product.updateProfile(chat.id, {
      expectedRevision: initial.revision,
      packageAttachments: [
        ...(initial.packageAttachments ?? []),
        ...modules.map((mod) => ({ id: mod.id, revision: mod.revision, role: 'module' as const })),
      ],
    });
    expect(updated.packageAttachments).toHaveLength(6);

    const { result: loaded, queries } = recordSql(store, () =>
      store.product.profile(chat.id, chat)
    );
    expect(loaded.packageAttachments?.map((item) => item.id)).toEqual([
      bot.id,
      ...modules.map((mod) => mod.id),
    ]);
    const versionsQueries = queries.filter((sql) => sql.includes('FROM versions'));
    expect(versionsQueries).toHaveLength(1);
    expect(queries.filter((sql) => sql.includes('FROM chats'))).toHaveLength(0);

    // Missing attachment throws 404 'content revision not found'
    store.db.prepare('UPDATE profiles SET body=? WHERE chat_id=?').run(
      JSON.stringify({
        ...loaded,
        packageAttachments: [
          ...(loaded.packageAttachments ?? []),
          { id: 'missing-content-id', revision: 1, role: 'module' },
        ],
      }),
      chat.id
    );
    expect(() => store.product.profile(chat.id, chat)).toThrow('content revision not found');
  });

  test('JobStore.batch executes constant SQL statements across multiple failed translation jobs', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Translation batch chat');
    const sources = Array.from({ length: 5 }, (_, i) => {
      const { source } = commitScene(
        store,
        chat.id,
        `Request ${i}`,
        `Paragraph ${i} source prose.`
      );
      return source;
    });
    const jobPairs = sources.map((source, i) =>
      createCompletedThenFailedTranslation(store, source, `Translated paragraph ${i}.`)
    );
    const sourcesById = new Map(sources.map((source) => [source.id, source]));

    const oneJob = recordSql(store, () =>
      store.jobsBatch([jobPairs[0]!.failedId], 'reader', sourcesById)
    );
    const fiveJobs = recordSql(store, () =>
      store.jobsBatch(
        jobPairs.map((pair) => pair.failedId),
        'reader',
        sourcesById
      )
    );

    expect(oneJob.queries.length).toBe(2);
    expect(fiveJobs.queries.length).toBe(2);
    for (let i = 0; i < jobPairs.length; i++) {
      const job = fiveJobs.result.get(jobPairs[i]!.failedId);
      expect(job?.status).toBe('failed');
      expect(job?.previousResult?.jobId).toBe(jobPairs[i]!.completedId);
      expect((job?.previousResult?.result as { text?: string } | undefined)?.text).toBe(
        `Translated paragraph ${i}.`
      );
    }

    // Without preloaded sourcesById, loads missing sources in one batch query (3 queries total)
    const withoutSources = recordSql(store, () =>
      store.jobsBatch(
        jobPairs.map((pair) => pair.failedId),
        'reader'
      )
    );
    expect(withoutSources.queries.length).toBe(3);
    expect(withoutSources.result.get(jobPairs[4]!.failedId)?.previousResult?.jobId).toBe(
      jobPairs[4]!.completedId
    );
  });

  test('readerDetail executes at most one CHAT_SELECT and one profiles query per request', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-reader');
    const modules = Array.from({ length: 3 }, (_, i) => createExtraPackage(store, `r-mod-${i}`));
    const chat = createFixtureChat(store, 'Reader detail chat', { botId: bot.id });
    const initial = store.product.profile(chat.id, chat);
    store.product.updateProfile(chat.id, {
      expectedRevision: initial.revision,
      packageAttachments: [
        ...(initial.packageAttachments ?? []),
        ...modules.map((mod) => ({ id: mod.id, revision: mod.revision, role: 'module' as const })),
      ],
    });
    for (let i = 0; i < 5; i++) {
      const { source } = commitScene(store, chat.id, `Turn ${i}`, `Scene prose ${i}.`);
      createCompletedThenFailedTranslation(store, source, `Translated scene ${i}.`);
    }

    const { result, queries } = recordSql(store, () => readerDetail(store, chat.id, {}));
    expect(result.sources).toHaveLength(5);
    expect(result.jobs).toHaveLength(5);
    expect(result.jobs.every((job) => job.previousResult !== undefined)).toBe(true);
    expect(result.reader.canChangePackageStart).toBe(false);

    const chatSelectQueries = queries.filter((sql) => /\bFROM chats\b/u.test(sql));
    const profileQueries = queries.filter((sql) => /\bFROM profiles\b/u.test(sql));
    expect(chatSelectQueries).toHaveLength(1);
    expect(profileQueries).toHaveLength(1);
  });

  test('readerDetail stays within SQLite statement budgets for 100-scene full loads and ?since= refreshes', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Budget 100 chat');
    let lastSourceId = '';
    for (let i = 0; i < 100; i++) {
      const { source } = commitScene(store, chat.id, `Turn ${i}`, `Scene prose ${i}.`);
      lastSourceId = source.id;
      if (i % 10 === 0) {
        setSceneTitle(store, source.id, { title: `Chapter ${i / 10 + 1}`, expectedTitle: '' });
      }
      if (i % 20 === 0) {
        const job = store.requestTranslation(source.id);
        store.claimJob(job.id, 'worker-1', {});
        store.finishAuxiliary(job.id, 1, 'worker-1', {
          status: 'completed',
          result: {
            mock: false,
            text: `번역 장면 ${i}.`,
            sourceRevision: source.id,
            sourceHash: source.hash,
          },
          error: null,
        });
      }
    }

    const full = recordSql(store, () => readerDetail(store, chat.id, {}));
    expect(full.queries.length).toBeLessThanOrEqual(10);
    expect(full.result.sources).toHaveLength(5);
    expect(full.result.reader.total).toBe(100);
    expect(full.result.reader.navigation).toHaveLength(100);
    expect(full.result.reader.navigation[0]?.title).toBe('Chapter 1');
    expect(full.result.reader.headSourceHash).toBe(store.source(lastSourceId).hash);
    expect(full.result.reader.activity).toHaveLength(30);
    expect(full.result.reader.activeJobs).toBe(0);
    expect(
      full.result.runs.every(
        (run) => !Object.hasOwn(run as Record<string, unknown>, 'hasNativeRisu')
      )
    ).toBe(true);

    // Presentation revisions from readerDetail must match standalone readerPresentationRevisions
    const refreshedChat = store.chat(chat.id);
    const refreshedProfile = store.product.profile(chat.id, refreshedChat);
    const chain = full.result.reader.navigation.map((item) => item.id);
    const standaloneRevisions = readerPresentationRevisions(
      store,
      chat.id,
      full.result.reader.order,
      refreshedProfile,
      refreshedChat.settings,
      chain
    );
    expect(full.result.reader.presentationRevisions).toEqual(standaloneRevisions);

    // ?since= refresh at current cursor
    const sinceSame = recordSql(store, () =>
      readerDetail(store, chat.id, {
        since: String(full.result.reader.cursor),
        navigationCursor: String(full.result.reader.cursor),
        known: full.result.reader.order.join(','),
      })
    );
    expect(sinceSame.queries.length).toBeLessThanOrEqual(8);
    expect(sinceSame.result.reader.navigationUnchanged).toBe(true);
    expect(sinceSame.result.reader.navigation).toEqual([]);
    expect(sinceSame.result.sources).toEqual([]);
    expect(sinceSame.result.reader.presentationRevisions).toEqual(
      full.result.reader.presentationRevisions
    );
    expect(sinceSame.result.reader.activity).toEqual(full.result.reader.activity);
    expect(sinceSame.result.reader.responseActivity).toEqual(full.result.reader.responseActivity);
    expect(sinceSame.result.reader.headSourceHash).toBe(full.result.reader.headSourceHash);
    expect(
      sinceSame.queries.filter((sql) => /\bFROM prompt_workspace_state\b/u.test(sql))
    ).toHaveLength(1);

    // ?since= refresh with a new job event (since < cursor)
    const activeJob = store.requestTranslation(lastSourceId);
    const sinceBehind = recordSql(store, () =>
      readerDetail(store, chat.id, {
        since: String(full.result.reader.cursor),
        navigationCursor: String(full.result.reader.cursor),
        known: full.result.reader.order.join(','),
      })
    );
    expect(sinceBehind.queries.length).toBeLessThanOrEqual(8);
    expect(sinceBehind.result.reader.navigationUnchanged).toBe(true);
    expect(sinceBehind.result.reader.activeJobs).toBe(1);
    expect(sinceBehind.result.reader.activity.some((item) => item.id === activeJob.id)).toBe(true);
    expect(
      sinceBehind.queries.filter((sql) => /\bFROM prompt_workspace_state\b/u.test(sql))
    ).toHaveLength(1);
  });

  test('readerDetail stays within statement budget on cold-cache package chats without duplicate versions queries', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-cold');
    const modules = Array.from({ length: 3 }, (_, i) => createExtraPackage(store, `cold-mod-${i}`));
    const chat = createFixtureChat(store, 'Cold package chat', { botId: bot.id });
    const initial = store.product.profile(chat.id, chat);
    store.product.updateProfile(chat.id, {
      expectedRevision: initial.revision,
      packageAttachments: [
        ...(initial.packageAttachments ?? []),
        ...modules.map((mod) => ({ id: mod.id, revision: mod.revision, role: 'module' as const })),
      ],
    });
    for (let i = 0; i < 6; i++) {
      commitScene(store, chat.id, `Package turn ${i}`, `Package scene prose ${i}.`);
    }

    // Reopen store so all in-memory caches (including nativeRisuCache) are completely cold
    const coldStore = reopenTestStore(store);
    const coldLoad = recordSql(coldStore, () => readerDetail(coldStore, chat.id, {}));
    expect(coldLoad.queries.length).toBeLessThanOrEqual(10);
    expect(coldLoad.queries.filter((sql) => /\bFROM versions\b/u.test(sql))).toHaveLength(2);
    expect(coldLoad.result.profile.packageAttachments).toHaveLength(4);
    expect(coldLoad.result.runs.every((run) => run.hasPackages === true)).toBe(true);
    expect(coldLoad.result.reader.total).toBe(6);

    // Deep-equality check: cold load payload equals warm load payload
    const warmLoad = readerDetail(coldStore, chat.id, {});
    expect(coldLoad.result).toEqual(warmLoad);
  });
});
