import { randomUUID } from 'node:crypto';
import {
  navigationAction,
  openChatSettings,
  openSourceActions,
  selectChatSettingsSection,
  selectSettingsSection,
  sourceAction,
} from './ui-navigation.js';
import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
} from './fixtures/browser-viewports.js';
import { fixtureTranscript, postFixtureChat } from './fixtures/chat.js';
import { createReadingChat, isolateReadingPreferences } from './fixtures/personal-workspace.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { ChatOptionState } from '../core/chat-options.js';
import { activityAcknowledgementKey } from '../core/activity-feed.js';
import { splitSourceBlocks } from '../core/source-blocks.js';
import { control, resetControls, startNativeBot } from './fixtures/browser-test.js';
import { captureThemes, visualReview } from './fixtures/visual-review.js';
import { test, expect, type Page, type APIRequestContext, type Request } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import type { Chat, ChatDetail } from '../core/types.js';

async function detail(request: APIRequestContext, id: string): Promise<ChatDetail> {
  return (await request.get(`/api/chats/${id}`)).json();
}
async function newChat(page: Page, title: string): Promise<Chat> {
  const response = await postFixtureChat(page.request, { data: { title } });
  expect(response.ok()).toBeTruthy();
  const chat = (await response.json()) as Chat;
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  return chat;
}
async function sourceDetails(page: Page) {
  await page.getByTestId('source').first().waitFor();
  for (const source of await page.getByTestId('source').all()) {
    const original = source.getByRole('button', { name: '원문 보기', exact: true });
    if (await original.count()) await original.click();
    const trigger = source.getByTestId('turn-activity').locator('.turn-activity-trigger');
    if ((await trigger.count()) && (await trigger.getAttribute('aria-expanded')) !== 'true')
      await trigger.click();
  }
}
async function expectSourceRaw(page: Page, text: string) {
  const source = page.getByTestId('source').first();
  await sourceAction(source, '원문 수정');
  const field = source.getByRole('textbox', { name: '원문 수정 내용', exact: true });
  await expect(field).toHaveValue(text);
  await page.keyboard.press('Escape');
  await expect(field).toBeHidden();
}
async function closeDialog(page: Page) {
  const dialog = page.getByRole('dialog').filter({ visible: true });
  if (await dialog.count()) await page.keyboard.press('Escape');
}
async function send(page: Page, prompt: string) {
  await closeDialog(page);
  await page.getByLabel('다음 장면 요청').fill(prompt);
  const response = page.waitForResponse(
    (r) => /\/api\/chats\/[^/]+\/runs$/.test(r.url()) && r.request().method() === 'POST'
  );
  await page.getByRole('button', { name: '원문 생성', exact: true }).click();
  await response;
}

test.afterEach(resetControls);

async function draftSaved(page: Page, key: string) {
  await expect
    .poll(() => page.evaluate((k) => sessionStorage.getItem('uimori:draft-pointer:' + k), key))
    .toBeTruthy();
}

function responseBarrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function editSceneRequest(page: Page) {
  const scene = page.getByTestId('source').first();
  await scene.getByLabel('요청 및 컨텍스트 메뉴', { exact: true }).click();
  await scene.getByRole('button', { name: '요청 수정', exact: true }).click();
  return scene.getByRole('textbox', { name: '요청 수정 내용', exact: true });
}

for (const [kind, preference, representation, mobile] of [
  ['main', 'translation', 'translation', false],
  ['illustration', 'translation', 'translation', true],
  ['illustration', 'original', 'original', false],
  ['translation', 'original', 'translation', true],
] as const) {
  test(`activity navigation confirms only visible ${kind} with ${preference} preference`, async ({
    page,
    request,
  }) => {
    const empty = await postFixtureChat(request, { data: { title: '바닷가의 편지' } });
    const transcript = await fixtureTranscript(request, await empty.json());
    transcript.entries.push({ request: '', text: 'A letter.', translation: '편지 한 통.' });
    const imported = await request.post('/api/chats/import-transcript', {
      data: { transcript, idempotencyKey: randomUUID() },
    });
    expect(imported.ok()).toBe(true);
    const { chat } = await imported.json();
    const source = (await detail(request, chat.id)).sources[0];
    const key = activityAcknowledgementKey({ kind, id: source.id, generation: 1 });
    const result = {
      chatId: chat.id,
      sourceId: source.id,
      acknowledgementKey: key,
      kind,
      representation: kind === 'translation' ? 'translation' : 'original',
      status: 'completed',
      at: new Date().toISOString(),
      actionable: false,
      canAcknowledge: true,
    };
    const confirmations: string[][] = [];
    const path = `/api/chats/${chat.id}/activity-acknowledgements`;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === path && req.method() === 'POST')
        confirmations.push(req.postDataJSON().keys);
    });
    await page.route('**/api/activity-feed', (route) =>
      route.fulfill({ json: { items: confirmations.length ? [] : [result], running: [] } })
    );
    await page.route('**/api/user-preferences', (route) =>
      route.fulfill({ json: { revision: 1, readingLanguage: preference } })
    );
    await page.addInitScript(
      (value) => localStorage.setItem('uimori:reading-language', value),
      preference
    );
    await page.setViewportSize({
      width: mobile ? MOBILE_WIDTH : DESKTOP_WIDTH,
      height: MOBILE_HEIGHT,
    });
    await page.goto('/');
    if (mobile)
      await page
        .getByRole('button', { name: /^탐색 메뉴/ })
        .first()
        .click();
    await page.getByRole('tab', { name: /^활동,/ }).click();
    const link = page.locator('.activity-nav-link').filter({ has: page.locator('.is-success') });
    await expect(link).toBeVisible();
    const hidden = await page.addStyleTag({
      content: '[data-testid="source"] { display: none !important }',
    });
    await link.click();
    const scene = page.getByTestId('source');
    await expect(scene).toHaveAttribute('data-representation', representation);
    const explicit = kind === 'translation' ? 'translation' : null;
    expect(new URL(page.url()).searchParams.get('mode')).toBe(explicit);
    expect(
      await page.evaluate((id) => sessionStorage.getItem('reader-mode:' + id), source.id)
    ).toBe(explicit);
    await expect(scene).not.toBeInViewport();
    expect(confirmations).toEqual([]);
    await hidden.evaluate((node) => {
      node.parentNode?.removeChild(node);
    });
    await expect(scene).toBeInViewport();
    await expect.poll(() => confirmations, { timeout: 4500 }).toEqual([[key]]);
    await expect.poll(async () => (await request.get(path)).json()).toMatchObject({ keys: [key] });
    if (!mobile) {
      await navigationAction(page, '서재');
      await expect(scene).toHaveCount(0);
      await page
        .locator(`.activity-nav-chat-row[data-chat-id="${chat.id}"] .activity-nav-link`)
        .click();
      await expect(scene).toHaveAttribute('data-representation', representation);
    }
    for (const mode of representation === 'translation'
      ? ['원문 보기', '번역 보기']
      : ['번역 보기', '원문 보기']) {
      await scene.getByRole('button', { name: mode, exact: true }).click();
    }
    await expect(scene).toHaveAttribute('data-representation', representation);
    expect(confirmations).toEqual([[key]]);
  });
}

test('reading defaults switch open scenes at the current paragraph and preserve tab choices', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '등대 일지' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  const paragraphs = (label: string, repeat: number) =>
    Array.from(
      { length: 35 },
      (_, index) => `${label} ${index}. ${'바다에 등불이 비쳤다. '.repeat(repeat)}`
    ).join('\n\n');
  transcript.entries.push(
    { request: '', text: 'Opening', translation: '첫 장면' },
    { request: '하루 전', text: paragraphs('Day', 1), translation: paragraphs('어제', 8) },
    { request: '오늘', text: paragraphs('Page', 1), translation: paragraphs('기록', 8) },
    { request: '내일', text: 'Tomorrow', translation: null }
  );
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();
  await page.route('**/api/user-preferences', (route) => route.fulfill({ json: { revision: 0 } }));
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 820 });
  await page.goto(`/?chat=${chat.id}`);
  const scenes = page.getByTestId('source');
  const pinned = scenes.first();
  await pinned.getByRole('button', { name: '원문 보기', exact: true }).click();
  const scene = scenes.nth(2);
  const passage = scene.locator('p').filter({ hasText: /^기록 14\./ });
  await expect(passage).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await passage.evaluate((node) => node.scrollIntoView({ block: 'start', behavior: 'instant' }));
  await expect(passage).toBeInViewport();
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '읽기 설정');
  const group = page.getByRole('radiogroup', { name: '원고의 기본 보기', exact: true });
  await group.getByRole('radio', { name: '원문' }).click();
  await expect(scene).toHaveAttribute('data-representation', 'original');
  await expect(scene.locator('p').filter({ hasText: /^Page 14\./ })).toBeInViewport();
  await group.getByRole('radio', { name: '한국어 번역' }).click();
  await expect(scene).toHaveAttribute('data-representation', 'translation');
  await expect(passage).toBeInViewport();
  await expect(pinned).toHaveAttribute('data-representation', 'original');
  await expect(scenes.last()).toHaveAttribute('data-representation', 'original');
  expect(
    await scene.evaluate((node) => sessionStorage.getItem('reader-mode:' + node.dataset.sourceId))
  ).toBeNull();
});

test('reading language sync defers only the scene being edited', async ({ page, request }) => {
  const { chat } = await createReadingChat(request, '편집 중 읽기 설정 동기화', 2);
  await page.goto(`/?chat=${chat.id}`);
  const scenes = page.getByTestId('source');
  const editing = scenes.last();
  await editing.getByRole('button', { name: '번역 수정', exact: true }).click();
  const field = editing.getByRole('textbox', { name: '번역 수정 내용' });
  await field.fill('아직 저장하지 않은 번역');
  await page.evaluate(() => {
    const key = 'uimori:reading-language';
    localStorage.setItem(key, 'original');
    window.dispatchEvent(
      new StorageEvent('storage', { key, storageArea: localStorage, newValue: 'original' })
    );
  });
  await expect(scenes.first()).toHaveAttribute('data-representation', 'original');
  await expect(editing).toHaveAttribute('data-representation', 'translation');
  await expect(field).toHaveValue('아직 저장하지 않은 번역');
  await editing.getByRole('button', { name: '편집 취소', exact: true }).click();
  await page.getByRole('button', { name: '초안 버리고 닫기', exact: true }).click();
  await expect(editing).toHaveAttribute('data-representation', 'original');
});

test('reading positions and mode links restore an explicit view over the default', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '다른 기기에서 읽던 장면', 1);
  const sourceId = chat.headRevision!;
  const saved = await request.put(`/api/chats/${chat.id}/reading-position`, {
    data: { clientId: randomUUID(), target: { sourceId, representation: 'original' } },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  const url = `/?chat=${chat.id}&source=${sourceId}`;
  await page.goto(url);
  const scene = page.getByTestId('source');
  await expect(scene).toHaveAttribute('data-representation', 'translation');
  await page.getByRole('button', { name: '다른 기기에서 이어 읽기' }).click();
  await expect(scene).toHaveAttribute('data-representation', 'original');
  expect(new URL(page.url()).searchParams.get('mode')).toBe('original');
  await page.goto(url + '&mode=translation');
  await expect(scene).toHaveAttribute('data-representation', 'translation');
  await page.goto(url + '&mode=original');
  await expect(scene).toHaveAttribute('data-representation', 'original');
});

test('standalone manuscript shows the opening and edits its request without a run', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '직접 작성한 원고' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  transcript.entries.push(
    { request: '', text: '문이 열렸다.', translation: null },
    { request: '안으로 들어간다.', text: '안은 조용했다.', translation: null }
  );
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();
  await page.goto(`/?chat=${chat.id}`);
  const scenes = page.getByTestId('source');
  await expect(scenes).toHaveCount(2);
  await expect(scenes.first().getByText('첫 메시지', { exact: true })).toBeVisible();
  await expect(scenes.first().getByTestId('source-request')).toHaveCount(0);
  const second = scenes.nth(1);
  await expect(second.getByTestId('source-request')).toHaveText('안으로 들어간다.');
  await second.getByLabel('요청 및 컨텍스트 메뉴', { exact: true }).click();
  await second.getByRole('button', { name: '요청 수정', exact: true }).click();
  await second.getByLabel('요청 수정 내용').fill('안으로 살며시 들어간다.');
  await second.getByRole('button', { name: '입력 저장', exact: true }).click();
  await expect(second.getByTestId('source-request')).toHaveText('안으로 살며시 들어간다.');
  await page.reload();
  await expect(second.getByTestId('source-request')).toHaveText('안으로 살며시 들어간다.');
  await expect(second.getByText('수정 전 입력 보기', { exact: true })).toBeVisible();
  expect((await detail(request, chat.id)).runs).toHaveLength(0);
});

test('request edit compares the revision captured before another tab saved, including after reload', async ({
  page,
  context,
}) => {
  const chat = await newChat(page, '두 탭에서 고친 요청');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  const editor = await editSceneRequest(page);
  const original = (await detail(page.request, chat.id)).sources[0];
  const mine = '이 탭에서 편집한 요청';
  await editor.fill(mine);
  await draftSaved(page, 'uimori:text-draft:' + original.id + ':request');
  const other = await context.newPage();
  const save = async (text: string) => {
    const field = await editSceneRequest(other);
    await field.fill(text);
    await other.getByRole('button', { name: '입력 저장', exact: true }).click();
    await expect(field).toBeHidden();
    await expect(other.getByTestId('source-request')).toHaveText(text);
  };
  const sent: number[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/scene-context') && r.method() === 'PATCH')
      sent.push(r.postDataJSON().expectedRevision);
  });
  try {
    await other.goto('/?chat=' + chat.id);
    await save('첫 저장본');
    const compare = page.getByRole('button', { name: '저장 충돌 확인', exact: true });
    await expect(compare).toBeVisible();
    await expect(editor).toHaveValue(mine);
    await page.reload();
    await expect(await editSceneRequest(page)).toHaveValue(mine);
    await compare.click();
    const dialog = page.getByRole('alertdialog', { name: '요청 수정 충돌' });
    await expect(dialog).toContainText('첫 저장본');
    expect(sent).toEqual([]);
    await save('두 번째 저장본');
    await dialog.getByRole('button', { name: '내 초안으로 덮어쓰기' }).click();
    await expect(dialog).toContainText('두 번째 저장본');
    expect(sent).toEqual([1]);
    await dialog.getByRole('button', { name: '현재 입력 유지' }).click();
    await expect(editor).toHaveValue(mine);
    await compare.click();
    await dialog.getByRole('button', { name: '내 초안으로 덮어쓰기' }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByTestId('source-request')).toHaveText(mine);
    expect(sent).toEqual([1, 2]);
    const result = await detail(page.request, chat.id);
    expect(result.sources.map((s) => [s.id, s.hash])).toEqual([[original.id, original.hash]]);
    expect(result.runs).toHaveLength(1);
  } finally {
    await other.close();
  }
});

test('request edit keeps a newer saved request and my draft when the first PATCH acknowledgement arrives late', async ({
  page,
}) => {
  const chat = await newChat(page, '저장 확인 역순');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  const editor = await editSceneRequest(page);
  const source = (await detail(page.request, chat.id)).sources[0];
  const path = '/api/sources/' + source.id + '/scene-context';
  const release = responseBarrier();
  const committed = responseBarrier();
  await page.route('**' + path, async (route) => {
    const response = await route.fetch();
    committed.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await editor.fill('먼저 저장한 요청');
    await page.getByRole('button', { name: '입력 저장', exact: true }).click();
    await committed.promise;
    const response = await page.request.patch(path, {
      data: { expectedRevision: 1, requestText: '더 최근의 요청', sceneEnabled: false },
    });
    expect(response.ok()).toBe(true);
    await expect(page.getByText('컨텍스트에서 제외됨', { exact: true })).toBeVisible();
    release.resolve();
    const dialog = page.getByRole('alertdialog', { name: '요청 수정 충돌' });
    await expect(dialog.locator('del')).toContainText(['더', '최근의']);
    await expect(dialog.locator('ins')).toContainText(['먼저', '저장한']);
    await expect(editor).toHaveValue('먼저 저장한 요청');
    await dialog.getByRole('button', { name: '저장본 불러오기' }).click();
    await expect(page.getByTestId('source-request')).toHaveText('더 최근의 요청');
    await page.reload();
    await expect(await editSceneRequest(page)).toHaveValue('더 최근의 요청');
  } finally {
    release.resolve();
  }
});

test('request edit preserves unverified draft text after a failed write and clears only on confirmation', async ({
  page,
}) => {
  const chat = await newChat(page, '기존 요청 초안');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  const source = (await detail(page.request, chat.id)).sources[0];
  const key = 'uimori:text-draft:' + source.id + ':request';
  const draftText = '{"text":"이 문자열 전체가 초안이에요","expectedRevision":0}';
  const storedPayload = JSON.stringify({
    text: draftText,
    expectedRevision: null,
    chatId: chat.id,
  });
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [key, storedPayload]);
  const field = await editSceneRequest(page);
  await expect(field).toHaveValue(draftText);
  const compare = page.getByRole('button', { name: '저장 충돌 확인', exact: true });
  await compare.click();
  const overwrite = page.getByRole('button', { name: '내 초안으로 덮어쓰기' });
  const endpoint = '**/sources/' + source.id + '/scene-context';
  await page.route(
    endpoint,
    (route) => route.fulfill({ status: 503, json: { error: 'Unavailable' } }),
    { times: 1 }
  );
  await overwrite.click();
  await expect(field).toBeEnabled();
  await expect(field).toHaveValue(draftText);
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe(storedPayload);
  const updated = '이전 초안에서 이어 쓴 입력';
  await field.fill(updated);
  await draftSaved(page, key);
  await page.reload();
  await expect(await editSceneRequest(page)).toHaveValue(updated);
  await compare.click();
  await overwrite.click();
  await expect(page.getByTestId('source-request')).toHaveText(updated);
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBeNull();
});
test('request edit distinguishes a saved PATCH from a failed reader refresh', async ({ page }) => {
  const chat = await newChat(page, '저장 후 읽기 실패');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  const field = await editSceneRequest(page);
  const text = '저장 확인을 받은 문장';
  await field.fill(text);
  const path = '**/api/chats/' + chat.id + '/reader*';
  await page.route(path, (route) =>
    route.fulfill({ status: 503, json: { error: 'Synthetic interrupted refresh' } })
  );
  await page.getByRole('button', { name: '입력 저장', exact: true }).click();
  await expect(page.getByTestId('source-request')).toHaveText(text);
  await expect(field).toBeHidden();
  await page.unroute(path);
  await page.reload();
  await expect(page.getByTestId('source-request')).toHaveText(text);
  await expect(await editSceneRequest(page)).toHaveValue(text);
  await expect(page.getByRole('button', { name: '입력 저장', exact: true })).toBeVisible();
});

