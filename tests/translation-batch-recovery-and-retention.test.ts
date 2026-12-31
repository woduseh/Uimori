import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createEmptyNativeWork } from '../core/native-work.js';
import { canContinueTranslation, canRejudgeTranslation } from '../core/translation-recovery.js';
import { AppError } from '../server/app-errors.js';
import {
  continueTranslation,
  rejudgeTranslation,
  requestTranslation,
} from '../server/chat/source-editing.js';
import { Controls } from '../server/controls.js';
import { saveAutoTranslationDefaults } from '../server/execution/auto-translation-defaults.js';
import { createTranslationJobBridge } from '../server/execution/translation-job-bridge.js';
import { runTranslationJob } from '../server/execution/translation-executor.js';
import {
  ENDED_EXECUTION_RETENTION_DAYS,
  pruneExpiredExecutionInputs,
  releaseCompletedJobInputs,
} from '../server/execution/execution-retention.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { ProviderBatchRun, recoverableBatchJob } from '../server/providers/provider-batch.js';
import { createProviderRuntime } from '../server/providers/provider-runtime.js';
import {
  executeProvider,
  type ProviderConnection,
  type ProviderRequest,
} from '../core/transport.js';
import { Store } from '../server/store.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) {
    if (store.db.isOpen) store.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createTempDbPath(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return join(directory, 'fixture.sqlite');
}

function openStore(dbPath: string) {
  const store = new Store(dbPath, { testMode: true });
  stores.push(store);
  return store;
}

function createCompletedScene(store: Store, title: string) {
  const work = createEmptyNativeWork();
  work.premiseMd = '합성 원고.';
  const bot = store.product.content({
    kind: 'bot',
    format: 'native-work-v1',
    title: '로컬 합성 점검',
    description: '',
    work,
  });
  const chat = store.createChat(title, { botId: bot.id });
  const profile = store.profiles.snapshot(chat.id);
  const request = 'A synthetic test scene.';
  const run = store.createRun(
    chat.id,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) => ({
      chatId: chat.id,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request,
      history: store.history(current.headRevision),
      resources: store.profiles.resources(chat.id, profile),
      profile,
    })
  ).run;
  store.startRun(run.id);
  const source = store.completeRun(run.id, 'A synthetic sentence for recovery tests.', {
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  });
  return { chat, source };
}

type FallbackDriftMutation =
  | 'unchanged'
  | 'new-realtime'
  | 'same-realtime'
  | 'other-batch'
  | 'removed'
  | 'revoke-connection';

