import { randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';
import type { InputSuggestionSettings, InputSuggestionStats } from '#contracts';
import type { Chat } from '../core/types.js';
import type { ModelWorkspace } from '../core/product.js';
import { postFixtureChat } from './fixtures/chat.js';
import { control } from './fixtures/browser-test.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { preservePromptWorkspace } from './fixtures/prompt-workspace.js';
import { visualReview } from './fixtures/visual-review.js';
import { navigationAction, selectSettingsSection } from './ui-navigation.js';

preservePromptWorkspace();
const settingsUrl = '/api/input-suggestions/settings';
const statsUrl = '/api/input-suggestions/stats';
const proposal = '거기 잠깐만요…!\n\n그 편지, 누구한테서 온 거예요?';
const manual = (page: Page) => page.getByRole('button', { name: '다음 입력 제안 받기' });
const field = (page: Page) => page.getByRole('textbox', { name: '다음 장면 요청', exact: true });
const accept = (page: Page) => page.getByRole('button', { name: '제안 채택', exact: true });

async function body<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

let settings: InputSuggestionSettings;
let provider: Awaited<ReturnType<typeof loopbackProvider>> | undefined;
test.beforeEach(async ({ request }) => {
  settings = await body(await request.get(settingsUrl));
});
test.afterEach(async ({ request }) => {
  await provider?.close();
  provider = undefined;
  if (settings) {
    const { revision: _revision, ...original } = settings;
    await body(await request.put(settingsUrl, { data: original }));
  }
});

async function setup(
  page: Page,
  request: APIRequestContext,
  mode: InputSuggestionSettings['mode']
) {
  const calls: string[] = [];
  let scenes = 0;
  provider = await loopbackProvider(async (wire, response) => {
    const payload = JSON.parse(wire.body);
    const suggestion = payload.role === 'inputSuggestion';
    if (suggestion) calls.push(JSON.stringify(payload.input));
    await writeSse(response, [
      {
        type: 'text_delta',
        delta: suggestion
          ? JSON.stringify({ suggestion: proposal })
          : `항구의 우체부가 낡은 편지를 건넸다. 봉투에는 작은 배가 그려져 있었다. (${++scenes})`,
      },
      { type: 'usage', inputTokens: 30, outputTokens: 12, costUsd: 0.001 },
      { type: 'done', reason: 'stop' },
    ]);
  });
  const connection = await body<{ id: string }>(
    await request.post('/api/connections', {
      data: {
        title: randomUUID(),
        protocol: 'fixture-sse-v1',
        endpoint: provider.endpoint,
        enabled: true,
      },
    })
  );
  const model = await body<{ id: string }>(
    await request.post('/api/model-presets', {
      data: {
        title: '다음 입력 검증용',
        connectionId: connection.id,
        modelId: 'fixture-reviewer',
        maxOutputTokens: 4096,
        temperature: null,
        tokenizer: 'openai-o200k',
      },
    })
  );
  const workspace = await body<ModelWorkspace>(await request.get('/api/model-workspace'));
  await body(
    await request.put('/api/model-workspace', {
      data: {
        expectedRevision: workspace.revision,
        routes: { main: { id: model.id }, translation: null },
        titleModel: null,
        translationPolicy: workspace.translationPolicy,
      },
    })
  );
  await body(
    await request.put(settingsUrl, {
      data: {
        mode,
        model: mode === 'off' ? null : { id: model.id },
        examples: [],
      },
    })
  );
  const chat = await body<Chat>(await postFixtureChat(request, { data: { title: '항구의 편지' } }));
  const stats = () =>
    request.get(statsUrl).then((response) => body<InputSuggestionStats>(response));
  const before = await stats();
  await page.goto(`/?chat=${chat.id}`);
  await expect(field(page)).toBeEditable();
  return { calls, model, stats, before, chat };
}

async function send(page: Page, text: string, count: number) {
  await field(page).fill(text);
  await page.getByRole('button', { name: '원문 생성', exact: true }).click();
  await expect(page.getByTestId('source')).toHaveCount(count);
  await expect(field(page)).toHaveValue('');
}

test('manual ghost never sends, Tab and mobile acceptance create editable drafts, curated examples stay editable', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { model, calls, stats, before } = await setup(page, request, 'off');
  await send(page, '미라는 봉투를 가만히 살펴본다.', 1);
  await expect(manual(page)).toHaveCount(0);
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '생성 기본값');
  const section = page.getByRole('region', { name: '다음 입력 제안' });
  await expect(section.getByLabel('제안 시점')).toHaveValue('off');
  await section.getByLabel('제안 모델').selectOption(model.id);
  await section.getByLabel('제안 시점').selectOption('manual');
  await expect(section.getByLabel('제안 시점')).toHaveValue('manual');
  await page.keyboard.press('Escape');
  const source = page.getByTestId('source').first();
  await source.getByLabel('요청 및 컨텍스트 메뉴', { exact: true }).click();
  await source.getByRole('button', { name: '내 말투 예시로 추가' }).click();
  const editor = page.getByRole('dialog', { name: '내 말투 예시로 추가' });
  await expect(editor.getByRole('textbox')).toHaveValue('미라는 봉투를 가만히 살펴본다.');
  await editor.getByRole('textbox').fill('그냥 가만히 지켜보기로 했다.\n\n딱 한 번만!');
  await editor.getByRole('button', { name: '예시 저장' }).click();
  await expect(editor).toHaveCount(0);
  await expect(source).toContainText('미라는 봉투를 가만히 살펴본다.');
  await manual(page).click();
  await expect(accept(page)).toBeVisible();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposal);
  await expect(field(page)).toHaveValue('');
  expect(JSON.parse(calls[0]!).source.styleExamples).toEqual([
    '그냥 가만히 지켜보기로 했다.\n\n딱 한 번만!',
  ]);
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('suggestion-desktop.png') });
  await field(page).press('Tab');
  await expect(field(page)).toHaveValue(proposal);
  await expect(field(page)).toBeFocused();
  await expect
    .poll(() => field(page).evaluate((node: HTMLTextAreaElement) => node.selectionStart))
    .toBe(proposal.length);
  await expect(page.getByTestId('source')).toHaveCount(1);
  await send(page, proposal + ' 혹시…', 2);
  await expect.poll(async () => (await stats()).edited).toBe(before.edited + 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await manual(page).click();
  await expect(accept(page)).toBeInViewport();
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('suggestion-mobile.png') });
  await accept(page).click();
  await expect(field(page)).toHaveValue(proposal);
  await expect(page.getByTestId('source')).toHaveCount(2);
  await send(page, proposal, 3);
  await expect.poll(async () => (await stats()).sent).toBe(before.sent + 1);
  expect(calls).toHaveLength(2);
  await page.setViewportSize({ width: 1280, height: 800 });
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '생성 기본값');
  await section.getByRole('button', { name: '1개 관리' }).click();
  const manage = page.getByRole('dialog', { name: '내 말투 예시', exact: true });
  await manage.getByRole('button', { name: '말투 예시 1 삭제' }).click();
  await manage.getByRole('button', { name: '예시 추가' }).click();
  await manage.getByLabel('말투 예시 1', { exact: true }).fill('짧은 반응!');
  await manage.getByRole('button', { name: '예시 저장' }).click();
  await expect(manage).toHaveCount(0);
  expect((await body<InputSuggestionSettings>(await request.get(settingsUrl))).examples).toEqual([
    '짧은 반응!',
  ]);
});