test('a scene excluded from the model stays readable after reload and can be included again', async ({
  page,
}) => {
  const chat = await newChat(page, '문맥에서 제외한 장면');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  const scene = page.getByTestId('source').first();
  const body = scene.getByTestId('source-text');
  await expect(body).toBeVisible();
  const before = (await detail(page.request, chat.id)).sources[0];
  const toggle = async (name: string) => {
    await scene.getByLabel('요청 및 컨텍스트 메뉴', { exact: true }).click();
    await scene.getByRole('button', { name, exact: true }).click();
  };
  const badge = scene.getByText('컨텍스트에서 제외됨', { exact: true });
  await toggle('장면을 컨텍스트에서 제외');
  await expect(badge).toBeVisible();
  await page.reload();
  await expect(badge).toBeVisible();
  await expect(body).toBeVisible();
  await toggle('장면을 컨텍스트에 포함');
  await expect(badge).toBeHidden();
  await expect(body).toBeVisible();
  const after = await detail(page.request, chat.id);
  expect(after.sources.map(({ id, hash }) => [id, hash])).toEqual([[before.id, before.hash]]);
});

test('rewrite keeps the scene draft across dismissal and reload and submits the latest text once', async ({
  page,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  const chat = await newChat(page, '편지를 다시 쓰기');
  await send(page, '창가에 놓인 편지를 읽는다.');
  const scene = page.getByTestId('source').last();
  await expect(scene).toBeVisible();
  const dialog = page.getByRole('dialog', { name: '다시 쓰기', exact: true });
  const field = dialog.getByRole('textbox', { name: '다시 쓸 요청' });
  const submitted: Request[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (
      req.method() === 'POST' &&
      (path === `/api/chats/${chat.id}/runs` || /^\/api\/runs\/[^/]+\/retry$/.test(path))
    )
      submitted.push(req);
  });
  await scene.getByLabel('다시 쓰기', { exact: true }).click();
  await expect(field).toHaveValue('창가에 놓인 편지를 읽는다.');
  await field.clear();
  const replace = dialog.getByRole('button', { name: '다시 쓰기', exact: true });
  await expect(replace).toBeDisabled();
  const draft = '편지를 접어 주머니에 넣고, 저녁 햇살 아래로 걸어간다.';
  await field.fill(draft);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.reload();
  await scene.getByLabel('다시 쓰기', { exact: true }).click();
  await expect(field).toHaveValue(draft);
  expect(submitted).toHaveLength(0);
  const finalText = draft + ' 처음으로 뒤를 돌아본다.';
  await field.fill(finalText);
  await replace.click();
  await expect(dialog).toBeHidden();
  expect(submitted).toHaveLength(1);
  expect(submitted[0].postDataJSON()).toMatchObject({ request: finalText, mode: 'replace' });
});

test('draft recovery preserves long scene edits across two tabs and a save', async ({
  page,
  context,
}) => {
  const chat = await newChat(page, '두 탭의 원고');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  const first = (await detail(page.request, chat.id)).sources[0];
  const key = 'uimori:text-draft:' + first.id + ':original';
  const openEditor = async (p: Page) => {
    const scene = p.getByTestId('source').first();
    await expect(scene).toBeVisible();
    const original = scene.getByRole('button', { name: '원문 보기', exact: true });
    if (await original.isVisible()) await original.click();
    await sourceAction(scene, '원문 수정');
    return scene.getByRole('textbox', { name: '원문 수정 내용', exact: true });
  };
  const editor = await openEditor(page);
  await editor.fill('이 탭에서 저장할 원고');
  await draftSaved(page, key);
  const other = await context.newPage();
  try {
    await other.goto('/?chat=' + chat.id);
    const otherEditor = await openEditor(other);
    await expect(otherEditor).toHaveValue(first.text);
    const long = ('다른 탭에서 쓰던 원고 '.repeat(65) + '\n').repeat(600);
    await otherEditor.fill(long);
    await draftSaved(other, key);
    await page.getByRole('button', { name: '원문 저장', exact: true }).click();
    await expect(editor).toBeHidden();
    await other.reload();
    await other.getByTestId('unsaved-original-draft-badge').click();
    await expect(other.getByRole('textbox', { name: '원문 수정 내용' })).toHaveValue(long);
    await expect(other.getByText('편집 중 저장된 내용이 바뀌었어요.')).toBeVisible();
  } finally {
    await other.close();
  }
});

test('long scene editing keeps the last passage, the selection and the reader position while comparing', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '관측 일지의 번역' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  const lines = Array.from(
    { length: 180 },
    (_, i) => `제${i + 1}일. 항구의 밤이 지나고 안개가 걷혔다.`
  );
  const text = lines.map((_, i) => `Day ${i + 1}. The mist lifted from the harbor.`).join('\n\n');
  const translation = lines.join('\n\n');
  transcript.entries.push({ request: '관측 기록', text, translation });
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.getByTestId('source');
  const edit = scene.getByRole('button', { name: '번역 수정', exact: true });
  const field = scene.getByRole('textbox', { name: '번역 수정 내용' });
  const side = scene.getByRole('textbox', { name: '원문 대조 내용' });
  const save = scene.getByRole('button', { name: '번역 저장', exact: true });
  await scene.getByTestId('translation-text').getByText(lines.at(-1)!, { exact: true }).waitFor();
  await edit.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(translation);
  const cursor = () => field.evaluate((node) => (node as HTMLTextAreaElement).selectionStart);
  expect(await cursor()).toBeGreaterThan(translation.indexOf(lines[150]));
  const position = () => field.evaluate((node) => node.scrollTop / node.scrollHeight);
  expect(await position()).toBeGreaterThan(0.8);
  expect((await field.boundingBox())!.height).toBeGreaterThan(768 / 2);
  await field.press('Shift+End');
  const selected = () =>
    field.evaluate((node) => {
      const field = node as HTMLTextAreaElement;
      return field.value.slice(field.selectionStart, field.selectionEnd);
    });
  const excerpt = await selected();
  expect(excerpt.length).toBeGreaterThan(0);
  await scene.getByRole('button', { name: '원문 대조', exact: true }).click();
  await expect(side).toHaveValue(text);
  await expect(side).toHaveAttribute('readonly', '');
  expect((await side.boundingBox())!.x).toBeGreaterThan((await field.boundingBox())!.x);
  expect(await selected()).toBe(excerpt);
  expect(await position()).toBeGreaterThan(0.8);
  await page.keyboard.press('Escape');
  await expect(side).toBeHidden();
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(edit).toBeFocused();
  await expect(
    scene.getByTestId('translation-text').getByText(lines.at(-1)!, { exact: true })
  ).toBeInViewport();
  await page.setViewportSize({ width: 360, height: 740 });
  await edit.click();
  await expect(field).toBeFocused();
  expect((await field.boundingBox())!.height).toBeGreaterThan(740 / 2);
  await scene.getByRole('button', { name: '원문 대조', exact: true }).click();
  expect((await side.boundingBox())!.y).toBeGreaterThan((await field.boundingBox())!.y);
  await expect(save).toBeInViewport();
  await page.keyboard.press('Escape');
  await field.press('Control+End');
  await page.keyboard.insertText(' 다시 닻을 올렸다.');
  await expect(scene.getByText('미저장', { exact: true })).toBeVisible();
  await save.click();
  await expect(field).toBeHidden();
  await expect(scene.getByTestId('translation-text')).toContainText('다시 닻을 올렸다.');
  expect((await detail(request, chat.id)).sources[0].text).toBe(text);
});

test('draft recovery distinguishes temporary storage from memory when storage fills', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const chat = await newChat(page, '공간이 부족한 작업실');
  const input = page.getByLabel('다음 장면 요청');
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (Array.isArray(key) && key[0] === 'draft')
        throw new DOMException('full', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
  await input.fill('탭에서 복구할 초안');
  await expect(page.getByText(/초안을 이 탭에만/)).toBeVisible();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('draft:')) throw new DOMException('full', 'QuotaExceededError');
      return set.call(this, key, value);
    };
  });
  await input.fill('저장 실패 후에도 남아야 하는 내용');
  await expect(page.getByText(/초안을 보관하지 못했어요/)).toBeVisible();
  await expect(input).toHaveValue('저장 실패 후에도 남아야 하는 내용');
  expect(await page.evaluate((key) => sessionStorage.getItem(key), 'draft:' + chat.id)).toBe(
    '탭에서 복구할 초안'
  );
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('draft-failed-desktop.png') });
    await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
    await expect(page.getByText(/초안을 보관하지 못했어요/)).toBeInViewport();
    await page.screenshot({ path: info.outputPath('draft-failed-mobile.png') });
  }
});

test('draft recovery loads legacy text and clears only the submitted tab', async ({
  page,
  context,
}) => {
  const chat = await newChat(page, '이전 초안 복구');
  const key = 'draft:' + chat.id;
  const input = page.getByLabel('다음 장면 요청');
  await page.evaluate((k) => localStorage.setItem(k, '예전 초안'), key);
  await page.reload();
  await expect(input).toHaveValue('예전 초안');
  await input.fill('현재 입력');
  await draftSaved(page, key);
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBeNull();
  const other = await context.newPage();
  try {
    await other.goto('/?chat=' + chat.id);
    const second = other.getByLabel('다음 장면 요청');
    await expect(second).toHaveValue('');
    await second.fill('다른 탭의 초안');
    await draftSaved(other, key);
    await send(page, 'SYNTHETIC_FIRST: Main tab.');
    await expect(page.getByTestId('source')).toHaveCount(1);
    await other.reload();
    await expect(second).toHaveValue('다른 탭의 초안');
  } finally {
    await other.close();
  }
});

test('queued send returns text on settings change and is not adopted by another tab', async ({
  page,
  context,
  request,
}) => {
  const chat = await newChat(page, '예약 기준 변경');
  await control(request, 'hold', { barrier: 'run' });
  await send(page, 'SYNTHETIC_FIRST: First turn.');
  const input = page.getByLabel('다음 장면 요청');
  await expect(input).toHaveValue('');
  await input.fill('아직 보내면 안 되는 문장');
  await page.getByRole('button', { name: '다음 요청으로 예약' }).click();
  await expect(page.getByRole('group', { name: '예약한 다음 요청' })).toBeVisible();
  const other = await context.newPage();
  try {
    await other.goto('/?chat=' + chat.id);
    await expect(other.getByLabel('다음 장면 요청')).toHaveValue('');
    const response = await request.patch('/api/chats/' + chat.id + '/settings', {
      data: { ...chat.settings, expectedSettingsRevision: chat.settingsRevision, maxCalls: 6 },
    });
    expect(response.ok()).toBe(true);
  } finally {
    await other.close();
  }
  await control(request, 'release', { barrier: 'run' });
  await expect(input).toHaveValue('아직 보내면 안 되는 문장');
  await expect(page.getByText(/예약한 요청을 보내지 않고|예약했던 요청을 입력창/)).toBeVisible();
  expect((await detail(request, chat.id)).runs).toHaveLength(1);
});

test('queued send submits exactly once when the reserved settings stay current', async ({
  page,
  request,
}) => {
  const chat = await newChat(page, '다음 장면 자동 전송');
  await control(request, 'hold', { barrier: 'run' });
  await send(page, 'SYNTHETIC_FIRST: The first scene.');
  const input = page.getByLabel('다음 장면 요청');
  await expect(input).toHaveValue('');
  const next = 'SYNTHETIC_SECOND: The next scene.';
  await input.fill(next);
  await page.getByRole('button', { name: '다음 요청으로 예약' }).click();
  await expect(page.getByRole('group', { name: '예약한 다음 요청' })).toBeVisible();
  await input.fill('그 다음 장면을 위한 초안');
  await control(request, 'release', { barrier: 'run' });
  await expect(page.getByTestId('source')).toHaveCount(2);
  await expect(input).toHaveValue('그 다음 장면을 위한 초안');
  const story = await detail(request, chat.id);
  expect(story.runs).toHaveLength(2);
  expect(story.runs.filter((run) => run.request === next)).toHaveLength(1);
});

async function openTaskHistory(page: Page) {
  await page.locator('.chat-menu > summary').click();
  await page.getByRole('button', { name: '작업 현황', exact: true }).click();
  return page.getByRole('dialog', { name: '작업 현황', exact: true });
}

test('translation task history counts a failed or running translation once with its completed run', async ({
  page,
  request,
}) => {
  const chat = await newChat(page, '번역 작업 현황');
  await control(request, 'fail-next', { point: 'translation', chatId: chat.id });
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  await page.getByRole('button', { name: '번역 생성', exact: true }).click();
  await expect(page.getByTestId('scene-representation-control')).toContainText('번역 다시 시도');
  const panel = await openTaskHistory(page);
  const issue = panel.getByRole('radio', { name: /확인 필요/ });
  const running = panel.getByRole('radio', { name: /진행 중/ });
  const row = panel.getByTestId('run');
  await expect(issue).toContainText('1');
  await expect(panel.getByRole('radio', { name: /전체/ })).toContainText('1');
  await issue.click();
  await expect(row).toHaveCount(1);
  await expect(row.getByText('본문 완료', { exact: true })).toBeVisible();
  await expect(row.getByText('번역 실패', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: '자세히 보기' }).click();
  await control(request, 'hold', { barrier: 'translation' });
  try {
    await row.getByRole('button', { name: '현재 설정으로 번역 다시 시도' }).click();
    await expect(running).toContainText('1');
    await expect(issue).toContainText('0');
    await expect(row).toHaveCount(0);
    await running.click();
    await expect(row).toContainText(/번역 (대기|진행 중)/);
  } finally {
    await control(request, 'release', { barrier: 'translation' });
  }
  await panel.getByRole('radio', { name: /전체/ }).click();
  await expect(row).toContainText('번역 완료');
  await expect(running).toContainText('0');
});

test('translation task history includes scenes without a writing run', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '직접 추가한 장면의 번역' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  transcript.entries.push({ request: '편지를 본다.', text: 'A letter.', translation: null });
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok()).toBeTruthy();
  const { chat } = await imported.json();
  await control(request, 'fail-next', { point: 'translation', chatId: chat.id });
  await page.goto(`/?chat=${chat.id}`);
  await page.getByRole('button', { name: '번역 생성', exact: true }).click();
  await expect(page.getByTestId('scene-representation-control')).toContainText('번역 다시 시도');
  const panel = await openTaskHistory(page);
  await panel.getByRole('radio', { name: /확인 필요/ }).click();
  await expect(panel.getByTestId('run')).toHaveCount(0);
  const translations = panel.getByRole('region', { name: '번역 작업 기록' });
  await expect(translations).toContainText('번역 실패');
  const jobReads: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/jobs\/[^/]+$/.test(request.url())) jobReads.push(request.url());
  });
  await translations.getByRole('button', { name: '자세히 보기' }).click();
  await expect(
    translations.getByRole('button', { name: '현재 설정으로 번역 다시 시도' })
  ).toBeVisible();
  const job = translations.getByTestId('job-translation');
  await job.getByText('보조 작업의 실제 입력과 도구').click();
  await expect(job.locator('pre')).toContainText((await job.getAttribute('data-job-id')) as string);
  expect(jobReads).toHaveLength(1);
  await translations.getByRole('button', { name: '원고 읽기' }).click();
  await expect(panel).toBeHidden();
});