async function runFallbackBatchRestartScenario(options: {
  mutation: FallbackDriftMutation;
  legacyUnpinnedJob?: boolean;
}) {
  const dbPath = createTempDbPath('uimori-batch-fallback-');
  let store = openStore(dbPath);
  const { source } = createCompletedScene(store, '번역 대체 배치 재시작');
  const primaryCon = store.product.connection({
    title: 'Primary Mock',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://dummy.invalid/v1',
    apiKey: 'SYNTHETIC_PRIMARY_KEY',
    enabled: true,
  });
  const fallbackCon = store.product.connection({
    title: 'Fallback Mock',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://dummy.invalid/v1',
    apiKey: 'SYNTHETIC_FALLBACK_KEY',
    enabled: true,
  });
  const makeModel = (modelId: string, executionMode: 'batch' | 'realtime', connectionId: string) =>
    store.product.model({
      title: modelId,
      connectionId,
      modelId,
      maxOutputTokens: 2048,
      temperature: null,
      executionMode,
    });
  const primary = makeModel('primary', 'batch', primaryCon.id);
  const fallback = makeModel('fallback', 'batch', fallbackCon.id);
  const realtime = makeModel('real-time-fallback', 'realtime', fallbackCon.id);
  const otherBatch = makeModel('other-batch-fallback', 'batch', fallbackCon.id);

  const workspace = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: workspace.revision,
    routes: { main: null, translation: { id: primary.id } },
    translationPolicy: {
      ...workspace.translationPolicy,
      contextMode: 'source-only',
      maxRetries: 1,
      retryProviderRefusal: true,
      judgment: { ...workspace.translationPolicy.judgment, enabled: false },
    },
    mainJudgmentEnabled: false,
  });
  saveAutoTranslationDefaults(store, {
    autoTranslate: false,
    refusalFallbackModel: { id: fallback.id },
  });

  const job = requestTranslation(store, source.id);
  if (options.legacyUnpinnedJob) {
    const raw = JSON.parse(
      String(store.db.prepare('SELECT input FROM jobs WHERE id=?').get(job.id)!.input)
    ) as Record<string, unknown>;
    delete raw.refusalFallbackModelSelection;
    delete raw.refusalFallbackModelSnapshot;
    store.db.prepare('UPDATE jobs SET input=? WHERE id=?').run(JSON.stringify(raw), job.id);
  }

  let stopping = new AbortController();
  const owner = new AbortController();
  const customIds: string[] = [];
  const trace: { rebooted: boolean; method: string; path: string; model?: string }[] = [];
  let rebooted = false;

  const readState = () => ({
    status: store.job(job.id).status,
    error: store.job(job.id).error,
    attempts: store.db
      .prepare('SELECT id,model_id,status,error FROM attempts WHERE job_id=? ORDER BY rowid')
      .all(job.id) as { id: string; model_id: string; status: string; error: string | null }[],
    batches: store.db
      .prepare(
        'SELECT attempt_id,ordinal,batch_id,status FROM provider_batches WHERE job_id=? ORDER BY ordinal'
      )
      .all(job.id) as {
      attempt_id: string;
      ordinal: number;
      batch_id: string | null;
      status: string;
    }[],
    recoverableBatch: recoverableBatchJob(store, job.id),
  });

  const execute = () => {
    const runtime = createProviderRuntime(store, {
      dbPath,
      batchPollIntervalMs: 1,
      codexRuntime: {} as never,
    });
    const task = runtime.createTaskAdapters({
      controls: new Controls(),
      streams: { createWriter: () => ({ progress() {}, finish() {} }) } as never,
      publish() {},
      stoppingSignal: () => stopping.signal,
    });
    return task.runAuxiliary(job.id, {
      owner: rebooted ? 'new-server' : 'old-server',
      signal: AbortSignal.any([owner.signal, stopping.signal]),
      controllerSignal: owner.signal,
      stoppingSignal: stopping.signal,
    });
  };

  const applyMutation = () => {
    if (options.mutation === 'new-realtime') {
      saveAutoTranslationDefaults(store, {
        autoTranslate: false,
        refusalFallbackModel: { id: realtime.id },
      });
    } else if (options.mutation === 'same-realtime') {
      const latest = store.product.stored('model', fallback.id);
      store.product.model(
        {
          title: latest.title,
          connectionId: latest.connectionId,
          modelId: latest.modelId,
          maxOutputTokens: latest.maxOutputTokens,
          temperature: latest.temperature,
          executionMode: 'realtime',
          expectedRevision: latest.revision,
        },
        fallback.id
      );
    } else if (options.mutation === 'other-batch') {
      saveAutoTranslationDefaults(store, {
        autoTranslate: false,
        refusalFallbackModel: { id: otherBatch.id },
      });
    } else if (options.mutation === 'removed') {
      saveAutoTranslationDefaults(store, {
        autoTranslate: false,
        refusalFallbackModel: null,
      });
    } else if (options.mutation === 'revoke-connection') {
      const latestCon = store.product.stored('connection', fallbackCon.id);
      store.product.connection(
        {
          title: latestCon.title,
          protocol: latestCon.protocol,
          endpoint: latestCon.endpoint,
          enabled: false,
          expectedRevision: latestCon.revision,
        },
        fallbackCon.id
      );
    }
  };

  const batchResultLine = (index: number, text: string, model: string, stopReason: string) =>
    Response.json({
      custom_id: customIds[index],
      result: {
        type: 'succeeded',
        message: {
          id: `msg_${index}`,
          role: 'assistant',
          model,
          type: 'message',
          content: [{ type: 'text', text }],
          stop_reason: stopReason,
          stop_sequence: null,
          usage: { input_tokens: 70, output_tokens: 9 },
        },
      },
    });

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (inputUrl, init) => {
    const url = new URL(typeof inputUrl === 'string' ? inputUrl : inputUrl.toString());
    expect(url.origin).toBe('https://dummy.invalid');
    const method = init?.method ?? 'GET';
    const body =
      method === 'POST' && typeof init?.body === 'string'
        ? (JSON.parse(init.body) as {
            model?: string;
            requests?: { custom_id: string; params?: { model?: string } }[];
          })
        : null;
    const model = body?.requests?.[0]?.params?.model ?? body?.model;
    trace.push({ rebooted, method, path: url.pathname, model });

    if (url.pathname.endsWith('/messages/batches') && method === 'POST') {
      customIds.push(body!.requests![0]!.custom_id);
      return Response.json({
        id: `batch${customIds.length}`,
        processing_status: customIds.length === 1 ? 'ended' : 'in_progress',
      });
    }
    if (url.pathname.endsWith('/batch1/results')) {
      return batchResultLine(0, 'refused', 'primary', 'refusal');
    }
    if (url.pathname.endsWith('/batch2') && method === 'GET') {
      if (!rebooted) {
        applyMutation();
        stopping.abort(new Error('Synthetic shutdown'));
        throw stopping.signal.reason;
      }
      return Response.json({ id: 'batch2', processing_status: 'ended' });
    }
    if (url.pathname.endsWith('/batch2/results')) {
      return batchResultLine(1, '합성 대체 번역 결과.', 'fallback', 'end_turn');
    }
    throw new Error(`Unexpected synthetic provider call: ${method} ${url.pathname}`);
  });

  await execute();
  const before = readState();
  expect(before.status).toBe('running');
  expect(before.recoverableBatch).toBe(true);
  expect(before.batches).toHaveLength(2);
  expect(before.attempts).toHaveLength(2);

  store.close();
  store = openStore(dbPath);
  rebooted = true;
  stopping = new AbortController();
  store.recover();
  const recovered = store.job(job.id).status;
  if (recovered === 'queued') await execute();

  const after = readState();
  const afterRestartPosts = trace.filter((r) => r.rebooted && r.method === 'POST');
  const afterRestartGets = trace.filter((r) => r.rebooted && r.method === 'GET');
  return { before, recovered, after, afterRestartPosts, afterRestartGets, trace };
}

