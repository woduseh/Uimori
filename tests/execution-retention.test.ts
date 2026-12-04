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
  releaseCompletedHelperInputs,
  releaseCompletedIllustrationInputs,
  releaseCompletedJobInputs,
} from '../server/execution/execution-retention.js';
import { PACKAGE_PRESENTATION_RENDERER_VERSION } from '../server/library/package-presentation.js';
import { PresentationDiskCache } from '../server/library/package-presentation-routes.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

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
    profile: store.product.snapshot(chat.id),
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
  const refusedAttempt = store.product.startAttempt(chat.id, refusedRun.id, null, wire('main'));
  store.product.finishAttempt(refusedAttempt, finishedResult('refused', ''));
  store.finishRun(refusedRun.id, 'refused', 'MAIN_RESPONSE_REFUSED', 'Refused partial');

  const retryRun = store.retryRun(refusedRun.id, 'req-retry').run;
  store.startRun(retryRun.id);
  store.input(retryRun.id, { step: 1, prompt: 'ACTIVE_PROMPT' } as never);
  const activeAttempt = store.product.startAttempt(
    chat.id,
    retryRun.id,
    null,
    wire('main', 'ACTIVE_BODY')
  );

  const otherChat = createFixtureChat(store, 'recent-failed');
  const recentFailed = createRunFor(store, otherChat, 'Recent failure', 'req-recent-fail');
  store.startRun(recentFailed.id);
  store.input(recentFailed.id, { step: 1, prompt: 'RECENT_FAIL_INPUT' } as never);
  const recentFailAttempt = store.product.startAttempt(
    otherChat.id,
    recentFailed.id,
    null,
    wire('main', 'RECENT_FAIL_BODY')
  );
  store.product.finishAttempt(recentFailAttempt, finishedResult('error', ''));
  store.finishRun(recentFailed.id, 'failed', 'HTTP_503');

  const oldChat = createFixtureChat(store, 'old-failed');
  const oldFailed = createRunFor(store, oldChat, 'Old failure', 'req-old-fail');
  store.startRun(oldFailed.id);
  store.input(oldFailed.id, { step: 1, prompt: 'OLD_FAIL_INPUT' } as never);
  const oldFailAttempt = store.product.startAttempt(
    oldChat.id,
    oldFailed.id,
    null,
    wire('main', 'OLD_FAIL_BODY')
  );
  store.product.finishAttempt(oldFailAttempt, finishedResult('error', ''));
  store.finishRun(oldFailed.id, 'failed', 'HTTP_503');
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  store.db.prepare('UPDATE runs SET updated_at=? WHERE id=?').run(tenDaysAgo, oldFailed.id);

  const doneChat = createFixtureChat(store, 'completed-late');
  const doneSource = completedSource(store, doneChat.id, 'Saved literary scene.');
  const lateTitleAttempt = store.product.startAttempt(
    doneChat.id,
    doneSource.runId,
    null,
    wire('title', 'TITLE_BODY')
  );
  store.product.finishAttempt(lateTitleAttempt, finishedResult('completed', 'Generated Title'));
  const unlinkedAttempt = store.product.startAttempt(
    doneChat.id,
    null,
    null,
    wire('image', 'UNLINKED_BODY')
  );
  store.product.finishAttempt(unlinkedAttempt, finishedResult('completed', 'Image Plan'));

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

  for (const id of [lateTitleAttempt, unlinkedAttempt]) {
    const row = store.db.prepare('SELECT request,response FROM attempts WHERE id=?').get(id) as {
      request: string;
      response: string;
    };
    expect(JSON.parse(row.request).detailsOmitted).toBe(true);
    expect(JSON.parse(row.response).detailsOmitted).toBe(true);
  }
});