test('unified tasks panel absorbs acknowledgements, activity focus, sidebar sync, and mobile escape', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const chatA = await newChat(page, '통합 작업 현황 A');
  await control(request, 'fail-next', { point: 'translation', chatId: chatA.id });
  await send(page, 'SYNTHETIC_FIRST: Fog drifts across the harbor.');
  await page.getByRole('button', { name: '번역 생성', exact: true }).click();
  await expect(page.getByTestId('scene-representation-control')).toContainText('번역 다시 시도');

  // Chat menu exposes only the unified "작업 현황" entry (no duplicate "작업 알림").
  await page.locator('.chat-menu > summary').click();
  await expect(page.getByRole('button', { name: '작업 현황', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '작업 알림', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Clicking the bottom ActivityBar opens "작업 현황" directly on "확인 필요" with the failed item expanded.
  const activityDetailsBtn = page.getByRole('button', { name: '작업 상세 보기' });
  await expect(activityDetailsBtn).toBeVisible();
  await activityDetailsBtn.click();
  const panel = page.getByRole('dialog', { name: '작업 현황', exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button', { name: '작업 알림', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('radio', { name: /확인 필요/ })).toBeChecked();
  const row = panel.getByTestId('run').first();
  await expect(row).toHaveAttribute('data-focused', 'true');
  await expect(row).toHaveAttribute('data-unacknowledged', 'true');
  await expect(row.getByRole('button', { name: '접기', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true'
  );

  // Escape closes the modal cleanly and restores focus.
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(activityDetailsBtn).toBeFocused();

  // Switch to another chat, then click Chat A's actionable alert from sidebar "활동" tab.
  const chatB = await newChat(page, '통합 작업 현황 B');
  expect(chatB.id).not.toBe(chatA.id);
  const activityTab = page.getByRole('tab', { name: /^활동, 미확인 채팅 \d+개$/ });
  await expect(activityTab).toBeVisible();
  await activityTab.click();
  const actionableLink = page
    .locator('.activity-nav-entry.is-actionable .activity-nav-link')
    .filter({ hasText: '통합 작업 현황 A' });
  await expect(actionableLink).toBeVisible();
  await actionableLink.click();

  // Opens Chat A and focuses the failed task in unified "작업 현황".
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('통합 작업 현황 A');
  await expect(panel.getByRole('radio', { name: /확인 필요/ })).toBeChecked();
  const focusedRow = panel.getByTestId('run').first();
  await expect(focusedRow).toHaveAttribute('data-focused', 'true');
  await expect(focusedRow).toHaveAttribute('data-unacknowledged', 'true');

  // Acknowledging clears unread markers, ActivityBar, and sidebar actionable entry while preserving history.
  await focusedRow.getByRole('button', { name: '확인', exact: true }).click();
  await expect(focusedRow).not.toHaveAttribute('data-unacknowledged', 'true');
  await expect(focusedRow).toContainText('확인됨');
  await expect(panel.getByRole('button', { name: /^모두 확인/ })).toHaveCount(0);
  await expect(page.getByTestId('activity-status')).toHaveCount(0);
  await expect(actionableLink).toHaveCount(0);
  await expect(focusedRow).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  // Verify mobile viewport opens without horizontal overflow and closes with Escape.
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.locator('.chat-menu > summary').click();
  await page.getByRole('button', { name: '작업 현황', exact: true }).click();
  await expect(panel).toBeVisible();
  const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(overflow).toBeLessThanOrEqual(2);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('unified tasks panel recovers uncertain requests with later and confirm actions', async ({
  page,
}) => {
  const chat = await newChat(page, '불확실 요청 복구');
  const keys: string[] = [];
  await page.route(`**/api/chats/${chat.id}/runs`, (route) => {
    keys.push(route.request().postDataJSON().idempotencyKey);
    return keys.length === 1 ? route.abort('connectionreset') : route.continue();
  });

  await page.getByLabel('다음 장면 요청').fill('SYNTHETIC_FIRST: An uncertain lantern glows.');
  await page.getByRole('button', { name: '원문 생성', exact: true }).click();

  const activityDetailsBtn = page.getByRole('button', { name: '작업 상세 보기' });
  await expect(activityDetailsBtn).toBeVisible();
  await activityDetailsBtn.click();

  const panel = page.getByRole('dialog', { name: '작업 현황', exact: true });
  await expect(panel).toBeVisible();
  const requestCard = panel.getByTestId('activity-request-notice');
  await expect(requestCard).toBeVisible();
  await expect(requestCard).toContainText('장면 생성 요청');
  await expect(requestCard.getByRole('button', { name: '접수 확인', exact: true })).toBeVisible();

  // "나중에" hides the bottom ActivityBar and closes the dialog while preserving recovery.
  await requestCard.getByRole('button', { name: '나중에', exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByTestId('activity-status')).toHaveCount(0);

  // Reopening "작업 현황" from chat menu still shows the uncertain request and recovers with the same key.
  await openTaskHistory(page);
  await expect(requestCard).toBeVisible();
  await requestCard.getByRole('button', { name: '접수 확인', exact: true }).click();
  await expect(requestCard).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('source')).toHaveCount(1);
  expect(keys).toEqual([keys[0], keys[0]]);
});

test('unified tasks panel preserves partial run accept, translation candidate accept, and illustration reconcile', async ({
  page,
}) => {
  const chat = await newChat(page, '통합 작업 복구 액션');
  await send(page, 'SYNTHETIC_FIRST: A quiet shore.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  const current = await detail(page.request, chat.id);
  const source = current.sources[0];
  const now = new Date().toISOString();
  const partialRunId = 'run-partial-test';
  const candidateJobId = 'job-candidate-test';
  const illId = 'ill-comfy-test';

  const calls: string[] = [];
  await page.route(`**/api/chats/${chat.id}/reader-runs`, (route) =>
    route.fulfill({
      json: [
        {
          id: partialRunId,
          chatId: chat.id,
          parentRevision: source.id,
          settingsRevision: current.chat.settingsRevision,
          sourceRevision: null,
          request: '부분 응답 요청',
          status: 'partial',
          error: 'AUXILIARY_PROVIDER_PARTIAL',
          partialText:
            '여기까지 생성된 충분히 긴 본문입니다. 파도가 부두에 부딪히는 소리가 밤공기를 채웠다.',
          canAcceptPartial: true,
          snapshot: {},
          usage: { modelCalls: 1, inputTokens: 100, outputTokens: 80, costUsd: 0 },
          createdAt: now,
          updatedAt: now,
        },
      ],
    })
  );
  await page.route(`**/api/runs/${partialRunId}`, (route) =>
    route.fulfill({
      json: {
        id: partialRunId,
        chatId: chat.id,
        parentRevision: source.id,
        settingsRevision: current.chat.settingsRevision,
        sourceRevision: null,
        request: '부분 응답 요청',
        status: 'partial',
        error: 'AUXILIARY_PROVIDER_PARTIAL',
        partialText:
          '여기까지 생성된 충분히 긴 본문입니다. 파도가 부두에 부딪히는 소리가 밤공기를 채웠다.',
        snapshot: {
          chatId: chat.id,
          parentRevision: source.id,
          settingsRevision: 1,
          settings: current.chat.settings,
          request: '부분 응답 요청',
          history: [],
          resources: [],
        },
        usage: { modelCalls: 1, inputTokens: 100, outputTokens: 80, costUsd: 0 },
        inputs: [],
        toolEvents: [],
      },
    })
  );
  await page.route(`**/api/chats/${chat.id}/jobs`, (route) =>
    route.fulfill({
      json: [
        {
          id: candidateJobId,
          sourceRevision: source.id,
          kind: 'translation',
          status: 'failed',
          attempt: 1,
          error: 'TRANSLATION_REFUSAL_CHECK_FAILED',
        },
      ],
    })
  );
  await page.route(`**/api/jobs/${candidateJobId}`, (route) =>
    route.fulfill({
      json: {
        id: candidateJobId,
        chatId: chat.id,
        sourceRevision: source.id,
        sourceHash: source.hash,
        kind: 'translation',
        status: 'failed',
        attempt: 1,
        revision: 1,
        error: 'TRANSLATION_REFUSAL_CHECK_FAILED',
        judgmentRecoveryAvailable: true,
        result: {
          sourceRevision: source.id,
          sourceHash: source.hash,
          mock: false,
          judgmentPending: true,
          text: '고요한 해변의 밤이었다.',
        },
      },
    })
  );
  await page.route(`**/api/chats/${chat.id}/activities?**`, (route) =>
    route.fulfill({
      json: {
        illustrationCounts: { all: 1, running: 0, issue: 1 },
        items: [
          {
            id: illId,
            kind: 'illustration',
            status: 'failed',
            generation: 1,
            sourceRevision: source.id,
            sourceHash: source.hash,
            error: 'COMFYUI_TIMEOUT',
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            finishedAt: now,
            summary: { subject: '등대 앞 장면', generator: 'comfyui', illustrationTask: 'render' },
          },
        ],
        nextCursor: null,
      },
    })
  );
  await page.route(`**/api/illustrations/${illId}`, (route) =>
    route.fulfill({
      json: {
        id: illId,
        chatId: chat.id,
        sourceRevision: source.id,
        sourceHash: source.hash,
        origin: 'manual',
        status: 'failed',
        generator: 'comfyui',
        attempt: 1,
        generation: 1,
        error: 'COMFYUI_TIMEOUT',
        images: [],
        createdAt: now,
        updatedAt: now,
        diagnostic: {
          code: 'COMFYUI_TIMEOUT',
          stage: 'generate',
          retries: [],
          comfyui: { promptId: 'prompt-comfy-1', nodeErrors: [] },
        },
      },
    })
  );
  await page.route(`**/api/illustrations/${illId}/reconcile`, (route) => {
    calls.push('reconcile');
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(`**/api/jobs/${candidateJobId}/accept-translation`, (route) => {
    calls.push('accept-translation');
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(`**/api/runs/${partialRunId}/accept-partial`, (route) => {
    calls.push('accept-partial');
    return route.fulfill({ json: { ok: true } });
  });

  const panel = await openTaskHistory(page);

  // 1. Illustration reconcile action
  const illRow = panel.getByTestId('illustration-task');
  await illRow.getByRole('button', { name: '자세히 보기' }).click();
  await illRow.getByRole('button', { name: '결과 확인', exact: true }).click();
  await expect.poll(() => calls).toContain('reconcile');

  // 2. Translation candidate preview + accept
  const transRow = panel.getByTestId('translation-task');
  await transRow.getByRole('button', { name: '자세히 보기' }).click();
  await transRow.getByRole('button', { name: '번역 후보 확인', exact: true }).click();
  const candidateDialog = page.getByRole('dialog', { name: '번역 후보 확인', exact: true });
  await expect(candidateDialog).toContainText('고요한 해변의 밤이었다.');
  await candidateDialog.getByRole('button', { name: '이 번역 사용', exact: true }).click();
  await expect.poll(() => calls).toContain('accept-translation');

  // 3. Partial run accept button
  const runRow = panel.getByTestId('run');
  await runRow.getByRole('button', { name: '자세히 보기' }).click();
  await runRow.getByRole('button', { name: '본문으로 살리기', exact: true }).click();
  await expect.poll(() => calls).toContain('accept-partial');
  await expect(panel).toBeHidden();
});

test('translation judgment recovery in the scene header never falls back to a new translation', async ({
  page,
}) => {
  const chat = await newChat(page, '번역 판정 재시도');
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  const source = (await detail(page.request, chat.id)).sources[0];
  const jobId = randomUUID();
  await page.route(`**/api/chats/${chat.id}/reader?**`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.jobs = [
      {
        id: jobId,
        chatId: chat.id,
        sourceRevision: source.id,
        sourceHash: source.hash,
        kind: 'translation',
        status: 'failed',
        attempt: 1,
        revision: 1,
        error: 'TRANSLATION_REFUSAL_CHECK_FAILED',
        result: {
          sourceRevision: source.id,
          sourceHash: source.hash,
          mock: false,
          text: '편지 한 통.',
        },
      },
    ];
    await route.fulfill({ response, json: body });
  });
  const calls: string[] = [];
  await page.route(
    /\/api\/(?:jobs\/[^/]+\/(?:rejudge|retry|continue)|sources\/[^/]+\/(?:translation|retranslate))$/,
    (route) => {
      calls.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: 409, json: { error: 'TRANSLATION_REFUSAL_CHECK_FAILED' } });
    }
  );
  await page.reload();
  const retry = page.getByTestId('scene-representation-control').getByRole('button', {
    name: '번역 판정만 다시 시도',
  });
  await retry.click();
  await expect.poll(() => calls).toEqual([`/api/jobs/${jobId}/rejudge`]);
  await expect(retry).toBeEnabled();
  await sourceAction(page.getByTestId('source'), '현재 설정으로 새 번역');
  await expect
    .poll(() => calls)
    .toEqual([`/api/jobs/${jobId}/rejudge`, `/api/sources/${source.id}/retranslate`]);
});

test('F05 failed auxiliary result retries independently while a later source is selected', async ({
  page,
  request,
}) => {
  const chat = await newChat(page, '합성 · 보조 재시도');
  await control(request, 'fail-next', { point: 'translation', chatId: chat.id });
  await send(page, 'SYNTHETIC_FIRST: A letter rests on the desk.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  await page.getByRole('button', { name: '번역 생성', exact: true }).click();
  await sourceDetails(page);
  await expect(page.getByTestId('source').getByTestId('job-translation')).toContainText('실패');
  const before = await detail(request, chat.id);
  const source = before.sources[0];
  const failedJob = before.jobs.find((j) => j.kind === 'translation')!;
  await send(page, 'SYNTHETIC_SECOND: The letter remains sealed.');
  await expect(page.getByTestId('source')).toHaveCount(2);
  await sourceDetails(page);
  await control(request, 'hold', { barrier: 'translation' });
  await page
    .getByTestId('source')
    .getByTestId('job-translation')
    .filter({ hasText: '실패' })
    .getByRole('button', { name: '현재 설정으로 번역 다시 시도' })
    .click();
  await expect
    .poll(async () =>
      (await detail(request, chat.id)).jobs.some(
        (job) =>
          job.kind === 'translation' && job.sourceRevision === source.id && job.id !== failedJob.id
      )
    )
    .toBe(true);
  const retriedJob = (await detail(request, chat.id)).jobs.find(
    (job) => job.kind === 'translation' && job.sourceRevision === source.id
  )!;
  expect(retriedJob.id).not.toBe(failedJob.id);
  expect(retriedJob.revision).toBe(failedJob.revision! + 1);
  const repeated = await Promise.all([
    request.post(`/api/jobs/${failedJob.id}/retry`, { data: {} }),
    request.post(`/api/jobs/${failedJob.id}/retry`, { data: {} }),
  ]);
  for (const response of repeated) {
    expect(response.ok()).toBeTruthy();
    expect((await response.json()).id).toBe(retriedJob.id);
  }
  await control(request, 'release', { barrier: 'translation' });
  await expect
    .poll(
      async () =>
        (await detail(request, chat.id)).jobs.find((job) => job.id === retriedJob.id)?.status
    )
    .toBe('completed');
  const after = await detail(request, chat.id);
  expect(after.runs).toHaveLength(2);
  expect(after.sources.find((s) => s.id === source.id)).toEqual({
    ...source,
    translationRevision: source.translationRevision! + 1,
  });
  const later = after.sources.find((s) => s.id !== source.id)!;
  expect(later.parentRevision).toBe(source.id);
  expect(after.jobs.find((j) => j.id === retriedJob.id)?.sourceRevision).toBe(source.id);
  const db = new DatabaseSync(process.env.UIMORI_DB!, { readOnly: true });
  try {
    expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(failedJob.id)?.status).toBe(
      'failed'
    );
  } finally {
    db.close();
  }
  expect(after.jobs.filter((j) => j.sourceRevision === source.id).map((j) => j.id)).toEqual([
    retriedJob.id,
  ]);
  expect(after.runs.find((r) => r.sourceRevision === later.id)?.inputs).toEqual([]);
  expect(after.sources.map((item) => item.id)).toContain(source.id);
});

test('F03 F05 an older real HTTP response cannot hide a newly committed source', async ({
  page,
  request,
}) => {
  const chat = await newChat(page, '합성 · 역순 응답');
  await page.goto('about:blank');
  const pending = new Set<Request>();
  const readerPath = `/api/chats/${chat.id}/reader`;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === readerPath && request.method() === 'GET')
      pending.add(request);
  });
  page.on('requestfinished', (request) => pending.delete(request));
  page.on('requestfailed', (request) => pending.delete(request));
  const { promise: barrier, resolve: release } = responseBarrier();
  const { promise: firstCaptured, resolve: captured } = responseBarrier();
  let first = true;
  await page.route(`**${readerPath}?**`, async (route) => {
    if (!first || route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    first = false;
    const realResponse = await route.fetch();
    const realBody = await realResponse.body();
    captured();
    await barrier;
    await route.fulfill({
      status: realResponse.status(),
      body: realBody,
      headers: { ...realResponse.headers(), 'x-m0-delayed': 'true' },
    });
  });
  try {
    const liveConnected = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/events' && r.ok()
    );
    await page.goto(`/?chat=${chat.id}`, { waitUntil: 'domcontentloaded' });
    await Promise.all([firstCaptured, liveConnected]);
    const response = await request.post(`/api/chats/${chat.id}/runs`, {
      data: {
        request: 'SYNTHETIC delayed HTTP response',
        expectedRevision: null,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: 'reorder-source',
      },
    });
    expect(response.ok()).toBeTruthy();
    await expect(page.getByTestId('source')).toHaveCount(1);
    await page.getByRole('button', { name: '번역 생성', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await detail(request, chat.id)).jobs.some((job) => job.kind === 'translation') &&
          (await detail(request, chat.id)).jobs.every((j) => j.status === 'completed')
      )
      .toBe(true);
    const source = (await detail(request, chat.id)).sources[0];
    await sourceDetails(page);
    await expect(page.getByTestId('source').getByTestId('job-translation')).toContainText('완료');
    await expect.poll(() => pending.size).toBe(1);
    const delivered = page.waitForResponse((r) => r.headers()['x-m0-delayed'] === 'true');
    release();
    await (await delivered).finished();
    await expect.poll(() => pending.size).toBe(0);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
    await page.getByLabel('다음 장면 요청').fill('local draft after the stale response');
    await expectSourceRaw(page, source.text);
    await sourceDetails(page);
    await expect(page.getByTestId('source').getByTestId('job-translation')).toContainText('완료');
  } finally {
    release();
    if (!page.isClosed())
      await page.unrouteAll({ behavior: 'ignoreErrors' }).catch((error) => {
        if (!page.isClosed()) throw error;
      });
  }
});

test('scene names stay editable and searchable without a title suggestion request', async ({
  page,
}) => {
  await newChat(page, '장면 이름 변경');
  await send(page, 'SYNTHETIC_FIRST: The lantern.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  const suggestions: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/title-suggestion')) suggestions.push(req.url());
  });
  await page.getByRole('button', { name: '장면 목록 열기' }).click();
  const list = page.getByRole('dialog', { name: '장면 목록', exact: true });
  await list.getByRole('button', { name: '1번째 장면 이름 편집' }).click();
  const editor = page.getByRole('dialog', { name: '장면 이름', exact: true });
  await expect(editor.getByRole('button', { name: '제목 추천' })).toHaveCount(0);
  await editor.getByRole('textbox', { name: '장면 이름' }).fill('등대의 편지');
  await editor.getByRole('button', { name: '이름 저장' }).click();
  await expect(editor).toBeHidden();
  await list.getByLabel('장면 검색어').fill('등대의 편지');
  await expect(list.getByRole('button', { name: /1번째 장면,.*등대의 편지/ })).toBeVisible();
  expect(suggestions).toEqual([]);
});

test('reader direct partial edit saves selected phrase without running a model', async ({
  page,
  request,
}) => {
  const chat = await newChat(page, '합성 · 직접 부분 편집');
  await send(page, 'SYNTHETIC_PARTIAL_EDIT: A brass lantern swings beside the old door.');
  const sourceCard = page.getByTestId('source').first();
  await expect(sourceCard).toBeVisible();

  const before = await detail(request, chat.id);
  expect(before.sources).toHaveLength(1);
  const originalText = before.sources[0].text;
  const targetPhrase = 'brass lantern';
  expect(originalText).toContain(targetPhrase);

  const originalButton = sourceCard.getByRole('button', { name: '원문 보기', exact: true });
  if (await originalButton.count()) await originalButton.click();
  const sourceText = sourceCard.getByTestId('source-text');
  await expect(sourceText).toContainText(targetPhrase);

  const selected = await sourceText.evaluate((body, phrase) => {
    const root: Node = body.querySelector('.risu-message-surface')?.shadowRoot ?? body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: { node: Text; start: number; end: number }[] = [];
    let full = '';
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const value = node.nodeValue ?? '';
      nodes.push({ node, start: full.length, end: full.length + value.length });
      full += value;
    }
    const index = full.indexOf(phrase);
    if (index < 0) return { ok: false, reason: 'not-found', full };
    const endIndex = index + phrase.length;
    const startEntry = nodes.find((entry) => entry.start <= index && index < entry.end);
    const endEntry = nodes.find((entry) => entry.start < endIndex && endIndex <= entry.end);
    if (!startEntry || !endEntry) return { ok: false, reason: 'entry-missing', index, endIndex };
    startEntry.node.parentElement?.scrollIntoView({ block: 'center' });
    const selection = window.getSelection();
    selection?.setBaseAndExtent(
      startEntry.node,
      index - startEntry.start,
      endEntry.node,
      endIndex - endEntry.start
    );
    document.dispatchEvent(new Event('selectionchange'));
    return { ok: true };
  }, targetPhrase);
  expect(selected).toEqual({ ok: true });

  const directButton = page.getByTestId('selection-direct-edit');
  await expect(directButton).toBeVisible();
  await directButton.click();

  const dialog = page.getByRole('dialog', { name: '선택한 글 직접 고치기', exact: true });
  await expect(dialog).toBeVisible();
  const field = dialog.getByLabel('선택한 구절 직접 수정', { exact: true });
  await expect(field).toHaveValue(targetPhrase);
  const replacement = 'silver lantern';
  await field.fill(replacement);
  await expect(dialog.getByTestId('reader-direct-edit-diff')).toBeVisible();

  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await expect(dialog).toBeHidden();

  await page.reload();
  await expect(page.getByTestId('source').first()).toContainText(replacement);

  const after = await detail(request, chat.id);
  expect(after.runs).toHaveLength(before.runs.length);
  expect(after.sources[0].text).toBe(originalText.replace(targetPhrase, replacement));
});

test('scene progress seeks within a long manuscript and lands on its bookmark in both layouts', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '항구의 새벽' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  const paragraphs = Array.from(
    { length: 160 },
    (_, i) => `제${i + 1}회 관측 기록. 등대가 다시 빛나기 시작했다.`
  );
  const text = paragraphs.join('\n\n');
  transcript.entries.push({ request: '등대의 기록', text, translation: null });
  const response = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const { chat } = await response.json();
  const source = (await detail(request, chat.id)).sources[0];
  const blocks = splitSourceBlocks(source.id, text);
  for (const [title, index] of [
    ['바다의 한낮', 39],
    ['조수', 109],
    ['낙조', 109],
  ] as const) {
    const bookmark = await request.post(`/api/chats/${chat.id}/bookmarks`, {
      data: {
        id: randomUUID(),
        title,
        target: {
          chatId: chat.id,
          sourceId: source.id,
          representation: 'original',
          blockAnchor: blocks[index].anchor,
        },
      },
    });
    expect(bookmark.ok(), await bookmark.text()).toBeTruthy();
  }
  await page.setViewportSize({ width: 2560, height: 1440 });
  await page.goto(`/?chat=${chat.id}`);
  const manuscript = page.getByTestId('source').first();
  await expect(manuscript).toBeVisible();
  const x = async (node: typeof manuscript) => Math.round((await node.boundingBox())!.x);
  const manuscriptLeft = await x(manuscript);
  const composer = page.getByLabel('다음 장면 요청', { exact: true });
  const inputLeft = await x(composer);
  const stage = page.locator('.reader-stage');
  const stageLeft = await x(stage);
  const navigator = page.getByRole('navigation', { name: '장면 탐색' });
  const navBox = (await navigator.boundingBox())!;
  expect(Math.round(navBox.x) - stageLeft).toBeGreaterThanOrEqual(0);
  expect(Math.round(navBox.x) - stageLeft).toBeLessThanOrEqual(8);
  expect(navBox.x + navBox.width).toBeLessThan(manuscriptLeft);
  const board = page.locator('.workspace-header .world-status-chip');
  await board.click();
  await expect(page.locator('.app-shell')).toHaveClass(/panel-docked/);
  await expect.poll(() => x(manuscript)).toBe(manuscriptLeft);
  expect(await x(composer)).toBe(inputLeft);
  await board.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  const progress = page.getByRole('slider', { name: '장면 안에서 이동' });
  const marker = page.getByRole('button', { name: '책갈피 바다의 한낮' });
  await expect(progress).toHaveAttribute('aria-orientation', 'vertical');
  await expect(marker).toBeVisible();
  const box = (await progress.boundingBox())!;
  await page.mouse.move(box.x + 12, box.y + box.height / 2);
  await expect(page.locator('.scene-progress-preview')).toContainText('관측 기록');
  await page.mouse.down();
  await page.mouse.move(box.x + 12, box.y + box.height * 0.75);
  await page.mouse.up();
  const value = () => progress.evaluate((el) => Number((el as HTMLInputElement).value));
  await expect.poll(value).toBeGreaterThan(70);
  await expect.poll(value).toBeLessThan(80);
  await progress.press('Home');
  await expect.poll(value).toBeLessThan(1);
  await marker.click();
  const passage = page.getByTestId('source-text').getByText(paragraphs[39], { exact: true });
  await expect(passage).toBeInViewport();
  await page.getByLabel('가까운 위치 2개', { exact: true }).click();
  await expect(page.getByRole('button', { name: '책갈피 조수' })).toBeVisible();
  await page.getByRole('button', { name: '책갈피 낙조' }).click();
  await expect(
    page.getByTestId('source-text').getByText(paragraphs[109], { exact: true })
  ).toBeInViewport();
  await progress.press('End');
  await expect(
    page.getByTestId('source-text').getByText(paragraphs.at(-1)!, { exact: true })
  ).toBeInViewport();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await expect(page.locator('.scene-progress-strip')).toBeVisible();
  const openSceneList = page.getByRole('button', { name: '장면 목록 열기' });
  const sceneDialog = page.getByRole('dialog', { name: '장면 목록' });
  const scrollport = page.locator('.reader-scrollport');
  await openSceneList.click();
  await expect(sceneDialog).toBeVisible();
  await expect(progress).toHaveAttribute('aria-orientation', 'horizontal');
  const beforeScrollTop = await scrollport.evaluate((el) => el.scrollTop);
  const mobilePreview = sceneDialog.locator('.scene-progress-preview');
  const beforePreviewText = (await mobilePreview.textContent()) ?? '';
  const mobileBox = (await progress.boundingBox())!;
  await page.mouse.move(mobileBox.x + mobileBox.width * 0.4, mobileBox.y + mobileBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(mobileBox.x + mobileBox.width * 0.5, mobileBox.y + mobileBox.height / 2);
  await page.mouse.up();
  await expect(sceneDialog).toBeVisible();
  await expect.poll(value).toBeGreaterThan(35);
  await expect.poll(value).toBeLessThan(65);
  await expect(mobilePreview).toContainText('관측 기록');
  await expect.poll(() => mobilePreview.textContent()).not.toBe(beforePreviewText);
  await expect.poll(() => scrollport.evaluate((el) => el.scrollTop)).toBeLessThan(beforeScrollTop);
  await progress.focus();
  await progress.press('Enter');
  await expect(sceneDialog).toBeHidden();
  await openSceneList.click();
  await expect(sceneDialog).toBeVisible();
  await sceneDialog.getByRole('button', { name: '장면 목록 닫기', exact: true }).click();
  await expect(sceneDialog).toBeHidden();
  await openSceneList.click();
  await expect(sceneDialog).toBeVisible();
  await marker.click();
  await expect(sceneDialog).toBeHidden();
  await expect(passage).toBeInViewport();
  const percentage = page.locator('.header-scene-progress');
  await expect(percentage).toHaveText(/\d+%/);
  const beforeFocus = (await passage.boundingBox())!.y;
  await page.getByLabel('채팅 메뉴', { exact: true }).click();
  await page.getByRole('button', { name: '집중 읽기', exact: true }).click();
  await expect(page.getByTestId('source-request')).toBeHidden();
  await expect
    .poll(async () => Math.abs((await passage.boundingBox())!.y - beforeFocus))
    .toBeLessThan(15);
  await expect(percentage).toHaveText(/\d+%/);
  await openSceneList.click();
  await expect(sceneDialog).toBeVisible();
  await progress.press('Home');
  await progress.press('Enter');
  await expect(percentage).toHaveText('0%');
  const tools = page.getByRole('button', { name: /요청과 장면 도구/ });
  await expect(tools).toBeInViewport();
  await tools.click();
  await expect(page.getByTestId('source-request')).toHaveText('등대의 기록');
  await tools.click();
  await expect(page.getByTestId('source-request')).toBeHidden();
});

test('scene navigator bulk replace clears stale preview on query edit and refreshes open reader', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '장면 목록 일괄 바꾸기' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  transcript.entries.push(
    { request: '', text: '은빛 등불이 항구에 켜졌다.', translation: null },
    { request: '다음 장면', text: '멀리서 은빛 등불이 흔들렸다.', translation: null }
  );
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('source-text').first()).toContainText('은빛 등불이 항구에 켜졌다.');
  await expect(page.getByTestId('source-text').nth(1)).toContainText(
    '멀리서 은빛 등불이 흔들렸다.'
  );

  await page.getByRole('button', { name: '장면 목록 열기' }).click();
  const dialog = page.getByRole('dialog', { name: '장면 목록' });
  await expect(dialog).toBeVisible();

  await dialog.getByRole('radio', { name: '본문', exact: true }).click();
  const searchInput = dialog.getByRole('searchbox', { name: '장면 검색어', exact: true });
  await searchInput.fill('은빛 등불');

  await dialog.locator('.manuscript-bulk-replace > summary').click();
  await dialog.getByLabel('바꿀 표현', { exact: true }).fill('붉은 등불');
  await dialog.getByLabel('바꿀 대상', { exact: true }).selectOption('original');
  await dialog.getByRole('button', { name: '바꾸기 미리보기', exact: true }).click();

  const preview = dialog.locator('.manuscript-bulk-replace-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('2개 장면, 총 2곳 일치');
  const applyButton = preview.getByRole('button', { name: '선택 장면 적용 (2개)', exact: true });
  await expect(applyButton).toBeEnabled();

  await searchInput.fill('은빛');
  await expect(preview).toBeHidden();

  await searchInput.fill('은빛 등불');
  await dialog.getByRole('button', { name: '바꾸기 미리보기', exact: true }).click();
  await expect(preview).toBeVisible();
  await applyButton.click();
  await expect(dialog).toContainText('2개 장면에서 2곳을 바꿨어요.');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('source-text').first()).toContainText('붉은 등불이 항구에 켜졌다.');
  await expect(page.getByTestId('source-text').nth(1)).toContainText(
    '멀리서 붉은 등불이 흔들렸다.'
  );
});

test('bookmark button persists across reload and reverts when deleted from bookmark list', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '책갈피 상태 동기화' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  transcript.entries.push({
    request: '첫 요청',
    text: '창밖으로 빗방울이 떨어졌다.',
    translation: null,
  });
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.getByTestId('source').first();
  await expect(scene).toContainText('창밖으로 빗방울이 떨어졌다.');

  await scene.getByRole('button', { name: '책갈피 추가', exact: true }).click();
  await expect(
    scene.getByRole('button', { name: '책갈피 추가됨, 메모 편집', exact: true })
  ).toBeVisible();

  await page.reload();
  const reloadedScene = page.getByTestId('source').first();
  const editTrigger = reloadedScene.getByRole('button', {
    name: '책갈피 추가됨, 메모 편집',
    exact: true,
  });
  await expect(editTrigger).toBeVisible();
  await editTrigger.click();
  const editDialog = page.getByRole('dialog', { name: '책갈피 편집' });
  await expect(editDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editDialog).toBeHidden();

  await page.getByRole('button', { name: '장면 목록 열기' }).click();
  const sceneDialog = page.getByRole('dialog', { name: '장면 목록' });
  await expect(sceneDialog).toBeVisible();
  await sceneDialog.locator('details > summary', { hasText: '책갈피' }).click();
  await sceneDialog.getByRole('button', { name: /책갈피 삭제/ }).click();
  const confirmDialog = page.getByRole('alertdialog');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await expect(confirmDialog).toBeHidden();

  await page.keyboard.press('Escape');
  await expect(sceneDialog).toBeHidden();
  await expect(
    reloadedScene.getByRole('button', { name: '책갈피 추가', exact: true })
  ).toBeVisible();
});

