import { createHash } from 'node:crypto';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { describe, expect, test, vi } from 'vitest';
import type { Content } from '../core/product.js';
import { readerDetail } from '../server/chat/reader.js';
import { cancelIllustration, removeIllustration } from '../server/illustration/illustrations.js';
import {
  readPrefetchedPage,
  restoreReaderBlockText,
} from '../web/features/reader/reader-blocks.js';
import * as api from '../web/lib/api.js';
import { mergeReaderPage } from '../web/features/story/reader-page-cache.js';
import { groupReaderScenes } from '../web/features/workspace/useReaderSceneIndex.js';
import { fixtureSettings, reserveIllustration } from './fixtures/illustration.js';
import { readerOperations } from '#contracts/operations';
import { measureSql } from '../server/db/sql-metrics.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { asLegacyContent, nativeContent } from './fixtures/native-content.js';
import { createTestStore, queued, reopenTestStore } from './fixtures/story.js';

function recordSql<T>(
  store: Store,
  fn: () => T
): { result: T; queries: string[]; contentReads: unknown[] } {
  const queries: string[] = [];
  const contentReads: unknown[] = [];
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
            if (args[0] === 'content' && sql.includes('SELECT body FROM versions'))
              contentReads.push(args[1]);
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
    return { result, queries, contentReads };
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
  store.finishTranslationJob(first.id, 1, 'worker-1', {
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
  test('adjacent prefetch reuses the same table of contents but fetches the entire next page', async () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Six scenes');
    for (let i = 1; i <= 6; i++) commitScene(store, chat.id, 'Write ' + i, 'Scene ' + i);
    const read = (query: Record<string, string>) =>
      readerOperations.readReader.output.parse(readerDetail(store, chat.id, query));
    const first = restoreReaderBlockText(read({}));
    const source = first.reader.next!;
    const since = String(first.reader.cursor);
    const query = { source, since, navigationCursor: since };
    const wire = read(query);
    expect(wire.reader.navigation).toEqual([]);
    expect(wire.assets).toBeUndefined();
    expect(wire.sources.map((s) => s.id)).toEqual([source]);
    const send = vi.spyOn(api, 'callEndpoint').mockResolvedValueOnce(wire);
    try {
      const input = { chatId: chat.id, source };
      const page = await readPrefetchedPage(input, first);
      expect(send.mock.calls[0]?.[1]).toMatchObject({
        ...input,
        since: first.reader.cursor,
        navigationCursor: since,
      });
      expect(send.mock.calls[0]?.[1]).not.toHaveProperty('known');
      expect(page.reader.navigation).toBe(first.reader.navigation);
      expect(page).toEqual(restoreReaderBlockText(read({ source })));

      commitScene(store, chat.id, 'End', 'One more scene.');
      send.mockResolvedValueOnce(read(query));
      const changed = await readPrefetchedPage(input, first);
      expect(changed.reader.navigation).toHaveLength(7);
      expect(changed).toEqual(restoreReaderBlockText(read({ source })));

      send.mockResolvedValueOnce(read({}));
      await readPrefetchedPage({ chatId: 'another-chat' }, first);
      expect(send.mock.calls.at(-1)?.[1]).not.toHaveProperty('since');
    } finally {
      send.mockRestore();
    }
  });

  test('an illustration refresh leaves every list and run of an earlier scene intact', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Illustrated story');
    const first = commitScene(store, chat.id, 'At the pier', 'The ferry departed.').source;
    store.editTranslation(first.id, {
      expectedRevision: 0,
      expectedSourceHash: first.hash,
      text: '배가 떠났다.',
    });
    const last = commitScene(store, chat.id, 'Night', 'The lantern flickered.').source;
    const read = (query: Record<string, string> = {}) =>
      restoreReaderBlockText(
        readerOperations.readReader.output.parse(readerDetail(store, chat.id, query))
      );
    const before = read();
    const prior = groupReaderScenes(
      before.sources,
      before.jobs,
      before.illustrations,
      before.reader.responseActivity
    );
    const cut = reserveIllustration(store, store.source(last.id), 'manual', {
      settings: fixtureSettings(),
      testMode: true,
    });
    const cursor = String(before.reader.cursor);
    const next = mergeReaderPage(
      before,
      read({
        since: cursor,
        known: before.reader.order.join(','),
        navigationCursor: cursor,
        illustrationDelta: '1',
      })
    );
    const groups = groupReaderScenes(
      next.sources,
      next.jobs,
      next.illustrations,
      next.reader.responseActivity,
      prior
    );
    expect(next.runs.find((run) => run.id === first.runId)).toBe(
      before.runs.find((run) => run.id === first.runId)
    );
    expect(prior.jobsBySource.get(first.id)).toHaveLength(1);
    expect(groups.jobsBySource).toBe(prior.jobsBySource);
    expect(groups.jobsBySource.get(first.id)).toBe(prior.jobsBySource.get(first.id));
    expect(prior.activitiesBySource.get(first.id)?.[0]?.kind).toBe('main');
    expect(groups.activitiesBySource.get(first.id)).toBe(prior.activitiesBySource.get(first.id));
    expect(groups.activitiesBySource.get(last.id)).not.toBe(prior.activitiesBySource.get(last.id));
    expect(groups.illustrationsBySource.get(last.id)?.[0]?.id).toBe(cut.id);
    expect(prior.illustrationsBySource.has(last.id)).toBe(false);
  });

  test('illustration deltas preserve cached prose and translations, including removal of the last cut', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Reading');
    const { source } = commitScene(store, chat.id, 'At the pier', 'The lantern was still burning.');
    store.editTranslation(source.id, {
      expectedRevision: 0,
      expectedSourceHash: source.hash,
      text: '등불이 아직 켜져 있었다.',
    });
    const read = (query: Record<string, string> = {}) =>
      restoreReaderBlockText(
        readerOperations.readReader.output.parse(readerDetail(store, chat.id, query))
      );
    const before = read();
    expect(before.jobs[0]?.result?.text).toBe('등불이 아직 켜져 있었다.');
    const job = reserveIllustration(store, store.source(source.id), 'manual', {
      settings: fixtureSettings(),
      testMode: true,
    });
    const cursor = String(before.reader.cursor);
    const query = { since: cursor, known: source.id, navigationCursor: cursor };
    const legacy = read(query);
    expect(legacy.sources).toEqual(before.sources);
    expect(legacy.jobs).toEqual(before.jobs);
    const delta = read({ ...query, illustrationDelta: '1' });
    expect(delta.sources).toEqual([]);
    expect(delta.jobs).toEqual([]);
    expect(delta.reader.illustrationSourceIds).toEqual([source.id]);
    expect(delta.illustrations?.[0]?.id).toBe(job.id);
    const after = mergeReaderPage(before, delta);
    expect(after.sources).toBe(before.sources);
    expect(after.jobs).toBe(before.jobs);
    expect(after.illustrations).toEqual(legacy.illustrations);
    cancelIllustration(store, job.id);
    removeIllustration(store, job.id);
    const removed = read({ ...query, since: String(after.reader.cursor), illustrationDelta: '1' });
    expect(removed.reader.illustrationSourceIds).toEqual([source.id]);
    expect(removed.sources).toEqual([]);
    expect(mergeReaderPage(after, removed).illustrations).toEqual([]);

    // A concurrent edit or a cache miss still needs the full scene, including its new revision.
    store.editTranslation(source.id, {
      expectedRevision: 1,
      expectedSourceHash: source.hash,
      text: '등불은 아직 타오르고 있었다.',
    });
    const mixed = read({ ...query, illustrationDelta: '1' });
    expect(mixed.sources).toEqual(read().sources);
    expect(mixed.jobs).toEqual(read().jobs);
    expect(mergeReaderPage(after, mixed).jobs[0]?.result?.text).toBe(
      '등불은 아직 타오르고 있었다.'
    );
    const miss = read({ since: String(mixed.reader.cursor), illustrationDelta: '1' });
    expect(miss.sources).toEqual(mixed.sources);
  });

  test('canChangePackageStart matches prior behavior in O(1) without calling SourceStore.history', async () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-starts');
    const startId = (bot as import('../core/product.js').LegacyRisuContent).package!.starts![0]!.id;
    const historySpy = vi.spyOn(store.sources, 'history');

    // 0-scene chat
    const emptyChat = createFixtureChat(store, 'Empty chat', { botId: bot.id });
    const emptyProfile = store.profiles.get(emptyChat.id, emptyChat);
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
    const authoredProfile = store.profiles.get(authoredChat.id, authoredChat);
    await createPackageStart(store, authoredChat.id, {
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
        profile: store.profiles.get(nonAuthoredChat.id, refreshedNonAuthored),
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
    const multiProfile = store.profiles.get(multiChat.id, refreshedMulti);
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

  test('a cold model snapshot reads each attached body once and keeps the cached copy private', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-snapshot');
    const modules = [createExtraPackage(store, 'rain'), createExtraPackage(store, 'night')];
    const chat = createFixtureChat(store, 'Model snapshot', { botId: bot.id });
    const initial = store.profiles.get(chat.id, chat);
    store.profiles.update(chat.id, {
      expectedRevision: initial.revision,
      packageAttachments: [
        ...(initial.packageAttachments ?? []),
        ...modules.map((mod) => ({ id: mod.id, revision: mod.revision, role: 'module' as const })),
      ],
    });

    const { result, queries, contentReads } = recordSql(store, () =>
      store.profiles.snapshot(chat.id, 'inspect')
    );
    expect(result.packages?.map((pkg) => pkg.id)).toEqual([
      bot.id,
      ...modules.map((mod) => mod.id),
    ]);
    expect(contentReads).toEqual([bot.id, ...modules.map((mod) => mod.id)]);
    expect(queries.filter((sql) => sql.includes('FROM chats'))).toHaveLength(1);

    result.packages![0]!.title = 'local edit';
    const cached = recordSql(store, () => store.profiles.snapshot(chat.id, 'inspect'));
    expect(cached.result.packages?.[0]?.title).toBe(bot.title);
    expect(cached.queries.some((sql) => sql.includes('FROM versions'))).toBe(false);
  });

  test('expanded Risu rows keep their stored copy while the model uses the original card', () => {
    const initial = createTestStore();
    const bot = asLegacyContent(createBotWithStart(initial, 'old-card'));
    const chat = createFixtureChat(initial, 'Expanded card', { botId: bot.id });
    const expanded = { ...bot, package: { ...bot.package, body: 'old projection' } };
    initial.db
      .prepare("UPDATE versions SET body=? WHERE kind='content' AND id=?")
      .run(JSON.stringify(expanded), bot.id);
    const store = reopenTestStore(initial);
    const snapshot = store.profiles.snapshot(chat.id, 'inspect');
    expect(snapshot.packages?.[0]?.body).toBe('Synthetic test bot');
    expect(store.product.stored('content', bot.id)).toEqual(expanded);
    expect(store.transaction(() => store.product.snapshotContent(bot.id))).toMatchObject({
      package: { body: 'Synthetic test bot' },
    });
  });

  test('ChatProfileStore.get executes one versions query regardless of packageAttachments count', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-attach');
    const modules = Array.from({ length: 5 }, (_, i) => createExtraPackage(store, `mod-${i}`));

    const chat = createFixtureChat(store, 'Attachments chat', { botId: bot.id });
    const initial = store.profiles.get(chat.id, chat);
    const updated = store.profiles.update(chat.id, {
      expectedRevision: initial.revision,
      packageAttachments: [
        ...(initial.packageAttachments ?? []),
        ...modules.map((mod) => ({ id: mod.id, revision: mod.revision, role: 'module' as const })),
      ],
    });
    expect(updated.packageAttachments).toHaveLength(6);

    const { result: loaded, queries } = recordSql(store, () => store.profiles.get(chat.id, chat));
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
    expect(() => store.profiles.get(chat.id, chat)).toThrow('content revision not found');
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
    const initial = store.profiles.get(chat.id, chat);
    store.profiles.update(chat.id, {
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
});
