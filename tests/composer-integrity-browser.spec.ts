import { expect, test, type Page } from '@playwright/test';
import type { Chat, ReaderNavigationItem } from '../core/types.js';
import { control, resetControls, startNativeBot } from './fixtures/browser-test.js';
import { postFixtureChat } from './fixtures/chat.js';

test.afterEach(resetControls);

const field = (page: Page) => page.getByRole('textbox', { name: '다음 장면 요청', exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function openChat(page: Page) {
  const response = await postFixtureChat(page.request, { data: { title: '항구의 편지' } });
  expect(response.ok(), await response.text()).toBe(true);
  const chat = (await response.json()) as Chat;
  await page.goto(`/?chat=${chat.id}`);
  await expect(field(page)).toBeVisible();
  return chat;
}

async function holdFirstTurn(page: Page) {
  await control(page.request, 'hold', { barrier: 'run' });
  await field(page).fill('SYNTHETIC_FIRST: The boat returned.');
  await button(page, '원문 생성').click();
  await expect(button(page, '원문 생성 취소')).toBeVisible();
  await expect(field(page)).toHaveValue('');
}

async function reserveTranslation(page: Page) {
  await page.route('**/api/chats/*/input-translation', (route) =>
    route.fulfill({ json: { text: 'I raise my lantern.' } })
  );
  await field(page).fill('등불을 높이 든다.');
  await button(page, '입력창 더보기').click();
  await button(page, '입력 번역').click();
  await expect(field(page)).toHaveValue('I raise my lantern.');
  await button(page, '다음 요청으로 예약').click();
  await expect(button(page, '예약 취소')).toBeVisible();
  await expect(page.getByText('번역 전 원문 보기')).toHaveCount(0);
}

for (const cancel of ['예약 취소', '원문 생성 취소'] as const) {
  test(`queued translation keeps its original and the following draft after ${cancel}`, async ({
    page,
  }) => {
    await openChat(page);
    await holdFirstTurn(page);
    await reserveTranslation(page);
    await field(page).fill('그 뒤에 남긴 메모');
    await button(page, cancel).click();
    await expect(field(page)).toHaveValue('I raise my lantern.\n\n그 뒤에 남긴 메모');
    await button(page, '되돌리기').click();
    await expect(field(page)).toHaveValue('등불을 높이 든다.\n\n그 뒤에 남긴 메모');
  });
}

test('a parked translation becomes an editable draft on reload without triggering a new run', async ({
  page,
}) => {
  const chat = await openChat(page);
  await holdFirstTurn(page);
  await reserveTranslation(page);
  await page.reload();
  await expect(field(page)).toHaveValue('I raise my lantern.');
  await button(page, '되돌리기').click();
  await expect(field(page)).toHaveValue('등불을 높이 든다.');
  await control(page.request, 'release', { barrier: 'run' });
  await expect(page.getByTestId('source')).toHaveCount(1);
  expect((await (await page.request.get(`/api/chats/${chat.id}/reader`)).json()).runs).toHaveLength(
    1
  );
});

test('uncertain queued admission retains the original locally until the same key is confirmed', async ({
  page,
}) => {
  const chat = await openChat(page);
  await holdFirstTurn(page);
  await reserveTranslation(page);
  const keys: string[] = [];
  await page.route(`**/api/chats/${chat.id}/runs`, async (route) => {
    const payload = route.request().postDataJSON();
    keys.push(payload.idempotencyKey);
    expect(JSON.stringify(payload)).not.toContain('등불을 높이 든다.');
    const response = await route.fetch();
    if (keys.length === 1) return route.abort('connectionreset');
    await route.fulfill({ response });
  });
  await control(page.request, 'release', { barrier: 'run' });
  const previous = button(page, '이전 요청 확인');
  const parked = () =>
    page.evaluate((id) => sessionStorage.getItem('queued-request:' + id), chat.id);
  await expect(previous).toBeEnabled();
  await expect.poll(parked).toContain('등불을 높이 든다.');
  await page.reload();
  await expect(previous).toBeEnabled();
  await expect(field(page)).toHaveValue('');
  expect(keys).toHaveLength(1);
  await previous.click();
  await button(page, '접수 확인 후 이어 보내기').click();
  await expect.poll(parked).toBeNull();
  await expect(page.getByTestId('source')).toHaveCount(2);
  expect(keys).toEqual([keys[0], keys[0]]);
  expect((await (await page.request.get(`/api/chats/${chat.id}/reader`)).json()).runs).toHaveLength(
    2
  );
});

test('a rejected image replay lets the user separate the old key and send the corrected draft', async ({
  page,
}) => {
  const chat = await openChat(page);
  const keys: string[] = [];
  await page.route(`**/api/chats/${chat.id}/runs`, (route) => {
    keys.push(route.request().postDataJSON().idempotencyKey);
    return keys.length === 1 ? route.abort('connectionreset') : route.continue();
  });
  // Decodable in the browser, above the server's 16,383 pixel dimension limit.
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 16400;
    canvas.height = 1;
    return canvas.toDataURL().split(',')[1]!;
  });
  await page.getByLabel('참고 이미지 파일').setInputFiles({
    name: 'long.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  });
  await expect(button(page, 'long.png 제거')).toBeVisible();
  await field(page).fill('기다려요.');
  await button(page, '원문 생성').click();
  const previous = button(page, '이전 요청 확인');
  await expect(previous).toBeEnabled();
  await button(page, 'long.png 제거').click();
  await field(page).fill('이미지 없이 계속해요.');
  await previous.click();
  await expect(button(page, '기록 지우고 새로 쓰기')).toHaveCount(0);
  await button(page, '접수 확인 후 이어 보내기').click();
  await expect(
    page.getByRole('alert').filter({ has: button(page, '오류 메시지 닫기') })
  ).toContainText('이미지 해상도가 처리 범위를 넘어요');
  await previous.click();
  await button(page, '기록 지우고 새로 쓰기').click();
  await expect(field(page)).toHaveValue('이미지 없이 계속해요.');
  expect(keys).toEqual([keys[0], keys[0]]);
  await button(page, '원문 생성').click();
  await expect(page.getByTestId('source')).toHaveCount(1);
  expect(keys).toHaveLength(3);
  expect(keys[2]).not.toBe(keys[0]);
});

test('Ctrl+Enter honors the unavailable-model button state before uploading images', async ({
  page,
}) => {
  await page.route(
    (url) => url.pathname === '/api/library',
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), connections: [], models: [] },
      });
    }
  );
  await page.route('**/api/health', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), testMode: false } });
  });
  await page.route('**/api/prompt-workspace', async (route) => {
    const response = await route.fetch();
    const workspace = await response.json();
    await route.fulfill({
      response,
      json: { ...workspace, modelRoutes: { ...workspace.modelRoutes, main: null } },
    });
  });
  const chat = await openChat(page);
  await expect(
    page.getByText('글쓰기에 사용할 프로바이더를 추가해 주세요.', { exact: true })
  ).toBeVisible();
  await field(page).fill('연결 후 이어 쓸 메모');
  await button(page, '프로바이더와 모델').click();
  await expect(button(page, '프로바이더 추가')).toBeVisible();
  await button(page, '설정 닫기').click();
  await expect(field(page)).toHaveValue('연결 후 이어 쓸 메모');
  const calls: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/(?:uploads|chats\/[^/]+\/runs)$/.test(request.url()))
      calls.push(request.url());
  });
  await page.getByLabel('참고 이미지 파일').setInputFiles({
    name: 'port.png',
    mimeType: 'image/png',
    buffer: await field(page).screenshot(),
  });
  await expect(button(page, 'port.png 제거')).toBeVisible();
  await field(page).fill('등대의 불빛을 바라본다.');
  await expect(button(page, '원문 생성')).toBeDisabled();
  await field(page).press('Control+Enter');
  await expect
    .poll(() =>
      page.evaluate((id) => sessionStorage.getItem('uimori:draft-pointer:draft:' + id), chat.id)
    )
    .toBeTruthy();
  expect(calls).toEqual([]);
  await expect(field(page)).toHaveValue('등대의 불빛을 바라본다.');
});

