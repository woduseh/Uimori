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
const proposalAlt = '봉투의 배 그림을 가만히 매만지며 말없이 고개를 끄덕인다.';
const proposalReroll = '일단 주머니에 편지를 넣고 항구 끝 등대 쪽으로 발걸음을 옮긴다.';
const manual = (page: Page) => page.getByRole('button', { name: '다음 입력 제안 받기' });
const savedManual = (page: Page) => page.getByRole('button', { name: '저장된 입력 제안 보기' });
const draftManual = (page: Page) => page.getByRole('button', { name: '초안 이어쓰기 제안 받기' });
const savedDraftManual = (page: Page) =>
  page.getByRole('button', { name: '저장된 초안 이어쓰기 제안 보기' });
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
  mode: InputSuggestionSettings['mode'],
  suggestionCandidates: string[] = [proposal, proposalAlt],
  settingsPatch: Partial<InputSuggestionSettings> = {}
) {
  const calls: string[] = [];
  let scenes = 0;
  provider = await loopbackProvider(async (wire, response) => {
    const payload = JSON.parse(wire.body);
    const suggestion = payload.role === 'inputSuggestion';
    if (suggestion) calls.push(JSON.stringify(payload.prompt ?? payload.input));
    const finalText = payload.prompt?.messages?.at(-1)?.content?.[0]?.text ?? '';
    const suggestions =
      suggestion && finalText.includes('Already rejected suggestions')
        ? [proposalReroll]
        : suggestion && finalText.includes('User partial draft')
          ? ['잠깐, 거기 서 봐요. 그 봉투에 적힌 이름이 익숙해요.']
          : suggestionCandidates;
    await writeSse(response, [
      {
        type: 'text_delta',
        delta: suggestion
          ? JSON.stringify({ suggestions })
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
        modelSource: settingsPatch.modelSource ?? (mode === 'off' ? 'follow-main' : 'custom'),
        model:
          settingsPatch.modelSource === 'follow-main'
            ? null
            : mode === 'off'
              ? null
              : { id: model.id },
        effort: settingsPatch.effort ?? 'preset',
        voiceScope: settingsPatch.voiceScope ?? 'pinned',
        timeoutSeconds: settingsPatch.timeoutSeconds ?? null,
        examples: settingsPatch.examples ?? [],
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

test('manual multi-candidate cycle, reroll with avoid, draft continuation, Tab/mobile accept, and settings', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { calls, model, stats, before } = await setup(page, request, 'off');
  await send(page, '미라는 봉투를 가만히 살펴본다.', 1);
  await expect(manual(page)).toHaveCount(0);
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '다음 입력 제안');
  const section = page.getByRole('region', { name: '다음 입력 제안' });
  await expect(section.getByLabel('제안 시점')).toHaveValue('off');
  // Default model source follows current chat main model and links to 역할별 모델
  await expect(section).toContainText('현재 채팅 본문 모델 따르기');
  await section.getByRole('button', { name: '역할별 모델에서 변경' }).click();
  const modelSettings = page.getByRole('region', { name: '역할별 모델 설정', exact: true });
  const suggestionModelSelect = modelSettings.getByLabel('다음 입력 제안 모델', { exact: true });
  await expect(suggestionModelSelect).toHaveValue('__follow_main__');
  await suggestionModelSelect.selectOption(model.id);
  await modelSettings.getByRole('button', { name: '역할별 모델 설정 저장' }).click();
  await expect
    .poll(async () => (await body<InputSuggestionSettings>(await request.get(settingsUrl))).model)
    .toEqual({ id: model.id });
  if (visualReview) {
    await suggestionModelSelect.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('suggestion-role-model-desktop.png') });
  }
  await suggestionModelSelect.selectOption('__follow_main__');
  await modelSettings.getByRole('button', { name: '역할별 모델 설정 저장' }).click();
  await expect
    .poll(
      async () => (await body<InputSuggestionSettings>(await request.get(settingsUrl))).modelSource
    )
    .toBe('follow-main');
  await selectSettingsSection(page, '다음 입력 제안');
  await section.getByLabel('제안 시점').selectOption('manual');
  await expect(section.getByLabel('제안 시점')).toHaveValue('manual');
  const timeoutInput = section.getByLabel('응답 시간 제한 (초)');
  await expect(timeoutInput).toHaveValue('');
  await expect(timeoutInput).toHaveAttribute('placeholder', '120');
  await section.getByLabel('추론 깊이').selectOption('low');
  await expect(timeoutInput).toHaveAttribute('placeholder', '120');
  await section.getByLabel('추론 깊이').selectOption('high');
  await expect(timeoutInput).toHaveAttribute('placeholder', '120');
  // Out-of-range timeout shows inline validation error on blur and does not persist
  await timeoutInput.fill('2');
  await timeoutInput.blur();
  await expect(timeoutInput).toHaveAttribute('aria-invalid', 'true');
  await expect(section.getByRole('alert')).toContainText('5~300초');
  expect(
    (await body<InputSuggestionSettings>(await request.get(settingsUrl))).timeoutSeconds
  ).toBeNull();
  // Valid custom timeout saves cleanly on Enter
  await timeoutInput.fill('90');
  await timeoutInput.press('Enter');
  await expect(timeoutInput).not.toHaveAttribute('aria-invalid', 'true');
  await expect
    .poll(
      async () =>
        (await body<InputSuggestionSettings>(await request.get(settingsUrl))).timeoutSeconds
    )
    .toBe(90);
  // Clearing the input resets back to automatic default (null)
  await timeoutInput.fill('');
  await timeoutInput.blur();
  await expect
    .poll(
      async () =>
        (await body<InputSuggestionSettings>(await request.get(settingsUrl))).timeoutSeconds
    )
    .toBeNull();
  await section.getByLabel('말투 참고 범위').selectOption('workspace');
  if (visualReview) {
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('suggestion-settings-desktop.png') });
  }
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
  await expect(page.locator('.input-suggestion-count')).toHaveText('1/2');
  await expect(page.getByRole('button', { name: '제안 전체 보기' })).toHaveCount(0);
  await expect(field(page)).toHaveValue('');
  expect(JSON.parse(calls[0]!).messages.at(-1).content[0].text).toContain(
    JSON.stringify(['그냥 가만히 지켜보기로 했다.\n\n딱 한 번만!'])
  );
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('suggestion-desktop.png') });

  // Cycle candidates instantaneously without another provider call
  await page.getByRole('button', { name: '다음 제안', exact: true }).click();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalAlt);
  await expect(page.locator('.input-suggestion-count')).toHaveText('2/2');
  expect(calls).toHaveLength(1);
  await field(page).press('Alt+[');
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposal);

  // Reroll passes rejected candidates in avoid, accumulates history, and focuses the fresh proposal
  await page.getByRole('button', { name: '다른 제안 받기', exact: true }).click();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
  await expect(page.locator('.input-suggestion-count')).toHaveText('3/3');
  expect(calls).toHaveLength(2);
  expect(calls[1]!).toContain(proposalAlt);

  // Cycling back through accumulated reroll history requires zero extra provider calls
  await field(page).press('Alt+[');
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalAlt);
  await expect(page.locator('.input-suggestion-count')).toHaveText('2/3');
  await field(page).press('Alt+[');
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposal);
  await expect(page.locator('.input-suggestion-count')).toHaveText('1/3');
  await field(page).press('Alt+[');
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
  await expect(page.locator('.input-suggestion-count')).toHaveText('3/3');
  expect(calls).toHaveLength(2);

  await field(page).press('Tab');
  await expect(field(page)).toHaveValue(proposalReroll);
  await expect(field(page)).toBeFocused();
  await expect
    .poll(() => field(page).evaluate((node: HTMLTextAreaElement) => node.selectionStart))
    .toBe(proposalReroll.length);
  await expect(page.getByTestId('source')).toHaveCount(1);
  await send(page, proposalReroll + ' 혹시…', 2);
  await expect.poll(async () => (await stats()).edited).toBe(before.edited + 1);

  // Manual draft continuation when composer has partial text
  await field(page).fill('잠깐, 거기');
  await expect(draftManual(page)).toBeVisible();
  await draftManual(page).click();
  await expect(page.locator('.input-suggestion-draft-card')).toBeVisible();
  await expect(field(page)).toHaveValue('잠깐, 거기');
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('suggestion-draft-continuation.png') });
  await accept(page).click();
  await expect(field(page)).toHaveValue('잠깐, 거기 서 봐요. 그 봉투에 적힌 이름이 익숙해요.');
  await field(page).fill('');

  // Mobile layout check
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

  await page.setViewportSize({ width: 1280, height: 800 });
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '다음 입력 제안');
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

  // Suggestion adoption stats now appear cleanly in the Usage tab
  await selectSettingsSection(page, '사용량');
  const suggestionStatsRegion = page.getByRole('region', {
    name: '다음 입력 제안 누적 기록',
    exact: true,
  });
  await expect(suggestionStatsRegion).toBeVisible();
  await expect(suggestionStatsRegion).toContainText('채택');
  if (visualReview) {
    await suggestionStatsRegion.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('suggestion-usage-stats-desktop.png') });
  }
});

