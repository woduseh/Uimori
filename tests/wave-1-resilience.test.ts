import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchWithTransientRetry,
  recordProviderCooldown,
  resetProviderCooldowns,
} from '../core/provider-fetch.js';
import type { ModelSnapshot } from '../core/product.js';
import {
  chatGenerationDefaults,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { sceneTitle, suggestSceneTitle } from '../server/chat/scene-titles.js';
import {
  autoTranslationDefaults,
  saveAutoTranslationDefaults,
} from '../server/execution/auto-translation-defaults.js';
import { queueAutomaticRefusalRetry } from '../server/execution/run-retry.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import { runAuxiliaryJob } from '../server/library/product-auxiliary.js';
import { promptWorkspace, savePromptWorkspace } from '../server/library/prompt-workspace.js';
import { CodexRuntime } from '../server/providers/codex-runtime.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { bridge, bundle, hooks } from './fixtures/translation-job.js';

const tempDirs: string[] = [];
const openStores: Store[] = [];
const openServers: Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createStore(): Store {
  const dir = createTempDir('uimori-wave1-');
  const store = new Store(join(dir, 'story.sqlite'));
  openStores.push(store);
  return store;
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected server address');
  return `http://127.0.0.1:${address.port}`;
}

function openAiChatSse(res: ServerResponse, text: string, finishReason: string) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (text) {
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      })}\n\n`
    );
  }
  res.write(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    })}\n\n`
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function modelSnapshot(id: string, modelId: string, endpoint: string): ModelSnapshot {
  return {
    id,
    revision: 1,
    title: id,
    connectionId: 'conn-local',
    modelId,
    maxOutputTokens: 4000,
    temperature: null,
    connection: {
      id: 'conn-local',
      revision: 1,
      title: 'Local OpenAI-compatible',
      protocol: 'openai-chat-v1',
      endpoint,
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
}

function registerLocalModels(store: Store, endpoint: string) {
  const connection = store.product.connection({
    title: 'Local OpenAI',
    protocol: 'openai-chat-v1',
    endpoint,
    enabled: true,
    apiKey: 'test-key',
  });
  const modelA = store.product.model({
    title: 'Primary Model A',
    connectionId: connection.id,
    modelId: 'model-a',
    maxOutputTokens: 4000,
    temperature: null,
    enabled: true,
  });
  const modelB = store.product.model({
    title: 'Fallback Model B',
    connectionId: connection.id,
    modelId: 'model-b',
    maxOutputTokens: 4000,
    temperature: null,
    enabled: true,
  });
  const workspace = promptWorkspace(store);
  workspace.modelRoutes.main = { id: modelA.id };
  workspace.modelRoutes.translation = { id: modelA.id };
  workspace.titleModel = { id: modelA.id };
  workspace.revision++;
  savePromptWorkspace(store, workspace);
  return { connection, modelA, modelB };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetProviderCooldowns();
  for (const store of openStores.splice(0)) store.close();
  await Promise.all(
    openServers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Wave 1 runtime resilience', () => {
  it('shares connection-scoped HTTP 429 cooldown across requests on the same bucket', async () => {
    const timestamps: number[] = [];
    const fetchMock = vi.fn(async () => {
      timestamps.push(Date.now());
      return new Response('ok', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    recordProviderCooldown('conn-shared', 80);
    const start = Date.now();
    await fetchWithTransientRetry(
      'https://example.test/v1/chat/completions',
      { method: 'POST', signal: new AbortController().signal },
      { maxRetries: 0, bucketKey: 'conn-shared' }
    );
    const waited = timestamps[0]! - start;
    expect(waited).toBeGreaterThanOrEqual(50);

    const startOther = Date.now();
    await fetchWithTransientRetry(
      'https://example.test/v1/chat/completions',
      { method: 'POST', signal: new AbortController().signal },
      { maxRetries: 0, bucketKey: 'conn-other' }
    );
    expect(timestamps[1]! - startOther).toBeLessThan(40);
  });

  it('prunes Codex generated_images and .tmp files older than 24h while keeping fresh files', async () => {
    const dir = createTempDir('uimori-codex-prune-');
    const dbPath = join(dir, 'uimori.sqlite');
    const runtime = new CodexRuntime(dbPath, { enabled: false });
    const home = `${dbPath}.codex`;
    const imagesDir = join(home, 'generated_images');
    const tmpDir = join(home, '.tmp');
    mkdirSync(imagesDir, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });

    const staleImage = join(imagesDir, 'stale.png');
    const freshImage = join(imagesDir, 'fresh.png');
    const staleTmp = join(tmpDir, 'stale.tmp');
    const freshTmp = join(tmpDir, 'fresh.tmp');
    writeFileSync(staleImage, 'old');
    writeFileSync(freshImage, 'new');
    writeFileSync(staleTmp, 'old');
    writeFileSync(freshTmp, 'new');

    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(staleImage, oldTime, oldTime);
    utimesSync(staleTmp, oldTime, oldTime);

    await runtime.pruneStaleSessions(7 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000);

    expect(existsSync(staleImage)).toBe(false);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshImage)).toBe(true);
    expect(existsSync(freshTmp)).toBe(true);
    await runtime.close();
  });

  it('retries mid-stream EOF errors in auxiliary translation without failing the job', async () => {
    let calls = 0;
    const endpoint = await startHttpServer((_req, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: '부분 번역' }, finish_reason: null }],
          })}\n\n`
        );
        res.end();
        return;
      }
      openAiChatSse(res, '완성된 번역 문장입니다.', 'stop');
    });

    const seed = bundle('Mira waited quietly beside the pier.');
    seed.snapshot.profile!.models.translation = modelSnapshot('model-a', 'model-a', endpoint);
    seed.translationPolicy = {
      judgment: { threshold: 0.9, enabled: false },
      maxRetries: 1,
      maxCalls: 8,
    };
    const state = bridge(seed);
    const harness = hooks(endpoint);
    harness.options.resolveCredential = () => 'test-key';
    harness.options.transientRetryBaseDelayMs = 1;

    const outcome = await runAuxiliaryJob(state.store, seed.job.id, 'owner-1', harness.options);
    expect(outcome).toMatchObject({ status: 'completed', error: null });
    expect(outcome?.result?.text).toBe('완성된 번역 문장입니다.');
    expect(calls).toBe(2);
  });

  it('halves a long translation chunk on MAX_OUTPUT_TOKENS and reassembles sub-chunks', async () => {
    const paragraphs = Array.from(
      { length: 24 },
      (_, idx) =>
        `Paragraph ${idx + 1}: ${'The moonlight drifted slowly over the harbor stones. '.repeat(3)}`
    );
    const longSource = paragraphs.join('\n\n');
    expect(longSource.length).toBeGreaterThan(3000);

    let callIndex = 0;
    const endpoint = await startHttpServer((_req, res) => {
      callIndex++;
      if (callIndex === 1) {
        openAiChatSse(res, '잘린 번역...', 'length');
        return;
      }
      openAiChatSse(res, `번역조각-${callIndex - 1}`, 'stop');
    });

    const seed = bundle(longSource);
    seed.snapshot.profile!.models.translation = modelSnapshot('model-a', 'model-a', endpoint);
    seed.translationPolicy = {
      judgment: { threshold: 0.9, enabled: false },
      maxRetries: 1,
      maxCalls: 8,
    };
    const state = bridge(seed);
    const harness = hooks(endpoint);
    harness.options.resolveCredential = () => 'test-key';
    harness.options.transientRetryBaseDelayMs = 1;

    const outcome = await runAuxiliaryJob(state.store, seed.job.id, 'owner-1', harness.options);
    expect(outcome).toMatchObject({ status: 'completed', error: null });
    expect(callIndex).toBeGreaterThanOrEqual(3);
    expect(outcome?.result?.text).toContain('번역조각-1');
    expect(outcome?.result?.text).toContain('번역조각-2');
  });

  it('switches to refusalFallbackModel on translation refusal retry when configured, and keeps primary when OFF', async () => {
    const seenModels: string[] = [];
    const endpoint = await startHttpServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { model?: string };
      seenModels.push(parsed.model ?? '');
      if (parsed.model === 'model-a') {
        openAiChatSse(res, '', 'content_filter');
        return;
      }
      openAiChatSse(res, '대체 모델로 완료된 번역', 'stop');
    });

    const seedWithFallback = bundle('Sensitive scene line.');
    seedWithFallback.snapshot.profile!.models.translation = modelSnapshot(
      'model-a',
      'model-a',
      endpoint
    );
    seedWithFallback.refusalFallbackModel = modelSnapshot('model-b', 'model-b', endpoint);
    seedWithFallback.translationPolicy = {
      judgment: { threshold: 0.9, enabled: false },
      maxRetries: 1,
      maxCalls: 6,
      retryProviderRefusal: true,
    };
    const stateWithFallback = bridge(seedWithFallback);
    const harness = hooks(endpoint);
    harness.options.resolveCredential = () => 'test-key';

    const outcome = await runAuxiliaryJob(
      stateWithFallback.store,
      seedWithFallback.job.id,
      'owner-1',
      harness.options
    );
    expect(outcome).toMatchObject({ status: 'completed', error: null });
    expect(outcome?.result?.text).toBe('대체 모델로 완료된 번역');
    expect(seenModels).toEqual(['model-a', 'model-b']);

    seenModels.length = 0;
    const seedOff = bundle('Sensitive scene line.');
    seedOff.snapshot.profile!.models.translation = modelSnapshot('model-a', 'model-a', endpoint);
    seedOff.translationPolicy = {
      judgment: { threshold: 0.9, enabled: false },
      maxRetries: 1,
      maxCalls: 6,
      retryProviderRefusal: true,
    };
    const stateOff = bridge(seedOff);
    const outcomeOff = await runAuxiliaryJob(
      stateOff.store,
      seedOff.job.id,
      'owner-1',
      harness.options
    );
    expect(outcomeOff?.status).toBe('failed');
    expect(seenModels).toEqual(['model-a', 'model-a']);
  });

  it('routes main auto-refusal retries to refusalFallbackModel when configured and clears it on model deletion', () => {
    const store = createStore();
    const { modelA, modelB } = registerLocalModels(store, 'http://127.0.0.1:1');
    const chat = createFixtureChat(store, 'Refusal fallback test');

    expect(chatGenerationDefaults(store.db).refusalFallbackModel).toBeNull();
    expect(autoTranslationDefaults(store.db).refusalFallbackModel).toBeNull();

    const makeRefusedRun = () => {
      const current = store.chat(chat.id);
      const profile = store.product.snapshot(chat.id);
      const run = store.createRun(
        chat.id,
        {
          request: 'Continue scene',
          expectedRevision: current.headRevision,
          expectedSettingsRevision: current.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (c) => ({
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: 'Continue scene',
          history: store.history(c.headRevision),
          resources: store.product.resources(chat.id, profile),
          profile,
        })
      ).run;
      store.startRun(run.id);
      store.finishRun(run.id, 'refused', 'MAIN_RESPONSE_REFUSED', '');
      return run;
    };

    const refusedDefault = makeRefusedRun();
    const retryDefault = queueAutomaticRefusalRetry(store, refusedDefault.id, () => {});
    expect(retryDefault?.snapshot.profile?.models.main?.id).toBe(modelA.id);
    store.startRun(retryDefault!.id);
    store.finishRun(retryDefault!.id, 'cancelled', 'cancelled');

    const savedGen = saveChatGenerationDefaults(store, {
      expectedRevision: 0,
      maxCalls: 8,
      storyUi: false,
      storyUiStyle: 'auto',
      autoRefusalRetryEnabled: true,
      autoRefusalMaxRetries: 2,
      refusalFallbackModel: { id: modelB.id },
    });
    expect(savedGen.refusalFallbackModel).toEqual({ id: modelB.id });

    const savedTrans = saveAutoTranslationDefaults(store, {
      expectedRevision: 0,
      autoTranslate: false,
      translationLanguage: 'ko',
      refusalFallbackModel: { id: modelB.id },
    });
    expect(savedTrans.refusalFallbackModel).toEqual({ id: modelB.id });

    const refusedFallback = makeRefusedRun();
    const retryFallback = queueAutomaticRefusalRetry(store, refusedFallback.id, () => {});
    expect(retryFallback?.snapshot.profile?.models.main?.id).toBe(modelB.id);

    deleteLibraryItem(store, 'model', modelB.id, { expectedRevision: modelB.revision });
    expect(chatGenerationDefaults(store.db).refusalFallbackModel).toBeNull();
    expect(autoTranslationDefaults(store.db).refusalFallbackModel).toBeNull();
  });

  it('suggests a single-line scene title without mutating saved scene_titles', async () => {
    const endpoint = await startHttpServer((_req, res) => {
      openAiChatSse(res, '"안개 낀 부두의 약속"\n부연 설명', 'stop');
    });
    const store = createStore();
    const chat = createFixtureChat(store, 'Scene title suggestion');
    const current = store.chat(chat.id);
    const profile = store.product.snapshot(chat.id);
    const run = store.createRun(
      chat.id,
      {
        request: 'Write the harbor meeting',
        expectedRevision: current.headRevision,
        expectedSettingsRevision: current.settingsRevision,
        idempotencyKey: randomUUID(),
      },
      (c) => ({
        chatId: chat.id,
        parentRevision: c.headRevision,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: 'Write the harbor meeting',
        history: store.history(c.headRevision),
        resources: store.product.resources(chat.id, profile),
        profile,
      })
    ).run;
    store.startRun(run.id);
    const completed = store.completeRun(run.id, 'Fog drifted across the lantern-lit pier.', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });
    const sourceId = completed.id;

    await expect(suggestSceneTitle(store, sourceId)).rejects.toMatchObject({
      code: 'TITLE_MODEL_UNSET',
    });

    registerLocalModels(store, endpoint);
    const suggestion = await suggestSceneTitle(store, sourceId, {
      resolveCredential: () => 'test-key',
    });
    expect(suggestion).toEqual({ title: '안개 낀 부두의 약속' });
    expect(sceneTitle(store, sourceId)).toBe('');
  });
});
