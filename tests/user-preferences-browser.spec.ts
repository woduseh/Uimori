import { expect, test, type Page } from '@playwright/test';
import { createReadingChat } from './fixtures/personal-workspace.js';
import { navigationAction, selectSettingsSection } from './ui-navigation.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { visualReview } from './fixtures/visual-review.js';

const preferences = '**/api/user-preferences';
async function readingSettings(page: Page) {
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '읽기 설정');
  return page.getByRole('radiogroup', { name: '원고의 기본 보기' });
}
function writes(page: Page) {
  const changes: unknown[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT' && new URL(req.url()).pathname === '/api/user-preferences')
      changes.push(req.postDataJSON());
  });
  return changes;
}

test('two independent browsers share the reading language live without echoing or overwriting device layout', async ({
  page,
  browser,
  request,
}) => {
  const { chat } = await createReadingChat(request, '동기화할 원고', 1);
  const seeded = await request.put('/api/user-preferences', {
    data: { readingLanguage: 'translation' },
  });
  expect(seeded.ok()).toBe(true);
  const other = await browser.newPage({ viewport: { width: MOBILE_WIDTH, height: 844 } });
  try {
    await other.addInitScript(() => {
      localStorage.setItem('uimori:reading-language', 'original');
      localStorage.setItem('uimori:font-size', '22');
    });
    const localWrites = writes(page);
    const remoteWrites = writes(other);
    await page.goto(`/?chat=${chat.id}`);
    await other.goto(page.url());
    const scene = other.getByTestId('source');
    await expect(scene).toHaveAttribute('data-representation', 'translation');
    const settings = await readingSettings(page);
    await settings.getByRole('radio', { name: '원문', exact: true }).click();
    await expect(scene).toHaveAttribute('data-representation', 'original');
    await settings.getByRole('radio', { name: '한국어 번역' }).click();
    await expect(scene).toHaveAttribute('data-representation', 'translation');
    expect(await other.evaluate(() => localStorage.getItem('uimori:font-size'))).toBe('22');
    expect(localWrites).toEqual([
      { readingLanguage: 'original' },
      { readingLanguage: 'translation' },
    ]);
    expect(remoteWrites).toEqual([]);
  } finally {
    await other.close();
  }
});

test('a slow first read applies defaults while preserving a new edit and the sidebar sends only the changed field', async ({
  page,
}) => {
  const changed = writes(page);
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let server = { revision: 2, botTreeSort: 'recent', botTreeOrder: ['bot:from-server'] };
  await page.route(preferences, async (route) => {
    if (route.request().method() === 'GET') await ready;
    else server = { ...server, ...route.request().postDataJSON(), revision: server.revision + 1 };
    await route.fulfill({ json: server });
  });
  await page.addInitScript(() => {
    localStorage.setItem('uimori:reading-language', 'original');
    localStorage.setItem('uimori:visual-scale', 'lg');
    localStorage.setItem('uimori:work-design', 'false');
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const settings = await readingSettings(page);
  await expect(settings.getByRole('radio', { name: '원문', exact: true })).toBeChecked();
  await page.getByRole('radio', { name: '완료 후 표시' }).click();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('uimori:response-display')))
    .toBe('complete');
  release();
  await expect(settings.getByRole('radio', { name: '한국어 번역' })).toBeChecked();
  await expect.poll(() => changed).toEqual([{ responseDisplay: 'complete' }]);
  await expect(page.getByRole('radio', { name: '완료 후 표시' })).toBeChecked();
  expect(
    await page.evaluate(() => [
      localStorage.getItem('uimori:visual-scale'),
      localStorage.getItem('uimori:work-design'),
    ])
  ).toEqual([null, null]);
  await page.keyboard.press('Escape');
  await page.getByLabel('봇 정렬 기준').selectOption('manual');
  await expect
    .poll(() => changed)
    .toEqual([{ responseDisplay: 'complete' }, { botTreeSort: 'manual' }]);
  expect(server.botTreeOrder).toEqual(['bot:from-server']);
});

test('offline changes survive reload and retry without re-uploading unrelated device settings', async ({
  page,
}) => {
  let fail = true;
  const changes = writes(page);
  await page.route(preferences, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { revision: 2, readingLanguage: 'translation' } });
    if (fail) return route.abort();
    return route.fulfill({ json: { revision: 3, readingLanguage: 'original' } });
  });
  await page.goto('/');
  const group = await readingSettings(page);
  await group.getByRole('radio', { name: '원문', exact: true }).click();
  const notice = page.getByRole('status', { name: '설정 동기화' });
  await expect(notice).toContainText('이 기기에 보관');
  await page.reload();
  await expect(notice).toBeVisible();
  fail = false;
  await notice.getByRole('button', { name: '다시 시도' }).click();
  await expect.poll(() => changes.length).toBe(3);
  await expect(notice).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('uimori:pending-preferences')))
    .toBeNull();
  expect(changes).toEqual(Array(3).fill({ readingLanguage: 'original' }));
});

test('a legacy favorites list is kept until the reader chooses how to sync it', async ({
  page,
}, info) => {
  await page.route(preferences, (route) => route.fulfill({ json: { revision: 4 } }));
  const changes = writes(page);
  await page.addInitScript(() => localStorage.setItem('uimori:favorite-themes', '["frame"]'));
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 820 });
  await page.goto('/');
  const notice = page.getByRole('status', { name: '설정 동기화' });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('테마 즐겨찾기');
  const message = await notice.locator('.notice-banner-message').boundingBox();
  const actions = await notice.locator('.notice-banner-actions').boundingBox();
  expect(actions!.y).toBeGreaterThanOrEqual(message!.y + message!.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (visualReview)
    await page.screenshot({ path: info.outputPath('preferences-review-mobile.png') });
  await notice.getByRole('button', { name: '서버 설정 사용' }).click();
  await expect(notice).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('uimori:favorite-themes'))).toBeNull();
  expect(changes).toHaveLength(0);
});
