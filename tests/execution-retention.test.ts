import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import type { Chat, RunSnapshot } from '../core/types.js';
import {
  pruneExpiredExecutionInputs,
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