test('earlier scenes keep direct original/translation toggle controls in the scene header', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const chat = await newChat(page, '합성 · 이전 장면 번역 전환');
  await send(page, 'SYNTHETIC_SCENE_ONE: Evening tea arrives by the window.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  await send(page, 'SYNTHETIC_SCENE_TWO: Rain taps quietly on the glass.');
  await expect(page.getByTestId('source')).toHaveCount(2);

  const earlierScene = page.getByTestId('source').first();
  const earlierGenerate = earlierScene.getByRole('button', { name: '번역 생성', exact: true });
  await expect(earlierGenerate).toBeVisible();
  await earlierGenerate.click();

  await expect
    .poll(async () =>
      (await detail(request, chat.id)).jobs.some(
        (job) => job.kind === 'translation' && job.status === 'completed'
      )
    )
    .toBe(true);

  const toggleGroup = earlierScene.getByRole('group', { name: '원문과 번역 보기', exact: true });
  await expect(toggleGroup).toBeVisible();
  const originalButton = toggleGroup.getByRole('button', { name: '원문 보기', exact: true });
  const translationButton = toggleGroup.getByRole('button', { name: '번역 보기', exact: true });
  await expect(translationButton).toHaveAttribute('aria-pressed', 'true');
  await expect(earlierScene).toHaveAttribute('data-representation', 'translation');

  await originalButton.click();
  await expect(originalButton).toHaveAttribute('aria-pressed', 'true');
  await expect(earlierScene).toHaveAttribute('data-representation', 'original');

  await translationButton.click();
  await expect(translationButton).toHaveAttribute('aria-pressed', 'true');
  await expect(earlierScene).toHaveAttribute('data-representation', 'translation');

  await openSourceActions(earlierScene);
  const actionMenuBody = earlierScene.locator('.source-actions > .action-menu > .action-menu-body');
  await expect(actionMenuBody.getByRole('button', { name: '원문 보기', exact: true })).toHaveCount(
    0
  );
  await expect(actionMenuBody.getByRole('button', { name: '번역 보기', exact: true })).toHaveCount(
    0
  );
  await page.keyboard.press('Escape');

  if (visualReview) {
    await earlierScene.scrollIntoViewIfNeeded();
    await captureThemes(page, info, 'scene-representation-earlier-desktop');
    await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
    await earlierScene.scrollIntoViewIfNeeded();
    await captureThemes(page, info, 'scene-representation-earlier-mobile');
  }
});