test('automatic suggestion follows a new completed local turn once, never an old page, IME or a draft', async ({
  page,
  request,
}) => {
  await page.clock.install();
  const { calls, before, stats, chat } = await setup(page, request, 'auto');
  const another = await page.context().newPage();
  const attempts: string[] = [];
  for (const tab of [page, another]) {
    tab.on('request', (item) => {
      if (item.url().endsWith('/input-suggestion')) attempts.push(item.postDataJSON().trigger);
    });
  }
  await another.goto(`/?chat=${chat.id}`);
  await expect(field(another)).toBeEditable();
  await page.bringToFront();
  await send(page, '문득 고개를 들어 본다.', 1);
  await expect(manual(page)).toBeVisible();
  expect(calls).toHaveLength(0);
  await page.clock.fastForward(3000);
  await expect(accept(page)).toBeVisible();
  await expect(field(page)).toHaveValue('');
  await field(page).press('Escape');
  await expect(accept(page)).toHaveCount(0);
  await expect.poll(async () => (await stats()).dismissed).toBe(before.dismissed + 1);
  await page.reload();
  await expect(manual(page)).toBeVisible();
  await page.clock.fastForward(4000);
  await send(page, '잠깐만요!', 2);
  await field(page).dispatchEvent('compositionstart', { data: 'ㄱ' });
  await field(page).dispatchEvent('compositionend', { data: '' });
  await page.clock.fastForward(4000);
  await send(page, '그다음에는?', 3);
  await field(page).fill('적었다가 지울 내용');
  await field(page).fill('');
  await page.clock.fastForward(4000);
  await send(page, '다시 돌아본다.', 4);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(4000);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(4000);
  expect(attempts).toEqual(['auto']);
  expect(calls).toHaveLength(1);
  await another.close();
});

