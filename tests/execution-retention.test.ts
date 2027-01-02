import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import type { Chat, RunSnapshot } from '../core/types.js';
import {
  pruneExpiredExecutionInputs,
  pruneUnreferencedIllustrationResearch,
  releaseCompletedIllustrationInputs,
  releaseCompletedJobInputs,
  releaseCompletedRunInputs,
} from '../server/execution/execution-retention.js';
import { PACKAGE_PRESENTATION_RENDERER_VERSION } from '../server/library/package-presentation.js';
import { PresentationDiskCache } from '../server/library/package-presentation-routes.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-retention-'));
  directories.push(directory);
  const store = new Store(join(directory, 'story.sqlite'));
  stores.push(store);
  return store;
}

function makeSnapshot(store: Store, chat: Chat, request: string): RunSnapshot {
  return {
    chatId: chat.id,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request,
    history: store.history(chat.headRevision),
    resources: [],
    profile: store.profiles.snapshot(chat.id),
  };
}

function createRunFor(store: Store, chat: Chat, request: string, idempotencyKey: string) {
  return store.createRun(
    chat.id,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey,
    },
    (current) => makeSnapshot(store, current, request)
  ).run;
}

function wire(role: WireRecord['role'] = 'main', payload = 'HUGE_PROMPT_'.repeat(200)): WireRecord {
  return {
    protocol: 'openai-responses-v1',
    role,
    connectionId: 'conn-1',
    modelId: 'gpt-test',
    url: 'https://example.invalid/v1/responses',
    headers: {},
    body: { input: payload },
    requestContext: { tokenBudget: 12000 },
  } as unknown as WireRecord;
}

function finishedResult(
  status: ProviderResult['status'] = 'completed',
  text = 'MODEL_TEXT'
): ProviderResult {
  return {
    status,
    text,
    toolCalls: [],
    refusal: status === 'refused' ? 'MAIN_RESPONSE_REFUSED' : null,
    error: status === 'error' ? { code: 'HTTP_503' } : null,
    usage: { inputTokens: 1234, outputTokens: 567, costUsd: 0.042, raw: null, priceRevision: null },
    opaqueState: null,
  };
}