test('a clipped suggestion can be read in full without accepting, and clearing it counts once', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 360, height: 460 });
  const long = [
    '우체부 아저씨, 혹시 이거 누가 맡겼는지 기억나세요?',
    '보낸 사람 이름도 없고, 주소도 안 적혀 있는데…',
    '',
    '미라는 손바닥 위에 봉투를 뒤집어 놓고, 구석에 조그맣게 그려진 배를 가리켰다.',
    '어렸을 때 아버지랑 같이 탔던 그 배랑 똑같이 생겼어.',
    '',
    '잠깐만. 이거 혹시 십 년 전에 부친 편지예요?',
  ].join('\n');
  const { calls, before, stats } = await setup(page, request, 'manual', [long]);
  await send(page, '편지 한 통이 도착했다.', 1);
  await manual(page).click();
  const expand = page.getByRole('button', { name: '제안 전체 보기', exact: true });
  await expect(expand).toBeInViewport();
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('suggestion-clipped.png') });
  await expand.click();
  const dialog = page.getByRole('dialog', { name: '제안 전체 보기' });
  await expect(dialog.getByText(long)).toBeVisible();
  await expect(field(page)).toHaveValue('');
  if (visualReview) await page.screenshot({ path: test.info().outputPath('suggestion-full.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(field(page)).toHaveValue('');
  await expand.click();
  await dialog.getByRole('button', { name: '채택' }).click();
  await expect(field(page)).toHaveValue(long);
  await expect(field(page)).toBeFocused();
  await field(page).fill('');
  await expect.poll(async () => (await stats()).dismissed).toBe(before.dismissed + 1);
  expect((await stats()).sent).toBe(before.sent);
  await expect(page.getByTestId('source')).toHaveCount(1);
  expect(calls).toHaveLength(1);
});

test('automatic suggestion pauses while tab is hidden, resumes on return, and preserves shown proposals across tab switch', async ({
  page,
  request,
}) => {
  await page.clock.install();
  const { calls, before, stats, chat } = await setup(page, request, 'auto');
  const another = await page.context().newPage();
  const attempts: string[] = [];
  for (const tab of [page, another]) {
    tab.on('request', (item) => {
      if (item.method() === 'POST' && item.url().endsWith('/input-suggestion'))
        attempts.push(item.postDataJSON().trigger);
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

  // Switching tabs preserves the already fetched proposal
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(accept(page)).toBeVisible();

  await field(page).press('Escape');
  await expect(accept(page)).toHaveCount(0);
  await expect(savedManual(page)).toBeVisible();
  await expect.poll(async () => (await stats()).dismissed).toBe(before.dismissed + 1);
  await page.reload();
  await expect(savedManual(page)).toBeVisible();
  await page.clock.fastForward(4000);
  expect(attempts).toEqual(['auto']);
  // Reopening a collapsed suggestion uses the persisted copy with zero extra provider calls
  await savedManual(page).click();
  await expect(accept(page)).toBeVisible();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposal);
  expect(attempts).toEqual(['auto']);
  await field(page).press('Escape');
  await expect(savedManual(page)).toBeVisible();
  await send(page, '잠깐만요!', 2);
  await field(page).dispatchEvent('compositionstart', { data: 'ㄱ' });
  await field(page).dispatchEvent('compositionend', { data: '' });
  await page.clock.fastForward(4000);
  await send(page, '그다음에는?', 3);
  await field(page).fill('적었다가 지울 내용');
  await field(page).fill('');
  await page.clock.fastForward(4000);
  expect(attempts).toEqual(['auto']);

  // Hide tab before automatic timer fires -> no call while hidden -> resumes after returning
  await send(page, '다시 돌아본다.', 4);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(5000);
  expect(attempts).toEqual(['auto']);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(3000);
  await expect(accept(page)).toBeVisible();
  expect(attempts).toEqual(['auto', 'auto']);
  expect(calls).toHaveLength(2);
  await another.close();
});

test('a late frame delays one automatic call, and never revives it after IME or Escape', async ({
  page,
  request,
}) => {
  await page.clock.install();
  const initialFrame = page.waitForResponse('**/narrative-frame');
  const { calls, chat } = await setup(page, request, 'auto');
  await initialFrame;
  const url = `/api/chats/${chat.id}/narrative-frame`;
  const attempts: number[] = [];
  page.on('request', (item) => {
    if (item.method() === 'POST' && item.url().endsWith('/input-suggestion'))
      attempts.push(item.postDataJSON().frameRevision);
  });
  for (const [index, action] of ['wait', 'ime', 'escape'].entries()) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**' + url, async (route) => {
      await held;
      await route.continue().catch((error: Error) => {
        if (!error.message.includes('Route is already handled')) throw error;
      });
    });
    try {
      await send(page, `다음 편지를 연다. ${index}`, index + 1);
      if (index === 0) await body(await request.put(url, { data: { direction: null } }));
      await expect(manual(page)).toHaveCount(0);
      if (action === 'ime') {
        await field(page).dispatchEvent('compositionstart', { data: 'ㄷ' });
        await field(page).dispatchEvent('compositionend', { data: '' });
      }
      if (action === 'escape') await field(page).press('Escape');
      await page.clock.fastForward(3000);
      expect(attempts).toHaveLength(index === 0 ? 0 : 1);
    } finally {
      release();
      await page.unroute('**' + url);
    }
    await expect(manual(page)).toBeVisible();
    await page.clock.fastForward(3000);
    if (index === 0) {
      await expect(accept(page)).toBeVisible();
      await field(page).press('Escape');
    }
    expect(attempts).toEqual([1]);
  }
  expect(calls).toHaveLength(1);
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
    if (item.method() === 'POST' && item.url().endsWith('/input-suggestion'))
      triggers.push(item.postDataJSON().trigger);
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
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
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
  await expect(savedManual(page).or(manual(page))).toBeVisible();
});

