import { randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';
import type { ModelWorkspace } from '../core/product.js';
import type { Chat, ChatDetail, Run } from '../core/types.js';
import { fixtureTranscript, postFixtureChat } from './fixtures/chat.js';
import { loopbackProvider, sse } from './fixtures/loopback-provider.js';
import { preservePromptWorkspace } from './fixtures/prompt-workspace.js';
import { navigationAction, selectSettingsSection, visibleNavigation } from './ui-navigation.js';

preservePromptWorkspace();

async function body<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

type Writer = {
  write: (text: string) => void;
  finish: () => void;
};

async function streamingPeer(route: 'main' | 'translation') {
  const translation = route === 'translation';
  const name = translation ? 'translator' : 'writer';
  const delta = (content: string, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'local', choices: [{ index: 0, delta: { content }, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } } : {}) })}\n\n`;
  let connected = (_writer: Writer) => {};
  const writer = new Promise<Writer>((resolve) => {
    connected = resolve;
  });
  const peer = await loopbackProvider(
    (_wire, response) =>
      new Promise<void>((done) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        connected({
          write: (text) =>
            response.write(translation ? delta(text) : sse({ type: 'text_delta', delta: text })),
          finish: () => {
            if (translation) {
              response.write(delta('', 'stop'));
              response.end('data: [DONE]\n\n');
            } else {
              response.write(
                sse({ type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: null })
              );
              response.end(sse({ type: 'done', reason: 'stop' }));
            }
            done();
          },
        });
      })
  );

  async function configure(request: APIRequestContext) {
    const connection = await body<{ id: string }>(
      await request.post('/api/connections', {
        data: {
          title: `Streaming ${name} ${randomUUID()}`,
          protocol: translation ? 'openai-chat-v1' : 'fixture-sse-v1',
          endpoint: peer.endpoint,
          enabled: true,
        },
      })
    );
    const model = await body<{ id: string }>(
      await request.post('/api/model-presets', {
        data: {
          title: `Streaming ${name}`,
          connectionId: connection.id,
          modelId: `streaming-${name}`,
          tokenizer: 'gemini-gemma4',
          inputTokenLimit: 65536,
          maxOutputTokens: 4096,
          temperature: null,
        },
      })
    );
    const models = await body<ModelWorkspace>(await request.get('/api/model-workspace'));
    await body(
      await request.put('/api/model-workspace', {
        data: {
          expectedRevision: models.revision,
          routes: { ...models.routes, [route]: { id: model.id } },
          titleModel: null,
          translationPolicy: translation
            ? {
                ...models.translationPolicy,
                judgment: { ...models.translationPolicy.judgment, enabled: false },
              }
            : models.translationPolicy,
        },
      })
    );
  }
  return { peer, writer, configure };
}

async function startRun(request: APIRequestContext, chat: Chat, text: string) {
  return body<Run>(
    await request.post(`/api/chats/${chat.id}/runs`, {
      data: {
        request: text,
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: randomUUID(),
      },
    })
  );
}

function trackStreamReads(page: Page, runId: string) {
  const open = new Set<unknown>();
  const cursors: string[] = [];
  const matches = (url: string) => url.includes(`/api/response-streams/main/${runId}?`);
  page.on('request', (item) => {
    if (!matches(item.url())) return;
    open.add(item);
    cursors.push(new URL(item.url()).searchParams.get('after') ?? '');
  });
  page.on('requestfinished', (item) => open.delete(item));
  page.on('requestfailed', (item) => open.delete(item));
  return { open: () => open.size, cursors };
}

const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

test('the reader stream follows chat changes, not page size, and ignores a late page from the previous chat', async ({
  page,
  request,
}) => {
  const first = await body<Chat>(
    await postFixtureChat(request, { data: { title: '첫 번째 원고' } })
  );
  const second = await body<Chat>(
    await request.post('/api/chats', { data: { title: '두 번째 원고', botId: first.botId } })
  );
  const streams: string[] = [];
  const secondPath = `/api/chats/${second.id}/reader`;
  let secondPageReads = 0;
  page.on('request', (item) => {
    const url = new URL(item.url());
    const id = url.searchParams.get('chat');
    if (url.pathname === '/api/events' && id) streams.push(id);
    if (url.pathname === secondPath && !url.searchParams.has('since')) secondPageReads++;
  });
  const path = `/api/chats/${first.id}/reader`;
  const opened = page.waitForResponse(`**${path}*`);
  await page.goto(`/?chat=${first.id}`);
  await (await opened).finished();
  const input = page.getByLabel('다음 장면 요청');
  await input.fill('첫 원고 초안');
  await expect.poll(() => streams).toEqual([first.id]);

  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const resized = (url: URL) => url.pathname === path && url.searchParams.get('limit') === '15';
  // Keep the pointer prefetch in flight through the click.
  const switched = page.waitForResponse((item) => {
    const url = new URL(item.url());
    return url.pathname === '/api/events' && url.searchParams.get('chat') === second.id;
  });
  await page.route(
    (url) => resized(url) || url.pathname === secondPath,
    async (route) => {
      const response = await route.fetch();
      await (resized(new URL(route.request().url())) ? barrier : switched);
      await route.fulfill({ response });
    }
  );
  try {
    const requested = page.waitForRequest((item) => resized(new URL(item.url())));
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '읽기 설정');
    await page
      .getByRole('radiogroup', { name: '한 페이지 장면 수' })
      .getByRole('radio', { name: '15장면' })
      .click();
    await requested;
    await page.keyboard.press('Escape');
    await expect(input).toHaveValue('첫 원고 초안');
    const secondOpened = page.waitForResponse(`**${secondPath}*`);
    const nav = await visibleNavigation(page);
    await nav.getByRole('button', { name: second.title, exact: true }).click();
    await (await secondOpened).finished();
    await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    await input.fill('두 번째 초안');
    const delivered = page.waitForResponse((item) => resized(new URL(item.url())));
    release();
    await (await delivered).finished();
    await settle(page);
    await expect(input).toHaveValue('두 번째 초안');
    await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    expect(streams).toEqual([first.id, second.id]);
    expect(secondPageReads).toBe(1);
    await (await visibleNavigation(page))
      .getByRole('button', { name: first.title, exact: true })
      .click();
    await expect(input).toHaveValue('첫 원고 초안');
    await expect.poll(() => streams).toEqual([first.id, second.id, first.id]);
  } finally {
    release();
  }
});

test('STREAMLIVE hiding the tab pauses main stream reads and resuming continues from its cursor', async ({
  page,
  request,
}) => {
  const { peer, writer, configure } = await streamingPeer('main');
  try {
    await configure(request);
    const chat = await body<Chat>(
      await postFixtureChat(request, { data: { title: `Streaming chat ${randomUUID()}` } })
    );
    await body(
      await request.post('/api/themes/selection', {
        data: {
          dimension: 'theme',
          themeId: 'builtin:forest',
          targetId: chat.botId,
          scope: 'bot',
        },
      })
    );
    await page.clock.install();
    const run = await startRun(request, chat, '등대 장면을 이어 써 주세요.');
    const streams = trackStreamReads(page, run.id);
    await page.goto(`/?chat=${chat.id}`);
    const pending = page.locator(`[data-testid="pending-run"][data-run-id="${run.id}"]`);
    const live = await writer;
    const first = '미라는 등대 계단을 올랐다.';
    const second = ' 바람이 창을 두드렸다.';
    const third = ' 불빛이 바다를 갈랐다.';
    live.write(first);
    await expect(pending.locator('.streaming-text')).toHaveText(first);

    await setHidden(page, true);
    await expect.poll(streams.open).toBe(0);
    const reads = streams.cursors.length;
    live.write(second);
    await expect
      .poll(async () => {
        const res = await request.get(`/api/response-streams/main/${run.id}?after=0`);
        const data = (await res.json()) as { chunks: { text: string }[] };
        return data.chunks.map((chunk) => chunk.text).join('');
      })
      .toBe(first + second);
    await page.clock.fastForward(1000);
    await settle(page);
    expect(streams.cursors).toHaveLength(reads);
    await expect(pending.locator('.streaming-text')).toHaveText(first);

    await setHidden(page, false);
    await expect(pending.locator('.streaming-text')).toHaveText(first + second);
    expect(Number(streams.cursors.at(-1))).toBeGreaterThan(0);
    live.write(third);
    await expect(pending.locator('.streaming-text')).toHaveText(first + second + third);
    live.finish();
    await expect
      .poll(async () => (await body<Run>(await request.get(`/api/runs/${run.id}`))).status)
      .toBe('completed');
    const detail = await body<ChatDetail>(await request.get(`/api/chats/${chat.id}`));
    expect(detail.sources.at(-1)?.text).toBe(first + second + third);
    await expect(pending).toHaveCount(0);
    await settle(page);
    expect(streams.open()).toBe(0);
  } finally {
    await peer.close();
  }
});

test('STREAMTRANSLATION a running translation streams into the translation view until the finished translation replaces it', async ({
  page,
  request,
}) => {
  const { peer, writer, configure } = await streamingPeer('translation');
  try {
    await configure(request);
    const owner = await body<Chat>(
      await postFixtureChat(request, { data: { title: `Streaming translation ${randomUUID()}` } })
    );
    const transcript = await fixtureTranscript(request, owner);
    transcript.entries = [
      {
        request: 'Streaming translation fixture',
        text: 'Mira climbed the lighthouse stairs.\n\nThe wind knocked on the window.',
        translation: null,
      },
    ];
    const { chat } = await body<{ chat: Chat }>(
      await request.post('/api/chats/import-transcript', {
        data: { transcript, idempotencyKey: `streaming-translation-${owner.id}` },
      })
    );
    await page.goto(`/?chat=${chat.id}`);
    const scene = page.getByTestId('source');
    await scene.getByRole('button', { name: '번역 생성', exact: true }).click();
    const live = await writer;
    live.write('미라는 **등대** 계단을 올랐다.\n\n바람이 창을');
    const streamed = scene.locator('.streaming-response .streaming-text.prose');
    await expect(streamed.locator('p').first().locator('strong')).toHaveText('등대');
    await expect(streamed.locator('.streaming-pending')).toHaveText('바람이 창을');
    await expect(scene.locator('.translation-placeholder .loading-state')).toHaveCount(0);
    await expect(scene.getByTestId('translation-text')).toHaveCount(0);
    live.write(' 두드렸다.');
    live.finish();
    await expect(scene.getByTestId('translation-text').locator('p')).toHaveText([
      '미라는 등대 계단을 올랐다.',
      '바람이 창을 두드렸다.',
    ]);
    await expect(scene.locator('.streaming-response')).toHaveCount(0);
  } finally {
    await peer.close();
  }
});

test('STREAMRECONNECT halted stream shows reconnect button and resumes live chunks in place', async ({
  page,
  request,
}) => {
  const { peer, writer, configure } = await streamingPeer('main');
  try {
    await configure(request);
    const chat = await body<Chat>(
      await postFixtureChat(request, { data: { title: `Reconnect chat ${randomUUID()}` } })
    );
    const run = await startRun(request, chat, '다시 연결 테스트 장면을 이어 써 주세요.');
    let haltAuth = false;
    await page.route(`**/api/response-streams/main/${run.id}*`, async (route) => {
      if (haltAuth) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'FORBIDDEN', message: 'Forbidden' }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`/?chat=${chat.id}`);
    const pending = page.locator(`[data-testid="pending-run"][data-run-id="${run.id}"]`);
    const live = await writer;
    const first = '비 내리는 부두에 등불이 켜졌다.';
    const second = ' 곧이어 종소리가 멀리 울렸다.';
    live.write(first);
    await expect(pending.locator('.streaming-text')).toHaveText(first);

    haltAuth = true;
    const reconnectButton = pending.getByRole('button', { name: '다시 연결', exact: true });
    await expect(reconnectButton).toBeVisible();
    await expect(pending.locator('.streaming-status')).toContainText('실시간 업데이트가 멈췄어요');
    await expect(pending.locator('.streaming-text')).toHaveText(first);

    haltAuth = false;
    live.write(second);
    await reconnectButton.click();
    await expect(pending.locator('.streaming-text')).toHaveText(first + second);
    await expect(reconnectButton).toHaveCount(0);

    live.finish();
    await expect(pending).toHaveCount(0);
  } finally {
    await peer.close();
  }
});