test('pruneExpiredExecutionInputs strips superseded and expired ended runs while preserving recent diagnostics, active work, and usage metrics', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'retention');

  const refusedRun = createRunFor(store, chat, 'First request', 'req-refused');
  store.startRun(refusedRun.id);
  store.input(refusedRun.id, { step: 1, prompt: 'LARGE_INPUT'.repeat(500) } as never);
  const refusedAttempt = store.attempts.start(chat.id, refusedRun.id, null, wire('main'));
  store.attempts.finish(refusedAttempt, finishedResult('refused', ''));
  store.finishRun(refusedRun.id, 'refused', 'MAIN_RESPONSE_REFUSED', 'Refused partial');

  const retryRun = store.retryRun(refusedRun.id, 'req-retry').run;
  store.startRun(retryRun.id);
  store.input(retryRun.id, { step: 1, prompt: 'ACTIVE_PROMPT' } as never);
  const activeAttempt = store.attempts.start(
    chat.id,
    retryRun.id,
    null,
    wire('main', 'ACTIVE_BODY')
  );

  const otherChat = createFixtureChat(store, 'recent-failed');
  const recentFailed = createRunFor(store, otherChat, 'Recent failure', 'req-recent-fail');
  store.startRun(recentFailed.id);
  store.input(recentFailed.id, { step: 1, prompt: 'RECENT_FAIL_INPUT' } as never);
  const recentFailAttempt = store.attempts.start(
    otherChat.id,
    recentFailed.id,
    null,
    wire('main', 'RECENT_FAIL_BODY')
  );
  store.attempts.finish(recentFailAttempt, finishedResult('error', ''));
  store.finishRun(recentFailed.id, 'failed', 'HTTP_503');

  const oldChat = createFixtureChat(store, 'old-failed');
  const oldFailed = createRunFor(store, oldChat, 'Old failure', 'req-old-fail');
  store.startRun(oldFailed.id);
  store.tool(oldFailed.id, {
    callId: 'old-search',
    name: 'web.search',
    args: {},
    denied: false,
    result: { query: 'old query', sources: [{ url: 'https://example.org' }], summary: 'discard' },
  });
  store.input(oldFailed.id, { step: 1, prompt: 'OLD_FAIL_INPUT' } as never);
  const oldFailAttempt = store.attempts.start(
    oldChat.id,
    oldFailed.id,
    null,
    wire('main', 'OLD_FAIL_BODY')
  );
  store.attempts.finish(oldFailAttempt, finishedResult('error', ''));
  store.finishRun(oldFailed.id, 'failed', 'HTTP_503');
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  store.db.prepare('UPDATE runs SET updated_at=? WHERE id=?').run(tenDaysAgo, oldFailed.id);

  const doneChat = createFixtureChat(store, 'completed-late');
  const doneSource = completedSource(store, doneChat.id, 'Saved literary scene.');
  const lateTitleAttempt = store.attempts.start(
    doneChat.id,
    doneSource.runId,
    null,
    wire('title', 'TITLE_BODY')
  );
  store.attempts.finish(lateTitleAttempt, finishedResult('completed', 'Generated Title'));
  const unlinkedAttempt = store.attempts.start(
    doneChat.id,
    null,
    null,
    wire('illustration', 'UNLINKED_BODY')
  );
  store.attempts.finish(unlinkedAttempt, finishedResult('completed', 'Image Plan'));

  const report = pruneExpiredExecutionInputs(store.db);
  expect(report.runs).toBeGreaterThanOrEqual(2);
  expect(report.attempts).toBeGreaterThanOrEqual(4);

  expect(
    store.db.prepare('SELECT COUNT(*) AS c FROM model_inputs WHERE run_id=?').get(refusedRun.id)!.c
  ).toBe(0);
  const refusedAttRow = store.db
    .prepare('SELECT request,response,input_tokens,output_tokens,cost_usd FROM attempts WHERE id=?')
    .get(refusedAttempt) as Record<string, unknown>;
  expect(JSON.parse(String(refusedAttRow.request)).detailsOmitted).toBe(true);
  expect(JSON.parse(String(refusedAttRow.response)).detailsOmitted).toBe(true);
  expect(JSON.parse(String(refusedAttRow.response)).refusal).toBe('MAIN_RESPONSE_REFUSED');
  expect(refusedAttRow.input_tokens).toBe(1234);
  expect(refusedAttRow.output_tokens).toBe(567);
  expect(refusedAttRow.cost_usd).toBe(0.042);
  expect(store.run(refusedRun.id).partialText).toBe('Refused partial');

  expect(
    store.db.prepare('SELECT COUNT(*) AS c FROM model_inputs WHERE run_id=?').get(retryRun.id)!.c
  ).toBe(1);
  const activeAttRow = store.db
    .prepare('SELECT request FROM attempts WHERE id=?')
    .get(activeAttempt) as { request: string };
  expect(JSON.parse(activeAttRow.request).detailsOmitted).toBeUndefined();

  expect(
    store.db.prepare('SELECT COUNT(*) AS c FROM model_inputs WHERE run_id=?').get(recentFailed.id)!
      .c
  ).toBe(1);
  const recentAttRow = store.db
    .prepare('SELECT request FROM attempts WHERE id=?')
    .get(recentFailAttempt) as { request: string };
  expect(JSON.parse(recentAttRow.request).detailsOmitted).toBeUndefined();

  expect(
    store.db.prepare('SELECT COUNT(*) AS c FROM model_inputs WHERE run_id=?').get(oldFailed.id)!.c
  ).toBe(0);
  const oldAttRow = store.db
    .prepare('SELECT request FROM attempts WHERE id=?')
    .get(oldFailAttempt) as { request: string };
  expect(JSON.parse(oldAttRow.request).detailsOmitted).toBe(true);
  expect(store.run(oldFailed.id).toolEvents).toEqual([]);
  expect(store.run(oldFailed.id).snapshot.webSearches).toEqual([
    { queries: ['old query'], sources: [{ url: 'https://example.org/', title: 'example.org' }] },
  ]);
  expect(store.run(doneSource.runId).snapshot.webSearches).toBeUndefined();

  for (const id of [lateTitleAttempt, unlinkedAttempt]) {
    const row = store.db.prepare('SELECT request,response FROM attempts WHERE id=?').get(id) as {
      request: string;
      response: string;
    };
    expect(JSON.parse(row.request).detailsOmitted).toBe(true);
    expect(JSON.parse(row.response).detailsOmitted).toBe(true);
  }
});