test('a thought before the first token cannot hide a halted stream or its reconnect action', async ({
  page,
}) => {
  const chat = await openChat(page);
  let reads = 0;
  const thought = '항구를 묘사하고 있어요.';
  const text = '등대가 다시 빛났다.';
  await page.route('**/api/response-streams/main/*', (route) => {
    const taskId = new URL(route.request().url()).pathname.split('/').at(-1);
    reads++;
    if (reads === 2) return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
    return route.fulfill({
      json: {
        taskKind: 'main',
        taskId,
        status: 'running',
        hasMore: false,
        cursor: reads > 2 ? 1 : 0,
        thought: reads === 1 ? thought : '',
        chunks:
          reads === 1
            ? []
            : [{ seq: 1, segment: 0, attemptId: 'writer', offset: text.length, text }],
      },
    });
  });
  await holdFirstTurn(page);
  const pending = page.getByTestId('pending-run');
  const reconnect = pending.getByRole('button', { name: '다시 연결', exact: true });
  await expect(reconnect).toBeVisible();
  await expect(pending).toContainText(thought);
  await reconnect.click();
  await expect(pending.locator('.streaming-text')).toHaveText(text);
  await expect(reconnect).toHaveCount(0);
  expect((await (await page.request.get(`/api/chats/${chat.id}/reader`)).json()).runs).toHaveLength(
    1
  );
});

test('opening-aware flashback labels and a concurrent anchor change survive composer clear', async ({
  page,
}) => {
  const chat = await startNativeBot(page, '등대의 불빛', {
    backgroundHTML: '',
    firstMes: '첫 메시지에서 배를 기다린다.',
    description: '항구의 등대',
    triggerComment: '등대',
    packageId: 'flashback-opening',
    startPrefix: 'flashback-opening',
  });
  for (const [index, request] of ['First light.', 'Morning mist.', 'The boat arrives.'].entries()) {
    await field(page).fill('SYNTHETIC_FIRST: ' + request);
    await button(page, '원문 생성').click();
    await expect(page.getByTestId('source')).toHaveCount(index + 2);
  }
  const path = `/api/chats/${chat.id}`;
  const reader = await (await page.request.get(path + '/reader')).json();
  const [opening, first, second] = reader.reader.navigation as ReaderNavigationItem[];
  expect(opening?.opening).toBe(true);
  expect(first?.number).toBe(1);
  const frame = path + '/narrative-frame';
  async function setAnchor(scene: ReaderNavigationItem) {
    const response = await page.request.put(frame, {
      data: { direction: { timeAnchor: { sourceId: scene.id, sourceHash: scene.sourceHash } } },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await setAnchor(first!);
  await page.reload();
  const banner = page.getByTestId('composer-flashback-banner');
  await expect(banner).toContainText('1장 직후 기준');
  let puts = 0;
  await page.route('**' + frame, async (route) => {
    if (route.request().method() === 'PUT' && ++puts === 1) await setAnchor(second!);
    await route.continue();
  });
  await page.getByTestId('composer-clear-flashback').click();
  await expect(page.getByText(/회상 기준이나 현재 장면이 바뀌어/)).toBeVisible();
  await expect(banner).toContainText('2장 직후 기준');
  expect(puts).toBe(1);
  expect((await (await page.request.get(frame)).json()).direction.timeAnchor.sourceId).toBe(
    second!.id
  );
});