describe('12-01 translation fallback batch restart recovery and duplicate POST prevention', () => {
  test.each<FallbackDriftMutation>([
    'unchanged',
    'new-realtime',
    'same-realtime',
    'other-batch',
    'removed',
  ])(
    'pinned fallback snapshot resumes batch2 with zero extra POST when defaults mutate (%s)',
    async (mutation) => {
      const result = await runFallbackBatchRestartScenario({ mutation });
      expect(result.recovered).toBe('queued');
      expect(result.afterRestartPosts).toHaveLength(0);
      expect(result.afterRestartGets).toHaveLength(2);
      expect(result.after.status).toBe('completed');
      expect(result.after.error).toBeNull();
      expect(result.after.attempts).toHaveLength(2);
      expect(result.after.attempts[0]).toMatchObject({ model_id: 'primary', status: 'refused' });
      expect(result.after.attempts[1]).toMatchObject({ model_id: 'fallback', status: 'completed' });
      expect(result.after.batches[1]).toMatchObject({
        attempt_id: result.after.attempts[1]!.id,
        batch_id: 'batch2',
        status: 'ended',
      });
    }
  );

  test('pinned fallback still enforces live connection authorization before polling', async () => {
    const result = await runFallbackBatchRestartScenario({ mutation: 'revoke-connection' });
    expect(result.recovered).toBe('queued');
    expect(result.afterRestartPosts).toHaveLength(0);
    expect(result.afterRestartGets).toHaveLength(0);
    expect(result.after.status).toBe('failed');
    expect(result.after.error).toBe('CONNECTION_NOT_AUTHORIZED');
    expect(result.after.attempts).toHaveLength(2);
    expect(result.after.batches[1]!.attempt_id).toBe(result.after.attempts[1]!.id);
  });

  test.each<FallbackDriftMutation>(['new-realtime', 'same-realtime', 'other-batch', 'removed'])(
    'legacy unpinned job never sends realtime POST when recorded batch exists (%s)',
    async (mutation) => {
      const result = await runFallbackBatchRestartScenario({
        mutation,
        legacyUnpinnedJob: true,
      });
      expect(result.recovered).toBe('queued');
      expect(result.afterRestartPosts).toHaveLength(0);
      expect(result.afterRestartGets).toHaveLength(0);
      expect(result.after.status).toBe('interrupted');
      expect(result.after.error).toBe('AUXILIARY_PROVIDER_ANTHROPIC_BATCH_RECOVERY_MISMATCH');
      expect(result.after.attempts).toHaveLength(2);
      expect(result.after.batches).toHaveLength(2);
      expect(result.after.batches[1]!.attempt_id).toBe(result.after.attempts[1]!.id);
    }
  );

  test('fallback batch round preserves and replays toolEvents across server restart', async () => {
    const dbPath = createTempDbPath('uimori-batch-fallback-tools-');
    let store = openStore(dbPath);
    const { chat } = createCompletedScene(store, '대체 배치 도구 재생');
    const appendScene = (text: string) => {
      const current = store.chat(chat.id);
      const profile = store.profiles.snapshot(chat.id);
      const run = store.createRun(
        chat.id,
        {
          request: 'Next scene',
          expectedRevision: current.headRevision,
          expectedSettingsRevision: current.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (c) => ({
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: 'Next scene',
          history: store.history(c.headRevision),
          resources: store.profiles.resources(chat.id, profile),
          profile,
        })
      ).run;
      store.startRun(run.id);
      return store.completeRun(run.id, text, {
        modelCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
    };
    appendScene('Second earlier scene with harbor details.');
    appendScene('Third earlier scene with lighthouse details.');
    const source = appendScene('Fourth scene to translate with fallback tool replay.');
    const con = store.product.connection({
      title: 'Mock',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://dummy.invalid/v1',
      apiKey: 'SYNTHETIC_KEY',
      enabled: true,
    });
    const primary = store.product.model({
      title: 'primary',
      connectionId: con.id,
      modelId: 'primary',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'batch',
    });
    const fallback = store.product.model({
      title: 'fallback',
      connectionId: con.id,
      modelId: 'fallback',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'batch',
    });
    const workspace = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: workspace.revision,
      routes: { main: null, translation: { id: primary.id } },
      translationPolicy: {
        ...workspace.translationPolicy,
        contextMode: 'full',
        maxCalls: 6,
        maxRetries: 1,
        retryProviderRefusal: true,
        judgment: { ...workspace.translationPolicy.judgment, enabled: false },
      },
      mainJudgmentEnabled: false,
    });
    saveAutoTranslationDefaults(store, {
      autoTranslate: false,
      refusalFallbackModel: { id: fallback.id },
    });

    const job = requestTranslation(store, source.id);
    let stopping = new AbortController();
    const owner = new AbortController();
    const customIds: string[] = [];
    const postsAfterReboot: string[] = [];
    let rebooted = false;

    const execute = () => {
      const runtime = createProviderRuntime(store, {
        dbPath,
        batchPollIntervalMs: 1,
        codexRuntime: {} as never,
      });
      const task = runtime.createTaskAdapters({
        controls: new Controls(),
        streams: { createWriter: () => ({ progress() {}, finish() {} }) } as never,
        publish() {},
        stoppingSignal: () => stopping.signal,
      });
      return task.runAuxiliary(job.id, {
        owner: rebooted ? 'new-server' : 'old-server',
        signal: AbortSignal.any([owner.signal, stopping.signal]),
        controllerSignal: owner.signal,
        stoppingSignal: stopping.signal,
      });
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (inputUrl, init) => {
      const url = new URL(typeof inputUrl === 'string' ? inputUrl : inputUrl.toString());
      const method = init?.method ?? 'GET';
      const body =
        method === 'POST' && typeof init?.body === 'string'
          ? (JSON.parse(init.body) as { requests?: { custom_id: string }[] })
          : null;
      if (url.pathname.endsWith('/messages/batches') && method === 'POST') {
        if (rebooted) postsAfterReboot.push(url.pathname);
        customIds.push(body!.requests![0]!.custom_id);
        return Response.json({
          id: `batch${customIds.length}`,
          processing_status: customIds.length <= 2 ? 'ended' : 'in_progress',
        });
      }
      if (url.pathname.endsWith('/batch1/results')) {
        return Response.json({
          custom_id: customIds[0],
          result: {
            type: 'succeeded',
            message: {
              id: 'msg_0',
              role: 'assistant',
              model: 'primary',
              type: 'message',
              content: [{ type: 'text', text: 'refused' }],
              stop_reason: 'refusal',
              stop_sequence: null,
              usage: { input_tokens: 70, output_tokens: 9 },
            },
          },
        });
      }
      if (url.pathname.endsWith('/batch2/results')) {
        return Response.json({
          custom_id: customIds[1],
          result: {
            type: 'succeeded',
            message: {
              id: 'msg_1',
              role: 'assistant',
              model: 'fallback',
              type: 'message',
              content: [
                {
                  type: 'tool_use',
                  id: 'tool_fallback_1',
                  name: 'story_search',
                  input: { query: 'synthetic' },
                },
              ],
              stop_reason: 'tool_use',
              stop_sequence: null,
              usage: { input_tokens: 80, output_tokens: 15 },
            },
          },
        });
      }
      if (url.pathname.endsWith('/batch3') && method === 'GET') {
        if (!rebooted) {
          stopping.abort(new Error('Synthetic shutdown during fallback tool follow-up batch'));
          throw stopping.signal.reason;
        }
        return Response.json({ id: 'batch3', processing_status: 'ended' });
      }
      if (url.pathname.endsWith('/batch3/results')) {
        return Response.json({
          custom_id: customIds[2],
          result: {
            type: 'succeeded',
            message: {
              id: 'msg_2',
              role: 'assistant',
              model: 'fallback',
              type: 'message',
              content: [{ type: 'text', text: '도구 재생 뒤 완료된 번역.' }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 90, output_tokens: 12 },
            },
          },
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    });

    await execute();
    const midInput = store.job(job.id).input as Record<string, unknown>;
    expect(midInput.toolEventsByRound).toBeDefined();

    store.close();
    store = openStore(dbPath);
    rebooted = true;
    stopping = new AbortController();
    store.recover();
    expect(store.job(job.id).status).toBe('queued');
    await execute();

    expect(postsAfterReboot).toHaveLength(0);
    expect(store.job(job.id).status).toBe('completed');
    expect(store.job(job.id).result?.text).toBe('도구 재생 뒤 완료된 번역.');
  });
});

describe('12-03 expired execution retention preserves translation recovery', () => {
  function setupFailedTranslation(kind: 'continue' | 'rejudge') {
    const dbPath = createTempDbPath(`uimori-retention-${kind}-`);
    const store = openStore(dbPath);
    const { source } = createCompletedScene(store, `번역 만료 보존 ${kind}`);
    const con = store.product.connection({
      title: 'Mock',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://dummy.invalid/v1',
      apiKey: 'SYNTHETIC_KEY',
      enabled: true,
    });
    const model = store.product.model({
      title: 'mock-translation',
      connectionId: con.id,
      modelId: 'mock-translation',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'realtime',
    });
    const fallback = store.product.model({
      title: 'mock-fallback',
      connectionId: con.id,
      modelId: 'mock-fallback',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'realtime',
    });
    const workspace = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: workspace.revision,
      routes: { main: null, translation: { id: model.id } },
      translationPolicy: {
        ...workspace.translationPolicy,
        contextMode: 'source-only',
        maxRetries: 1,
        judgment: { ...workspace.translationPolicy.judgment, enabled: true },
      },
      mainJudgmentEnabled: false,
    });
    saveAutoTranslationDefaults(store, {
      autoTranslate: false,
      refusalFallbackModel: { id: fallback.id },
    });

    const job = requestTranslation(store, source.id);
    const active = store.claimJob(job.id, 'mock-worker', {
      initial: { role: 'translation', sourceRevision: source.id, sourceHash: source.hash },
      inputs: [{ stale: true }],
      toolEvents: [{ callId: 'c1', name: 'story.search', args: {}, result: {}, denied: false }],
    })!;
    const isContinue = kind === 'continue';
    store.finishTranslationJob(job.id, active.generation, 'mock-worker', {
      status: 'failed',
      error: isContinue ? 'AUXILIARY_PROVIDER_PARTIAL' : 'TRANSLATION_REFUSAL_CHECK_FAILED',
      result: {
        sourceRevision: source.id,
        sourceHash: source.hash,
        mock: false,
        ...(isContinue
          ? { partial: true as const, partialText: '합성 번역문 일부' }
          : { judgmentPending: true as const, text: '합성 번역문 전체' }),
      },
      diagnostic: { stage: 'translation', code: 'TEST_DIAG' },
    });
    return { store, source, job };
  }

  test('latest continuable translation keeps model/prompt/fallback snapshots across 7d boundary and repeated sweeps while pruning diagnostics', async () => {
    const { store, job } = setupFailedTranslation('continue');
    const day6 = Date.now() + (ENDED_EXECUTION_RETENTION_DAYS - 1) * 86_400_000;
    const day8 = Date.now() + (ENDED_EXECUTION_RETENTION_DAYS + 1) * 86_400_000;

    const beforeCutoff = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day6 })
    );
    expect(beforeCutoff.jobs).toBe(0);

    const firstSweep = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day8 })
    );
    expect(firstSweep.jobs).toBe(1);

    // Second sweep is idempotent (no further writes).
    const secondSweep = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day8 })
    );
    expect(secondSweep.jobs).toBe(0);

    const currentJob = store.job(job.id);
    const input = currentJob.input as Record<string, unknown>;
    expect(canContinueTranslation(currentJob)).toBe(true);
    expect(input.initial).toBeUndefined();
    expect(input.inputs).toBeUndefined();
    expect(input.toolEvents).toBeUndefined();
    expect(input.failureDiagnostic).toBeUndefined();
    expect(input.translationModelSnapshot).toBeDefined();
    expect(input.refusalFallbackModelSnapshot).toBeDefined();
    expect(input.translationPrompt).toBeDefined();
    expect(input.translationPolicy).toBeDefined();

    const runtime = createProviderRuntime(store, { dbPath: store.path, codexRuntime: {} as never });
    const bridge = createTranslationJobBridge(store, new Controls(), new AbortController().signal);
    const next = continueTranslation(store, job.id, runtime.requireJobModel);
    const bundle = await bridge.load(next.id);
    expect(bundle.partialContinuation?.text).toBe('합성 번역문 일부');
    expect(bundle.snapshot.profile?.models.translation?.modelId).toBe('mock-translation');
    expect(bundle.refusalFallbackModel?.modelId).toBe('mock-fallback');
  });

  test('edited source preserves latest post-edit continuable job across 8d retention while pruning stale pre-edit job', async () => {
    const {
      store,
      source: originalSource,
      job: staleBeforeEditJob,
    } = setupFailedTranslation('continue');

    // Edit the scene via Store.editSource so latest hash lives in source_edits rather than sources.hash.
    const editedSource = store.editSource(originalSource.id, {
      text: '편집된 이후의 합성 원문입니다.',
      expectedRevision: 0,
    });
    expect(editedSource.hash).not.toBe(originalSource.hash);

    const editedJob = requestTranslation(store, editedSource.id);
    const activeEdited = store.claimJob(editedJob.id, 'mock-worker', {
      initial: {
        role: 'translation',
        sourceRevision: editedSource.id,
        sourceHash: editedSource.hash,
      },
      inputs: [{ stale: true }],
      toolEvents: [{ callId: 'c2', name: 'story.search', args: {}, result: {}, denied: false }],
    })!;
    store.finishTranslationJob(editedJob.id, activeEdited.generation, 'mock-worker', {
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_PARTIAL',
      result: {
        sourceRevision: editedSource.id,
        sourceHash: editedSource.hash,
        mock: false,
        partial: true,
        partialText: '편집 원문의 부분 번역',
      },
      diagnostic: { stage: 'translation', code: 'TEST_DIAG_EDITED' },
    });

    const day8 = Date.now() + (ENDED_EXECUTION_RETENTION_DAYS + 1) * 86_400_000;
    const firstSweep = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day8 })
    );
    expect(firstSweep.jobs).toBe(2);

    // Repeated sweep is idempotent.
    const secondSweep = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day8 })
    );
    expect(secondSweep.jobs).toBe(0);

    // Pre-edit job is stale and has its model/prompt/fallback snapshots fully pruned.
    const prunedStaleInput = store.job(staleBeforeEditJob.id).input as Record<string, unknown>;
    expect(prunedStaleInput.translationModelSnapshot).toBeUndefined();
    expect(prunedStaleInput.refusalFallbackModelSnapshot).toBeUndefined();
    expect(prunedStaleInput.translationPrompt).toBeUndefined();

    // Post-edit job preserves required continuation snapshots while pruning diagnostics.
    const currentEditedJob = store.job(editedJob.id);
    const preservedInput = currentEditedJob.input as Record<string, unknown>;
    expect(canContinueTranslation(currentEditedJob)).toBe(true);
    expect(preservedInput.initial).toBeUndefined();
    expect(preservedInput.inputs).toBeUndefined();
    expect(preservedInput.toolEvents).toBeUndefined();
    expect(preservedInput.failureDiagnostic).toBeUndefined();
    expect(preservedInput.translationModelSnapshot).toBeDefined();
    expect(preservedInput.refusalFallbackModelSnapshot).toBeDefined();
    expect(preservedInput.translationPrompt).toBeDefined();

    const runtime = createProviderRuntime(store, { dbPath: store.path, codexRuntime: {} as never });
    const bridge = createTranslationJobBridge(store, new Controls(), new AbortController().signal);
    const continued = continueTranslation(store, editedJob.id, runtime.requireJobModel);
    const bundle = await bridge.load(continued.id);
    expect(bundle.partialContinuation?.text).toBe('편집 원문의 부분 번역');
    expect(bundle.snapshot.profile?.models.translation?.modelId).toBe('mock-translation');
    expect(bundle.refusalFallbackModel?.modelId).toBe('mock-fallback');
  });

  test('rejudgeTranslation succeeds after 8d retention sweep and repeated sweeps without invoking any translation model', async () => {
    const { store, job } = setupFailedTranslation('rejudge');
    const day8 = Date.now() + (ENDED_EXECUTION_RETENTION_DAYS + 1) * 86_400_000;

    const firstSweep = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day8 })
    );
    expect(firstSweep.jobs).toBe(1);
    const secondSweep = store.transaction(() =>
      pruneExpiredExecutionInputs(store.db, { nowMs: day8 })
    );
    expect(secondSweep.jobs).toBe(0);

    const currentJob = store.job(job.id);
    expect(canRejudgeTranslation(currentJob)).toBe(true);
    const prunedInput = currentJob.input as Record<string, unknown>;
    expect(prunedInput.initial).toBeUndefined();
    expect(prunedInput.translationModelSnapshot).toBeUndefined();
    expect(prunedInput.translationPrompt).toBeUndefined();
    expect(prunedInput.translationPolicy).toBeDefined();

    const rejudged = rejudgeTranslation(store, job.id);
    const bridge = createTranslationJobBridge(store, new Controls(), new AbortController().signal);
    const bundle = await bridge.load(rejudged.id);
    expect(bundle.judgmentRecovery).toBe('합성 번역문 전체');
    expect(bundle.refusalFallbackModel).toBeUndefined();

    // Even if a legacy DB had already enqueued a judgmentRecovery job with stripped snapshots,
    // createTranslationJobBridge.load still loads it cleanly before execution.
    const originalRejudgeInput = store.job(rejudged.id).input as Record<string, unknown>;
    const legacyQueuedInput = {
      ...originalRejudgeInput,
      translationModelSelection: { id: 'missing-model' },
    };
    store.db
      .prepare('UPDATE jobs SET input=? WHERE id=?')
      .run(JSON.stringify(legacyQueuedInput), rejudged.id);
    expect((await bridge.load(rejudged.id)).judgmentRecovery).toBe('합성 번역문 전체');
    store.db
      .prepare('UPDATE jobs SET input=? WHERE id=?')
      .run(JSON.stringify(originalRejudgeInput), rejudged.id);

    // Execute rejudge end-to-end: zero translation model calls, only JEV judgment runs.
    const translationFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Translation model must not be called during rejudge');
    });
    const jevFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: 'jev-latest',
            answers: { explicitRefusal: { type: 'noul', noul: 0.01 } },
            usage: { input_tokens: 50, output_tokens: 4 },
          }),
          { status: 200 }
        )
    );
    const outcome = await runTranslationJob(bridge, rejudged.id, 'rejudge-worker', {
      signal: new AbortController().signal,
      judgment: { credential: () => 'synthetic-jev-secret', fetch: jevFetch },
      authorize: () => {
        throw new Error('Translation connection must not be authorized during rejudge');
      },
      onAttemptStart: (wire) =>
        store.attempts.start(store.job(rejudged.id).chatId, null, rejudged.id, wire),
      onAttemptFinish: (attemptId, result) => store.attempts.finish(attemptId, result),
    });
    expect(outcome?.status).toBe('completed');
    expect(outcome?.result?.text).toBe('합성 번역문 전체');
    expect(jevFetch).toHaveBeenCalledTimes(1);
    expect(translationFetchSpy).not.toHaveBeenCalled();
  });

  test('legacy already-pruned continuation job fails with explicit AppError instead of 400 Expected an object', () => {
    const { store, job } = setupFailedTranslation('continue');
    const raw = JSON.parse(
      String(store.db.prepare('SELECT input FROM jobs WHERE id=?').get(job.id)!.input)
    ) as Record<string, unknown>;
    delete raw.translationModelSnapshot;
    delete raw.translationPrompt;
    store.db.prepare('UPDATE jobs SET input=? WHERE id=?').run(JSON.stringify(raw), job.id);

    const runtime = createProviderRuntime(store, { dbPath: store.path, codexRuntime: {} as never });
    let caught: unknown;
    try {
      continueTranslation(store, job.id, runtime.requireJobModel);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).statusCode).toBe(409);
    expect((caught as AppError).code).toBe('TRANSLATION_CONTINUATION_SNAPSHOT_EXPIRED');
  });

  test('superseded failed and completed translation jobs still prune heavy snapshots including refusalFallbackModelSnapshot', () => {
    const { store, source, job } = setupFailedTranslation('continue');
    const newer = requestTranslation(store, source.id, true);
    const claimed = store.claimJob(newer.id, 'mock-worker', {})!;
    store.finishTranslationJob(newer.id, claimed.generation, 'mock-worker', {
      status: 'completed',
      error: null,
      result: {
        sourceRevision: source.id,
        sourceHash: source.hash,
        mock: false,
        text: '새로 완료된 번역문',
      },
    });
    releaseCompletedJobInputs(store.db, newer.id);
    const completedInput = store.job(newer.id).input as Record<string, unknown>;
    expect(completedInput.translationModelSnapshot).toBeUndefined();
    expect(completedInput.refusalFallbackModelSnapshot).toBeUndefined();
    expect(completedInput.translationPrompt).toBeUndefined();

    const day8 = Date.now() + (ENDED_EXECUTION_RETENTION_DAYS + 1) * 86_400_000;
    const sweep = store.transaction(() => pruneExpiredExecutionInputs(store.db, { nowMs: day8 }));
    expect(sweep.jobs).toBe(1);
    const oldInput = store.job(job.id).input as Record<string, unknown>;
    expect(oldInput.translationModelSnapshot).toBeUndefined();
    expect(oldInput.refusalFallbackModelSnapshot).toBeUndefined();
    expect(oldInput.translationPrompt).toBeUndefined();
  });
});