test('releaseCompletedJobInputs, releaseCompletedIllustrationInputs, and expired sweep reclaim translation prompts and illustration research without touching saved outputs', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'aux-retention');
  const src = completedSource(store, chat.id, 'Original literary prose.');
  const nowIso = new Date().toISOString();

  const jobId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,created_at,updated_at)
       VALUES(?,?,?,?,'translation','completed',?,?,?)`
    )
    .run(
      jobId,
      chat.id,
      src.id,
      src.hash,
      JSON.stringify({
        translationPrompt: { title: 'Heavy', body: 'X'.repeat(5000) },
        translationModelSnapshot: { id: 'm1', data: 'Y'.repeat(3000) },
        translationPolicy: { maxRetries: 1 },
      }),
      nowIso,
      nowIso
    );
  store.db
    .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
    .run(jobId, JSON.stringify({ text: '번역된 원고입니다.' }), nowIso);
  releaseCompletedJobInputs(store.db, jobId);
  const cleanedJobInput = JSON.parse(
    String(store.db.prepare('SELECT input FROM jobs WHERE id=?').get(jobId)!.input)
  );
  expect(cleanedJobInput.translationPrompt).toBeUndefined();
  expect(cleanedJobInput.translationModelSnapshot).toBeUndefined();
  expect(cleanedJobInput.translationPolicy).toEqual({ maxRetries: 1 });
  expect(
    JSON.parse(
      String(store.db.prepare('SELECT result FROM job_results WHERE job_id=?').get(jobId)!.result)
    )
  ).toEqual({ text: '번역된 원고입니다.' });

  const illusAttempt = store.attempts.start(chat.id, null, null, wire('illustration', 'ILLUS_REQ'));
  store.attempts.finish(illusAttempt, finishedResult('completed', 'cut plan'));
  const illusId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,diagnostic,created_at,updated_at)
       VALUES(?,?,?,?,'manual','completed',?,?,?,?)`
    )
    .run(
      illusId,
      chat.id,
      src.id,
      src.hash,
      JSON.stringify({
        task: 'render',
        research: { packages: [{ text: 'R'.repeat(10000) }] },
        preset: { id: 'p1' },
      }),
      JSON.stringify({ attempts: [illusAttempt] }),
      nowIso,
      nowIso
    );
  releaseCompletedIllustrationInputs(store.db, illusId);
  const cleanedIllusInput = JSON.parse(
    String(store.db.prepare('SELECT input FROM illustration_jobs WHERE id=?').get(illusId)!.input)
  );
  expect(cleanedIllusInput.research).toBeUndefined();
  expect(cleanedIllusInput.preset).toEqual({ id: 'p1' });
  expect(
    JSON.parse(
      String(store.db.prepare('SELECT request FROM attempts WHERE id=?').get(illusAttempt)!.request)
    ).detailsOmitted
  ).toBe(true);

  const recentIllusAttempt = store.attempts.start(
    chat.id,
    null,
    null,
    wire('illustration', 'KEEP_ME')
  );
  store.attempts.finish(recentIllusAttempt, finishedResult('error', ''));
  const recentIllusId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,diagnostic,created_at,updated_at)
       VALUES(?,?,?,?,'manual','failed',?,?,?,?)`
    )
    .run(
      recentIllusId,
      chat.id,
      src.id,
      src.hash,
      JSON.stringify({ task: 'render', research: { packages: ['keep'] } }),
      JSON.stringify({ attempts: [recentIllusAttempt] }),
      nowIso,
      nowIso
    );

  pruneExpiredExecutionInputs(store.db);

  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT input FROM illustration_jobs WHERE id=?').get(recentIllusId)!.input
      )
    ).research
  ).toBeDefined();
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT request FROM attempts WHERE id=?').get(recentIllusAttempt)!.request
      )
    ).detailsOmitted
  ).toBeUndefined();
});

test('pruneUnreferencedIllustrationResearch keeps shared illustration-research blobs until the last referencing job is released or expired', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'research-gc');
  const src = completedSource(store, chat.id, 'Illustration research GC test scene.');
  const nowIso = new Date().toISOString();
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();

  const sharedHash = 'a'.repeat(64);
  const activeHash = 'b'.repeat(64);
  store.db
    .prepare('INSERT INTO app_metadata(key,value) VALUES(?,?)')
    .run(`illustration-research:${sharedHash}`, JSON.stringify({ packages: [{ id: 'p-shared' }] }));
  store.db
    .prepare('INSERT INTO app_metadata(key,value) VALUES(?,?)')
    .run(`illustration-research:${activeHash}`, JSON.stringify({ packages: [{ id: 'p-active' }] }));

  const completedJobId = randomUUID();
  const expiredFailedJobId = randomUUID();
  const queuedJobId = randomUUID();
  const insertJob = store.db.prepare(
    `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
     VALUES(?,?,?,?,'manual',?,?,?,?)`
  );
  insertJob.run(
    completedJobId,
    chat.id,
    src.id,
    src.hash,
    'completed',
    JSON.stringify({ task: 'render', research: { prior: [], packagesHash: sharedHash } }),
    nowIso,
    nowIso
  );
  insertJob.run(
    expiredFailedJobId,
    chat.id,
    src.id,
    src.hash,
    'failed',
    JSON.stringify({ task: 'render', research: { prior: [], packagesHash: sharedHash } }),
    tenDaysAgo,
    tenDaysAgo
  );
  insertJob.run(
    queuedJobId,
    chat.id,
    src.id,
    src.hash,
    'queued',
    JSON.stringify({ task: 'render', research: { prior: [], packagesHash: activeHash } }),
    nowIso,
    nowIso
  );

  releaseCompletedIllustrationInputs(store.db, completedJobId);
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${sharedHash}`)
  ).toBeDefined();
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${activeHash}`)
  ).toBeDefined();

  pruneExpiredExecutionInputs(store.db);
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${sharedHash}`)
  ).toBeUndefined();
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${activeHash}`)
  ).toBeDefined();
});

test('releaseCompletedIllustrationInputs preserves visualCanon and PresentationDiskCache prunes superseded version prefixes and stale tmp files', async () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'visual-canon-keep');
  const src = completedSource(store, chat.id, 'Scene with visual canon.');
  const nowIso = new Date().toISOString();
  const jobId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
       VALUES(?,?,?,?,'manual','completed',?,?,?)`
    )
    .run(
      jobId,
      chat.id,
      src.id,
      src.hash,
      JSON.stringify({
        task: 'render',
        research: { prior: [] },
        visualCanon: [{ name: 'Nia', appearance: 'navy jacket' }],
        characterProfiles: [{ name: 'Nia', prompt: 'long' }],
        sceneAppearanceNotes: [{ summary: 'rain' }],
      }),
      nowIso,
      nowIso
    );
  releaseCompletedIllustrationInputs(store.db, jobId);
  const after = JSON.parse(
    String(store.db.prepare('SELECT input FROM illustration_jobs WHERE id=?').get(jobId)!.input)
  ) as Record<string, unknown>;
  expect(after.visualCanon).toEqual([{ name: 'Nia', appearance: 'navy jacket' }]);
  expect(after.research).toBeUndefined();
  expect(after.characterProfiles).toBeUndefined();
  expect(after.sceneAppearanceNotes).toBeUndefined();

  const cacheDir = `${store.path}.presentation-cache`;
  mkdirSync(cacheDir, { recursive: true });
  const oldV2 = join(cacheDir, 'v2-legacykey123456789012345.json');
  const oldV3 = join(cacheDir, 'v3-legacykey123456789012345.json');
  const currentFile = join(
    cacheDir,
    `v${PACKAGE_PRESENTATION_RENDERER_VERSION}-currentkey12345678901234.json`
  );
  const staleTmp = join(cacheDir, 'v4-orphan.json.abcd1234.tmp');
  writeFileSync(oldV2, '{}');
  writeFileSync(oldV3, '{}');
  writeFileSync(currentFile, '{"ok":true}');
  writeFileSync(staleTmp, '{}');
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);

  const diskCache = new PresentationDiskCache(store.path);
  await diskCache.prune();
  expect(existsSync(oldV2)).toBe(false);
  expect(existsSync(oldV3)).toBe(false);
  expect(existsSync(staleTmp)).toBe(false);
  expect(existsSync(currentFile)).toBe(true);
});