test('scrolled chat menu stays inside the viewport on mobile and desktop without backdrop click-through', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await newChat(page, '합성 · 스크롤 채팅 메뉴');
  for (let index = 1; index <= 4; index += 1) {
    await send(
      page,
      `SYNTHETIC_SCROLL_MENU_${index}: A long evening walk along the lantern-lit harbor pier continues while the tide rises past the stone steps.`
    );
    await expect(page.getByTestId('source')).toHaveCount(index);
  }

  const workspace = page.locator('.story-workspace');
  const scrollport = page.locator('.reader-scrollport');
  const chatMenu = page.locator('.chat-menu');
  const chatMenuSummary = chatMenu.locator(':scope > summary');
  const chatMenuBody = chatMenu.locator(':scope > .action-menu-body');

  await scrollport.evaluate((element) => {
    element.scrollTop = Math.max(200, Math.floor(element.scrollHeight / 2));
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(workspace).toHaveAttribute('data-reader-scrolled', '');

  const headerBlur = await page.locator('.workspace-header').evaluate((header) => ({
    self: getComputedStyle(header).backdropFilter,
    before: getComputedStyle(header, '::before').backdropFilter,
  }));
  expect(headerBlur.self).toBe('none');
  expect(headerBlur.before).toContain('blur(');

  await chatMenuSummary.click();
  await expect(chatMenu).toHaveAttribute('open', '');
  await expect(chatMenuBody).toBeVisible();
  expect(await chatMenuBody.evaluate((element) => element.matches(':popover-open'))).toBe(true);

  const mobileBox = await chatMenuBody.boundingBox();
  expect(mobileBox).not.toBeNull();
  expect(mobileBox!.y).toBeGreaterThanOrEqual(0);
  expect(mobileBox!.x).toBeGreaterThanOrEqual(0);
  expect(mobileBox!.x + mobileBox!.width).toBeLessThanOrEqual(MOBILE_WIDTH);
  expect(mobileBox!.y + mobileBox!.height).toBeLessThanOrEqual(MOBILE_HEIGHT);
  expect(mobileBox!.y + mobileBox!.height).toBeGreaterThanOrEqual(MOBILE_HEIGHT - 24);
  expect(mobileBox!.height).toBeGreaterThan(200);

  if (visualReview) await captureThemes(page, info, 'chat-menu-scrolled-mobile');

  const headerTitleHit = page.locator('.header-title-hit');
  const titleBox = await headerTitleHit.boundingBox();
  expect(titleBox).not.toBeNull();
  await headerTitleHit.evaluate((element) => {
    const target = element as HTMLElement & { dataset: DOMStringMap };
    target.dataset.backdropClickThrough = '0';
    element.addEventListener(
      'click',
      () => {
        target.dataset.backdropClickThrough = '1';
      },
      { once: true }
    );
  });
  await page.mouse.click(titleBox!.x + titleBox!.width / 2, titleBox!.y + titleBox!.height / 2);
  await expect(chatMenu).not.toHaveAttribute('open', '');
  expect(await headerTitleHit.getAttribute('data-backdrop-click-through')).toBe('0');

  await chatMenuSummary.click();
  await expect(chatMenuBody).toBeVisible();
  await chatMenuBody.getByRole('button', { name: /삭제/ }).click();
  const deleteDialog = page.getByRole('alertdialog', { name: '삭제 확인', exact: true });
  await expect(deleteDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(deleteDialog).toBeHidden();
  await expect(chatMenu).not.toHaveAttribute('open', '');

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await scrollport.evaluate((element) => {
    element.scrollTop = Math.max(120, element.scrollHeight - element.clientHeight);
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(workspace).toHaveAttribute('data-reader-scrolled', '');

  await chatMenuSummary.click();
  await expect(chatMenu).toHaveAttribute('open', '');
  await expect(chatMenuBody).toBeVisible();
  expect(await chatMenuBody.evaluate((element) => element.matches(':popover-open'))).toBe(true);

  const summaryBox = await chatMenuSummary.boundingBox();
  const desktopBox = await chatMenuBody.boundingBox();
  expect(summaryBox).not.toBeNull();
  expect(desktopBox).not.toBeNull();
  expect(desktopBox!.y).toBeGreaterThanOrEqual(summaryBox!.y + summaryBox!.height - 2);
  expect(desktopBox!.x).toBeGreaterThanOrEqual(0);
  expect(desktopBox!.x + desktopBox!.width).toBeLessThanOrEqual(DESKTOP_WIDTH);
  expect(desktopBox!.y + desktopBox!.height).toBeLessThanOrEqual(DESKTOP_HEIGHT);

  if (visualReview) await captureThemes(page, info, 'chat-menu-scrolled-desktop');

  await page.keyboard.press('Escape');
  await expect(chatMenu).not.toHaveAttribute('open', '');
  await expect(chatMenuSummary).toBeFocused();
});

test('desktop Directing Board docks as right side panel with 2 tabs, mobile uses sheet, author note saves, and scene tree switches alternate takes', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await newChat(page, '합성 · 디렉팅 보드와 장면 갈림길');
  await send(page, 'SYNTHETIC_WAVE_5_SCENE_1: Lantern glow over the quiet harbor.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  await send(page, 'SYNTHETIC_WAVE_5_SCENE_2A: Mira stepped onto the lighthouse stairs.');
  await expect(page.getByTestId('source')).toHaveCount(2);

  // Open unified right-side Directing Board (2 tabs: 현황판 + 작가 노트)
  await page.getByTestId('directing-panel-button').click();
  const panel = page.getByTestId('directing-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('tab', { name: /^현황판/ })).toBeVisible();
  await expect(panel.getByRole('tab', { name: '작가 노트', exact: true })).toBeVisible();
  await expect(panel.getByRole('tab', { name: '세계 현황' })).toHaveCount(0);

  await panel.getByRole('tab', { name: '작가 노트', exact: true }).click();
  const authorNoteInput = panel.getByRole('textbox', { name: '채팅 작가 노트', exact: true });
  await expect(authorNoteInput).toBeVisible();
  await authorNoteInput.fill('첫 줄 문체 지침\n둘째 줄 전개 유의사항');
  await panel.getByRole('button', { name: '저장', exact: true }).click();
  await expect(panel.getByRole('button', { name: '저장', exact: true })).toBeDisabled();

  if (visualReview) await captureThemes(page, info, 'directing-board-desktop', 'light');

  // Close Directing Board via Escape
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  // Create an alternate take from Scene 1 using non-destructive rewind
  const scene1 = page.getByTestId('source').first();
  await scene1.getByLabel('장면 작업 메뉴', { exact: true }).click();
  await scene1.getByTestId('scene-rewind-branch').click();
  await expect(page.getByTestId('source')).toHaveCount(1);
  await expect(page.getByTestId('scene-branch-restore')).toBeVisible();

  await send(page, 'SYNTHETIC_WAVE_5_SCENE_2B: Mira ducked inside the warm harbor tavern.');
  await expect(page.getByTestId('source')).toHaveCount(2);

  // Verify Scene 2 shows ◀ 2 / 2 ▶ switcher and hops cleanly back to take 1
  const switcher = page.getByTestId('scene-branch-switcher');
  await expect(switcher).toBeVisible();
  await expect(switcher).toContainText('2 / 2');

  if (visualReview) await captureThemes(page, info, 'scene-tree-branch-desktop', 'light');

  await switcher.getByRole('button', { name: '이전 갈림길', exact: true }).click();
  await expect(switcher).toContainText('1 / 2');
  await expect(page.getByTestId('source').nth(1)).toContainText('SYNTHETIC_WAVE_5_SCENE_2A');

  // Scene memo trigger is removed from scene headers
  await expect(
    page.getByTestId('source').first().getByRole('button', { name: '메모 추가', exact: true })
  ).toHaveCount(0);

  // Mobile chat menu quick-tile check for Directing Board + persisted author note
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.locator('.chat-menu > summary').click();
  await page.getByTestId('chat-menu-directing-panel').click();
  await expect(panel).toBeVisible();
  await panel.getByRole('tab', { name: '작가 노트', exact: true }).click();
  await expect(panel.getByRole('textbox', { name: '채팅 작가 노트', exact: true })).toHaveValue(
    '첫 줄 문체 지침\n둘째 줄 전개 유의사항'
  );

  if (visualReview) await captureThemes(page, info, 'directing-board-mobile');
});

test('deprecated user notes stay hidden when empty and remain editable/retirable when present', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const chat = await newChat(page, '기억과 메모 이동');

  // When a chat has no user notes, both the Directing Board section and chat settings shortcut stay hidden.
  await page.getByTestId('directing-panel-button').click();
  const board = page.getByTestId('directing-panel');
  await expect(board).toBeVisible();
  await board.getByRole('tab', { name: '작가 노트', exact: true }).click();
  await expect(board.getByRole('textbox', { name: '채팅 작가 노트', exact: true })).toBeVisible();
  await expect(board.getByTestId('context-notes')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(board).toBeHidden();

  await openChatSettings(page);
  const settings = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  await selectChatSettingsSection(page, '로어 컨텍스트');
  await expect(settings.getByRole('button', { name: '사용자 메모와 정정 열기' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();

  // Seed an existing legacy user note via API (simulating pre-existing / restored chat data).
  const initialMemo = '부두의 등대는 자정에 꺼진다.';
  const seeded = await request.post(`/api/chats/${chat.id}/notes`, {
    data: {
      expectedHeadRevision: null,
      author: '사용자',
      text: initialMemo,
    },
  });
  expect(seeded.ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '기억과 메모 이동', exact: true })).toBeVisible();

  await openChatSettings(page);
  const search = settings.getByRole('combobox', { name: '설정 검색' });
  await search.fill('메모');
  await search.press('Enter');
  const shortcut = settings.getByRole('button', { name: '사용자 메모와 정정 열기' });
  await expect(shortcut).toBeFocused();
  await shortcut.click();

  const notes = board.getByTestId('context-notes');
  await expect(notes.locator('summary')).toBeFocused();
  await expect(notes).toContainText('v2.0 제거 예정');
  await expect(notes).toContainText('v2.0에서 제거될 예정이에요.');
  await expect(notes.getByRole('button', { name: '메모 추가' })).toHaveCount(0);
  await expect(notes.getByText(initialMemo, { exact: true })).toBeVisible();

  // Existing notes can still be edited and preserve draft across tab switches.
  await notes.getByRole('button', { name: /^메모 수정:/ }).click();
  const text = notes.getByRole('textbox', { name: '메모와 정정 내용' });
  await expect(text).toBeFocused();
  const updatedMemo = '부두의 등대는 자정 직전에 꺼진다.';
  await text.fill(updatedMemo);
  await board.getByRole('tab', { name: /^현황판/ }).click();
  await board.getByRole('tab', { name: '작가 노트' }).click();
  await expect(text).toHaveValue(updatedMemo);
  await notes.getByRole('button', { name: '메모 수정 저장' }).click();
  await expect(notes.getByText(updatedMemo, { exact: true })).toBeVisible();
  await board.getByRole('button', { name: '로어 컨텍스트로 돌아가기' }).click();
  await expect(shortcut).toBeFocused();
  await expect(board).toBeHidden();

  // Mobile return/reopen preserves visibility, and retiring the last note hides the section immediately.
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await expect(shortcut).toBeInViewport();
  await shortcut.click();
  await expect(notes.locator('summary')).toBeInViewport();
  await expect(notes.getByText(updatedMemo, { exact: true })).toBeVisible();
  await notes.getByRole('button', { name: /^메모 사용 중단:/ }).click();
  await notes.getByRole('button', { name: '사용 중지', exact: true }).click();
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: '이 채팅의 이후 요청에서 이 메모를 사용하지 않아요.' })
  ).toBeVisible();
  await expect(board.getByTestId('context-notes')).toHaveCount(0);
});

test('reading settings preview the registered font and identify its fallback', async ({ page }) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  const id = 'test-gowun';
  await page.route('**/api/fonts', (route) =>
    route.fulfill({
      json: {
        fonts: [
          {
            id,
            title: '고운바탕',
            format: 'woff2',
            mimeType: 'font/woff2',
            byteLength: 1,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        preferences: { revision: 1, appFontId: null, readerFontId: id },
      },
    })
  );
  await page.route(`**/api/fonts/${id}/file`, (route) =>
    route.fulfill({ path: 'third_party/theme-assets/GowunBatang-Regular.woff2' })
  );
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '읽기 설정');
  const reading = page.getByRole('tabpanel', { name: '읽기 설정', exact: true });
  const preview = reading.getByRole('group', { name: '본문 글꼴 미리보기' });
  await expect(reading.getByRole('combobox', { name: '본문 등록 글꼴' })).toHaveValue(id);
  await expect(
    reading.locator('.reading-font-title').getByText('고운바탕', { exact: true })
  ).toBeVisible();
  await expect(preview).toBeInViewport();
  await expect(preview).toHaveCSS('font-family', /uimori-font-test-gowun/);
  await reading
    .getByRole('radiogroup', { name: '본문 글꼴에 없는 글자' })
    .getByRole('radio', { name: '명조' })
    .click();
  await expect(preview).toHaveCSS('font-family', /uimori-font-test-gowun.*Georgia/);
  await reading.getByRole('slider', { name: '본문 크기' }).press('End');
  await expect(preview).toHaveCSS('font-size', '28px');
});

test('settings item search opens a specific row, preserves drafts and respects Korean composition', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await newChat(page, '설정 탐색');
  await navigationAction(page, '설정');
  const app = page.getByRole('dialog', { name: '설정', exact: true });
  const search = app.getByRole('combobox', { name: '설정 검색', exact: true });
  await search.fill('삽화');
  await expect(
    app.getByRole('listbox', { name: '설정 검색 결과' }).getByRole('option', { selected: true })
  ).toHaveText('삽화');
  await search.press('ArrowDown');
  await expect(
    app.getByRole('listbox', { name: '설정 검색 결과' }).getByRole('option').nth(1)
  ).toHaveAttribute('aria-selected', 'true');
  await search.press('ArrowUp');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await search.fill('스트리밍');
  await search.dispatchEvent('compositionstart');
  await search.press('Enter');
  await expect(search).toHaveValue('스트리밍');
  await search.dispatchEvent('compositionend');
  await search.press('Enter');
  await expect(app.locator('.settings-row:focus [data-setting="response"]')).toBeInViewport();
  await search.fill('번역 참고 범위');
  await search.press('Enter');
  await expect(
    app.locator('.settings-row:focus [data-setting="translationContext"]')
  ).toBeInViewport();
  await app.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(app).toHaveCount(0);

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '명령 팔레트' });
  const query = palette.getByRole('combobox');
  await query.fill('자동 번역');
  await expect(
    palette.getByRole('option', { name: /본문 생성 후 자동 번역.*앱 설정/ })
  ).toHaveCount(1);
  await expect(
    palette.getByRole('option', { name: /본문 생성 후 자동 번역.*현재 채팅/ })
  ).toHaveCount(1);
  if (visualReview) await page.screenshot({ path: test.info().outputPath('settings-palette.png') });
  await query.fill('ㅈㄱㄴㅌ');
  await query.press('Enter');
  const chat = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  await expect(chat.locator('.settings-row:focus [data-setting="note"]')).toBeInViewport();
  await chat.getByRole('button', { name: '디렉팅 보드에서 편집', exact: true }).click();
  await expect(chat).toHaveCount(0);
  const authorNote = page.getByRole('textbox', { name: '채팅 작가 노트', exact: true });
  await expect(authorNote).toBeFocused();
  await authorNote.fill('미저장 초안');
  const returnToSettings = page.getByRole('button', {
    name: '생성 설정으로 돌아가기',
    exact: true,
  });
  await expect(returnToSettings).toBeDisabled();
  await page.getByRole('button', { name: '취소', exact: true }).click();
  await expect(returnToSettings).toBeEnabled();
  await returnToSettings.click();
  await expect(chat.locator('.settings-row:focus [data-setting="note"]')).toBeInViewport();
  const webSearchOff = chat
    .getByRole('radiogroup', { name: '웹 검색', exact: true })
    .getByRole('radio', { name: '끄기', exact: true });
  await webSearchOff.click();
  await expect(webSearchOff).toHaveAttribute('aria-checked', 'true');
  const chatSearch = chat.getByRole('combobox', { name: '설정 검색', exact: true });
  await chatSearch.fill('로어 유지');
  await chatSearch.press('Enter');
  await expect(chat.locator('.settings-row:focus [data-setting="keepLore"]')).toBeInViewport();
  await chatSearch.fill('자동 번역');
  await chatSearch.press('Enter');
  await expect(chat.locator('.settings-row:focus [data-setting="autoTranslate"]')).toBeInViewport();
  await chatSearch.fill('거절 재시도');
  await chat.getByRole('option', { name: /거절 시 자동 재생성/ }).click();
  await expect(
    chat.locator('details[open] .settings-row:focus [data-setting="chatRetry"]')
  ).toBeInViewport();
  await expect(chat.getByText('중간 거절 시 받은 본문')).toHaveCount(0);
  await expect(webSearchOff).toHaveAttribute('aria-checked', 'true');
});

test('chat refusal retries save one choice and an existing partial policy can only be cleared', async ({
  page,
  request,
}) => {
  const chat = await newChat(page, '거절 처리 설정');
  const url = `/api/chats/${chat.id}/settings`;
  const legacy = await request.patch(url, {
    data: {
      ...chat.settings,
      autoRefusalRetryEnabled: true,
      autoRefusalMaxRetries: 0,
      partialRefusalPolicy: 'hold',
    },
  });
  expect(legacy.ok()).toBeTruthy();
  await page.reload();
  await openChatSettings(page);
  await selectChatSettingsSection(page, '생성 설정');
  const dialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  await dialog.getByText('고급 실행 설정', { exact: true }).click();
  const retry = dialog.getByRole('combobox', { name: '거절 시 자동 재생성', exact: true });
  await expect(retry.locator('option')).toHaveText([
    '기본값',
    '끄기',
    '1회',
    '2회',
    '3회',
    '4회',
    '5회',
  ]);
  await expect(retry).toHaveValue('0');
  await expect(dialog.getByRole('combobox', { name: '중간 거절 시 받은 본문' })).toHaveCount(0);
  await expect(dialog.getByText(/이 채팅: 멈춰서 선택/)).toBeVisible();
  const save = async (choice: string) => {
    await retry.selectOption({ label: choice });
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(url) && r.request().method() === 'PATCH'
    );
    await dialog.getByRole('button', { name: '채팅 설정 저장', exact: true }).click();
    expect((await saved).ok()).toBeTruthy();
    return (await detail(request, chat.id)).chat.settings;
  };
  expect(await save('3회')).toMatchObject({
    autoRefusalRetryEnabled: true,
    autoRefusalMaxRetries: 3,
    partialRefusalPolicy: 'hold',
  });
  await dialog.getByRole('button', { name: '기본값으로 되돌리기', exact: true }).click();
  const off = await save('끄기');
  expect(off.autoRefusalRetryEnabled).toBe(false);
  expect(off.autoRefusalMaxRetries).toBeUndefined();
  expect(off.partialRefusalPolicy).toBeUndefined();
  await expect(dialog.getByText('중간 거절 시 받은 본문')).toHaveCount(0);
  const inherited = await save('기본값');
  expect(inherited.autoRefusalRetryEnabled).toBeUndefined();
  expect(inherited.autoRefusalMaxRetries).toBeUndefined();
  const partial = await request.patch(url, {
    data: { ...inherited, autoRefusalMaxRetries: 5 },
  });
  expect(partial.ok()).toBeTruthy();
  await page.reload();
  await openChatSettings(page);
  await selectChatSettingsSection(page, '생성 설정');
  await dialog.getByText('고급 실행 설정', { exact: true }).click();
  await expect(retry).toHaveValue('partial');
  expect(await save('5회')).toMatchObject({
    autoRefusalRetryEnabled: true,
    autoRefusalMaxRetries: 5,
  });
  const reset = await save('기본값');
  expect(reset.autoRefusalRetryEnabled).toBeUndefined();
  expect(reset.autoRefusalMaxRetries).toBeUndefined();
});

test('settings item search via the palette keeps the target in view while defaults load', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '설정', exact: true }).first()).toBeVisible();
  const delayed = responseBarrier();
  await page.route('**/api/chat-generation-defaults', async (route) => {
    await delayed.promise;
    await route.continue();
  });
  try {
    await page.keyboard.press('Control+k');
    const query = page.getByRole('dialog', { name: '명령 팔레트' }).getByRole('combobox');
    await query.fill('글씨 크기');
    await query.press('Enter');
    const app = page.getByRole('dialog', { name: '설정', exact: true });
    await expect(app.locator('.settings-row:focus [data-setting="fontSize"]')).toBeInViewport();
    await expect(app.getByLabel('자동 제목 언어')).toHaveCount(0);
    // Translation loads independently, before the two groups above it in generation defaults.
    const search = app.getByRole('combobox', { name: '설정 검색', exact: true });
    await search.fill('번역 거절 시 대체 모델');
    await search.press('Enter');
    const row = app.locator('.settings-row:focus [data-setting="translationFallback"]');
    await expect(row).toBeInViewport();
    delayed.resolve();
    await expect(app.getByLabel('자동 제목 언어')).toBeVisible();
    await expect(row).toBeInViewport();
    await search.fill('단축키 변경');
    await search.press('Enter');
    await expect(app.getByRole('region', { name: '일반 / 단축키 변경' })).toBeVisible();
    await search.fill('프로바이더 추가');
    await search.press('Enter');
    await expect(
      app.getByRole('region', { name: /프로바이더와 모델 \/ 프로바이더 추가/ })
    ).toBeVisible();
  } finally {
    delayed.resolve();
  }
});

test('settings item search on mobile reveals a collapsed desktop control and a parent for disabled fields', async ({
  page,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.goto('/');
  await navigationAction(page, '설정');
  const app = page.getByRole('dialog', { name: '설정', exact: true });
  const open = app.getByRole('button', { name: '설정 검색', exact: true });
  const search = app.getByRole('combobox', { name: '설정 검색', exact: true });
  await open.click();
  await search.fill('사이드바 폭');
  await app.getByRole('option', { name: /사이드바 폭/ }).click();
  await expect(app.locator('details[open] [data-setting="sidebar"]')).toBeInViewport();
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('settings-target-mobile.png') });
  await open.click();
  await search.fill('이야기 UI 스타일');
  await search.press('Enter');
  await expect(app.locator('.settings-row:focus [data-setting="storyUi"]')).toBeInViewport();
  await expect(app.locator('[data-setting="storyStyle"]')).toHaveCount(0);
});

test('app settings separate reading and generation and keep search targets in their tabs', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await navigationAction(page, '설정');
  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  const general = dialog.getByRole('tabpanel', { name: '일반', exact: true });
  await expect(general.getByRole('heading', { name: '앱과 알림' })).toBeVisible();
  await expect(dialog.getByRole('tab', { name: /앱 정보/ })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('tab', { name: '서버 진단' })).toHaveCount(0);
  await expect(
    general.locator('[data-setting="fontSize"], [data-setting="mainLimit"]')
  ).toHaveCount(0);
  await dialog.getByRole('tab', { name: '일반', exact: true }).press('ArrowDown');
  const reading = dialog.getByRole('tabpanel', { name: '읽기 설정', exact: true });
  await expect(reading.getByLabel('본문 크기', { exact: true })).toBeInViewport();
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('settings-reading-desktop.png') });
  const search = dialog.getByRole('combobox', { name: '설정 검색' });
  await search.fill('자동 제목 언어');
  await expect(
    dialog.getByRole('listbox', { name: '설정 검색 결과' }).getByRole('option', { selected: true })
  ).toContainText('생성 기본값 › 생성과 표시');
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('settings-results-desktop.png') });
  await search.press('Enter');
  const generation = dialog.getByRole('tabpanel', { name: '생성 기본값', exact: true });
  await expect(
    generation.locator('.settings-row:focus [data-setting="titleLanguage"]')
  ).toBeInViewport();
  await expect(generation.getByRole('heading', { level: 3 })).toHaveText([
    '새 채팅',
    '생성과 표시',
    '번역 정책',
    '거절 처리',
  ]);
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await dialog.getByRole('button', { name: '설정 전체 항목' }).click();
  await dialog.getByRole('button', { name: '읽기 설정', exact: true }).click();
  await expect(reading.getByLabel('본문 크기', { exact: true })).toBeInViewport();
  await selectSettingsSection(page, '생성 기본값');
  await expect(generation.getByLabel('자동 제목 언어', { exact: true })).toBeVisible();
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('settings-generation-mobile.png') });
});

test('new chat defaults persist titleLanguage and render cleanly across desktop and mobile themes', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '생성 기본값');

  const section = page
    .getByRole('dialog', { name: '설정', exact: true })
    .getByRole('region', { name: '생성과 표시' });
  await expect(section).toBeVisible();
  await section.scrollIntoViewIfNeeded();

  const select = section.getByLabel('자동 제목 언어');
  await expect(select).toHaveValue('ko');
  await expect(select.locator('option')).toHaveText(['한국어', '원고 주 언어 따라가기']);

  try {
    await select.selectOption('story');
    await expect
      .poll(async () => {
        const res = await request.get('/api/chat-generation-defaults');
        expect(res.ok()).toBeTruthy();
        return ((await res.json()) as { titleLanguage: string }).titleLanguage;
      })
      .toBe('story');

    if (visualReview) {
      await section.scrollIntoViewIfNeeded();
      await captureThemes(page, info, 'title-language-desktop');
      await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
      await section.scrollIntoViewIfNeeded();
      await captureThemes(page, info, 'title-language-mobile', 'light');
      await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
    }
  } finally {
    const latest = (await (await request.get('/api/chat-generation-defaults')).json()) as {
      revision: number;
      maxCalls: number;
      storyUi: boolean;
      storyUiStyle: string;
      titleLanguage: string;
      autoRefusalRetryEnabled: boolean;
      autoRefusalMaxRetries: number;
      refusalFallbackModel: { id: string } | null;
    };
    if (latest.titleLanguage !== 'ko') {
      await request.put('/api/generation-policy', {
        data: {
          expectedRevisions: { chat: latest.revision },
          chat: { titleLanguage: 'ko' },
        },
      });
    }
  }
});

