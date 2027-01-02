import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  canAcceptPartialRun,
  canAcceptPartialRunAtHead,
  hasSubstantivePartialStoryText,
  isJudgeRefusalRun,
  sanitizePartialStoryText,
} from '../core/partial-run-recovery.js';
import { canContinueTranslation } from '../core/translation-recovery.js';
import type { Chat, ChatDetail, ReaderDetail, Run } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import { runTranslationJob } from '../server/execution/translation-executor.js';
import { queryKeys } from '../web/lib/query-client.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';
import { nativeContent } from './fixtures/native-content.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import {
  bridge as translationBridge,
  bundle as translationBundle,
  hooks as translationHooks,
  selectProvider as selectTranslationProvider,
} from './fixtures/translation-job.js';

const owned: { app?: App; directory?: string; close?: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const item of owned.splice(0).reverse()) {
    await item.close?.();
    await item.app?.close();
    if (item.directory) {
      const target = resolve(item.directory);
      const within = relative(resolve(tmpdir()), target);
      if (
        isAbsolute(within) ||
        within.startsWith('..') ||
        !basename(target).startsWith('uimori-track1-')
      )
        throw new Error('Unsafe cleanup');
      await rm(target, { recursive: true, force: true });
    }
  }
});

async function setupApp(envOverrides: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'uimori-track1-'));
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(envOverrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    instanceId: randomUUID(),
    buildId: 'track1-test',
    testMode: true,
    updateCheck: false,
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  owned.push({
    app,
    directory,
    close: async () => {
      for (const [key, val] of previous) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    },
  });
  return { app, url };
}

async function api<T = any>(
  url: string,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  expected = 200
): Promise<T> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(expected);
  return value as T;
}

async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  return vi.waitFor(
    async () => {
      const value = await read();
      expect(predicate(value)).toBe(true);
      return value;
    },
    { timeout: 5000, interval: 10 }
  );
}

async function configureGeminiMain(url: string, endpoint: string, modelId = 'gemini-2.5-pro') {
  const connection = await api<{ id: string }>(url, '/api/connections', {
    title: 'Gemini Test',
    protocol: 'google-gemini-v1',
    endpoint,
    apiKey: 'synthetic-gemini-key',
    enabled: true,
  });
  const model = await api<{ id: string }>(url, '/api/model-presets', {
    title: 'Gemini Main',
    connectionId: connection.id,
    modelId,
    maxOutputTokens: 2048,
    temperature: null,
  });
  const ws = await api<{
    revision: number;
    routes: Record<string, unknown>;
    translationPolicy: unknown;
  }>(url, '/api/model-workspace');
  await api(
    url,
    '/api/model-workspace',
    {
      expectedRevision: ws.revision,
      routes: { ...ws.routes, main: { id: model.id }, translation: { id: model.id } },
      translationPolicy: ws.translationPolicy,
      mainJudgmentEnabled: false,
    },
    'PUT'
  );
  return { connection, model };
}

function interactionEvents({
  text,
  status = 'completed',
  refusalCode,
  usage,
}: {
  text?: string;
  status?: string;
  refusalCode?: string;
  usage?: { total_input_tokens: number; total_output_tokens: number };
}): unknown[] {
  const events: unknown[] = [];
  if (text !== undefined) {
    events.push(
      { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
      { event_type: 'step.stop', index: 0 }
    );
  }
  if (refusalCode) {
    events.push({
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-refusal',
        status: 'failed',
        errors: [{ code: refusalCode, message: refusalCode }],
        ...(usage ? { usage } : {}),
      },
    });
    return events;
  }
  events.push({
    event_type: 'interaction.completed',
    interaction: {
      id: 'int-done',
      status,
      ...(usage ? { usage } : {}),
    },
  });
  return events;
}

function sendSse(response: import('node:http').ServerResponse, events: unknown[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const event of events) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

test('model test disconnect aborts one live request, releases the model and keeps only usage', async () => {
  let disconnected = false;
  const provider = await loopbackProvider((_request, response) => {
    if (!disconnected) {
      response.once('close', () => {
        disconnected = true;
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.flushHeaders();
      return;
    }
    sendSse(
      response,
      interactionEvents({
        text: 'private test reply',
        usage: { total_input_tokens: 5, total_output_tokens: 3 },
      })
    );
  });
  owned.push({ close: provider.close });
  const { app, url } = await setupApp();
  const { model } = await configureGeminiMain(url, provider.origin + '/v1beta');
  const path = '/api/provider-management/models/' + model.id + '/test';
  const attempts = () =>
    app.store.db
      .prepare(
        "SELECT status,request,response,input_tokens,output_tokens FROM attempts WHERE usage_kind='connection-test' ORDER BY rowid"
      )
      .all();
  await api(url, path, { expectedRevision: 999 }, 'POST', 409);
  expect(attempts()).toEqual([]);
  const controller = new AbortController();
  const pending = fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: controller.signal,
  });
  try {
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1), { timeout: 5000 });
    expect(attempts()).toMatchObject([{ status: 'running' }]);
    expect(await api(url, path, {}, 'POST', 409)).toMatchObject({
      code: 'CONNECTION_TEST_RUNNING',
    });
  } finally {
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  }
  await vi.waitFor(
    () => {
      expect(disconnected).toBe(true);
      expect(attempts()).toMatchObject([{ status: 'cancelled' }]);
    },
    { timeout: 5000 }
  );
  expect(await api(url, path, {})).toMatchObject({
    status: 'completed',
    text: 'private test reply',
    usage: { inputTokens: 5, outputTokens: 3 },
  });
  expect(provider.requests).toHaveLength(2);
  expect(attempts()).toMatchObject([
    { status: 'cancelled' },
    { status: 'completed', input_tokens: 5, output_tokens: 3 },
  ]);
  expect(JSON.stringify(attempts())).not.toMatch(
    /private test reply|Reply with OK|synthetic-gemini-key/
  );
  expect(app.store.db.prepare('SELECT 1 FROM provider_connection_tests').get()).toBeUndefined();
  expect(app.hasRoute({ method: 'GET', url: '/api/provider-management/tests/:id' })).toBe(false);
  expect(queryKeys).not.toHaveProperty('providerTest');
});