test('persisted suggestions survive reload, chat switching, accidental typing, Escape collapse, and cross-tab viewing', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { calls, chat } = await setup(page, request, 'manual');
  const other = await body<Chat>(
    await request.post('/api/chats', {
      data: { botId: chat.botId, title: `잠시 들렀다 올 채팅 ${randomUUID().slice(0, 6)}` },
    })
  );
  await send(page, '부두 끝에서 종소리가 울렸다.', 1);

  await manual(page).click();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposal);
  await expect(page.locator('.input-suggestion-count')).toHaveText('1/2');
  await page.getByRole('button', { name: '다른 제안 받기', exact: true }).click();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
  await expect(page.locator('.input-suggestion-count')).toHaveText('3/3');
  expect(calls).toHaveLength(2);

  // Accidental typing hides the preview temporarily; clearing restores it with 0 provider calls
  await field(page).fill('ㅁ');
  await expect(accept(page)).toHaveCount(0);
  await field(page).fill('');
  await expect(accept(page)).toBeVisible();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
  await expect(page.locator('.input-suggestion-count')).toHaveText('3/3');
  expect(calls).toHaveLength(2);

  // Draft continuation stores independently and does not overwrite the saved empty-composer history
  await field(page).fill('잠깐, 거기');
  await draftManual(page).click();
  await expect(page.locator('.input-suggestion-draft-card')).toBeVisible();
  expect(calls).toHaveLength(3);
  await field(page).press('Escape');
  await expect(savedDraftManual(page)).toBeVisible();
  await savedDraftManual(page).click();
  await expect(page.locator('.input-suggestion-draft-card')).toBeVisible();
  expect(calls).toHaveLength(3);
  await field(page).fill('');
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
  await expect(page.locator('.input-suggestion-count')).toHaveText('3/3');

  // Navigating to another chat and back preserves the suggestion and active index
  await page.getByTestId('bot-navigation').getByText(other.title, { exact: true }).click();
  await expect(page.getByRole('heading', { name: other.title, exact: true })).toBeVisible();
  await page.getByTestId('bot-navigation').getByText(chat.title, { exact: true }).click();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
  await expect(page.locator('.input-suggestion-count')).toHaveText('3/3');

  // Reload preserves the uncollapsed proposal and selected index
  await field(page).press('Alt+[');
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalAlt);
  await expect(page.locator('.input-suggestion-count')).toHaveText('2/3');
  await page.reload();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalAlt);
  await expect(page.locator('.input-suggestion-count')).toHaveText('2/3');
  expect(calls).toHaveLength(3);

  // Escape collapses to the saved indicator button without discarding; clicking restores instantaneously
  await field(page).press('Escape');
  await expect(accept(page)).toHaveCount(0);
  await expect(savedManual(page)).toBeVisible();
  await expect(savedManual(page)).toHaveAttribute('data-saved', 'true');
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('suggestion-collapsed-saved.png') });
  await savedManual(page).click();
  await expect(page.locator('.input-suggestion-preview')).toHaveText(proposalAlt);
  expect(calls).toHaveLength(3);

  // Another tab/device sees the same persisted suggestion immediately with zero extra calls
  const secondTab = await page.context().newPage();
  try {
    await secondTab.goto(`/?chat=${chat.id}`);
    await expect(secondTab.locator('.input-suggestion-preview')).toHaveText(proposalReroll);
    await expect(secondTab.locator('.input-suggestion-count')).toHaveText('3/3');
    expect(calls).toHaveLength(3);
  } finally {
    await secondTab.close();
  }
});