test('branch switcher stays compact on mobile and desktop and switches long-title branches', async ({
  page,
}, info) => {
  const originTitle = '성녀의 은총은 차가운 옥을 녹이고';
  const copyTitle = `${originTitle} (사본 1)`;

  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await newChat(page, originTitle);
  await send(
    page,
    '문 안쪽에 있는 걸상이지 않습니까. 주인이 나와 맞이하기 전에 먼저 들어설 수는 없습니다.'
  );
  await expect(page.getByTestId('source')).toHaveCount(1);

  const chatMenu = page.locator('.chat-menu');
  await chatMenu.locator(':scope > summary').click();
  await chatMenu.getByRole('button', { name: '새 채팅으로 분기' }).click();

  const headerTitle = page.locator('.workspace-header h1');
  await expect(headerTitle).toContainText(copyTitle);

  const header = page.locator('.workspace-header');
  const branchSwitcher = page.locator('.action-menu.branch-switcher');
  const branchSummary = branchSwitcher.locator(':scope > summary');
  const branchBody = branchSwitcher.locator(':scope > .action-menu-body');
  await expect(branchSummary).toBeVisible();

  const mobileHeaderBox = await header.boundingBox();
  const mobileSummaryBox = await branchSummary.boundingBox();
  expect(mobileHeaderBox).not.toBeNull();
  expect(mobileSummaryBox).not.toBeNull();
  expect(mobileSummaryBox!.height).toBeLessThanOrEqual(44);
  expect(mobileSummaryBox!.width).toBeLessThan(100);
  expect(mobileSummaryBox!.y).toBeGreaterThanOrEqual(mobileHeaderBox!.y);
  expect(mobileSummaryBox!.y + mobileSummaryBox!.height).toBeLessThanOrEqual(
    mobileHeaderBox!.y + mobileHeaderBox!.height + 1
  );

  if (visualReview) await captureThemes(page, info, 'branch-switcher-mobile-closed', 'light');

  await branchSummary.click();
  await expect(branchSwitcher).toHaveAttribute('open', '');
  await expect(branchBody).toBeVisible();
  expect(await branchBody.evaluate((element) => element.matches(':popover-open'))).toBe(true);
  await expect(branchBody.getByRole('button', { name: new RegExp(originTitle) })).toHaveCount(2);

  if (visualReview) await captureThemes(page, info, 'branch-switcher-mobile-open', 'light');

  await branchBody.getByRole('button', { name: `${originTitle} 원본` }).click();
  await expect(branchSwitcher).not.toHaveAttribute('open', '');
  await expect(headerTitle).toHaveText(originTitle);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await expect(branchSummary).toBeVisible();
  const desktopHeaderBox = await header.boundingBox();
  const desktopSummaryBox = await branchSummary.boundingBox();
  expect(desktopHeaderBox).not.toBeNull();
  expect(desktopSummaryBox).not.toBeNull();
  expect(desktopSummaryBox!.height).toBeLessThanOrEqual(40);
  expect(desktopSummaryBox!.y).toBeGreaterThanOrEqual(desktopHeaderBox!.y);
  expect(desktopSummaryBox!.y + desktopSummaryBox!.height).toBeLessThanOrEqual(
    desktopHeaderBox!.y + desktopHeaderBox!.height + 1
  );

  if (visualReview) await captureThemes(page, info, 'branch-switcher-desktop-closed', 'light');

  await branchSummary.click();
  await expect(branchSwitcher).toHaveAttribute('open', '');
  await expect(branchBody).toBeVisible();

  if (visualReview) await captureThemes(page, info, 'branch-switcher-desktop-open', 'light');

  await branchBody.getByRole('button', { name: copyTitle, exact: true }).click();
  await expect(branchSwitcher).not.toHaveAttribute('open', '');
  await expect(headerTitle).toHaveText(copyTitle);

  const secondCopyTitle = `${originTitle} (사본 2)`;
  await chatMenu.locator(':scope > summary').click();
  await chatMenu.getByRole('button', { name: '새 채팅으로 분기' }).click();
  await expect(headerTitle).toHaveText(secondCopyTitle);
  await expect(branchSummary).toHaveAttribute('aria-label', '갈림길 전환 (3개)');

  await page.getByTestId('directing-panel-button').click();
  await expect(page.locator('.app-shell')).toHaveClass(/panel-docked/);
  const dockedSummaryBox = await branchSummary.boundingBox();
  expect(dockedSummaryBox).not.toBeNull();
  expect(dockedSummaryBox!.width).toBeLessThan(desktopSummaryBox!.width);

  await branchSummary.click();
  await expect(branchBody.getByRole('button', { name: `${originTitle} 원본` })).toBeVisible();
  await expect(branchBody.getByRole('button', { name: copyTitle, exact: true })).toBeVisible();
  await expect(
    branchBody.getByRole('button', { name: `${secondCopyTitle} ${copyTitle}에서 분기` })
  ).toBeVisible();
  await branchBody.getByRole('button', { name: `${originTitle} 원본` }).click();
  await expect(headerTitle).toHaveText(originTitle);
});

test('mobile app settings and chat settings use horizontal icon scroll strips cleanly', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await newChat(page, '설정 스크롤 확인');

  await navigationAction(page, '설정');
  const appDialog = page.getByRole('dialog', { name: '설정', exact: true });
  await expect(appDialog).toBeVisible();
  const appStrip = appDialog.getByRole('tablist', { name: '설정 영역 선택', exact: true });
  await expect(appStrip).toBeVisible();
  await expect(appDialog.getByRole('combobox', { name: '설정 영역 선택' })).toHaveCount(0);

  await selectSettingsSection(page, '테마와 색상');
  const themesTab = appStrip.getByRole('tab', { name: '테마와 색상', exact: true });
  await expect(themesTab).toHaveAttribute('aria-selected', 'true');
  await expect(appDialog.locator('.settings-page-header:visible')).toHaveCount(0);
  const themesTabId = await themesTab.getAttribute('id');
  expect(themesTabId).toBeTruthy();
  await expect(
    appDialog.getByRole('tabpanel', { name: '테마와 색상', exact: true })
  ).toHaveAttribute('aria-labelledby', themesTabId!);

  if (visualReview) await captureThemes(page, info, 'settings-strip-mobile', 'light');

  await selectSettingsSection(page, '백업과 복원');
  const dataTab = appStrip.getByRole('tab', { name: '백업과 복원', exact: true });
  await expect(dataTab).toHaveAttribute('aria-selected', 'true');
  const dataBox = await dataTab.boundingBox();
  expect(dataBox).not.toBeNull();
  expect(dataBox!.x + dataBox!.width).toBeLessThanOrEqual(MOBILE_WIDTH + 1);

  await expect(appDialog.getByRole('button', { name: '설정 목록으로', exact: true })).toHaveCount(
    0
  );
  await appDialog.getByRole('button', { name: '설정 검색', exact: true }).click();
  await expect(appDialog.locator('.settings-navigation')).toBeVisible();
  await expect(appStrip).toHaveCount(0);
  await appDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(appDialog).toHaveCount(0);

  await navigationAction(page, '설정');
  await expect(appDialog).toBeVisible();
  const reopenedDataTab = appDialog
    .getByRole('tablist', { name: '설정 영역 선택', exact: true })
    .getByRole('tab', { name: '백업과 복원', exact: true });
  await expect(reopenedDataTab).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(async () => {
      const box = await reopenedDataTab.boundingBox();
      return !!box && box.x >= 0 && box.x + box.width <= MOBILE_WIDTH + 1;
    })
    .toBe(true);
  await appDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(appDialog).toHaveCount(0);

  await page.locator('button[data-composer-more]').click();
  await expect(
    page
      .getByTestId(/^composer-menu-(?:world|directing)-/)
      .or(
        page
          .getByRole('group', { name: '이번 요청 옵션', exact: true })
          .getByRole('button', { name: /디렉팅/ })
      )
  ).toHaveCount(0);
  await expect(page.getByTestId('composer-menu-model')).toBeVisible();
  await expect(page.getByText('입력창 위에 월드·모델 고정')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.locator('.chat-menu > summary').click();
  await expect(page.getByTestId('chat-menu-directing-panel')).toBeVisible();
  await page.keyboard.press('Escape');

  await openChatSettings(page);
  const chatDialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  const chatStrip = chatDialog.getByRole('tablist', { name: '설정 영역 선택', exact: true });
  await expect(chatStrip).toBeVisible();
  await expect(chatStrip.getByRole('tab')).toHaveText([
    '사용 자료',
    '생성 설정',
    '로어 컨텍스트',
    '이미지',
    '채팅 변수',
  ]);
  await selectChatSettingsSection(page, '이미지');
  const imagesTab = chatStrip.getByRole('tab', { name: '이미지', exact: true });
  await expect(imagesTab).toHaveAttribute('aria-selected', 'true');
  await expect(chatDialog.locator('.settings-page-header:visible')).toHaveCount(0);
  const imagesTabId = await imagesTab.getAttribute('id');
  expect(imagesTabId).toBeTruthy();
  await expect(chatDialog.getByRole('tabpanel', { name: '이미지', exact: true })).toHaveAttribute(
    'aria-labelledby',
    imagesTabId!
  );

  if (visualReview) {
    await captureThemes(page, info, 'chat-settings-strip-mobile');
    await page.setViewportSize({ width: 1440, height: 900 });
    await captureThemes(page, info, 'chat-settings-desktop', 'light');
  }
});

test('scene header tools stay anchored above expanded scene details on desktop and mobile', async ({
  page,
}, info) => {
  await newChat(page, '합성 · 장면 상세 헤더');
  await send(page, 'SYNTHETIC_HEADER_LAYOUT: A lamp glows beside the window.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  await page.getByRole('button', { name: '번역 생성', exact: true }).click();
  await expect(page.getByRole('button', { name: '번역 보기', exact: true })).toBeVisible();

  const source = page.getByTestId('source').first();
  const header = source.locator('.scene-header');
  const row = source.locator('.scene-header-row');
  const tools = source.locator('.scene-header-tools');
  const trigger = source.locator('.turn-activity-trigger');
  const body = source.locator('.turn-activity-body');

  for (const viewport of [
    { name: 'desktop', width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT },
    { name: 'mobile', width: MOBILE_WIDTH, height: MOBILE_HEIGHT },
  ] as const) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    if (viewport.name === 'desktop') {
      await expect(trigger).not.toHaveAttribute('aria-controls');
    }
    await expect(tools).toBeVisible();

    const beforeTools = await tools.boundingBox();
    const beforeTrigger = await trigger.boundingBox();
    expect(beforeTools).not.toBeNull();
    expect(beforeTrigger).not.toBeNull();

    if (visualReview) {
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
      });
      await header.screenshot({
        path: info.outputPath(`scene-header-${viewport.name}-closed.png`),
      });
    }

    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const controlledId = await trigger.getAttribute('aria-controls');
    expect(controlledId).toBeTruthy();
    await expect(body).toHaveAttribute('id', controlledId!);
    await expect(body).toBeVisible();
    await expect(body.getByTestId('scene-inspector')).toBeVisible();

    const afterHeader = await header.boundingBox();
    const afterRow = await row.boundingBox();
    const afterTools = await tools.boundingBox();
    const afterTrigger = await trigger.boundingBox();
    const afterBody = await body.boundingBox();
    expect(afterHeader).not.toBeNull();
    expect(afterRow).not.toBeNull();
    expect(afterTools).not.toBeNull();
    expect(afterTrigger).not.toBeNull();
    expect(afterBody).not.toBeNull();

    expect(Math.abs(afterTools!.y - beforeTools!.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(afterTools!.x - beforeTools!.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(afterTrigger!.y - beforeTrigger!.y)).toBeLessThanOrEqual(2);
    expect(afterBody!.y).toBeGreaterThanOrEqual(afterRow!.y + afterRow!.height - 1);
    expect(afterBody!.y).toBeGreaterThanOrEqual(afterTools!.y + afterTools!.height - 1);
    expect(Math.abs(afterBody!.width - afterHeader!.width)).toBeLessThanOrEqual(2);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

    if (visualReview) {
      await header.screenshot({ path: info.outputPath(`scene-header-${viewport.name}-open.png`) });
      await page.screenshot({ path: info.outputPath(`scene-page-${viewport.name}-open.png`) });
    }

    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toBeHidden();
  }
});

test('RisuMessageSurface morphChildren syncs dirty radio checkedness while preserving unchanged controls', async ({
  page,
}, info) => {
  const title = `Risu dirty radio sync ${randomUUID()}`;
  const lua = [
    'local function bump(id)',
    '  local n = (tonumber(getChatVar(id, "tick")) or 0) + 1',
    '  setChatVar(id, "tick", tostring(n))',
    'end',
    'function onButtonClick(id, btn)',
    '  if btn == "open" then setChatVar(id, "panel_open", "1"); bump(id); pcall(reloadDisplay, id)',
    '  elseif btn == "close" then setChatVar(id, "panel_open", "0"); bump(id); pcall(reloadDisplay, id)',
    '  elseif btn == "ping" then bump(id); pcall(reloadDisplay, id)',
    '  end',
    'end',
    'listenEdit("editDisplay", function(id, data)',
    '  if type(data) ~= "string" or not data:find("[PANEL]", 1, true) then return data end',
    '  local open = getChatVar(id, "panel_open") == "1"',
    '  local tick = getChatVar(id, "tick")',
    '  if tick == "null" or tick == "" then tick = "0" end',
    '  local chk = open and " checked" or ""',
    '  local html = "<div class=\\"demo-shell\\" data-tick=\\"" .. tick .. "\\">"',
    '    .. "<label class=\\"demo-open\\"><input type=\\"radio\\" name=\\"demo_o\\" data-o=\\"1\\"" .. chk .. ">열기</label>"',
    '    .. "<label class=\\"demo-close\\"><input type=\\"radio\\" name=\\"demo_o\\" data-o=\\"0\\">닫기</label>"',
    '    .. "<div class=\\"demo-panel\\">패널 본문 tick=" .. tick .. "</div>"',
    '    .. "<input id=\\"demo-flag\\" type=\\"checkbox\\"" .. (tick == "5" and "" or " checked") .. ">"',
    '    .. "<button type=\\"button\\" risu-btn=\\"open\\">서버 열기</button>"',
    '    .. "<button type=\\"button\\" risu-btn=\\"close\\">서버 닫기</button>"',
    '    .. "<button type=\\"button\\" risu-btn=\\"ping\\">핑</button></div>"',
    '  return data:gsub("%[PANEL%]", function() return html end)',
    'end)',
  ].join('\n');

  await startNativeBot(page, title, {
    firstMes: '[PANEL]',
    backgroundHTML:
      '<style>.demo-panel{display:none;}.demo-shell:has([data-o="1"]:checked) .demo-panel{display:block;}</style>',
    lua,
    description: 'Synthetic Risu morph control test',
    triggerComment: 'Demo Panel',
    packageId: `risu-morph-${randomUUID()}`,
    startPrefix: 'risu-morph-start',
  });

  const surface = page.locator('.risu-message-surface').first();
  const panel = surface.locator('.demo-panel');
  const flag = surface.locator('#demo-flag');
  let tick = 0;
  const clickBtn = async (name: string) => {
    const wait = page.waitForResponse(
      (res) => res.url().endsWith('/risu-action') && res.request().method() === 'POST'
    );
    await surface.locator(`[risu-btn="${name}"]`).click();
    expect((await wait).status()).toBe(200);
    await expect(panel).toHaveText(`패널 본문 tick=${++tick}`);
  };

  await expect(panel).toBeHidden();

  await surface.locator('.demo-open').click();
  await expect(panel).toBeVisible();
  await surface.locator('.demo-close').click();
  await expect(panel).toBeHidden();
  await clickBtn('open');
  await expect(panel).toBeVisible();

  await surface.locator('.demo-close').click();
  await expect(panel).toBeHidden();
  await clickBtn('open');
  await expect(panel).toBeVisible();

  await clickBtn('close');
  await expect(panel).toBeHidden();

  await flag.uncheck();
  await expect(flag).not.toBeChecked();
  await surface.locator('.demo-open').click();
  await expect(panel).toBeVisible();
  await clickBtn('ping');
  await expect(panel).toBeVisible();
  await expect(flag).not.toBeChecked();
  if (visualReview) await surface.screenshot({ path: info.outputPath('risu-preserved-input.png') });

  await flag.check();
  await clickBtn('ping');
  await expect(flag).not.toBeChecked();
  await clickBtn('ping');
  await expect(flag).toBeChecked();
});

test('RisuMessageSurface clears stale block anchors and prevents phantom scroll on short conditional openings', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const title = `Risu short free start ${randomUUID()}`;
  const fillerParagraphs = Array.from(
    { length: 220 },
    (_, i) => `Branch filler paragraph ${i + 1} with distinct prose marker line ${i + 1}.`
  ).join('\n\n');
  const firstMes = [
    '{{#when::sc::vis::0}}<demo-launcher/>{{/when}}',
    '{{#when::sc::vis::1}}',
    'Short opening paragraph one in scene one.',
    '',
    'Short opening paragraph two in scene one.',
    '',
    '<demo-bar/>{{/when}}',
    '{{#when::sc::vis::2}}',
    '',
    fillerParagraphs,
    '',
    '{{/when}}',
    '{{#when::sc::vis::free}}<demo-bar/>{{/when}}',
  ].join('\n');

  const lua = [
    'local function ensure(id)',
    '  local s = getChatVar(id, "sc")',
    '  if not s or s == "" or s == "null" then setChatVar(id, "sc", "0") end',
    'end',
    'function onButtonClick(id, btn)',
    '  ensure(id)',
    '  if btn == "go_free" then setChatVar(id, "sc", "free"); pcall(reloadDisplay, id)',
    '  elseif btn == "go_1" then setChatVar(id, "sc", "1"); pcall(reloadDisplay, id)',
    '  elseif btn == "go_0" then setChatVar(id, "sc", "0"); pcall(reloadDisplay, id)',
    '  end',
    'end',
    'listenEdit("editDisplay", function(id, data)',
    '  if type(data) ~= "string" then return data end',
    '  ensure(id)',
    '  if data:find("<demo-launcher", 1, true) then',
    '    local launcher = "<div class=\\"demo-launcher\\"><div class=\\"demo-spacer\\">Launcher header</div>"',
    '      .. "<p class=\\"demo-preview\\">Branch filler paragraph 120 with distinct prose marker line 120.</p>"',
    '      .. "<div class=\\"demo-actions\\"><button type=\\"button\\" risu-btn=\\"go_free\\">자유 시작</button>"',
    '      .. "<button type=\\"button\\" risu-btn=\\"go_1\\">짧은 장면</button></div></div>"',
    '    data = data:gsub("<demo%-launcher%s*/?>", function() return launcher end)',
    '  end',
    '  if data:find("<demo-bar", 1, true) then',
    '    local bar = "<div class=\\"demo-bar\\"><span>백지 대본</span><button type=\\"button\\" risu-btn=\\"go_0\\">런처 복귀</button></div>"',
    '    data = data:gsub("<demo%-bar%s*/?>", function() return bar end)',
    '  end',
    '  return data',
    'end)',
  ].join('\n');

  await startNativeBot(page, title, {
    firstMes,
    backgroundHTML:
      '<style>.demo-launcher{padding:16px}.demo-spacer{height:1300px}.demo-bar{padding:16px;border:1px solid #444;display:flex;justify-content:space-between;align-items:center}</style>',
    lua,
    description: 'Synthetic multi-branch Risu launcher to short free-start scroll test',
    triggerComment: 'Demo Conditional Opening',
    packageId: `risu-short-opening-${randomUUID()}`,
    startPrefix: 'risu-short-opening-start',
  });

  const surface = page.locator('.risu-message-surface').first();
  await expect(surface.locator('.demo-launcher')).toBeVisible();

  const readMetrics = () =>
    page.evaluate(() => {
      const sp = document.querySelector<HTMLElement>('[data-reader-scrollport]')!;
      const surfaceEl = document.querySelector<HTMLElement>('.risu-message-surface')!;
      const anchors = [...document.querySelectorAll<HTMLElement>('.reading-block-anchor')];
      let maxAnchorBottom = 0;
      for (const anchor of anchors) {
        if (anchor.hidden) continue;
        const top = Number.parseFloat(anchor.style.top || '0') || 0;
        const height = Number.parseFloat(anchor.style.height || '0') || 0;
        maxAnchorBottom = Math.max(maxAnchorBottom, top + height);
      }
      return {
        clientHeight: sp.clientHeight,
        scrollHeight: sp.scrollHeight,
        scrollTop: Math.round(sp.scrollTop),
        surfaceHeight: Math.round(surfaceEl.getBoundingClientRect().height),
        anchorCount: anchors.length,
        maxAnchorBottom: Math.round(maxAnchorBottom),
        dataReaderScrolled:
          document.querySelector('.story-workspace')?.hasAttribute('data-reader-scrolled') ?? false,
        latestInlineCount: document.querySelectorAll('.scene-latest-inline').length,
      };
    });

  const launcherMetrics = await readMetrics();
  expect(launcherMetrics.anchorCount).toBe(1);
  expect(launcherMetrics.maxAnchorBottom).toBeLessThanOrEqual(launcherMetrics.surfaceHeight);

  const clickAction = async (btn: string) => {
    const wait = page.waitForResponse(
      (res) => res.url().endsWith('/risu-action') && res.request().method() === 'POST'
    );
    const locator = surface.locator(`[risu-btn="${btn}"]`);
    await locator.scrollIntoViewIfNeeded();
    await locator.click();
    expect((await wait).status()).toBe(200);
  };

  await clickAction('go_free');
  await expect(surface.locator('.demo-bar')).toBeVisible();
  await expect
    .poll(async () => {
      const m = await readMetrics();
      return {
        overflow: m.scrollHeight - m.clientHeight,
        scrollTop: m.scrollTop,
        anchorCount: m.anchorCount,
        dataReaderScrolled: m.dataReaderScrolled,
        latestInlineCount: m.latestInlineCount,
      };
    })
    .toEqual({
      overflow: 0,
      scrollTop: 0,
      anchorCount: 0,
      dataReaderScrolled: false,
      latestInlineCount: 0,
    });

  await clickAction('go_0');
  await expect(surface.locator('.demo-launcher')).toBeVisible();
  await clickAction('go_1');
  await expect(surface.locator('.demo-bar')).toBeVisible();
  await expect
    .poll(async () => {
      const m = await readMetrics();
      return {
        overflow: m.scrollHeight - m.clientHeight,
        anchorCount: m.anchorCount,
        bounded: m.maxAnchorBottom <= m.surfaceHeight,
      };
    })
    .toEqual({
      overflow: 0,
      anchorCount: 2,
      bounded: true,
    });
});