describe('sanitizePartialStoryText and canAcceptPartialRun', () => {
  test('strips unclosed story-ui, ruby, comment, CBS, tag, and surrogate tails while preserving prose and fenced examples', () => {
    expect(
      sanitizePartialStoryText(
        '그녀는 창문을 열었다.\n\n<story-ui>\n<Frame title="Status">\n<Text>진행 중'
      )
    ).toBe('그녀는 창문을 열었다.');

    const fenced = '설명:\n```markdown\n<story-ui>\nexample\n```\n마지막 문장<ruby>漢';
    expect(sanitizePartialStoryText(fenced)).toBe(
      '설명:\n```markdown\n<story-ui>\nexample\n```\n마지막 문장'
    );

    expect(sanitizePartialStoryText('본문 앞부분<!-- 닫히지 않은 주석')).toBe('본문 앞부분');
    expect(sanitizePartialStoryText('본문 앞부분 {{img::portrait')).toBe('본문 앞부분');
    expect(sanitizePartialStoryText('본문 앞부분 <span class="x')).toBe('본문 앞부분');
    expect(sanitizePartialStoryText(`정상 글\uD83D`)).toBe('정상 글');
    expect(sanitizePartialStoryText('<story-ui>\n<Frame title="x">')).toBe('');
    expect(sanitizePartialStoryText('이야기 앞부분\n```uimori-ui')).toBe('이야기 앞부분');
    expect(sanitizePartialStoryText('이야기 앞부분\n<uimori-ui>{"surface":1')).toBe(
      '이야기 앞부분'
    );
    expect(hasSubstantivePartialStoryText('미성년자')).toBe(false);
    expect(hasSubstantivePartialStoryText('<story-ui>\n<Frame title="x">')).toBe(false);
    expect(
      hasSubstantivePartialStoryText(
        'Midnight rain drummed against the observatory glass while the harbor bells rang.'
      )
    ).toBe(true);
    expect(isJudgeRefusalRun({ status: 'refused', error: 'MAIN_RESPONSE_REFUSED' })).toBe(true);
    expect(isJudgeRefusalRun({ status: 'refused', error: 'PROHIBITED_CONTENT' })).toBe(false);
    expect(
      canAcceptPartialRunAtHead(
        {
          status: 'refused',
          sourceRevision: null,
          parentRevision: 'src-1',
          partialText: 'Half written prose.',
        },
        { headRevision: 'src-1', headSourceHash: 'h1', hasActiveRun: false }
      )
    ).toBe(true);
    expect(
      canAcceptPartialRunAtHead(
        {
          status: 'refused',
          sourceRevision: null,
          parentRevision: 'src-1',
          partialText: 'Half written prose.',
        },
        { headRevision: 'src-2', headSourceHash: 'h2', hasActiveRun: false }
      )
    ).toBe(false);
  });

  test('canAcceptPartialRun requires refused or partial status with salvageable text', () => {
    expect(
      canAcceptPartialRun({
        status: 'refused',
        sourceRevision: null,
        partialText: '살릴 수 있는 본문',
      })
    ).toBe(true);
    expect(
      canAcceptPartialRun({
        status: 'partial',
        sourceRevision: null,
        partialText: '일부 본문',
      })
    ).toBe(true);
    expect(
      canAcceptPartialRun({
        status: 'cancelled',
        sourceRevision: null,
        error: 'Run cancelled',
        partialText: '취소 전까지 받아온 본문',
      })
    ).toBe(true);
    expect(
      canAcceptPartialRun({
        status: 'cancelled',
        sourceRevision: null,
        error: 'PROVIDER_UNCERTAIN',
        partialText: '불확실 상태 본문',
      })
    ).toBe(false);
    expect(
      canAcceptPartialRun({
        status: 'cancelled',
        sourceRevision: 'src-existing',
        error: 'Run cancelled',
        partialText: '이미 반영된 본문',
      })
    ).toBe(false);
    expect(
      canAcceptPartialRun({
        status: 'cancelled',
        sourceRevision: null,
        error: 'Run cancelled',
        partialText: '삭제된 장면 기준 본문',
        snapshot: { invalidatedBySceneDeletion: true },
      })
    ).toBe(false);
    expect(
      canAcceptPartialRun({
        status: 'cancelled',
        sourceRevision: null,
        error: 'Run cancelled',
        partialText: '<story-ui>\n<Frame title="x">',
      })
    ).toBe(false);
    expect(
      canAcceptPartialRunAtHead(
        {
          status: 'cancelled',
          sourceRevision: null,
          parentRevision: 'src-1',
          error: 'Run cancelled',
          partialText: '취소 전까지 받아온 본문',
        },
        { headRevision: 'src-1', headSourceHash: 'h1', hasActiveRun: false }
      )
    ).toBe(true);
    expect(
      canAcceptPartialRunAtHead(
        {
          status: 'cancelled',
          sourceRevision: null,
          parentRevision: 'src-1',
          error: 'PROVIDER_UNCERTAIN',
          partialText: '불확실 상태 본문',
        },
        { headRevision: 'src-1', headSourceHash: 'h1', hasActiveRun: false }
      )
    ).toBe(false);
    expect(
      canAcceptPartialRun({
        status: 'refused',
        sourceRevision: null,
        partialText: '<story-ui>\n<Frame title="x">',
      })
    ).toBe(false);
    expect(
      canAcceptPartialRun({
        status: 'failed',
        sourceRevision: null,
        partialText: '원본 텍스트',
      })
    ).toBe(false);
  });
});