test('releaseCompletedJobInputs, releaseCompletedIllustrationInputs, and expired sweep reclaim translation prompts, illustration research, and expired helper snapshots without touching saved outputs', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'aux-retention');
  const src = completedSource(store, chat.id, 'Original literary prose.');
  const nowIso = new Date().toISOString();
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();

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

  const illusAttempt = store.product.startAttempt(
    chat.id,
    null,
    null,
    wire('illustration', 'ILLUS_REQ')
  );
  store.product.finishAttempt(illusAttempt, finishedResult('completed', 'cut plan'));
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

  const recentIllusAttempt = store.product.startAttempt(
    chat.id,
    null,
    null,
    wire('illustration', 'KEEP_ME')
  );
  store.product.finishAttempt(recentIllusAttempt, finishedResult('error', ''));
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

  const convId = randomUUID();
  const taskId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO helper_conversations(id,scope_key,creation_key,creation_hash,chat_id,scope,title,auto_title,revision,persona,created_at,updated_at)
       VALUES(?,'chat:1','ck-1','ch-1',?,?,'Helper',0,1,'',?,?)`
    )
    .run(
      convId,
      chat.id,
      JSON.stringify({ kind: 'chat', chatId: chat.id }),
      tenDaysAgo,
      tenDaysAgo
    );
  store.db
    .prepare(
      `INSERT INTO helper_tasks(id,conversation_id,status,request,request_key,snapshot,error,usage,created_at,updated_at)
       VALUES(?,?,'failed','Help me','hk-1',?,'HTTP_503','{}',?,?)`
    )
    .run(
      taskId,
      convId,
      JSON.stringify({
        writing: 'HUGE'.repeat(1000),
        history: [{ role: 'user', text: 'hi' }],
        scope: { kind: 'chat' },
      }),
      tenDaysAgo,
      tenDaysAgo
    );
  store.db
    .prepare(
      `INSERT INTO helper_messages(id,conversation_id,task_id,role,text,artifacts,created_at)
       VALUES(?,?,?,'user','Keep my question','[]',?)`
    )
    .run(randomUUID(), convId, taskId, tenDaysAgo);
  const helperAttempt = store.product.startAttempt(
    chat.id,
    null,
    null,
    wire('helper', 'HELPER_REQ')
  );
  store.product.finishAttempt(helperAttempt, finishedResult('error', ''));
  store.db
    .prepare('INSERT INTO helper_task_attempts(task_id,attempt_id,purpose,segment) VALUES(?,?,?,?)')
    .run(taskId, helperAttempt, 'helper', 0);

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

  const strippedSnap = JSON.parse(
    String(store.db.prepare('SELECT snapshot FROM helper_tasks WHERE id=?').get(taskId)!.snapshot)
  );
  expect(strippedSnap.writing).toBeUndefined();
  expect(strippedSnap.history).toEqual([]);
  expect(strippedSnap.scope).toEqual({ kind: 'chat' });
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT request FROM attempts WHERE id=?').get(helperAttempt)!.request
      )
    ).detailsOmitted
  ).toBe(true);
  expect(
    store.db.prepare('SELECT text FROM helper_messages WHERE conversation_id=?').get(convId)!.text
  ).toBe('Keep my question');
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
    const id = store.product.startAttempt(chat.id, null, null, wire('illustration', payload));
    store.product.finishAttempt(id, {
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

test('pruneExpiredExecutionInputs and releaseCompletedHelperInputs prune superseded and non-retryable failed helper tasks while preserving diagnostics and recent retryable tasks', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'helper-early-prune');
  const t1 = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const t2 = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const t3 = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();

  const createConv = (key: string) => {
    const id = randomUUID();
    store.db
      .prepare(
        `INSERT INTO helper_conversations(id,scope_key,creation_key,creation_hash,chat_id,scope,title,auto_title,revision,persona,created_at,updated_at)
         VALUES(?,'chat:h',?,'ch',?,?,'Helper',0,1,'',?,?)`
      )
      .run(id, key, chat.id, JSON.stringify({ kind: 'chat', chatId: chat.id }), t1, t1);
    return id;
  };
  const insTask = store.db.prepare(
    `INSERT INTO helper_tasks(id,conversation_id,status,request,request_key,snapshot,error,usage,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,'{}',?,?)`
  );
  const attachAttempt = (taskId: string, errorCode: string) => {
    const attId = store.product.startAttempt(chat.id, null, null, wire('helper', 'HELPER_BIG'));
    store.product.finishAttempt(attId, {
      status: 'error',
      text: '',
      toolCalls: [],
      refusal: null,
      error: { code: errorCode },
      usage: { inputTokens: 50, outputTokens: 10, costUsd: 0.005, raw: null, priceRevision: null },
      opaqueState: null,
    });
    store.db
      .prepare(
        'INSERT INTO helper_task_attempts(task_id,attempt_id,purpose,segment) VALUES(?,?,?,?)'
      )
      .run(taskId, attId, 'helper', 0);
    return attId;
  };

  const conv1 = createConv('ck-superseded');
  const supersededHelperId = randomUUID();
  insTask.run(
    supersededHelperId,
    conv1,
    'failed',
    'Try 1',
    'rk-1',
    JSON.stringify({
      writing: 'W'.repeat(4000),
      editor: { text: 'E' },
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t1,
    t1
  );
  const supersededHelperAttempt = attachAttempt(supersededHelperId, 'HTTP_503');
  const completedHelperId = randomUUID();
  insTask.run(
    completedHelperId,
    conv1,
    'completed',
    'Try 2',
    'rk-2',
    JSON.stringify({ scope: { kind: 'chat' }, history: [] }),
    null,
    t2,
    t2
  );

  const conv2 = createConv('ck-non-retryable');
  const safetyTaskId = randomUUID();
  insTask.run(
    safetyTaskId,
    conv2,
    'failed',
    'Blocked',
    'rk-safety',
    JSON.stringify({
      writing: 'S'.repeat(4000),
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'SAFETY',
    t2,
    t2
  );
  const safetyAttempt = attachAttempt(safetyTaskId, 'SAFETY');

  const sceneDeletedTaskId = randomUUID();
  insTask.run(
    sceneDeletedTaskId,
    conv2,
    'failed',
    'Deleted scene',
    'rk-deleted',
    JSON.stringify({
      writing: 'D'.repeat(4000),
      invalidatedBySceneDeletion: true,
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t3,
    t3
  );

  const conv3 = createConv('ck-retryable');
  const retryableTaskId = randomUUID();
  insTask.run(
    retryableTaskId,
    conv3,
    'failed',
    'Transient failure',
    'rk-transient',
    JSON.stringify({
      writing: 'KEEP'.repeat(500),
      editor: { text: 'draft' },
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t3,
    t3
  );
  const retryableAttempt = attachAttempt(retryableTaskId, 'HTTP_503');

  const conv4 = createConv('ck-retry-modes');
  const resumedParentId = randomUUID();
  insTask.run(
    resumedParentId,
    conv4,
    'failed',
    'Resumable task',
    'rk-res-1',
    JSON.stringify({
      writing: 'R'.repeat(1000),
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t1,
    t1
  );
  const resumedParentAttempt = attachAttempt(resumedParentId, 'HTTP_503');
  const resumedChildId = randomUUID();
  insTask.run(
    resumedChildId,
    conv4,
    'failed',
    'Resumable task',
    'rk-res-2',
    JSON.stringify({
      requestGroupId: resumedParentId,
      retryOf: resumedParentId,
      resume: true,
      writing: 'R2'.repeat(500),
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t2,
    t2
  );

  const conv5 = createConv('ck-fresh-retry');
  const replacedParentId = randomUUID();
  insTask.run(
    replacedParentId,
    conv5,
    'failed',
    'Fresh retry task',
    'rk-fr-1',
    JSON.stringify({
      writing: 'OLD'.repeat(500),
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t1,
    t1
  );
  insTask.run(
    randomUUID(),
    conv5,
    'failed',
    'Fresh retry task',
    'rk-fr-2',
    JSON.stringify({
      requestGroupId: replacedParentId,
      retryOf: replacedParentId,
      writing: 'NEW'.repeat(500),
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    'HTTP_503',
    t2,
    t2
  );

  const report = pruneExpiredExecutionInputs(store.db);
  expect(report.helperTasks).toBe(4);

  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT snapshot FROM helper_tasks WHERE id=?').get(resumedParentId)!
          .snapshot
      )
    ).writing
  ).toBe('R'.repeat(1000));
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT request FROM attempts WHERE id=?').get(resumedParentAttempt)!
          .request
      )
    ).detailsOmitted
  ).toBeUndefined();
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT snapshot FROM helper_tasks WHERE id=?').get(replacedParentId)!
          .snapshot
      )
    ).writing
  ).toBeUndefined();

  for (const [taskId, expectedError, attId] of [
    [supersededHelperId, 'HTTP_503', supersededHelperAttempt],
    [safetyTaskId, 'SAFETY', safetyAttempt],
  ] as const) {
    const row = store.db
      .prepare('SELECT snapshot, error FROM helper_tasks WHERE id=?')
      .get(taskId) as { snapshot: string; error: string };
    const snap = JSON.parse(row.snapshot);
    expect(snap.writing).toBeUndefined();
    expect(snap.editor).toBeUndefined();
    expect(snap.history).toEqual([]);
    expect(snap.scope).toEqual({ kind: 'chat' });
    expect(row.error).toBe(expectedError);
    expect(
      JSON.parse(
        String(store.db.prepare('SELECT request FROM attempts WHERE id=?').get(attId)!.request)
      ).detailsOmitted
    ).toBe(true);
  }
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT snapshot FROM helper_tasks WHERE id=?').get(sceneDeletedTaskId)!
          .snapshot
      )
    ).writing
  ).toBeUndefined();

  const keptHelper = store.db
    .prepare('SELECT snapshot, error FROM helper_tasks WHERE id=?')
    .get(retryableTaskId) as { snapshot: string; error: string };
  expect(JSON.parse(keptHelper.snapshot).writing).toBe('KEEP'.repeat(500));
  expect(JSON.parse(keptHelper.snapshot).editor).toEqual({ text: 'draft' });
  expect(keptHelper.error).toBe('HTTP_503');
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT request FROM attempts WHERE id=?').get(retryableAttempt)!.request
      )
    ).detailsOmitted
  ).toBeUndefined();

  const retryCompletedId = randomUUID();
  insTask.run(
    retryCompletedId,
    conv3,
    'completed',
    'Transient failure',
    'rk-transient-retry',
    JSON.stringify({
      requestGroupId: retryableTaskId,
      retryOf: retryableTaskId,
      writing: 'NEW'.repeat(500),
      history: [{ text: 'h' }],
      scope: { kind: 'chat' },
    }),
    null,
    new Date().toISOString(),
    new Date().toISOString()
  );
  releaseCompletedHelperInputs(store.db, retryCompletedId);
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT snapshot FROM helper_tasks WHERE id=?').get(retryableTaskId)!
          .snapshot
      )
    ).writing
  ).toBeUndefined();
  expect(
    JSON.parse(
      String(
        store.db.prepare('SELECT request FROM attempts WHERE id=?').get(retryableAttempt)!.request
      )
    ).detailsOmitted
  ).toBe(true);
});