describe('10-01 batch per-HTTP request timeout bounds hangs without retrying create POST', () => {
  const conn: ProviderConnection = {
    id: 'anthropic-timeout',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://dummy.invalid/v1',
    credentialRef: 'ANTHROPIC_KEY',
  };
  const req: ProviderRequest = {
    role: 'main',
    modelId: 'claude-test',
    stable: { contract: 'Write prose.', tools: [] },
    generation: { maxOutputTokens: 1024, temperature: null },
    input: { task: 'Continue.', controls: {} },
  };

  function setupBatchRunStore() {
    const dbPath = createTempDbPath('uimori-batch-timeout-');
    const store = openStore(dbPath);
    const { chat, source } = createCompletedScene(store, '배치 타임아웃');
    const runId = source.runId!;
    return { store, chatId: chat.id, runId };
  }

  function hangUntilAborted(signal?: AbortSignal | null) {
    return new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  function stalledBodyResponse() {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  test('create POST timeout returns TIMEOUT without retrying POST and leaves status creating', async () => {
    const { store, chatId, runId } = setupBatchRunStore();
    let createPosts = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      createPosts++;
      return hangUntilAborted(init?.signal);
    });

    const result = await executeProvider(conn, req, {
      signal: new AbortController().signal,
      timeoutMs: 40,
      executionMode: 'batch',
      resolveCredential: () => 'synthetic-key',
      executeBatch: (c, r, opts) =>
        new ProviderBatchRun(store, { kind: 'run', id: runId }, 5).execute(c, r, opts),
      onWire: (wire, resumeAttemptId) =>
        resumeAttemptId ?? store.attempts.start(chatId, runId, null, wire),
    });

    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('TIMEOUT');
    expect(createPosts).toBe(1);
    const batch = store.db
      .prepare('SELECT batch_id,status FROM provider_batches WHERE run_id=?')
      .get(runId) as { batch_id: string | null; status: string };
    expect(batch.batch_id).toBeNull();
    expect(batch.status).toBe('creating');
  });

  test('poll header hang and result body stall recover via existing batchId without re-POSTing, while multi-poll long wait succeeds', async () => {
    const { store, chatId, runId } = setupBatchRunStore();
    let createPosts = 0;
    let pollCalls = 0;
    let resultCalls = 0;
    let customId = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (inputUrl, init) => {
      const url = new URL(typeof inputUrl === 'string' ? inputUrl : inputUrl.toString());
      const method = init?.method ?? 'GET';
      if (url.pathname.endsWith('/messages/batches') && method === 'POST') {
        createPosts++;
        const parsed = JSON.parse(String(init?.body)) as { requests: { custom_id: string }[] };
        customId = parsed.requests[0]!.custom_id;
        return Response.json({ id: 'batch_hang_1', processing_status: 'in_progress' });
      }
      if (url.pathname.endsWith('/batch_hang_1') && method === 'GET') {
        pollCalls++;
        if (pollCalls === 1) return hangUntilAborted(init?.signal);
        if (pollCalls <= 4) {
          return Response.json({ id: 'batch_hang_1', processing_status: 'in_progress' });
        }
        return Response.json({ id: 'batch_hang_1', processing_status: 'ended' });
      }
      if (url.pathname.endsWith('/batch_hang_1/results') && method === 'GET') {
        resultCalls++;
        if (resultCalls === 1) return stalledBodyResponse();
        return Response.json({
          custom_id: customId,
          result: {
            type: 'succeeded',
            message: {
              id: 'msg_ok',
              role: 'assistant',
              model: 'claude-test',
              type: 'message',
              content: [{ type: 'text', text: '타임아웃 복구 성공.' }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 40, output_tokens: 10 },
            },
          },
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    });

    const result = await executeProvider(conn, req, {
      signal: new AbortController().signal,
      timeoutMs: 40,
      executionMode: 'batch',
      resolveCredential: () => 'synthetic-key',
      executeBatch: (c, r, opts) =>
        new ProviderBatchRun(store, { kind: 'run', id: runId }, 20).execute(c, r, opts),
      onWire: (wire, resumeAttemptId) =>
        resumeAttemptId ?? store.attempts.start(chatId, runId, null, wire),
    });

    expect(result.status).toBe('completed');
    expect(result.text).toBe('타임아웃 복구 성공.');
    expect(createPosts).toBe(1);
    expect(pollCalls).toBe(5);
    expect(resultCalls).toBe(2);
  });

  test.each([
    { label: 'user cancel sends remote cancel once', cancelRemote: true, expectedCancels: 1 },
    { label: 'server shutdown skips remote cancel', cancelRemote: false, expectedCancels: 0 },
  ])('$label when aborted during hung poll', async ({ cancelRemote, expectedCancels }) => {
    const { store, chatId, runId } = setupBatchRunStore();
    const controller = new AbortController();
    let cancelPosts = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (inputUrl, init) => {
      const url = new URL(typeof inputUrl === 'string' ? inputUrl : inputUrl.toString());
      const method = init?.method ?? 'GET';
      if (url.pathname.endsWith('/messages/batches') && method === 'POST') {
        return Response.json({ id: 'batch_abort_1', processing_status: 'in_progress' });
      }
      if (url.pathname.endsWith('/batch_abort_1/cancel') && method === 'POST') {
        cancelPosts++;
        return Response.json({ id: 'batch_abort_1', processing_status: 'canceling' });
      }
      if (url.pathname.endsWith('/batch_abort_1') && method === 'GET') {
        setTimeout(() => controller.abort(new Error('Parent abort')), 10);
        return hangUntilAborted(init?.signal);
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    });

    const result = await executeProvider(conn, req, {
      signal: controller.signal,
      timeoutMs: 500,
      executionMode: 'batch',
      cancelRemoteOnAbort: () => cancelRemote,
      resolveCredential: () => 'synthetic-key',
      executeBatch: (c, r, opts) =>
        new ProviderBatchRun(store, { kind: 'run', id: runId }, 5).execute(c, r, opts),
      onWire: (wire, resumeAttemptId) =>
        resumeAttemptId ?? store.attempts.start(chatId, runId, null, wire),
    });

    expect(result.status).toBe('cancelled');
    expect(cancelPosts).toBe(expectedCancels);
  });
});