test('main composer Ctrl+Enter submits under Korean IME composition and after blur without compositionend', async ({
  page,
}) => {
  await newChat(page, '합성 · Ctrl+Enter IME 전송');
  const input = page.getByLabel('다음 장면 요청');
  await expect(input).toBeVisible();

  const runBodies: string[] = [];
  page.on('request', (req) => {
    if (/\/api\/chats\/[^/]+\/runs$/.test(req.url()) && req.method() === 'POST') {
      const data = req.postData();
      if (data) runBodies.push(data);
    }
  });

  // 1. Standard Control+Enter submission
  await input.fill('SYNTHETIC_CTRL_ENTER_1: First scene request.');
  await input.focus();
  const firstRun = page.waitForResponse(
    (res) => /\/api\/chats\/[^/]+\/runs$/.test(res.url()) && res.request().method() === 'POST'
  );
  await page.keyboard.press('Control+Enter');
  expect((await firstRun).ok()).toBeTruthy();
  await expect(page.getByTestId('source')).toHaveCount(1);

  // 2. Korean IME composition active (key: 'Process', code: 'Enter', keyCode: 229, isComposing: true)
  await input.fill('한글 조합 중 전송 요청');
  await input.focus();
  const secondRun = page.waitForResponse(
    (res) => /\/api\/chats\/[^/]+\/runs$/.test(res.url()) && res.request().method() === 'POST'
  );
  await input.evaluate((node) => {
    node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    const event = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'isComposing', { value: true });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    node.dispatchEvent(event);
    window.setTimeout(() => {
      node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '청' }));
      node.dispatchEvent(new Event('input', { bubbles: true }));
    }, 30);
  });
  expect((await secondRun).ok()).toBeTruthy();
  await expect(page.getByTestId('source')).toHaveCount(2);

  // 3. Blur without compositionend must not stick composing state for subsequent Ctrl+Enter or '\n' key.
  await input.fill('블러 이후 전송 요청');
  await input.focus();
  await input.evaluate((node) => {
    node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    node.blur();
  });
  await input.focus();
  const thirdRun = page.waitForResponse(
    (res) => /\/api\/chats\/[^/]+\/runs$/.test(res.url()) && res.request().method() === 'POST'
  );
  await input.evaluate((node) => {
    const event = new KeyboardEvent('keydown', {
      key: '\n',
      code: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    node.dispatchEvent(event);
  });
  expect((await thirdRun).ok()).toBeTruthy();
  await expect(page.getByTestId('source')).toHaveCount(3);

  const parsedRequests = runBodies.map((body) => (JSON.parse(body) as { request: string }).request);
  expect(parsedRequests).toEqual([
    'SYNTHETIC_CTRL_ENTER_1: First scene request.',
    '한글 조합 중 전송 요청',
    '블러 이후 전송 요청',
  ]);
});

async function helperStatus(page: Page, state: 'idle' | 'missing') {
  await page.route('**/api/acp/status', (route) =>
    route.fulfill({ json: { state, configOptions: [] } })
  );
}

test('a missing helper executable keeps the manuscript writable and the helper unavailable', async ({
  page,
}) => {
  await helperStatus(page, 'missing');
  await page.setViewportSize({ width: 1366, height: 768 });
  await newChat(page, '항구의 등대');
  await page
    .locator('.workspace-header')
    .getByRole('button', { name: '도우미', exact: true })
    .click();
  const panel = page.locator('#helper-panel');
  await expect(
    panel.getByRole('heading', { name: 'Antigravity 실행기를 찾지 못했어요' })
  ).toBeVisible();
  await expect(panel.getByRole('textbox', { name: '도우미 요청 입력' })).toBeDisabled();
  await expect(panel.getByRole('button', { name: '요청 보내기' })).toBeDisabled();
  await expect(page.getByLabel('다음 장면 요청', { exact: true })).toBeEditable();
});

test('helper collapses tool and thought activity cleanly and preserves upward scroll during live tool updates', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const acpSources: EventSource[] = [];
    (window as unknown as { __pushAcpEvent?: (data: unknown) => void }).__pushAcpEvent = (
      data: unknown
    ) => {
      const serialized = JSON.stringify(data);
      for (const source of acpSources) {
        source.dispatchEvent(new MessageEvent('acp', { data: serialized }));
      }
    };
    window.EventSource = class MockEventSource extends NativeEventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        if (String(url).includes('acp=')) {
          acpSources.push(this);
        }
      }
    };
  });

  await helperStatus(page, 'idle');
  const chat = await newChat(page, '카노와 소아의 로어북');
  const sessionId = 'acp-scroll-collapse-session';
  const baseSession = {
    id: sessionId,
    scopeKey: `chat:${chat.id}`,
    chatId: chat.id,
    scope: { kind: 'chat', chatId: chat.id },
    title: '카노와 소아의 로어북 복구',
    modelId: 'gemini-4-carbon',
    thoughtLevel: 'high',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const longHistory = Array.from({ length: 8 }, (_, index) => [
    {
      id: `u-${index}`,
      role: 'user',
      text: `이전 질문 ${index + 1}: 카노와 소아의 로어북 구조를 단계별로 점검해 줘.`,
      createdAt: new Date().toISOString(),
    },
    {
      id: `a-${index}`,
      role: 'assistant',
      text: `이전 정리 ${index + 1}입니다. 카노와 소아의 로어북 항목을 항목별로 정리하고 연결 관계를 확인해 두었어요. 이어서 누락된 키를 검토하겠습니다.`,
      createdAt: new Date().toISOString(),
    },
  ]).flat();

  const initialToolCalls = [
    {
      toolCallId: 'tc-1',
      name: 'mcp_uimori_guide_read',
      title: '가이드 읽기',
      status: 'completed',
    },
    {
      toolCallId: 'tc-2',
      name: 'mcp_uimori_resource_read',
      title: '서재 자료 읽기',
      status: 'completed',
    },
    {
      toolCallId: 'tc-3',
      name: 'mcp_uimori_resource_read',
      title: '서재 자료 읽기',
      status: 'completed',
    },
    {
      toolCallId: 'tc-4',
      name: 'mcp_uimori_chat_manage',
      title: '채팅 관리 (organize)',
      status: 'failed',
      error: '대상 폴더를 찾지 못했어요.',
    },
    { toolCallId: 'tc-5', name: 'update_steps', title: 'update_steps', status: 'completed' },
    {
      toolCallId: 'tc-6',
      name: 'mcp_uimori_resource_save',
      title: '서재 자료 저장 (clone)',
      status: 'in_progress',
    },
  ];

  const detailPayload = {
    session: baseSession,
    messages: [
      ...longHistory,
      {
        id: 'u-live',
        role: 'user',
        text: '누락된 로어북 엔트리를 모두 복구해 줘.',
        createdAt: new Date().toISOString(),
      },
      {
        id: '__acp_streaming__',
        role: 'assistant',
        text: '',
        thought:
          '**로어북 복구 경로 확인**\n백업 본문과 서재 사본을 비교한다.\n\n**엔트리 복제 진행**\n충돌 없는 순서대로 저장한다.',
        toolCalls: initialToolCalls,
        createdAt: new Date().toISOString(),
      },
    ],
    running: true,
    pendingPermissions: [],
    configOptions: [],
    usage: { used: 140500, size: 1000000 },
    loadedFromAcp: true,
  };

  await page.route('**/api/events*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('acp') === sessionId) {
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: 'event: keepalive\ndata: {}\n\n',
      });
    }
    await route.continue();
  });

  await page.route('**/api/acp/sessions**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname === '/api/acp/sessions') {
      return route.fulfill({ json: [{ ...baseSession, running: true, pendingPermissions: 0 }] });
    }
    if (req.method() === 'GET' && url.pathname === `/api/acp/sessions/${sessionId}`) {
      return route.fulfill({ json: detailPayload });
    }
    await route.continue();
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('채팅 메뉴', { exact: true }).click();
  await page.getByRole('button', { name: '도우미 열기', exact: true }).click();
  const panel = page.locator('#helper-panel');
  await expect(panel).toBeVisible();

  const toolDisclosure = panel.locator('.acp-tool-disclosure');
  const thoughtDisclosure = panel.locator('.acp-thought-disclosure');
  await expect(toolDisclosure).toBeVisible();
  await expect(thoughtDisclosure).toBeVisible();

  // Collapsed by default: shows concise live summary and hides full tool list.
  await expect(toolDisclosure).not.toHaveAttribute('open', '');
  await expect(thoughtDisclosure).not.toHaveAttribute('open', '');
  await expect(toolDisclosure.locator('> summary')).toContainText('서재 자료 저장 (clone) 실행 중');
  await expect(toolDisclosure.locator('> summary')).toContainText('6건');
  await expect(toolDisclosure.locator('> summary')).toContainText('실패 1');
  await expect(thoughtDisclosure.locator('> summary')).toContainText('로어북 복구 경로 확인');

  // Scroll up to read earlier messages; live tool updates must NOT force-scroll back down.
  const scroller = panel.locator('.helper-messages');
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(200);
  await scroller.evaluate((el) => {
    el.scrollTop = 40;
    el.dispatchEvent(new Event('scroll'));
  });

  const jumpButton = panel.locator('.helper-jump-bottom');
  await expect(jumpButton).toHaveClass(/is-visible/);
  await expect(jumpButton).toContainText('진행 중, 아래로');

  // Push several live tool updates + thought delta while user is scrolled near the top.
  await page.evaluate(() => {
    const push = (window as unknown as { __pushAcpEvent: (data: unknown) => void }).__pushAcpEvent;
    push({
      type: 'tool.update',
      toolCall: {
        toolCallId: 'tc-6',
        name: 'mcp_uimori_resource_save',
        title: '서재 자료 저장 (clone)',
        status: 'completed',
      },
    });
    for (let i = 7; i <= 12; i++) {
      push({
        type: 'tool.update',
        toolCall: {
          toolCallId: `tc-${i}`,
          name: 'mcp_uimori_resource_read',
          title: '서재 자료 읽기',
          status: i === 12 ? 'in_progress' : 'completed',
        },
      });
    }
    push({ type: 'thought.delta', text: '\n\n**최종 정합성 검증**\n모든 키가 연결되었다.' });
  });

  await expect(toolDisclosure.locator('> summary')).toContainText('12건');
  const scrollTopAfterUpdates = await scroller.evaluate((el) => el.scrollTop);
  expect(scrollTopAfterUpdates).toBeLessThan(80);

  // Jump back to bottom with the floating pill.
  await jumpButton.click();
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThan(12);
  await expect(jumpButton).not.toHaveClass(/is-visible/);

  // Expanding tool disclosure shows grouped counts, localized built-in tool name, and error text,
  // and stays open across turn.finished.
  await toolDisclosure.locator('> summary').click();
  await expect(toolDisclosure).toHaveAttribute('open', '');
  await expect(toolDisclosure.locator('.acp-tool-timeline')).toContainText('×2');
  await expect(toolDisclosure.locator('.acp-tool-timeline')).toContainText('진행 단계 정리');
  await expect(toolDisclosure.locator('.acp-tool-timeline')).toContainText(
    '대상 폴더를 찾지 못했어요.'
  );

  await page.evaluate(() => {
    const push = (window as unknown as { __pushAcpEvent: (data: unknown) => void }).__pushAcpEvent;
    push({
      type: 'turn.finished',
      stopReason: 'end_turn',
      message: {
        id: 'final-msg-1',
        role: 'assistant',
        text: '카노와 소아의 로어북 복구를 마쳤어요.',
        thought: '**로어북 복구 경로 확인**\n백업 본문과 서재 사본을 비교한다.',
        toolCalls: [
          {
            toolCallId: 'tc-1',
            name: 'mcp_uimori_guide_read',
            title: '가이드 읽기',
            status: 'completed',
          },
          {
            toolCallId: 'tc-2',
            name: 'mcp_uimori_resource_read',
            title: '서재 자료 읽기',
            status: 'completed',
          },
          {
            toolCallId: 'tc-3',
            name: 'mcp_uimori_resource_read',
            title: '서재 자료 읽기',
            status: 'completed',
          },
          {
            toolCallId: 'tc-4',
            name: 'mcp_uimori_chat_manage',
            title: '채팅 관리 (organize)',
            status: 'failed',
            error: '대상 폴더를 찾지 못했어요.',
          },
        ],
        createdAt: new Date().toISOString(),
      },
    });
  });

  await expect(panel).toContainText('카노와 소아의 로어북 복구를 마쳤어요.');
  await expect(toolDisclosure).toHaveAttribute('open', '');
  await expect(toolDisclosure.locator('> summary')).toContainText('도구 4건 실행');

  // Toggle thought open & verify formatted markdown heading renders cleanly.
  await thoughtDisclosure.locator('> summary').click();
  await expect(thoughtDisclosure).toHaveAttribute('open', '');
  await expect(thoughtDisclosure.locator('.acp-thought-prose strong')).toContainText(
    '로어북 복구 경로 확인'
  );
});

test('mobile reader keeps long ruby bases and annotations inside the paragraph on resize', async ({
  page,
}) => {
  await isolateReadingPreferences(page);
  const base = '바람이 잦아들고 달이 떠오르면 작은 배들은 다시 강을 따라 집으로 돌아온다';
  const saying = '아는 자는 좋아하는 자만 못하고, 좋아하는 자는 즐기는 자만 못하다';
  const classical = '知之者不如好之者 好之者不如樂之者';
  const annotation = '하늘에반짝이는작은별'.repeat(6);
  await page.addInitScript(() =>
    localStorage.setItem('uimori:readability', JSON.stringify({ emphasis: 'subtle' }))
  );
  await page.setViewportSize({ width: 360, height: 800 });
  await startNativeBot(page, '강가의 저녁', {
    firstMes: [
      `“‘<ruby>${base}<rt>歸舟</rt></ruby>’라고 했다.”`,
      `“‘<ruby>${saying}<rt>${classical}</rt></ruby>’라더니.”`,
      `하늘에는 <ruby>별<rt>${annotation}</rt></ruby>이 떴다.`,
      '강가의 <ruby>달<rt>月</rt>빛<rt>光</rt></ruby>이 밝았다.',
    ].join('\n\n'),
    backgroundHTML: '',
    description: 'Reading layout fixture',
    triggerComment: '',
    packageId: `ruby-${randomUUID()}`,
    startPrefix: 'ruby',
  });
  const body = page.getByTestId('source-text');
  const rubies = body.locator('ruby');
  await expect(rubies).toHaveText([
    base + '歸舟',
    saying + classical,
    '별' + annotation,
    '달月빛光',
  ]);
  const checkMobile = async () => {
    for (let index = 0; index < 4; index++) {
      await expect(rubies.nth(index).locator('rt').first()).toBeVisible();
    }
    await expect
      .poll(() =>
        rubies.evaluateAll((nodes) =>
          nodes.map((node) => {
            const p = node.closest('p')!;
            return p.scrollWidth - p.clientWidth;
          })
        )
      )
      .toEqual([0, 0, 0, 0]);
    // Long-base rubies wrap natively as ruby in Chromium once text-wrap: pretty is lifted.
    await expect(rubies.nth(0).locator('rt')).toHaveCSS('display', 'ruby-text');
    await expect(rubies.nth(1).locator('rt')).toHaveCSS('display', 'ruby-text');
    expect(await rubies.nth(1).evaluate((node) => node.getClientRects().length)).toBeGreaterThan(1);
    // Unbreakable single-character base + wide annotation falls back cleanly to inline parentheses.
    await expect(rubies.nth(2)).toHaveAttribute('data-reading-inline', '');
    await expect(rubies.nth(2).locator('rt')).toHaveCSS('display', 'inline');
    await expect(rubies.nth(3).locator('rt').first()).toHaveCSS('display', 'ruby-text');
    await expect(body.locator('[data-quote-role="thought"] ruby')).toHaveCount(2);
  };
  await checkMobile();
  await page.setViewportSize({ width: 1366, height: 768 });
  await expect(rubies.nth(0).locator('rt')).toHaveCSS('display', 'ruby-text');
  await expect(rubies.nth(1).locator('rt')).toHaveCSS('display', 'ruby-text');
  await expect(rubies.nth(2).locator('rt')).toHaveCSS('display', 'ruby-text');
  await expect(rubies.nth(2)).not.toHaveAttribute('data-reading-inline', '');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkMobile();
  await page.route('**/sources/*/presentation*', (route) =>
    route.fulfill({ status: 503, json: { error: 'Synthetic presentation failure' } })
  );
  await page.reload();
  await expect(body.locator('.reading-markdown-content ruby')).toHaveCount(4);
  await checkMobile();
});

