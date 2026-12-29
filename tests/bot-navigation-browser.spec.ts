import { expect, test, type APIRequestContext } from '@playwright/test';
import type { Chat } from '../core/types.js';
import type { Library } from '../core/product.js';
import { DESKTOP_HEIGHT, DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { postFixtureChat } from './fixtures/chat.js';
import { visibleNavigation } from './ui-navigation.js';

async function createChat(
  request: APIRequestContext,
  title: string,
  botId?: string
): Promise<Chat> {
  const response = botId
    ? await request.post('/api/chats', { data: { title, botId } })
    : await postFixtureChat(request, { data: { title } });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

test('bot filtering preserves folder, bot and matching chat scope across successive searches', async ({
  page,
  request,
}) => {
  const current = await createChat(request, '창고를 조사한다');
  const other = await createChat(request, '등대의 비밀', current.botId);
  // Keep the server and the rest of the browser suite free of the large fixture.
  await page.route('**/api/library?view=summary', async (route) => {
    const library = (await (await route.fetch()).json()) as Library;
    const bot = library.contents.find((item) => item.id === current.botId)!;
    const folders = Array.from({ length: 20 }, (_, i) => ({
      id: `folder-${i}`,
      title: `항구 ${i}`,
      category: 'bot',
      sortPosition: i,
      coverImageHash: null,
    }));
    const contents = Array.from({ length: 200 }, (_, i) => ({
      ...bot,
      id: i === 0 ? bot.id : `bot-${i}`,
      title: `선원 ${i}`,
    }));
    const items = contents.map(({ id }, i) => ({
      kind: 'content',
      id,
      category: 'bot',
      folderId: folders[i % folders.length].id,
    }));
    await route.fulfill({
      json: { ...library, contents, organization: { revision: 1, folders, items } },
    });
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto(`/?chat=${current.id}`);
  const nav = await visibleNavigation(page);
  const owner = nav.locator(`[data-bot-id="${current.botId}"]`);
  await expect(owner.locator('.chat-link[aria-current="page"]')).toHaveText(current.title);
  await nav.getByRole('button', { name: '목록 필터', exact: true }).click();
  const filter = nav.getByRole('searchbox', { name: '봇과 채팅 빠르게 찾기' });
  await filter.fill('등대');
  await expect(nav.locator('.bot-tree-folder')).toHaveCount(1);
  await expect(owner.locator('.chat-link')).toHaveText([other.title]);
  await filter.fill('선원 0');
  await expect(owner.locator('.chat-link')).toHaveCount(2);
  await filter.fill('항구 18');
  await expect(nav.locator('.bot-branch')).toHaveCount(10);
  await filter.fill('일치하지 않음');
  await expect(nav.locator('.bot-tree-filter-empty')).toBeVisible();
  await filter.clear();
  await expect(nav.locator('.bot-tree-folder')).toHaveCount(20);
  await expect(owner.locator('.chat-link[aria-current="page"]')).toHaveText(current.title);
});

test('chat prefetch ignores passing pointers and touch but keeps hover, focus and immediate click', async ({
  page,
  request,
}) => {
  const current = await createChat(request, '지금 읽는 이야기');
  const skipped = await createChat(request, '지나간 이야기', current.botId);
  const touched = await createChat(request, '터치 스크롤', current.botId);
  const hovered = await createChat(request, '잠시 머문 이야기', current.botId);
  const focused = await createChat(request, '키보드로 고른 이야기', current.botId);
  const pin = `/api/chats/${skipped.id}/pin`;
  expect((await request.put(pin, { data: { pinned: true } })).ok()).toBeTruthy();
  try {
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
    await page.goto(`/?chat=${current.id}`);
    const nav = await visibleNavigation(page);
    const link = (chat: Chat) => nav.locator(`[data-chat-id="${chat.id}"] .chat-link`);
    const pinned = nav.locator(`[data-pinned-chat-id="${skipped.id}"] .activity-nav-link`);
    await expect(link(current)).toHaveAttribute('aria-current', 'page');
    await expect(pinned).toBeVisible();
    const reads: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      const match = url.pathname.match(/^\/api\/chats\/([^/]+)\/reader$/u);
      if (match && match[1] !== current.id && !url.searchParams.has('since')) reads.push(match[1]);
    });
    // Enter and leave in the same event turn even on a busy CI worker.
    for (const row of [pinned, link(skipped)]) {
      await row.evaluate((button) => {
        for (const type of ['pointerover', 'pointerout'])
          button.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', bubbles: true }));
      });
    }
    await link(touched).dispatchEvent('pointerover', { pointerType: 'touch' });
    await link(hovered).hover();
    await expect.poll(() => reads.slice()).toEqual([hovered.id]);
    await link(focused).focus();
    await expect.poll(() => reads.slice()).toEqual([hovered.id, focused.id]);
    await pinned.click();
    await expect(link(skipped)).toHaveAttribute('aria-current', 'page');
    await expect.poll(() => reads.slice()).toEqual([hovered.id, focused.id, skipped.id]);
  } finally {
    await request.put(pin, { data: { pinned: false } });
  }
});