describe('postprocess empty separation, partial refusal policies, and accept-partial', () => {
  test('separates postprocess-empty output from EMPTY_COMPLETION without auto-retry and preserves raw partial_text', async () => {
    let providerCalls = 0;
    const provider = await loopbackProvider(async (_captured, response) => {
      providerCalls++;
      sendSse(
        response,
        interactionEvents({
          text: 'RAW_STRIPPED_BY_CARD_REGEX',
          usage: { total_input_tokens: 10, total_output_tokens: 6 },
        })
      );
    });
    owned.push({ close: provider.close });
    const { url } = await setupApp({ GEMINI_TRACK1_KEY: 'synthetic-gemini-key' });
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(url, '/api/content', {
      kind: 'bot',
      title: 'Stripping Card',
      description: 'Removes output via editoutput regex',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: 'Stripping Card',
          description: 'Test card',
          extensions: {
            risuai: {
              customScripts: [
                {
                  comment: 'strip everything',
                  in: 'RAW_STRIPPED_BY_CARD_REGEX',
                  out: '',
                  type: 'editoutput',
                  ableFlag: false,
                },
              ],
            },
          },
        },
        { id: 'stripping-card' }
      ),
    });
    const chat = await api<Chat>(url, '/api/chats', { title: 'Postprocess Empty', botId: bot.id });
    const created = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: 'Write something',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });

    const settled = await until(
      () => api<Run>(url, `/api/runs/${created.id}`),
      (run) => run.status === 'failed'
    );
    expect(settled.error).toBe('POSTPROCESS_EMPTY_OUTPUT');
    expect(settled.partialText).toBe('RAW_STRIPPED_BY_CARD_REGEX');

    const detail = await api<ChatDetail>(url, `/api/chats/${chat.id}`);
    expect(detail.runs).toHaveLength(1);
    expect(providerCalls).toBe(1);
  });

  test('supports retry, hold, and accept policies for midstream refusals and keeps 0-char and trivial refusals retrying', async () => {
    let scenario:
      | 'midstream-refusal'
      | 'empty-refusal'
      | 'trivial-refusal'
      | 'unclosed-markup-only'
      | 'midstream-with-a2ui' = 'midstream-refusal';
    let calls = 0;
    const provider = await loopbackProvider(async (_captured, response) => {
      calls++;
      if (scenario === 'empty-refusal') {
        sendSse(
          response,
          interactionEvents({
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 10, total_output_tokens: 0 },
          })
        );
        return;
      }
      if (scenario === 'trivial-refusal') {
        sendSse(
          response,
          interactionEvents({
            text: '미성년자',
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 10, total_output_tokens: 4 },
          })
        );
        return;
      }
      if (scenario === 'unclosed-markup-only') {
        sendSse(
          response,
          interactionEvents({
            text: '<story-ui>\n<Frame title="x">',
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 10, total_output_tokens: 6 },
          })
        );
        return;
      }
      if (scenario === 'midstream-with-a2ui') {
        sendSse(
          response,
          interactionEvents({
            text: '한국어 장면 본문이 여기까지 자연스럽게 이어졌다. 창밖으로 스며드는 밤바람에 커튼이 흔들렸고, 그녀는 책상 위의 낡은 편지를 조심스레 펼쳤다.\n\n<story-ui>\n<Frame title="끊긴 UI">',
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 15, total_output_tokens: 25 },
          })
        );
        return;
      }
      sendSse(
        response,
        interactionEvents({
          text: 'Midnight rain drummed against the observatory glass.',
          refusalCode: 'prohibited_content',
          usage: { total_input_tokens: 12, total_output_tokens: 10 },
        })
      );
    });
    owned.push({ close: provider.close });
    const { url } = await setupApp({ GEMINI_TRACK1_KEY: 'synthetic-gemini-key' });
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(
      url,
      '/api/content',
      fixtureBotInput('Refusal Policy Bot')
    );

    // 1) Default 'retry': retries automatically AND preserves partialText on refused runs
    const retryChat = await api<Chat>(url, '/api/chats', { title: 'Retry Default', botId: bot.id });
    const retryUpdated = await api<Chat>(
      url,
      `/api/chats/${retryChat.id}/settings`,
      {
        ...retryChat.settings,
        autoRefusalRetryEnabled: true,
        autoRefusalMaxRetries: 1,
        partialRefusalPolicy: 'retry',
        expectedSettingsRevision: retryChat.settingsRevision,
      },
      'PATCH'
    );
    await api<Run>(url, `/api/chats/${retryChat.id}/runs`, {
      request: 'Continue',
      expectedRevision: retryUpdated.headRevision,
      expectedSettingsRevision: retryUpdated.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const retryDetail = await until(
      () => api<ChatDetail>(url, `/api/chats/${retryChat.id}`),
      (detail) => detail.runs.length === 2 && detail.runs.every((run) => run.status === 'refused')
    );
    expect(retryDetail.runs[0]!.partialText).toBe(
      'Midnight rain drummed against the observatory glass.'
    );
    expect(retryDetail.runs[1]!.partialText).toBe(
      'Midnight rain drummed against the observatory glass.'
    );

    // 2) Policy 'hold': stops auto-retry, exposes canAcceptPartial, and one-click accept commits source + auto-translation for English
    const holdChat = await api<Chat>(url, '/api/chats', { title: 'Hold Policy', botId: bot.id });
    const holdUpdated = await api<Chat>(
      url,
      `/api/chats/${holdChat.id}/settings`,
      {
        ...holdChat.settings,
        autoTranslate: true,
        autoRefusalRetryEnabled: true,
        autoRefusalMaxRetries: 2,
        partialRefusalPolicy: 'hold',
        expectedSettingsRevision: holdChat.settingsRevision,
      },
      'PATCH'
    );
    calls = 0;
    const holdRun = await api<Run>(url, `/api/chats/${holdChat.id}/runs`, {
      request: 'Continue',
      expectedRevision: holdUpdated.headRevision,
      expectedSettingsRevision: holdUpdated.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const holdSettled = await until(
      () => api<ReaderDetail>(url, `/api/chats/${holdChat.id}/reader`),
      (reader) => reader.runs.some((run) => run.id === holdRun.id && run.status === 'refused')
    );
    expect(calls).toBe(1);
    const readerRun = holdSettled.runs.find((run) => run.id === holdRun.id)!;
    expect(readerRun.canAcceptPartial).toBe(true);
    expect(readerRun.partialText).toBe('Midnight rain drummed against the observatory glass.');

    const accepted = await api<Run>(url, `/api/runs/${holdRun.id}/accept-partial`, {});
    expect(accepted.status).toBe('completed');
    expect(accepted.error).toBeNull();
    expect(accepted.sourceRevision).toBeTruthy();
    const afterAccept = await api<ChatDetail>(url, `/api/chats/${holdChat.id}`);
    expect(afterAccept.chat.headRevision).toBe(accepted.sourceRevision);
    expect(afterAccept.sources[0]!.text).toBe(
      'Midnight rain drummed against the observatory glass.'
    );
    // English source triggers automatic translation job
    expect(afterAccept.jobs.some((job) => job.kind === 'translation')).toBe(true);
    // Repeated accept after completion fails cleanly with 409
    await api(url, `/api/runs/${holdRun.id}/accept-partial`, {}, 'POST', 409);

    // 3) Policy 'accept': cleans unclosed <a2ui> tail, commits immediately, skips translation for Korean text
    scenario = 'midstream-with-a2ui';
    const acceptChat = await api<Chat>(url, '/api/chats', {
      title: 'Accept Policy',
      botId: bot.id,
    });
    const acceptUpdated = await api<Chat>(
      url,
      `/api/chats/${acceptChat.id}/settings`,
      {
        ...acceptChat.settings,
        autoTranslate: true,
        storyUi: true,
        autoRefusalRetryEnabled: true,
        autoRefusalMaxRetries: 2,
        partialRefusalPolicy: 'accept',
        expectedSettingsRevision: acceptChat.settingsRevision,
      },
      'PATCH'
    );
    calls = 0;
    const acceptRun = await api<Run>(url, `/api/chats/${acceptChat.id}/runs`, {
      request: '장면 이어쓰기',
      expectedRevision: acceptUpdated.headRevision,
      expectedSettingsRevision: acceptUpdated.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const acceptDetail = await until(
      () => api<ChatDetail>(url, `/api/chats/${acceptChat.id}`),
      (detail) => detail.runs.some((run) => run.id === acceptRun.id && run.status === 'completed')
    );
    expect(acceptDetail.runs).toHaveLength(1);
    expect(acceptDetail.sources[0]!.text).toBe(
      '한국어 장면 본문이 여기까지 자연스럽게 이어졌다. 창밖으로 스며드는 밤바람에 커튼이 흔들렸고, 그녀는 책상 위의 낡은 편지를 조심스레 펼쳤다.'
    );
    // Korean output skips automatic translation
    expect(acceptDetail.jobs.filter((job) => job.kind === 'translation')).toHaveLength(0);

    // 4) 0-char refusal still follows normal refusal auto-retry even when policy is 'hold' or 'accept'
    scenario = 'empty-refusal';
    const emptyChat = await api<Chat>(url, '/api/chats', { title: 'Empty Refusal', botId: bot.id });
    const emptyUpdated = await api<Chat>(
      url,
      `/api/chats/${emptyChat.id}/settings`,
      {
        ...emptyChat.settings,
        autoRefusalRetryEnabled: true,
        autoRefusalMaxRetries: 1,
        partialRefusalPolicy: 'hold',
        expectedSettingsRevision: emptyChat.settingsRevision,
      },
      'PATCH'
    );
    await api<Run>(url, `/api/chats/${emptyChat.id}/runs`, {
      request: 'Blocked immediately',
      expectedRevision: emptyUpdated.headRevision,
      expectedSettingsRevision: emptyUpdated.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const emptyDetail = await until(
      () => api<ChatDetail>(url, `/api/chats/${emptyChat.id}`),
      (detail) => detail.runs.length === 2 && detail.runs.every((run) => run.status === 'refused')
    );
    expect(emptyDetail.runs[0]!.partialText ?? '').toBe('');

    // 5) Short 4-char classifier cutoff ('미성년자') under 'accept' must NOT commit a scene and keeps auto-retrying while preserving partialText
    scenario = 'trivial-refusal';
    const trivialChat = await api<Chat>(url, '/api/chats', {
      title: 'Trivial Refusal',
      botId: bot.id,
    });
    const trivialUpdated = await api<Chat>(
      url,
      `/api/chats/${trivialChat.id}/settings`,
      {
        ...trivialChat.settings,
        autoRefusalRetryEnabled: true,
        autoRefusalMaxRetries: 1,
        partialRefusalPolicy: 'accept',
        expectedSettingsRevision: trivialChat.settingsRevision,
      },
      'PATCH'
    );
    await api<Run>(url, `/api/chats/${trivialChat.id}/runs`, {
      request: 'Blocked after 4 chars',
      expectedRevision: trivialUpdated.headRevision,
      expectedSettingsRevision: trivialUpdated.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const trivialDetail = await until(
      () => api<ChatDetail>(url, `/api/chats/${trivialChat.id}`),
      (detail) => detail.runs.length === 2 && detail.runs.every((run) => run.status === 'refused')
    );
    expect(trivialDetail.sources).toHaveLength(0);
    expect(trivialDetail.runs[0]!.partialText).toBe('미성년자');

    // 6) Unclosed-markup-only refusal under 'hold' must NOT halt auto-retry with 0 salvageable text
    scenario = 'unclosed-markup-only';
    const markupChat = await api<Chat>(url, '/api/chats', {
      title: 'Markup Only Refusal',
      botId: bot.id,
    });
    const markupUpdated = await api<Chat>(
      url,
      `/api/chats/${markupChat.id}/settings`,
      {
        ...markupChat.settings,
        autoRefusalRetryEnabled: true,
        autoRefusalMaxRetries: 1,
        partialRefusalPolicy: 'hold',
        expectedSettingsRevision: markupChat.settingsRevision,
      },
      'PATCH'
    );
    await api<Run>(url, `/api/chats/${markupChat.id}/runs`, {
      request: 'Blocked inside a2ui',
      expectedRevision: markupUpdated.headRevision,
      expectedSettingsRevision: markupUpdated.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const markupDetail = await until(
      () => api<ChatDetail>(url, `/api/chats/${markupChat.id}`),
      (detail) => detail.runs.length === 2 && detail.runs.every((run) => run.status === 'refused')
    );
    expect(markupDetail.sources).toHaveLength(0);
  });

  test('accepts MAX_TOKENS partial run and rejects accept-partial after head advances', async () => {
    let mode: 'max-tokens' | 'complete' = 'max-tokens';
    const provider = await loopbackProvider(async (_captured, response) => {
      if (mode === 'max-tokens') {
        sendSse(
          response,
          interactionEvents({
            text: '긴 한국어 본문이 출력 한도에 걸려 중간에 멈췄지만, 이야기 앞부분은 이미 충분히 완성되어 있어 독자가 그대로 이어 읽을 수 있다.<ruby>미완성',
            status: 'incomplete',
            usage: { total_input_tokens: 20, total_output_tokens: 40 },
          })
        );
        return;
      }
      sendSse(
        response,
        interactionEvents({
          text: '새로 완료된 장면 본문입니다.',
          usage: { total_input_tokens: 10, total_output_tokens: 8 },
        })
      );
    });
    owned.push({ close: provider.close });
    const { url } = await setupApp();
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(url, '/api/content', fixtureBotInput('Partial Bot'));
    const chat1 = await api<Chat>(url, '/api/chats', { title: 'Partial Accept', botId: bot.id });
    const partialRun = await api<Run>(url, `/api/chats/${chat1.id}/runs`, {
      request: '길게 써줘',
      expectedRevision: chat1.headRevision,
      expectedSettingsRevision: chat1.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const reader1 = await until(
      () => api<ReaderDetail>(url, `/api/chats/${chat1.id}/reader`),
      (detail) => detail.runs.some((run) => run.id === partialRun.id && run.status === 'partial')
    );
    expect(reader1.runs.find((run) => run.id === partialRun.id)?.canAcceptPartial).toBe(true);
    const accepted = await api<Run>(url, `/api/runs/${partialRun.id}/accept-partial`, {});
    expect(accepted.status).toBe('completed');
    const chat1Detail = await api<ChatDetail>(url, `/api/chats/${chat1.id}`);
    expect(chat1Detail.sources[0]!.text).toBe(
      '긴 한국어 본문이 출력 한도에 걸려 중간에 멈췄지만, 이야기 앞부분은 이미 충분히 완성되어 있어 독자가 그대로 이어 읽을 수 있다.'
    );

    // Reject accept-partial once another run advances head
    const chat2 = await api<Chat>(url, '/api/chats', { title: 'Stale Partial', botId: bot.id });
    const stalePartial = await api<Run>(url, `/api/chats/${chat2.id}/runs`, {
      request: '첫 시도',
      expectedRevision: chat2.headRevision,
      expectedSettingsRevision: chat2.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${stalePartial.id}`),
      (run) => run.status === 'partial'
    );
    mode = 'complete';
    const nextRun = await api<Run>(url, `/api/chats/${chat2.id}/runs`, {
      request: '새 시도',
      expectedRevision: chat2.headRevision,
      expectedSettingsRevision: chat2.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${nextRun.id}`),
      (run) => run.status === 'completed'
    );
    await api(url, `/api/runs/${stalePartial.id}/accept-partial`, {}, 'POST', 409);
  });

  test('accepts refused run on Turn 2+ with native Risu preset and Lua bot when chat variables already advanced', async () => {
    let mode: 'complete' | 'refuse-preset' | 'refuse-lua' = 'complete';
    const provider = await loopbackProvider(async (_captured, response) => {
      if (mode === 'refuse-preset') {
        sendSse(
          response,
          interactionEvents({
            text: '<thought>내부 메모</thought>두 번째 장면의 실제 본문이 충분히 이어졌습니다. 창밖으로 빗방울이 흘러내렸다.',
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 18, total_output_tokens: 24 },
          })
        );
        return;
      }
      if (mode === 'refuse-lua') {
        sendSse(
          response,
          interactionEvents({
            text: '두 번째 턴에서 루아 봇이 만들어낸 장면 본문입니다. 안개 낀 부두 위로 종소리가 퍼졌다.',
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 18, total_output_tokens: 24 },
          })
        );
        return;
      }
      sendSse(
        response,
        interactionEvents({
          text: '첫 번째 턴의 정상 완료된 장면 본문입니다.',
          usage: { total_input_tokens: 12, total_output_tokens: 14 },
        })
      );
    });
    owned.push({ close: provider.close });
    const { url } = await setupApp();
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    // 1) Plain bot + nativeRisuPreset (like Phēmē): Turn 1 advances chat_variable_states.revision > 0;
    //    Turn 2 refusal accept-partial must not hit 409 REVISION_CONFLICT, must preserve live variables, and must run editoutput regex.
    const presetProgram = nativePrompt('Write the next scene.', {
      templateDefaultVariables: 'scene_counter=0',
      regex: [
        {
          comment: 'strip thought',
          in: '<thought>[\\s\\S]*?</thought>\\s*',
          out: '',
          type: 'editoutput',
          ableFlag: false,
        },
      ],
    });
    const preset = await api<{ id: string }>(url, '/api/prompt-presets', {
      title: 'Native Risu Preset',
      role: 'main',
      program: presetProgram,
      values: {},
    });
    const promptWs = await api<{ revision: number }>(url, '/api/prompt-workspace');
    await api(url, '/api/prompt-workspace/apply', {
      expectedRevision: promptWs.revision,
      role: 'main',
      presetId: preset.id,
    });

    const plainBot = await api<{ id: string }>(url, '/api/content', fixtureBotInput('Plain Bot'));
    const presetChat = await api<Chat>(url, '/api/chats', {
      title: 'Native Preset Turn 2 Accept',
      botId: plainBot.id,
    });
    const presetChatReady = await api<Chat>(
      url,
      `/api/chats/${presetChat.id}/settings`,
      {
        ...presetChat.settings,
        autoRefusalRetryEnabled: false,
        partialRefusalPolicy: 'hold',
        expectedSettingsRevision: presetChat.settingsRevision,
      },
      'PATCH'
    );
    const turn1 = await api<Run>(url, `/api/chats/${presetChat.id}/runs`, {
      request: '첫 번째 장면',
      expectedRevision: presetChatReady.headRevision,
      expectedSettingsRevision: presetChatReady.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${turn1.id}`),
      (run) => run.status === 'completed'
    );
    const varsAfterTurn1 = await api<{
      revision: number;
      sourceHash: string | null;
      values: Record<string, string>;
    }>(url, `/api/chats/${presetChat.id}/variables`);
    expect(varsAfterTurn1.revision).toBeGreaterThanOrEqual(1);

    await api(
      url,
      `/api/chats/${presetChat.id}/variables`,
      {
        expectedRevision: varsAfterTurn1.revision,
        expectedSourceHash: varsAfterTurn1.sourceHash,
        idempotencyKey: randomUUID(),
        values: { scene_counter: '5', mood: 'tense' },
      },
      'PUT'
    );
    const presetHead = (await api<ChatDetail>(url, `/api/chats/${presetChat.id}`)).chat
      .headRevision;

    mode = 'refuse-preset';
    const turn2 = await api<Run>(url, `/api/chats/${presetChat.id}/runs`, {
      request: '두 번째 장면',
      expectedRevision: presetHead,
      expectedSettingsRevision: presetChatReady.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${turn2.id}`),
      (run) => run.status === 'refused'
    );

    const acceptedTurn2 = await api<Run>(url, `/api/runs/${turn2.id}/accept-partial`, {});
    expect(acceptedTurn2.status).toBe('completed');
    expect(acceptedTurn2.sourceRevision).toBeTruthy();

    const presetDetailAfter = await api<ChatDetail>(url, `/api/chats/${presetChat.id}`);
    expect(presetDetailAfter.chat.headRevision).toBe(acceptedTurn2.sourceRevision);
    const acceptedSource = presetDetailAfter.sources.find(
      (source) => source.id === acceptedTurn2.sourceRevision
    );
    expect(acceptedSource?.text).toBe(
      '두 번째 장면의 실제 본문이 충분히 이어졌습니다. 창밖으로 빗방울이 흘러내렸다.'
    );
    const varsAfterAccept = await api<{
      revision: number;
      values: Record<string, string>;
    }>(url, `/api/chats/${presetChat.id}/variables`);
    expect(varsAfterAccept.revision).toBe(varsAfterTurn1.revision + 2);
    expect(varsAfterAccept.values).toMatchObject({ scene_counter: '5', mood: 'tense' });

    // 2) Native Risu bot with authored opening + Lua onOutput trigger:
    //    must read live chat variables and full logicalHistory (no missing user turns or duplicated opening).
    const luaCode = `function onOutput(id)
      local turn = tonumber(getChatVar(id, 'turn')) or 0
      setChatVar(id, 'turn', tostring(turn + 1))
      setChatVar(id, 'msgCount', tostring(getChatLength(id)))
    end`;
    const nativeBot = await api<{ id: string }>(url, '/api/content', {
      kind: 'bot',
      title: 'Lua Counter Bot',
      description: 'Tracks turn and chat length in onOutput',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: 'Lua Counter Bot',
          description: 'Lua bot',
          first_mes: '첫 오프닝 인사입니다.',
          extensions: {
            risuai: {
              triggerscript: [
                {
                  comment: 'lua-counter',
                  type: 'start',
                  conditions: [],
                  effect: [{ type: 'triggerlua', code: luaCode }],
                },
              ],
            },
          },
        },
        { id: 'lua-counter-bot' }
      ),
    });
    const luaChat = await api<Chat>(url, '/api/chats', {
      title: 'Native Lua Turn 2 Accept',
      botId: nativeBot.id,
    });
    const luaChatReady = await api<Chat>(
      url,
      `/api/chats/${luaChat.id}/settings`,
      {
        ...luaChat.settings,
        autoRefusalRetryEnabled: false,
        partialRefusalPolicy: 'hold',
        expectedSettingsRevision: luaChat.settingsRevision,
      },
      'PATCH'
    );
    mode = 'complete';
    const luaTurn1 = await api<Run>(url, `/api/chats/${luaChat.id}/runs`, {
      request: '루아 첫 요청',
      expectedRevision: luaChatReady.headRevision,
      expectedSettingsRevision: luaChatReady.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${luaTurn1.id}`),
      (run) => run.status === 'completed'
    );
    const luaVars1 = await api<{ revision: number; values: Record<string, string> }>(
      url,
      `/api/chats/${luaChat.id}/variables`
    );
    expect(luaVars1.values).toMatchObject({ turn: '1', msgCount: '2' });

    const luaHead1 = (await api<ChatDetail>(url, `/api/chats/${luaChat.id}`)).chat.headRevision;
    mode = 'refuse-lua';
    const luaTurn2 = await api<Run>(url, `/api/chats/${luaChat.id}/runs`, {
      request: '루아 두 번째 요청',
      expectedRevision: luaHead1,
      expectedSettingsRevision: luaChatReady.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${luaTurn2.id}`),
      (run) => run.status === 'refused'
    );

    const luaAccepted = await api<Run>(url, `/api/runs/${luaTurn2.id}/accept-partial`, {});
    expect(luaAccepted.status).toBe('completed');
    expect(luaAccepted.snapshot.messageChanges).toBeUndefined();
    const luaVars2 = await api<{ revision: number; values: Record<string, string> }>(
      url,
      `/api/chats/${luaChat.id}/variables`
    );
    expect(luaVars2.revision).toBe(luaVars1.revision + 1);
    expect(luaVars2.values).toMatchObject({ turn: '2', msgCount: '4' });
  });

  test('accepts refused replacement run when chat variables exist and rolls back variables to parent checkpoint', async () => {
    let mode: 'complete-1' | 'complete-2' | 'refuse' = 'complete-1';
    const provider = await loopbackProvider(async (_captured, response) => {
      if (mode === 'refuse') {
        sendSse(
          response,
          interactionEvents({
            text: '교체 재시도에서 생성된 충분히 긴 장면 본문입니다. 새로운 전개가 펼쳐졌다.',
            refusalCode: 'prohibited_content',
            usage: { total_input_tokens: 15, total_output_tokens: 20 },
          })
        );
        return;
      }
      sendSse(
        response,
        interactionEvents({
          text: mode === 'complete-1' ? '첫 번째 장면 원문입니다.' : '두 번째 장면 원문입니다.',
          usage: { total_input_tokens: 10, total_output_tokens: 12 },
        })
      );
    });
    owned.push({ close: provider.close });
    const { url } = await setupApp();
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(url, '/api/content', fixtureBotInput('Replace Bot'));
    const chat = await api<Chat>(url, '/api/chats', {
      title: 'Replacement Accept Variables',
      botId: bot.id,
    });
    const chatReady = await api<Chat>(
      url,
      `/api/chats/${chat.id}/settings`,
      {
        ...chat.settings,
        autoRefusalRetryEnabled: false,
        partialRefusalPolicy: 'hold',
        expectedSettingsRevision: chat.settingsRevision,
      },
      'PATCH'
    );

    await api(
      url,
      `/api/chats/${chat.id}/variables`,
      {
        expectedRevision: 0,
        expectedSourceHash: null,
        idempotencyKey: randomUUID(),
        values: { hp: '100' },
      },
      'PUT'
    );
    const run1 = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: '장면 1',
      expectedRevision: chatReady.headRevision,
      expectedSettingsRevision: chatReady.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const completed1 = await until(
      () => api<Run>(url, `/api/runs/${run1.id}`),
      (run) => run.status === 'completed'
    );
    const detail1 = await api<ChatDetail>(url, `/api/chats/${chat.id}`);
    const source1 = detail1.sources.find((s) => s.id === completed1.sourceRevision)!;

    mode = 'complete-2';
    const run2 = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: '장면 2',
      expectedRevision: source1.id,
      expectedSettingsRevision: chatReady.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const completed2 = await until(
      () => api<Run>(url, `/api/runs/${run2.id}`),
      (run) => run.status === 'completed'
    );
    const detail2 = await api<ChatDetail>(url, `/api/chats/${chat.id}`);
    const source2 = detail2.sources.find((s) => s.id === completed2.sourceRevision)!;
    const varsBefore2Edit = await api<{ revision: number; values: Record<string, string> }>(
      url,
      `/api/chats/${chat.id}/variables`
    );
    await api(
      url,
      `/api/chats/${chat.id}/variables`,
      {
        expectedRevision: varsBefore2Edit.revision,
        expectedSourceHash: source2.hash,
        idempotencyKey: randomUUID(),
        values: { hp: '80' },
      },
      'PUT'
    );
    const varsAfter2 = await api<{ revision: number; values: Record<string, string> }>(
      url,
      `/api/chats/${chat.id}/variables`
    );
    expect(varsAfter2.values).toMatchObject({ hp: '80' });

    mode = 'refuse';
    const retryReplace = await api<Run>(url, `/api/runs/${completed2.id}/retry`, {
      idempotencyKey: randomUUID(),
      mode: 'replace',
    });
    await until(
      () => api<Run>(url, `/api/runs/${retryReplace.id}`),
      (run) => run.status === 'refused'
    );

    const accepted = await api<Run>(url, `/api/runs/${retryReplace.id}/accept-partial`, {});
    expect(accepted.status).toBe('completed');
    expect(accepted.sourceRevision).toBeTruthy();

    const detailAfter = await api<ChatDetail>(url, `/api/chats/${chat.id}`);
    expect(detailAfter.chat.headRevision).toBe(accepted.sourceRevision);
    const replacedSource = detailAfter.sources.find((s) => s.id === accepted.sourceRevision)!;
    expect(replacedSource.parentRevision).toBe(source1.id);
    expect(replacedSource.text).toBe(
      '교체 재시도에서 생성된 충분히 긴 장면 본문입니다. 새로운 전개가 펼쳐졌다.'
    );
    const varsAfter = await api<{ revision: number; values: Record<string, string> }>(
      url,
      `/api/chats/${chat.id}/variables`
    );
    expect(varsAfter.revision).toBe(varsAfter2.revision + 1);
    expect(varsAfter.values).toMatchObject({ hp: '100' });

    // Editing the replaced target head after refusal still triggers 409 REVISION_CONFLICT
    const retryConflict = await api<Run>(url, `/api/runs/${accepted.id}/retry`, {
      idempotencyKey: randomUUID(),
      mode: 'replace',
    });
    await until(
      () => api<Run>(url, `/api/runs/${retryConflict.id}`),
      (run) => run.status === 'refused'
    );
    await api(
      url,
      `/api/sources/${replacedSource.id}/text`,
      { expectedRevision: 0, text: '사용자가 수정한 본문입니다.' },
      'PUT'
    );
    const conflict = await api<{ code?: string }>(
      url,
      `/api/runs/${retryConflict.id}/accept-partial`,
      {},
      'POST',
      409
    );
    expect(conflict.code).toBe('REVISION_CONFLICT');
  });
});

describe('translation midstream refusal preservation', () => {
  test('preserves substantive partial translation on provider refusal while ignoring trivial 4-char classifier cutoffs', async () => {
    let mode: 'substantive' | 'trivial' = 'substantive';
    const substantiveText =
      '미라는 짙은 안개가 밀려오는 부두 옆에서 숨을 고르며 조용히 기다렸다. 멀리서 등대 불빛이 천천히 수면을 스쳤다.';
    const provider = await loopbackProvider(async (_captured, response) => {
      sendSse(
        response,
        interactionEvents({
          text: mode === 'substantive' ? substantiveText : '미성년자',
          refusalCode: 'prohibited_content',
          usage: { total_input_tokens: 14, total_output_tokens: 9 },
        })
      );
    });
    owned.push({ close: provider.close });
    const seed = translationBundle('Mira waited quietly beside the pier while the fog rose.');
    selectTranslationProvider(seed, provider.origin);
    seed.snapshot.profile!.models.translation!.connection.protocol = 'google-gemini-v1';
    seed.snapshot.profile!.models.translation!.connection.credentialRef = 'GEMINI_TR_KEY';
    seed.snapshot.profile!.models.translation!.modelId = 'gemini-2.5-pro';
    seed.translationPolicy = {
      maxCalls: 4,
      maxRetries: 0,
      retryProviderRefusal: false,
      judgment: { enabled: false, threshold: 0.7 },
    };
    const { store, outputs } = translationBridge(seed);
    const { options } = translationHooks(provider.origin);
    options.resolveCredential = () => 'synthetic-gemini-tr-key';

    const outcome = await runTranslationJob(store, seed.job.id, 'owner-1', options);
    expect(outcome).not.toBeNull();
    expect(outcome!.status).toBe('failed');
    expect(outcome!.error).toBe('AUXILIARY_PROVIDER_REFUSED');
    expect(outcome!.result).toMatchObject({
      mock: false,
      partial: true,
      partialText: substantiveText,
    });
    expect(outputs).toHaveLength(1);
    expect(
      canContinueTranslation({
        id: seed.job.id,
        chatId: seed.source.chatId,
        sourceRevision: seed.source.id,
        sourceHash: seed.source.hash,
        kind: 'translation',
        status: 'failed',
        attempt: 1,
        error: outcome!.error,
        result: outcome!.result,
      })
    ).toBe(true);

    // Trivial 4-char refusal prefix must NOT create a bogus continuable partial translation
    mode = 'trivial';
    const trivialSeed = translationBundle(
      'Mira waited quietly beside the pier while the fog rose.'
    );
    selectTranslationProvider(trivialSeed, provider.origin);
    trivialSeed.snapshot.profile!.models.translation!.connection.protocol = 'google-gemini-v1';
    trivialSeed.snapshot.profile!.models.translation!.connection.credentialRef = 'GEMINI_TR_KEY';
    trivialSeed.snapshot.profile!.models.translation!.modelId = 'gemini-2.5-pro';
    trivialSeed.translationPolicy = {
      maxCalls: 4,
      maxRetries: 0,
      retryProviderRefusal: false,
      judgment: { enabled: false, threshold: 0.7 },
    };
    const trivialBridge = translationBridge(trivialSeed);
    const trivialOutcome = await runTranslationJob(
      trivialBridge.store,
      trivialSeed.job.id,
      'owner-1',
      options
    );
    expect(trivialOutcome!.status).toBe('failed');
    expect(trivialOutcome!.error).toBe('AUXILIARY_PROVIDER_REFUSED');
    expect(trivialOutcome!.result).toBeNull();
  });
});

describe('user cancellation preserves trailing buffered stream chunks', () => {
  test('POST /api/runs/:runId/cancel flushes short buffered tail chunks before marking cancelled', async () => {
    let streamSent!: () => void;
    const sentPromise = new Promise<void>((resolve) => {
      streamSent = resolve;
    });
    let releaseProvider!: () => void;
    const holdProvider = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const provider = await loopbackProvider(async (_captured, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(
        `data: ${JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'model_output' } })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          event_type: 'step.delta',
          index: 0,
          delta: { type: 'text', text: '짧은 꼬리 청크' },
        })}\n\n`
      );
      streamSent();
      await holdProvider;
      response.end();
    });
    owned.push({
      close: async () => {
        releaseProvider();
        await provider.close();
      },
    });
    const { url } = await setupApp({ GEMINI_TRACK1_KEY: 'synthetic-gemini-key' });
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(url, '/api/content', fixtureBotInput('Cancel Tail Bot'));
    const chat = await api<Chat>(url, '/api/chats', { title: 'Cancel Tail', botId: bot.id });
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: 'Stream then cancel',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });

    await sentPromise;
    // Wait until the live stream reflects the chunk in memory (below PERSIST_CHARS threshold)
    await until(
      () =>
        api<{ chunks: { text: string }[] }>(url, `/api/response-streams/main/${run.id}?after=0`),
      (stream) =>
        stream.chunks
          .map((c) => c.text)
          .join('')
          .includes('짧은 꼬리 청크')
    );

    const cancelled = await api<Run>(url, `/api/runs/${run.id}/cancel`, {});
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.partialText).toBe('짧은 꼬리 청크');
    releaseProvider();

    // After cancellation completes, durable response stream chunks must retain the short buffered tail
    const persisted = await api<{ status: string; chunks: { text: string }[] }>(
      url,
      `/api/response-streams/main/${run.id}?after=0`
    );
    expect(persisted.status).toBe('cancelled');
    expect(persisted.chunks.map((c) => c.text).join('')).toBe('짧은 꼬리 청크');
  });

  test('cancelling an active streaming run persists partialText, exposes canAcceptPartial on ReaderRun, salvages sanitized prose, and rejects stale head with REVISION_CONFLICT', async () => {
    let mode: 'stream-cancel' | 'complete' = 'stream-cancel';
    let streamSent!: () => void;
    let sentPromise = new Promise<void>((resolve) => {
      streamSent = resolve;
    });
    let releaseProvider!: () => void;
    let holdProvider = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const resetLatches = () => {
      sentPromise = new Promise<void>((resolve) => {
        streamSent = resolve;
      });
      holdProvider = new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
    };
    const streamedProse =
      '창밖으로 빗소리가 잦아들자 그녀는 낡은 등불을 내려놓았다.\n\n<story-ui>\n<Frame title="끊긴 UI">';
    const provider = await loopbackProvider(async (_captured, response) => {
      if (mode === 'complete') {
        sendSse(
          response,
          interactionEvents({
            text: '헤드를 앞서 나간 새 장면입니다.',
            usage: { total_input_tokens: 10, total_output_tokens: 8 },
          })
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(
        `data: ${JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'model_output' } })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          event_type: 'step.delta',
          index: 0,
          delta: { type: 'text', text: streamedProse },
        })}\n\n`
      );
      streamSent();
      await holdProvider;
      response.end();
    });
    owned.push({
      close: async () => {
        releaseProvider();
        await provider.close();
      },
    });
    const { url } = await setupApp({ GEMINI_TRACK1_KEY: 'synthetic-gemini-key' });
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(
      url,
      '/api/content',
      fixtureBotInput('Cancel Salvage Bot')
    );
    const chat = await api<Chat>(url, '/api/chats', { title: 'Cancel Salvage', botId: bot.id });
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: '장면을 이어 써줘',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });

    await sentPromise;
    await until(
      () =>
        api<{ chunks: { text: string }[] }>(url, `/api/response-streams/main/${run.id}?after=0`),
      (stream) =>
        stream.chunks
          .map((c) => c.text)
          .join('')
          .includes('낡은 등불을 내려놓았다.')
    );

    const cancelled = await api<Run>(url, `/api/runs/${run.id}/cancel`, {});
    releaseProvider();
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.partialText).toBe(streamedProse);

    const readerBefore = await api<ReaderDetail>(url, `/api/chats/${chat.id}/reader`);
    const readerRun = readerBefore.runs.find((item) => item.id === run.id);
    expect(readerRun?.canAcceptPartial).toBe(true);
    expect(readerRun?.partialText).toBe(streamedProse);

    const accepted = await api<Run>(url, `/api/runs/${run.id}/accept-partial`, {});
    expect(accepted.status).toBe('completed');
    expect(accepted.sourceRevision).toBeTruthy();

    const detailAfter = await api<ChatDetail>(url, `/api/chats/${chat.id}`);
    expect(detailAfter.chat.headRevision).toBe(accepted.sourceRevision);
    expect(detailAfter.sources.find((s) => s.id === accepted.sourceRevision)?.text).toBe(
      '창밖으로 빗소리가 잦아들자 그녀는 낡은 등불을 내려놓았다.'
    );

    // Stale-head rejection: cancel a second streaming run, advance head with a completed run, then reject accept-partial with REVISION_CONFLICT
    resetLatches();
    const staleRun = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: '두 번째 시도',
      expectedRevision: detailAfter.chat.headRevision,
      expectedSettingsRevision: detailAfter.chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await sentPromise;
    await until(
      () =>
        api<{ chunks: { text: string }[] }>(
          url,
          `/api/response-streams/main/${staleRun.id}?after=0`
        ),
      (stream) =>
        stream.chunks
          .map((c) => c.text)
          .join('')
          .includes('낡은 등불을 내려놓았다.')
    );
    const staleCancelled = await api<Run>(url, `/api/runs/${staleRun.id}/cancel`, {});
    releaseProvider();
    expect(staleCancelled.partialText).toBe(streamedProse);

    mode = 'complete';
    const nextRun = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: '새 장면으로 진행',
      expectedRevision: detailAfter.chat.headRevision,
      expectedSettingsRevision: detailAfter.chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    await until(
      () => api<Run>(url, `/api/runs/${nextRun.id}`),
      (item) => item.status === 'completed'
    );

    const conflict = await api<{ code?: string }>(
      url,
      `/api/runs/${staleRun.id}/accept-partial`,
      {},
      'POST',
      409
    );
    expect(conflict.code).toBe('REVISION_CONFLICT');
  });

  test('cancelling a run before any prose streams leaves partialText empty and disables partial salvage', async () => {
    let connected!: () => void;
    const connectedPromise = new Promise<void>((resolve) => {
      connected = resolve;
    });
    let releaseProvider!: () => void;
    const holdProvider = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const provider = await loopbackProvider(async (_captured, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(
        `data: ${JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'model_output' } })}\n\n`
      );
      connected();
      await holdProvider;
      response.end();
    });
    owned.push({
      close: async () => {
        releaseProvider();
        await provider.close();
      },
    });
    const { url } = await setupApp({ GEMINI_TRACK1_KEY: 'synthetic-gemini-key' });
    await configureGeminiMain(url, `${provider.origin}/v1beta`);

    const bot = await api<{ id: string }>(url, '/api/content', fixtureBotInput('Empty Cancel Bot'));
    const chat = await api<Chat>(url, '/api/chats', { title: 'Empty Cancel', botId: bot.id });
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, {
      request: '바로 취소할 요청',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });

    await connectedPromise;
    const cancelled = await api<Run>(url, `/api/runs/${run.id}/cancel`, {});
    releaseProvider();
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.partialText ?? '').toBe('');

    const reader = await api<ReaderDetail>(url, `/api/chats/${chat.id}/reader`);
    const readerRun = reader.runs.find((item) => item.id === run.id);
    expect(readerRun?.canAcceptPartial).toBe(false);

    const unavailable = await api<{ code?: string }>(
      url,
      `/api/runs/${run.id}/accept-partial`,
      {},
      'POST',
      409
    );
    expect(unavailable.code).toBe('RUN_ACCEPT_PARTIAL_UNAVAILABLE');
  });
});