test('manual requests preempt the timer, queued turns and navigating away never trigger extra calls', async ({
  page,
  request,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  const { calls, chat } = await setup(page, request, 'auto');
  const triggers: string[] = [];
  page.on('request', (item) => {
    if (item.url().endsWith('/input-suggestion')) triggers.push(item.postDataJSON().trigger);
  });
  await send(page, '첫 번째 편지.', 1);
  await manual(page).click();
  await expect(accept(page)).toBeVisible();
  await field(page).press('Control+Enter');
  await expect(field(page)).toHaveValue('');
  await expect(page.getByTestId('source')).toHaveCount(1);
  await field(page).press('Escape');
  await page.clock.fastForward(4000);
  expect(triggers).toEqual(['manual']);

  await control(request, 'hold', { barrier: 'run' });
  try {
    await field(page).fill('두 번째 편지.');
    await page.getByRole('button', { name: '원문 생성', exact: true }).click();
    await expect(field(page)).toHaveValue('');
    await field(page).fill('예약한 세 번째 편지.');
    await page.getByRole('button', { name: '다음 요청으로 예약' }).click();
    await expect(page.getByRole('group', { name: '예약한 다음 요청' })).toBeVisible();
    await field(page).fill('직접 적는 네 번째 편지.');
  } finally {
    await control(request, 'release', { barrier: 'run' });
  }
  await expect(page.getByTestId('source')).toHaveCount(3);
  await page.clock.fastForward(4000);
  await expect(field(page)).toHaveValue('직접 적는 네 번째 편지.');
  await expect(manual(page)).toHaveCount(0);
  const other = await body<Chat>(
    await request.post('/api/chats', {
      data: { botId: chat.botId, title: '기다리는 동안 옮겨 갈 채팅' },
    })
  );
  await send(page, '직접 적는 네 번째 편지.', 4);
  await expect(manual(page)).toBeVisible();
  await page.getByTestId('bot-navigation').getByText(other.title, { exact: true }).click();
  await expect(page.getByRole('heading', { name: other.title, exact: true })).toBeVisible();
  await page.clock.fastForward(4000);
  await expect(field(page)).toHaveValue('');
  expect(triggers).toEqual(['manual']);
  expect(calls).toHaveLength(1);
});

test('typing during a request aborts it and a late response never overwrites or revives the draft', async ({
  page,
  request,
}) => {
  const { before, stats } = await setup(page, request, 'manual');
  await send(page, '문을 연다.', 1);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/input-suggestion', async (route) => {
    const response = await route.fetch();
    await wait;
    await route.fulfill({ response }).catch(() => {});
  });
  await manual(page).click();
  await expect(page.getByRole('button', { name: '다음 입력 제안 중단' })).toBeVisible();
  await field(page).fill('직접 쓴 초안');
  await expect(manual(page)).toHaveCount(0);
  release();
  await expect.poll(async () => (await stats()).discarded).toBe(before.discarded + 1);
  await expect(field(page)).toHaveValue('직접 쓴 초안');
  await field(page).fill('');
  await expect(accept(page)).toHaveCount(0);
  await expect(manual(page)).toBeVisible();
});