test('reading room preserves a long passage through docking, resize and focus mode', async ({
  page,
  request,
}) => {
  await helperStatus(page, 'idle');
  const original = await postFixtureChat(request, { data: { title: '북쪽 관측소' } });
  const transcript = await fixtureTranscript(request, await original.json());
  const passages = Array.from(
    { length: 160 },
    (_, i) =>
      `제${i + 1}회 관측 일지. 연주는 창가의 낡은 무전기를 켰다. 지직거리는 잡음 사이로 세 번, 일정한 간격을 두고 종이 울렸다. 윤은 대답 대신 노란 우산을 펼쳤다.`
  );
  transcript.entries.push({ request: '관측 일지', text: passages.join('\n\n'), translation: null });
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/?chat=' + chat.id);
  const sidebar = page.getByRole('separator', { name: '사이드바 폭' });
  await expect(sidebar).toHaveAttribute('aria-valuenow', '320');
  await sidebar.press('ArrowLeft');
  await expect(sidebar).toHaveAttribute('aria-valuenow', '304');
  const passage = page.getByTestId('source-text').getByText(passages[103], { exact: true });
  await expect(passage).toBeVisible();
  await passage.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await expect(passage).toBeInViewport();
  const top = async () => Math.round((await passage.boundingBox())!.y);
  const initial = await top();
  const helper = page
    .locator('.workspace-header')
    .getByRole('button', { name: '도우미', exact: true });
  await helper.click();
  await expect(page.locator('#helper-panel')).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(page.getByTestId('source')).toHaveCSS('width', '720px');
  await page.setViewportSize({ width: 1152, height: 720 });
  await expect.poll(async () => Math.abs((await top()) - initial)).toBeLessThan(3);
  await helper.click();
  await expect(sidebar).toHaveAttribute('aria-valuenow', '304');
  await expect.poll(async () => Math.abs((await top()) - initial)).toBeLessThan(3);
  const input = page.getByLabel('다음 장면 요청', { exact: true });
  await input.fill('아직 보내지 않은 원고');
  await helper.click();
  const helperInput = page.getByRole('textbox', { name: '도우미 요청 입력' });
  await expect(helperInput).toBeEditable();
  await helperInput.fill('바다와 관련된 문장만 찾아줘');
  await page.getByLabel('채팅 메뉴', { exact: true }).click();
  await page.getByRole('button', { name: '집중 읽기', exact: true }).click();
  await expect(page.locator('#helper-panel')).toBeHidden();
  await expect(input).toBeHidden();
  await expect(page.locator('.workspace-header .model-chip')).toBeHidden();
  await page.getByRole('button', { name: '초안 이어 쓰기' }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('아직 보내지 않은 원고');
  await helper.click();
  await expect(helperInput).toHaveValue('바다와 관련된 문장만 찾아줘');
});

test('sidebar search covers the workspace while in-chat search stays local', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await newChat(page, '안개 관측소');
  await page.getByRole('button', { name: '전체 채팅 검색', exact: true }).click();
  const scope = page.getByRole('combobox', { name: '검색 범위' });
  await expect(scope).toHaveValue('workspace');
  await page.getByRole('button', { name: '전체 채팅 검색 닫기' }).click();
  await page.keyboard.press('ControlOrMeta+Shift+f');
  await expect(scope).toHaveValue('chat');
});

test('mobile writing keeps the selected line visible through keyboard resize, collapse and reload', async ({
  page,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await newChat(page, '등대에서 온 편지');
  const input = page.getByRole('textbox', { name: '다음 장면 요청' });
  const draft = Array.from({ length: 60 }, (_, n) => `${n + 1}번째 편지`).join('\n');
  await input.fill(draft);
  await page.getByRole('button', { name: '넓게 쓰기' }).click();
  await input.press('Control+End');
  await input.press('ArrowUp');
  await input.press('Shift+ArrowLeft');
  const selection = () =>
    input.evaluate((node: HTMLTextAreaElement) => {
      const style = getComputedStyle(node);
      const lineHeight = Number.parseFloat(style.lineHeight);
      // The fixture has short, non-wrapping lines.
      const line = node.value.slice(0, node.selectionStart).split('\n').length - 1;
      const y = line * lineHeight + Number.parseFloat(style.paddingTop) - node.scrollTop;
      return {
        start: node.selectionStart,
        end: node.selectionEnd,
        visible: y >= -1 && y + lineHeight <= node.clientHeight + 1,
      };
    });
  const selected = await selection();
  expect(selected.visible).toBe(true);
  expect(selected.end - selected.start).toBe(1);
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 405 });
  await expect.poll(selection).toEqual(selected);
  await page.getByRole('button', { name: '입력창 줄이기' }).click();
  await expect(input).toBeFocused();
  await expect.poll(selection).toEqual(selected);
  await page.reload();
  await expect(input).toHaveValue(draft);
  await expect.poll(selection).toEqual(selected);
  await input.fill('편지를 건넨다.');
  await expect(page.getByRole('button', { name: '넓게 쓰기' })).toBeHidden();
});

test('mobile writing shows the number of staged options and opens their values in one tap', async ({
  page,
  request,
}) => {
  const chat = await postFixtureChat(request, { data: { title: '다음 장면의 옵션' } });
  const { id } = (await chat.json()) as Chat;
  const path = `/api/chats/${id}/options`;
  const { revision, binding, globalValues } = (await (
    await request.get(path)
  ).json()) as ChatOptionState;
  const values = Object.fromEntries(Object.entries(globalValues).slice(0, 2));
  const staged = await request.post(`${path}/oneoff`, {
    data: { operationId: randomUUID(), expectedRevision: revision, binding, values },
  });
  expect(staged.ok(), await staged.text()).toBe(true);
  await page.setViewportSize({ width: 320, height: 405 });
  await page.goto(`/?chat=${id}`);
  const input = page.getByRole('textbox', { name: '다음 장면 요청' });
  await input.fill('바다 쪽으로 걸어간다.');
  const review = page.getByRole('button', { name: '1회 옵션 2개' });
  await review.click();
  const reservation = page.getByRole('region', { name: '1회 옵션 예약' });
  await expect(reservation).toBeInViewport({ ratio: 1 });
  await expect(reservation.locator('dt')).toHaveCount(2);
  await reservation.getByRole('button', { name: '예약 취소' }).click();
  await expect(reservation).toBeHidden();
  await page.getByRole('button', { name: '창작 옵션 닫기' }).click();
  await expect(review).toBeHidden();
  await expect(input).toHaveValue('바다 쪽으로 걸어간다.');
});

test('mobile writing preserves a long request and keeps scene replacement in reach', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '등대 편집실' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  const text =
    '등대 앞에 도착했다.\n\n' +
    '모래 위에 편지가 놓여 있었다.\n\n'.repeat(90) +
    '등대 안으로 들어갔다.';
  transcript.entries.push({ request: '항구를 걷는다.', text, translation: null });
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 440 });
  await page.goto(`/?chat=${chat.id}`);
  const input = page.getByRole('textbox', { name: '다음 장면 요청' });
  const draft = '마지막 편지의 주인을 찾아가자.\n'.repeat(30);
  await input.fill(draft);
  const expand = page.getByRole('button', { name: '넓게 쓰기' });
  await expect(expand).toBeVisible();
  const height = async () => (await input.boundingBox())!.height;
  const normal = await height();
  expect(normal).toBeLessThan(140);
  await input.press('Control+End');
  await input.press('Shift+ArrowLeft');
  const caret = () => input.evaluate((node) => (node as HTMLTextAreaElement).selectionStart);
  const selected = await caret();
  await expand.click();
  expect(await height()).toBeGreaterThan(normal + 60);
  await page.getByRole('button', { name: '입력창 줄이기' }).click();
  await expect(input).toBeFocused();
  expect(await caret()).toBe(selected);
  await expect(input).toHaveValue(draft);

  const scene = page.getByTestId('source');
  await sourceAction(scene, '원문 수정');
  await scene.getByRole('button', { name: '찾아 바꾸기', exact: true }).click();
  const tools = scene.getByTestId('scene-find-replace');
  const editor = scene.getByRole('textbox', { name: '원문 수정 내용' });
  const replace = tools.getByLabel('바꿀 표현');
  await expect(replace).toBeHidden();
  await tools.getByLabel('찾을 표현').fill('등대');
  await tools.getByRole('button', { name: '다음 일치 찾기' }).click();
  await expect(tools.getByRole('status')).toHaveText('1 / 2');
  expect((await editor.boundingBox())!.height).toBeGreaterThan(220);
  await tools.getByRole('button', { name: '바꾸기', exact: true }).click();
  await expect(tools.getByLabel('HTML, CBS, 스토리 UI 보호')).toBeChecked();
  await expect(tools.getByRole('button', { name: '채팅 전체 일괄 찾아 바꾸기' })).toBeInViewport();
  await replace.fill('탑');
  await tools.getByRole('button', { name: '이 장면 모두 바꾸기' }).click();
  await expect(editor).toHaveValue(text.replaceAll('등대', '탑'));
  const undo = tools.getByRole('button', { name: '바꾸기 되돌리기' });
  await expect(undo).toBeInViewport({ ratio: 1 });
  await undo.click();
  await expect(editor).toHaveValue(text);
  await tools.getByRole('button', { name: '접기', exact: true }).click();
  await expect(replace).toBeHidden();
  await scene.getByRole('button', { name: '편집 취소' }).click();
  await expect(input).toHaveValue(draft);
});

test('classic-frame built-in theme keeps scene navigator clear at 4K and mobile focus reading auto-hides chrome', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '클래식 프레임 집중 읽기' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  const paragraphs = Array.from(
    { length: 45 },
    (_, i) => `제${i + 1}문단. 등대 불빛이 항구 안개 사이로 길게 퍼졌다.`
  );
  transcript.entries.push(
    { request: '', text: '첫 장면이 조용히 시작됐다.', translation: null },
    { request: '등대 안으로 들어간다.', text: paragraphs.join('\n\n'), translation: null }
  );
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();

  const bind = await request.post('/api/themes/selection', {
    data: {
      dimension: 'theme',
      scope: 'bot',
      targetId: chat.botId,
      themeId: 'builtin:classic-frame',
    },
  });
  expect(bind.ok(), await bind.text()).toBeTruthy();

  await page.setViewportSize({ width: 2560, height: 1440 });
  await page.goto(`/?chat=${chat.id}`);
  const reader = page.locator('.reader');
  const navigator = page.getByRole('navigation', { name: '장면 탐색' });
  await expect(reader).toBeVisible();
  await expect(navigator).toBeVisible();
  const readerBox = (await reader.boundingBox())!;
  const navBox = (await navigator.boundingBox())!;
  expect(navBox.x + navBox.width).toBeLessThan(readerBox.x);

  const board = page.locator('.workspace-header .world-status-chip');
  await board.click();
  await expect(page.locator('.app-shell')).toHaveClass(/panel-docked/);
  const dockedReaderBox = (await reader.boundingBox())!;
  const dockedNavBox = (await navigator.boundingBox())!;
  expect(dockedNavBox.x + dockedNavBox.width).toBeLessThan(dockedReaderBox.x);
  await board.click();
  await expect(page.locator('.app-shell')).not.toHaveClass(/panel-docked/);

  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.getByLabel('채팅 메뉴', { exact: true }).click();
  await page.getByRole('button', { name: '집중 읽기', exact: true }).click();
  const workspace = page.locator('.story-workspace');
  const activeScroller = page.locator('[data-uimori-body-scroll][slot="body"]').last();
  await expect(page.locator('.app-shell')).toHaveClass(/focus-reading/);
  await expect(activeScroller).toBeVisible();

  await activeScroller.evaluate((el) => {
    const maxTop = el.scrollHeight - el.clientHeight;
    el.scrollTop = Math.round(maxTop * 0.45);
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(workspace).toHaveAttribute('data-focus-chrome-hidden', 'true');

  await activeScroller.evaluate((el) => {
    const maxTop = el.scrollHeight - el.clientHeight;
    el.scrollTop = Math.round(maxTop * 0.25);
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(workspace).not.toHaveAttribute('data-focus-chrome-hidden', 'true');

  const toggle = page.locator('.focus-scene-toggle').last();
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveText('요청과 장면 도구');
});

test('sidebar distinguishes duplicate-title native works and Risu cards and filters the bot tree', async ({
  page,
  request,
}) => {
  const sharedTitle = `같은 제목 테스트 ${Date.now()}`;
  const risu = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title: sharedTitle,
      description: 'Risu card body',
      text: '안녕',
      loading: 'pinned',
      relatedIds: [],
    },
  });
  expect(risu.ok(), await risu.text()).toBeTruthy();

  const nativeWork = createEmptyNativeWork();
  nativeWork.premiseMd = '네이티브 작품 본문';
  const work = await request.post('/api/content', {
    data: {
      kind: 'bot',
      format: 'native-work-v1',
      title: sharedTitle,
      description: nativeWork.premiseMd,
      work: nativeWork,
    },
  });
  expect(work.ok(), await work.text()).toBeTruthy();

  for (let i = 0; i < 4; i++) {
    const extra = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title: `기타 봇 ${i + 1}`,
        description: 'extra',
        text: 'hello',
        loading: 'pinned',
        relatedIds: [],
      },
    });
    expect(extra.ok(), await extra.text()).toBeTruthy();
  }

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const expectFilterIconCentered = async (root: ReturnType<Page['locator']>) => {
    const field = root.locator('.bot-tree-filter');
    const icon = field.locator('> svg');
    const input = field.locator('> input');
    await expect(icon).toBeVisible();
    await expect(input).toBeVisible();
    const [iconBox, inputBox] = await Promise.all([icon.boundingBox(), input.boundingBox()]);
    expect(iconBox).not.toBeNull();
    expect(inputBox).not.toBeNull();
    const iconCenterY = iconBox!.y + iconBox!.height / 2;
    const inputCenterY = inputBox!.y + inputBox!.height / 2;
    expect(Math.abs(iconCenterY - inputCenterY)).toBeLessThanOrEqual(1.5);
    expect(iconBox!.x).toBeGreaterThanOrEqual(inputBox!.x + 8);
  };

  const sidebar = page.locator('.sidebar');
  const filter = sidebar.getByRole('searchbox', { name: '봇과 채팅 빠르게 찾기' });
  const filterToggle = sidebar.getByRole('button', { name: /^목록 필터/ });
  await expect(filter).toBeHidden();
  await expect(filterToggle).toHaveAttribute('aria-expanded', 'false');

  await filterToggle.click();
  await expect(filter).toBeVisible();
  await expect(filter).toBeFocused();
  await expect(filterToggle).toHaveAttribute('aria-expanded', 'true');
  await expectFilterIconCentered(sidebar);
  await filter.fill(sharedTitle);

  const matchingRows = sidebar.locator('.bot-branch-toggle');
  await expect(matchingRows).toHaveCount(2);
  await expect(sidebar.locator('.bot-branch-kind', { hasText: '작품' })).toHaveCount(1);
  await expect(sidebar.locator('.bot-branch-kind', { hasText: 'Risu' })).toHaveCount(1);

  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page
    .getByRole('button', { name: /^탐색 메뉴/ })
    .first()
    .click();
  const drawer = page.locator('.navigation-dialog');
  const drawerFilter = drawer.getByRole('searchbox', { name: '봇과 채팅 빠르게 찾기' });
  const drawerToggle = drawer.getByRole('button', { name: /^목록 필터/ });
  await expect(drawerFilter).toBeHidden();
  await drawerToggle.click();
  await expect(drawerFilter).toBeVisible();
  await expect(drawerFilter).toBeFocused();
  await expectFilterIconCentered(drawer);
  // First Escape clears the query; second closes only the filter bar without dismissing the drawer.
  await drawerFilter.fill(sharedTitle);
  await page.keyboard.press('Escape');
  await expect(drawerFilter).toHaveValue('');
  await expect(drawerFilter).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawerFilter).toBeHidden();
  await expect(drawer).toBeVisible();

  // Reopen and collapse via toolbar toggle button.
  const totalBots = await drawer.locator('.bot-branch-toggle').count();
  expect(totalBots).toBeGreaterThanOrEqual(6);
  await drawerToggle.click();
  await expect(drawerFilter).toBeVisible();
  await drawerFilter.fill(sharedTitle);
  await expect(drawer.locator('.bot-branch-toggle')).toHaveCount(2);
  await drawerToggle.click();
  await expect(drawerFilter).toBeHidden();
  await expect(drawer.locator('.bot-branch-toggle')).toHaveCount(totalBots);

  // Helper tab keeps its conversation search collapsed until header search toggles it.
  await drawer.getByRole('tab', { name: '도우미', exact: true }).click();
  await page
    .getByRole('button', { name: /^탐색 메뉴/ })
    .first()
    .click();
  const helperSearch = drawer.getByRole('searchbox', { name: '도우미 대화 검색' });
  const helperSearchToggle = drawer.getByRole('button', { name: '대화 검색', exact: true });
  await expect(drawer.locator('.acp-sidebar-nav')).toBeVisible();
  await expect(helperSearch).toBeHidden();
  await helperSearchToggle.click();
  await expect(helperSearch).toBeVisible();
  await expect(helperSearch).toBeFocused();
  await helperSearch.fill('확인');
  await page.keyboard.press('Escape');
  await expect(helperSearch).toHaveValue('');
  await expect(helperSearch).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(helperSearch).toBeHidden();
  await expect(drawer).toBeVisible();
  await helperSearchToggle.click();
  await expect(helperSearch).toBeVisible();
  await helperSearchToggle.click();
  await expect(helperSearch).toBeHidden();
});

test('settings search reaches all restored destinations, theme sub-tabs switch cleanly, and unified generation policy saves', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  await navigationAction(page, '설정');

  const app = page.getByRole('dialog', { name: '설정', exact: true });
  const search = app.getByRole('combobox', { name: '설정 검색', exact: true });

  await search.fill('글꼴 추가');
  await search.press('Enter');
  await expect(app.getByRole('tab', { name: '글꼴', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(app.locator('[data-setting="fonts"]')).toBeVisible();
  await expect(app.locator('#theme-layout-heading')).toBeHidden();

  await search.fill('배경 이미지');
  await search.press('Enter');
  await expect(app.getByRole('tab', { name: '배경', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(app.locator('[data-setting="background"]')).toBeVisible();

  await search.fill('번역 프롬프트');
  await search.press('Enter');
  await expect(app.locator('[data-setting="translationPrompt"]')).toBeVisible();

  await search.fill('삽화 프리셋');
  await search.press('Enter');
  await expect(app.locator('[data-setting="illustrationPresets"]')).toBeVisible();

  await search.fill('API 키');
  await search.press('Enter');
  await expect(app.getByRole('tab', { name: /^프로바이더/, exact: false }).first()).toBeVisible();

  await search.fill('모델 추가');
  await search.press('Enter');
  await expect(app.getByRole('textbox', { name: '모델 프리셋 이름' })).toBeVisible();
  await app.getByRole('button', { name: '목록으로' }).first().click();

  await selectSettingsSection(page, '생성 기본값');
  const transContext = app.getByRole('combobox', { name: '번역 참고 범위', exact: true });
  await expect(transContext).toBeVisible();
  await transContext.selectOption('source-only');
  await expect(transContext).toHaveValue('source-only');
  await transContext.selectOption('full');
  await expect(transContext).toHaveValue('full');
});
