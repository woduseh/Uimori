import { expect, test, type Page } from '@playwright/test';
import type { ReaderDetail } from '../core/types.js';
import { fixtureTranscript, postFixtureChat } from './fixtures/chat.js';
import { createReadingChat } from './fixtures/personal-workspace.js';
import { sourceAction } from './ui-navigation.js';

async function openList(page: Page) {
  await page.getByRole('button', { name: '장면 목록 열기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '장면 목록', exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function jump(page: Page, number: number) {
  const dialog = await openList(page);
  await dialog.getByRole('button', { name: new RegExp(`^${number}번째 장면,`) }).click();
  await expect(dialog).toBeHidden();
}

async function holdWrite(page: Page, path: string) {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(path, async (route) => {
    if (route.request().method() !== 'GET') await pending;
    await route.continue();
  });
  return release;
}

for (const [role, label, endpoint] of [
  ['original', '원문', 'text'],
  ['translation', '번역', 'translation'],
] as const) {
  test(`late ${role} save preserves a newer draft from a reopened editor in the same tab`, async ({
    page,
    request,
  }) => {
    const { chat, detail } = await createReadingChat(request, `다시 연 ${label} 편집기`);
    const start = detail.sources.find((source) => !source.parentRevision)!;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/?chat=${chat.id}&source=${start.id}`);
    await jump(page, 8);
    const scene = page.locator(`#source-${chat.headRevision}`);
    const field = scene.getByRole('textbox', { name: `${label} 수정 내용`, exact: true });
    const reopen = async (expected: string) => {
      await page.goBack();
      await expect(scene).toHaveCount(0);
      await page.goForward();
      await scene.getByTestId(`unsaved-${role}-draft-badge`).click();
      await expect(field).toHaveValue(expected);
    };
    await expect(scene).toBeVisible();
    await sourceAction(scene, `${label} 수정`);
    const first = '먼저 저장한 문장';
    const next = '아직 저장하지 않은 새 문단입니다.\n'.repeat(400);
    await field.fill(first);
    const path = `/api/sources/${chat.headRevision}/${endpoint}`;
    const release = await holdWrite(page, path);
    try {
      const sent = page.waitForRequest(path);
      await scene.getByRole('button', { name: `${label} 저장`, exact: true }).click();
      await sent;
      await reopen(first);
      await field.fill(next);
      // Leaving the page flushes the draft without waiting on its debounce timer.
      await reopen(next);
      const saved = page.waitForResponse(path);
      release();
      expect((await saved).ok()).toBe(true);
      await expect(scene.getByText('편집 중 저장된 내용이 바뀌었어요.')).toBeVisible();
      await reopen(next);
      await expect(scene.getByText('편집 중 저장된 내용이 바뀌었어요.')).toBeVisible();
    } finally {
      release();
    }
  });
}

test('browser back asks before leaving a bookmark note and keeps the preceding reader page', async ({
  page,
  request,
}) => {
  const { chat, detail } = await createReadingChat(request, '읽다가 남긴 책갈피');
  const start = detail.sources.find((source) => !source.parentRevision)!;
  const path = `/api/chats/${chat.id}/bookmarks`;
  const saved = await request.post(path, {
    data: {
      id: crypto.randomUUID(),
      title: '비 오는 강가',
      target: { sourceId: chat.headRevision, representation: 'translation' },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/?chat=${chat.id}&source=${start.id}`);
  await jump(page, 8);
  const scene = page.locator(`#source-${chat.headRevision}`);
  const edit = scene.getByRole('button', { name: '책갈피 추가됨, 메모 편집', exact: true });
  await edit.click();
  const note = page.getByLabel('책갈피 메모');
  const confirmation = page.getByRole('alertdialog', { name: '미저장 책갈피 확인' });
  await note.fill('다음 장면에서 다시 보고 싶은 구절');
  await page.goBack();
  await confirmation.getByRole('button', { name: '계속 편집' }).click();
  await expect(note).toHaveValue('다음 장면에서 다시 보고 싶은 구절');
  await page.goBack();
  await confirmation.getByRole('button', { name: '저장하고 닫기' }).click();
  await expect(note).toBeHidden();
  await expect(scene).toBeVisible();
  expect(await (await request.get(path)).json()).toMatchObject([
    { note: '다음 장면에서 다시 보고 싶은 구절' },
  ]);
  await page.goBack();
  await expect(scene).toHaveCount(0);
});

test('inactive branch bookmarks stay editable without opening the wrong scene', async ({
  page,
  request,
}) => {
  const { chat, detail } = await createReadingChat(request, '갈래가 달라진 책갈피');
  const first = detail.sources.find((source) => source.parentRevision === null)!;
  const path = `/api/chats/${chat.id}`;
  const saved = await request.post(`${path}/bookmarks`, {
    data: {
      id: crypto.randomUUID(),
      title: '여덟 번째 장면',
      note: '다음에 이어 읽기',
      target: { sourceId: chat.headRevision, representation: 'translation' },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const rewound = await request.post(`${path}/branch/rewind`, {
    data: { toSourceId: first.id, expectedHeadRevision: chat.headRevision },
  });
  expect(rewound.ok(), await rewound.text()).toBe(true);
  const openBookmarks = async () => {
    await page.goto(`/?chat=${chat.id}&source=${first.id}`);
    const dialog = await openList(page);
    await dialog.locator('details > summary', { hasText: '책갈피' }).click();
    return dialog;
  };
  const dialog = await openBookmarks();
  const link = dialog.getByRole('button', { name: '여덟 번째 장면', exact: true });
  const before = page.url();
  await expect(link).toBeDisabled();
  await expect(dialog.getByText('다른 갈래', { exact: true })).toBeVisible();
  await link.click({ force: true });
  await expect(dialog).toBeVisible();
  expect(page.url()).toBe(before);
  await dialog.getByRole('button', { name: '여덟 번째 장면 책갈피 편집' }).click();
  const note = page.getByLabel('책갈피 메모');
  await expect(note).toHaveValue('다음에 이어 읽기');
  await note.fill('갈래를 되돌린 후 확인');
  await page.getByRole('button', { name: '책갈피 변경 저장' }).click();
  await expect(note).toBeHidden();
  await expect(dialog.getByText('갈래를 되돌린 후 확인')).toBeVisible();
  expect(page.url()).toBe(before);

  const restored = await request.post(`${path}/branch/select`, {
    data: { targetHeadRevision: chat.headRevision, expectedHeadRevision: first.id },
  });
  expect(restored.ok(), await restored.text()).toBe(true);
  await openBookmarks();
  // Scene 8 is active again even though only scenes 1–5 are on the current reader page.
  await expect(dialog.getByText('갈래를 되돌린 후 확인')).toBeVisible();
  await expect(link).toBeEnabled();
  await link.click();
  await expect(page.locator(`#source-${chat.headRevision}`)).toBeInViewport();
});

test('opening a request search expands the long input without replacing a translated reading mode', async ({
  page,
  request,
}) => {
  const owner = await postFixtureChat(request, { data: { title: '검색한 요청의 언어' } });
  const transcript = await fixtureTranscript(request, await owner.json());
  transcript.entries = [
    { request: '등대로 출발한다', text: 'A morning.', translation: '아침이다.' },
    {
      request: '조용히 걷는다. '.repeat(34) + '마름모열쇠를 찾는다.',
      text: 'A key.',
      translation: '열쇠가 보인다.',
    },
  ];
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: crypto.randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  const { chat } = await imported.json();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(
    (id: string) => sessionStorage.setItem('reader-mode:' + id, 'translation'),
    chat.headRevision
  );
  await page.goto('/?chat=' + chat.id);
  const scene = page.locator('#source-' + chat.headRevision);
  await expect(scene).toHaveAttribute('data-representation', 'translation');
  await page.getByLabel('채팅 메뉴', { exact: true }).click();
  await page.getByRole('button', { name: '집중 읽기', exact: true }).click();
  await expect(scene.getByTestId('source-request')).toBeHidden();
  const search = async (term: string, kind: string) => {
    const dialog = await openList(page);
    await dialog.getByRole('radio', { name: '본문', exact: true }).click();
    await dialog.getByRole('searchbox', { name: '장면 검색어' }).fill(term);
    await dialog.getByRole('button', { name: kind + ' 장면 열기' }).click();
    await expect(dialog).toBeHidden();
  };
  await search('마름모열쇠', '요청');
  const full = scene.getByTestId('source-request').locator('p');
  await expect(full).toBeInViewport();
  await expect(full).toContainText('마름모열쇠');
  await expect(scene).toHaveAttribute('data-representation', 'translation');
  expect(new URL(page.url()).searchParams.has('mode')).toBe(false);
  expect(
    await page.evaluate(
      (id: string) => sessionStorage.getItem('reader-mode:' + id),
      chat.headRevision
    )
  ).toBe('translation');
  await expect
    .poll(() => page.evaluate(() => CSS.highlights.has('uimori-search-match')))
    .toBe(true);
  await search('key', '원문');
  await expect(scene).toHaveAttribute('data-representation', 'original');
  await search('보인다', '번역');
  await expect(scene).toHaveAttribute('data-representation', 'translation');
});

test('applying a partial bulk replacement refreshes the open search for the remaining matches', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '일괄 바꾸기 반영', 2);
  await page.goto(`/?chat=${chat.id}`);
  const dialog = await openList(page);
  await dialog.getByRole('radio', { name: '본문', exact: true }).click();
  const search = dialog.getByRole('searchbox', { name: '장면 검색어' });
  await search.fill('보라색 우산');
  const matches = dialog.locator('.manuscript-search-results article');
  await expect(matches).toHaveCount(2);
  await dialog.locator('.manuscript-bulk-replace > summary').click();
  await dialog.getByLabel('바꿀 표현', { exact: true }).fill('금빛 우산');
  const preview = dialog.getByRole('button', { name: '바꾸기 미리보기' });
  await preview.click();
  await dialog
    .locator('.manuscript-bulk-replace-item')
    .filter({ hasText: '장면 1' })
    .getByRole('checkbox')
    .uncheck();
  const apply = dialog.getByRole('button', { name: '선택 장면 적용 (1개)' });
  await apply.click();
  await expect(matches).toHaveCount(1);
  await expect(matches).toContainText('장면 1');
  await expect(search).toHaveValue('보라색 우산');

  // A new search can finish before the last replacement reaches the server.
  await preview.click();
  const path = `/api/chats/${chat.id}/bulk-replace/apply`;
  const release = await holdWrite(page, path);
  try {
    const sent = page.waitForRequest(path);
    await apply.click();
    await sent;
    await search.fill('금빛 우산');
    await expect(matches).toContainText('장면 2');
    await expect(matches).toHaveCount(1);
  } finally {
    release();
  }
  await expect(matches).toHaveCount(2);
  await expect(search).toHaveValue('금빛 우산');
  await search.fill('보라색 우산');
  await expect(dialog.getByText('일치하는 원고가 없어요.')).toBeVisible();
  await expect(matches).toHaveCount(0);
});

async function interruptPositionSave(page: Page, chatId: string) {
  const path = `/api/chats/${chatId}/reading-position`;
  const writes: string[] = [];
  await page.route(path, (route) => {
    const req = route.request();
    if (req.method() !== 'PUT') return route.continue();
    writes.push(req.postDataJSON().target.sourceId);
    if (writes.length === 1) return route.abort('internetdisconnected');
    return route.continue();
  });
  await page.goto(`/?chat=${chatId}`);
  const failed = page.waitForEvent(
    'requestfailed',
    (req) => req.method() === 'PUT' && new URL(req.url()).pathname === path
  );
  await jump(page, 8);
  const { clientId } = (await failed).postDataJSON();
  return { path, writes, clientId };
}

test('reading position retries a lost write on reconnect without another scroll', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '복구할 위치');
  const { path, writes } = await interruptPositionSave(page, chat.id);
  const retried = page.waitForResponse(path);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const response = await retried;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ target: { sourceId: chat.headRevision } });
  expect(writes).toEqual([chat.headRevision, chat.headRevision]);
});

test('a reconnect cannot replay an older reading position over another tab', async ({
  page,
  request,
}) => {
  const { chat, detail } = await createReadingChat(request, '다른 탭이 먼저 기록한 위치');
  const { path, writes, clientId } = await interruptPositionSave(page, chat.id);
  const first = detail.sources.find((source) => source.parentRevision === null)!;
  const another = await request.put(path, {
    data: { clientId, target: { sourceId: first.id, representation: 'translation' } },
  });
  expect(another.ok()).toBe(true);
  const refreshed = page.waitForResponse(
    (res) => res.request().method() === 'GET' && new URL(res.url()).pathname === path
  );
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  expect(await (await refreshed).json()).toMatchObject({ own: { target: { sourceId: first.id } } });
  const moved = page.waitForResponse(path);
  await jump(page, 1);
  expect(await (await moved).json()).toMatchObject({ target: { sourceId: first.id } });
  expect(writes).toEqual([chat.headRevision, first.id]);
});

for (const [width, height, opening] of [
  [1280, 800, false],
  [390, 844, true],
] as const) {
  test(`scene list reveals the current scene and preserves search focus and scroll at ${width}px`, async ({
    page,
    request,
  }) => {
    const owner = await postFixtureChat(request, { data: { title: '긴 원고의 목차' } });
    const transcript = await fixtureTranscript(request, await owner.json());
    transcript.entries = Array.from({ length: 123 }, (_, i) => ({
      request: `등대 일지 ${i + 1}일째`,
      text: '저녁이 되어 등대 위로 은은한 붉은빛이 흘렀다.\n\n'.repeat(20),
      translation: null,
    }));
    if (opening) transcript.entries.unshift({ request: '', text: '머리말', translation: null });
    const imported = await request.post('/api/chats/import-transcript', {
      data: { transcript, idempotencyKey: crypto.randomUUID() },
    });
    expect(imported.ok(), await imported.text()).toBe(true);
    const { chat } = await imported.json();
    const detail = (await (
      await request.get(`/api/chats/${chat.id}/reader`)
    ).json()) as ReaderDetail;
    const scene = detail.reader.navigation.find((entry) => entry.number === 117)!;
    await page.setViewportSize({ width, height });
    await page.goto(`/?chat=${chat.id}&source=${scene.id}`);
    const position = page.locator('.header-scene-position, .scene-list-toggle > span');
    await expect(position).toHaveText('117 / 123');
    const dialog = await openList(page);
    const list = dialog.locator('.scene-list');
    const current = list.getByRole('button', { name: /^117번째 장면,/ });
    const search = dialog.getByRole('searchbox', { name: '장면 검색어' });
    await expect(current).toBeFocused();
    await expect(current).toBeInViewport();
    await expect(search).toBeInViewport();
    await expect(dialog.locator('summary', { hasText: '책갈피' })).toBeInViewport();
    const top = () => list.evaluate((node) => node.scrollTop);
    const restore = async () => {
      const saved = await top();
      expect(saved).toBeGreaterThan(0);
      await search.fill('117');
      await expect(list.locator('li')).toHaveCount(1);
      await expect(search).toBeFocused();
      await search.clear();
      await expect(search).toBeFocused();
      await expect.poll(top).toBeCloseTo(saved, 0);
    };
    await restore();
    await expect(current).toBeInViewport();
    const previous = dialog.getByRole('button', { name: '이전 목록' });
    await expect(previous).toBeInViewport();
    await previous.click();
    await expect(list).toHaveAttribute('start', '1');
    await expect(list.locator('button').first()).toBeFocused();
    await list.evaluate((node) => {
      node.scrollTop = 420;
    });
    await restore();
    await expect(list).toHaveAttribute('start', '1');
    for (const n of [60, 61, 120, 121]) {
      await search.fill(`등대 일지 ${n}일째`);
      const row = list.getByRole('button', { name: new RegExp(`^${n}번째 장면,`) });
      await row.click();
      await expect(dialog).toBeHidden();
      await expect(position).toHaveText(`${n} / 123`);
      await openList(page);
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
    }
  });
}
