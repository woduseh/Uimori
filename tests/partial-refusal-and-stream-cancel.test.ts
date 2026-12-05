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
import { runAuxiliaryJob } from '../server/library/product-auxiliary.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';
import { nativeContent } from './fixtures/native-content.js';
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

function sendSse(response: import('node:http').ServerResponse, events: unknown[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const event of events) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

describe('sanitizePartialStoryText and canAcceptPartialRun', () => {
  test('strips unclosed a2ui, ruby, comment, CBS, tag, and surrogate tails while preserving prose and fenced examples', () => {
    expect(
      sanitizePartialStoryText(
        '그녀는 창문을 열었다.\n\n<a2ui>\nroot = Frame(col, "Status")\ncol = Column(['
      )
    ).toBe('그녀는 창문을 열었다.');

    const fenced = '설명:\n```markdown\n<a2ui>\nexample\n```\n마지막 문장<ruby>漢';
    expect(sanitizePartialStoryText(fenced)).toBe(
      '설명:\n```markdown\n<a2ui>\nexample\n```\n마지막 문장'
    );

    expect(sanitizePartialStoryText('본문 앞부분<!-- 닫히지 않은 주석')).toBe('본문 앞부분');
    expect(sanitizePartialStoryText('본문 앞부분 {{img::portrait')).toBe('본문 앞부분');
    expect(sanitizePartialStoryText('본문 앞부분 <span class="x')).toBe('본문 앞부분');
    expect(sanitizePartialStoryText(`정상 글\uD83D`)).toBe('정상 글');
    expect(sanitizePartialStoryText('<a2ui>\nroot = Frame(')).toBe('');
    expect(sanitizePartialStoryText('이야기 앞부분\n```uimori-ui')).toBe('이야기 앞부분');
    expect(sanitizePartialStoryText('이야기 앞부분\n<uimori-ui>{"surface":1')).toBe(
      '이야기 앞부분'
    );
    expect(hasSubstantivePartialStoryText('미성년자')).toBe(false);
    expect(hasSubstantivePartialStoryText('<a2ui>\nroot = Frame(')).toBe(false);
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
        status: 'refused',
        sourceRevision: null,
        partialText: '<a2ui>\nroot = Frame(',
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
      sendSse(response, [
        {
          candidates: [
            {
              index: 0,
              content: { role: 'model', parts: [{ text: 'RAW_STRIPPED_BY_CARD_REGEX' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6 },
        },
      ]);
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
        sendSse(response, [
          {
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            candidates: [],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 },
          },
        ]);
        return;
      }
      if (scenario === 'trivial-refusal') {
        sendSse(response, [
          {
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: '미성년자' }] },
              },
            ],
          },
          {
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            candidates: [],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
          },
        ]);
        return;
      }
      if (scenario === 'unclosed-markup-only') {
        sendSse(response, [
          {
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: '<a2ui>\nroot = Frame(' }] },
              },
            ],
          },
          {
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            candidates: [],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6 },
          },
        ]);
        return;
      }
      if (scenario === 'midstream-with-a2ui') {
        sendSse(response, [
          {
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: '한국어 장면 본문이 여기까지 자연스럽게 이어졌다. 창밖으로 스며드는 밤바람에 커튼이 흔들렸고, 그녀는 책상 위의 낡은 편지를 조심스레 펼쳤다.\n\n<a2ui>\nroot = Frame(col, "끊긴 UI"',
                    },
                  ],
                },
              },
            ],
          },
          {
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            candidates: [],
            usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 25 },
          },
        ]);
        return;
      }
      sendSse(response, [
        {
          candidates: [
            {
              index: 0,
              content: {
                role: 'model',
                parts: [{ text: 'Midnight rain drummed against the observatory glass.' }],
              },
            },
          ],
        },
        {
          promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
          candidates: [],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 10 },
        },
      ]);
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
        sendSse(response, [
          {
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: '긴 한국어 본문이 출력 한도에 걸려 중간에 멈췄지만, 이야기 앞부분은 이미 충분히 완성되어 있어 독자가 그대로 이어 읽을 수 있다.<ruby>미완성',
                    },
                  ],
                },
                finishReason: 'MAX_TOKENS',
              },
            ],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 40 },
          },
        ]);
        return;
      }
      sendSse(response, [
        {
          candidates: [
            {
              index: 0,
              content: { role: 'model', parts: [{ text: '새로 완료된 장면 본문입니다.' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8 },
        },
      ]);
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
});

describe('translation midstream refusal preservation', () => {
  test('preserves substantive partial translation on provider refusal while ignoring trivial 4-char classifier cutoffs', async () => {
    let mode: 'substantive' | 'trivial' = 'substantive';
    const substantiveText =
      '미라는 짙은 안개가 밀려오는 부두 옆에서 숨을 고르며 조용히 기다렸다. 멀리서 등대 불빛이 천천히 수면을 스쳤다.';
    const provider = await loopbackProvider(async (_captured, response) => {
      sendSse(response, [
        {
          candidates: [
            {
              index: 0,
              content: {
                role: 'model',
                parts: [{ text: mode === 'substantive' ? substantiveText : '미성년자' }],
              },
            },
          ],
        },
        {
          promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
          candidates: [],
          usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 9 },
        },
      ]);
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

    const outcome = await runAuxiliaryJob(store, seed.job.id, 'owner-1', options);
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
    const trivialOutcome = await runAuxiliaryJob(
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
        `data: ${JSON.stringify({
          candidates: [
            {
              index: 0,
              content: { role: 'model', parts: [{ text: '짧은 꼬리 청크' }] },
            },
          ],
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
    releaseProvider();

    // After cancellation completes, durable response stream chunks must retain the short buffered tail
    const persisted = await api<{ status: string; chunks: { text: string }[] }>(
      url,
      `/api/response-streams/main/${run.id}?after=0`
    );
    expect(persisted.status).toBe('cancelled');
    expect(persisted.chunks.map((c) => c.text).join('')).toBe('짧은 꼬리 청크');
  });
});