test('pruneExpiredExecutionInputs prunes superseded and non-retryable failed illustrations early while keeping diagnostics and recent retryable failures', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'illus-early-prune');
  const src = completedSource(store, chat.id, 'Scene for early illustration pruning.');
  const t1 = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const t2 = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const t3 = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();

  const supersededHash = '1'.repeat(64);
  const refusedHash = '2'.repeat(64);
  const retryableHash = '3'.repeat(64);
  const insMeta = store.db.prepare('INSERT INTO app_metadata(key,value) VALUES(?,?)');
  insMeta.run(`illustration-research:${supersededHash}`, JSON.stringify({ packages: ['sup'] }));
  insMeta.run(`illustration-research:${refusedHash}`, JSON.stringify({ packages: ['ref'] }));
  insMeta.run(`illustration-research:${retryableHash}`, JSON.stringify({ packages: ['ret'] }));

  const makeAttempt = (payload: string, errorCode: string) => {
    const id = store.attempts.start(chat.id, null, null, wire('illustration', payload));
    store.attempts.finish(id, {
      status: 'error',
      text: '',
      toolCalls: [],
      refusal: null,
      error: { code: errorCode },
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01, raw: null, priceRevision: null },
      opaqueState: null,
    });
    return id;
  };

  const supersededAttempt = makeAttempt('SUPERSEDED_BODY', 'NOVELAI_BUSY');
  const refusedAttempt = makeAttempt('REFUSED_BODY', 'ILLUSTRATION_PROMPT_REFUSED');
  const retryableAttempt = makeAttempt('RETRYABLE_BODY', 'NOVELAI_BUSY');

  const insJob = store.db.prepare(
    `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,diagnostic,error,created_at,updated_at)
     VALUES(?,?,?,?,'automatic',?,?,?,?,?,?)`
  );

  const supersededFailedId = randomUUID();
  insJob.run(
    supersededFailedId,
    chat.id,
    src.id,
    src.hash,
    'failed',
    JSON.stringify({
      task: 'render',
      target: { id: 'target-A' },
      preset: { id: 'p1' },
      research: { prior: [], packagesHash: supersededHash },
      characterProfiles: [{ name: 'A' }],
      sceneAppearanceNotes: [{ note: 'rain' }],
    }),
    JSON.stringify({
      stage: 'generate',
      attempts: [supersededAttempt],
      retries: [{ attempt: 1, code: 'NOVELAI_BUSY' }],
    }),
    'NOVELAI_BUSY',
    t1,
    t1
  );

  const newerCompletedId = randomUUID();
  insJob.run(
    newerCompletedId,
    chat.id,
    src.id,
    src.hash,
    'completed',
    JSON.stringify({ task: 'render', target: { id: 'target-A' }, preset: { id: 'p1' } }),
    JSON.stringify({ stage: 'store', attempts: [] }),
    null,
    t2,
    t2
  );

  const nonRetryableId = randomUUID();
  insJob.run(
    nonRetryableId,
    chat.id,
    src.id,
    src.hash,
    'failed',
    JSON.stringify({
      task: 'plan',
      preset: { id: 'p1' },
      research: { prior: [], packagesHash: refusedHash },
      characterProfiles: [{ name: 'B' }],
    }),
    JSON.stringify({
      stage: 'plan',
      attempts: [refusedAttempt],
      code: 'ILLUSTRATION_PROMPT_REFUSED',
    }),
    'ILLUSTRATION_PROMPT_REFUSED',
    t3,
    t3
  );

  const retryableOtherTargetId = randomUUID();
  insJob.run(
    retryableOtherTargetId,
    chat.id,
    src.id,
    src.hash,
    'failed',
    JSON.stringify({
      task: 'render',
      target: { id: 'target-B' },
      preset: { id: 'p1' },
      research: { prior: [], packagesHash: retryableHash },
      characterProfiles: [{ name: 'C' }],
    }),
    JSON.stringify({ stage: 'generate', attempts: [retryableAttempt] }),
    'NOVELAI_BUSY',
    t1,
    t1
  );

  const report = pruneExpiredExecutionInputs(store.db);
  expect(report.illustrations).toBe(2);

  for (const [jobId, expectedError, attemptId] of [
    [supersededFailedId, 'NOVELAI_BUSY', supersededAttempt],
    [nonRetryableId, 'ILLUSTRATION_PROMPT_REFUSED', refusedAttempt],
  ] as const) {
    const row = store.db
      .prepare('SELECT input, diagnostic, error FROM illustration_jobs WHERE id=?')
      .get(jobId) as { input: string; diagnostic: string; error: string };
    const input = JSON.parse(row.input);
    expect(input.research).toBeUndefined();
    expect(input.characterProfiles).toBeUndefined();
    expect(input.sceneAppearanceNotes).toBeUndefined();
    expect(input.preset).toEqual({ id: 'p1' });
    expect(row.error).toBe(expectedError);
    expect(JSON.parse(row.diagnostic).attempts).toEqual([attemptId]);
    const att = store.db
      .prepare('SELECT request, response FROM attempts WHERE id=?')
      .get(attemptId) as { request: string; response: string };
    expect(JSON.parse(att.request).detailsOmitted).toBe(true);
    expect(JSON.parse(att.response)).toMatchObject({
      detailsOmitted: true,
      error: { code: expectedError },
    });
  }

  const keptRow = store.db
    .prepare('SELECT input, error FROM illustration_jobs WHERE id=?')
    .get(retryableOtherTargetId) as { input: string; error: string };
  expect(JSON.parse(keptRow.input).research).toEqual({ prior: [], packagesHash: retryableHash });
  expect(keptRow.error).toBe('NOVELAI_BUSY');
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT request FROM attempts WHERE id=?').get(retryableAttempt)!.request
      )
    ).detailsOmitted
  ).toBeUndefined();

  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${supersededHash}`)
  ).toBeUndefined();
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${refusedHash}`)
  ).toBeUndefined();
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${retryableHash}`)
  ).toBeDefined();
});

test('pruneUnreferencedIllustrationResearch caps ended-only research blobs while protecting queued/running blobs', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'research-cap');
  const src = completedSource(store, chat.id, 'Scene for research cap.');
  const olderIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const newerIso = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();

  const oldEndedHash = '4'.repeat(64);
  const newEndedHash = '5'.repeat(64);
  const activeHash = '6'.repeat(64);
  const insMeta = store.db.prepare('INSERT INTO app_metadata(key,value) VALUES(?,?)');
  insMeta.run(`illustration-research:${oldEndedHash}`, JSON.stringify({ data: 'A'.repeat(2000) }));
  insMeta.run(`illustration-research:${newEndedHash}`, JSON.stringify({ data: 'B'.repeat(2000) }));
  insMeta.run(`illustration-research:${activeHash}`, JSON.stringify({ data: 'C'.repeat(5000) }));

  const insJob = store.db.prepare(
    `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
     VALUES(?,?,?,?,'manual',?,?,?,?)`
  );
  insJob.run(
    randomUUID(),
    chat.id,
    src.id,
    src.hash,
    'failed',
    JSON.stringify({ task: 'render', research: { prior: [], packagesHash: oldEndedHash } }),
    olderIso,
    olderIso
  );
  insJob.run(
    randomUUID(),
    chat.id,
    src.id,
    src.hash,
    'failed',
    JSON.stringify({ task: 'render', research: { prior: [], packagesHash: newEndedHash } }),
    newerIso,
    newerIso
  );
  insJob.run(
    randomUUID(),
    chat.id,
    src.id,
    src.hash,
    'running',
    JSON.stringify({ task: 'render', research: { prior: [], packagesHash: activeHash } }),
    newerIso,
    newerIso
  );

  const removed = pruneUnreferencedIllustrationResearch(store.db, { maxEndedBytes: 2500 });
  expect(removed).toBe(1);
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${oldEndedHash}`)
  ).toBeUndefined();
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${newEndedHash}`)
  ).toBeDefined();
  expect(
    store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(`illustration-research:${activeHash}`)
  ).toBeDefined();
});

test('releaseCompletedRunInputs and pruneExpiredExecutionInputs idempotently compact unsettled completed snapshots', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'snapshot-compaction');
  const first = completedSource(store, chat.id, 'First scene prose.');
  const second = completedSource(store, chat.id, 'Second scene prose.');

  const firstRunId = first.runId!;
  const secondRunId = second.runId!;
  const savedFirst = JSON.parse(
    String(store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(firstRunId)!.snapshot)
  ) as RunSnapshot;
  const savedSecond = JSON.parse(
    String(store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(secondRunId)!.snapshot)
  ) as RunSnapshot;

  // Simulate legacy unsettled snapshots carrying heavy history and logicalHistory payloads.
  const heavyUnsettledFirst: RunSnapshot = {
    ...savedFirst,
    settled: undefined,
    history: [{ revision: first.id, text: 'X'.repeat(8000), contentHash: first.hash }],
    logicalHistory: [{ id: `source:${first.id}`, role: 'assistant', text: 'X'.repeat(8000) }],
  };
  const heavyUnsettledSecond: RunSnapshot = {
    ...savedSecond,
    settled: undefined,
    history: [{ revision: first.id, text: first.text, contentHash: first.hash }],
    logicalHistory: [{ id: `source:${first.id}`, role: 'assistant', text: first.text }],
  };
  store.db
    .prepare('UPDATE runs SET snapshot=? WHERE id=?')
    .run(JSON.stringify(heavyUnsettledFirst), firstRunId);
  store.db
    .prepare('UPDATE runs SET snapshot=? WHERE id=?')
    .run(JSON.stringify(heavyUnsettledSecond), secondRunId);

  // releaseCompletedRunInputs compacts the targeted run only.
  releaseCompletedRunInputs(store.db, firstRunId);
  const compactedFirst = JSON.parse(
    String(store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(firstRunId)!.snapshot)
  ) as RunSnapshot;
  expect(compactedFirst.settled).toBe(true);
  expect(compactedFirst.history).toEqual([]);
  expect(compactedFirst.logicalHistory).toBeUndefined();

  // pruneExpiredExecutionInputs compacts remaining unsettled completed runs and is idempotent.
  const firstPrune = pruneExpiredExecutionInputs(store.db);
  expect(firstPrune.runs).toBeGreaterThanOrEqual(1);
  const compactedSecond = JSON.parse(
    String(store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(secondRunId)!.snapshot)
  ) as RunSnapshot;
  expect(compactedSecond.settled).toBe(true);
  expect(compactedSecond.history).toEqual([]);
  expect(compactedSecond.logicalHistory).toBeUndefined();

  const secondPrune = pruneExpiredExecutionInputs(store.db);
  expect(secondPrune.runs).toBe(0);
});
