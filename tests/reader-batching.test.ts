import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Content } from '../core/product.js';
import { readerDetail } from '../server/chat/reader.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';

const stores: Store[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTestStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-reader-batching-'));
  dirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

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
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chatId);
  const { run } = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request,
      history: store.history(current.headRevision),
      resources: store.product.resources(chatId, profile),
      profile,
    })
  );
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

describe('reader batching and preloaded context threading', () => {
  test('canChangePackageStart matches prior behavior in O(1) without calling SourceStore.history', () => {
    const store = createTestStore();
    const bot = createBotWithStart(store, 'bot-starts');
    const startId = bot.package!.starts![0]!.id;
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
});
