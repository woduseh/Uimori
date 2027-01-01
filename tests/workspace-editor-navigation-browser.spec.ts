import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import type { Chat } from '../core/types.js';
import { DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { editorChanges, navigationAction, selectEditorSection } from './ui-navigation.js';

const summaryDraft = '비 오는 날에는 평소보다 세 시간 일찍 문을 닫는다.';

async function createWork(request: APIRequestContext, title: string) {
  const work = createEmptyNativeWork();
  work.premiseMd = '비 오는 항구의 서점에서.';
  const response = await request.post('/api/content', {
    data: { kind: 'bot', format: NATIVE_WORK_FORMAT, title, description: work.premiseMd, work },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as Content;
}

async function openGraph(page: Page, request: APIRequestContext, withRunningTask = false) {
  const work = await createWork(request, `서점의 오후 ${Date.now()}`);
  const entity = await request.post(`/api/content/${work.id}/narrative-entities`, {
    data: { slug: 'seoha', kind: 'character', name: '서하', summaryMd: '처음 요약' },
  });
  expect(entity.ok(), await entity.text()).toBe(true);
  const response = await request.post('/api/chats', {
    data: { botId: work.id, title: `${work.title} 채팅` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const chat = (await response.json()) as Chat;
  if (withRunningTask) {
    await page.route('**/api/activity-feed', (route) =>
      route.fulfill({
        json: { items: [], running: [{ chatId: chat.id, kind: 'illustration', count: 1 }] },
      })
    );
  }
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByLabel('다음 장면 요청', { exact: true })).toBeVisible();
  await navigationAction(page, '서재');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(work.title);
  await library.locator('.library-open-content', { hasText: work.title }).first().click();
  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '인물과 세계');
  await studio.getByRole('button', { name: /^서하/ }).click();
  const summary = studio.getByRole('textbox', { name: '핵심 요약', exact: true });
  await expect(summary).toHaveValue('처음 요약');
  const edit = async () => {
    await summary.fill(summaryDraft);
    await expect(editorChanges(studio)).toHaveAccessibleName('바뀐 영역 1곳');
  };
  const guard = page.getByRole('dialog', { name: '편집 중인 자료', exact: true });
  return { work, chat, summary, edit, guard };
}

async function chooseCommand(page: Page, label: string) {
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '명령 팔레트' });
  await palette.getByRole('combobox').fill(label);
  await palette.getByRole('option').filter({ hasText: label }).first().click();
  await expect(palette).toBeHidden();
}

test('a graph-only draft survives a gallery command and cancelled Back, then saves on Back', async ({
  page,
  request,
}) => {
  const { chat, work, edit, summary, guard } = await openGraph(page, request);
  await edit();
  await chooseCommand(page, '삽화 갤러리');
  await guard.getByRole('button', { name: '계속 편집' }).click();
  await expect(summary).toHaveValue(summaryDraft);
  await page.goBack();
  await guard.getByRole('button', { name: '계속 편집' }).click();
  await expect(page).toHaveURL(/\?workspace=library/);
  await expect(summary).toHaveValue(summaryDraft);
  await page.goBack();
  await guard.getByRole('button', { name: '저장하고 이동' }).click();
  await expect(guard).toBeHidden();
  await expect(page.getByLabel('다음 장면 요청', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`chat=${chat.id}`));
  const graph = await request.get(`/api/content/${work.id}/narrative-graph`);
  expect((await graph.json()).entities[0].summaryMd).toBe(summaryDraft);
});

test('copying a chat once asks before leaving the active graph editor', async ({
  page,
  request,
}) => {
  const { chat, edit, summary, guard } = await openGraph(page, request);
  await edit();
  await page.getByRole('button', { name: '좌측 패널 펼치기' }).click();
  await page.locator(`.bot-chat-item[data-chat-id="${chat.id}"]`).hover();
  await page.getByLabel(`${chat.title} 채팅 메뉴`, { exact: true }).click();
  const forks: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith(`/api/chats/${chat.id}/fork`)) forks.push(req.url());
  });
  await page.getByRole('button', { name: '새 채팅으로 분기', exact: true }).click();
  await guard.getByRole('button', { name: '계속 편집' }).click();
  await expect(summary).toHaveValue(summaryDraft);
  expect(forks).toHaveLength(1);
  await chooseCommand(page, '삽화 갤러리');
  await guard.getByRole('button', { name: '초안 버리고 이동', exact: true }).click();
  await expect(page.getByRole('heading', { name: '삽화 갤러리', exact: true })).toBeVisible();
  expect(forks).toHaveLength(1);
});

test('an editor opened from search checks for a newer local draft after the body arrives', async ({
  page,
  request,
}) => {
  const other = await createWork(request, `바다의 편지 ${Date.now()}`);
  const { edit, summary } = await openGraph(page, request);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  await page.route(`**/api/content/${other.id}`, async (route) => {
    reads++;
    await blocked;
    await route.continue();
  });
  try {
    await chooseCommand(page, other.title);
    await expect.poll(() => reads).toBe(1);
    await edit();
  } finally {
    release();
  }
  const guard = page.getByRole('alertdialog', { name: '미저장 자료 확인', exact: true });
  await guard.getByRole('button', { name: '계속 편집' }).click();
  await expect(summary).toHaveValue(summaryDraft);
  expect(reads).toBe(1);
});

test('a branch opened from task history also waits for the library editor', async ({
  page,
  request,
}) => {
  const { chat, edit, summary, guard } = await openGraph(page, request, true);
  await edit();
  const now = new Date().toISOString();
  await page.route(`**/api/chats/${chat.id}/reader-runs`, (route) =>
    route.fulfill({
      json: [
        {
          id: 'run-test',
          chatId: chat.id,
          status: 'completed',
          sourceRevision: 'source-test',
          request: '서점의 오후',
          createdAt: now,
          updatedAt: now,
          snapshot: {},
        },
      ],
    })
  );
  let requests = 0;
  await page.route(`**/api/chats/${chat.id}/fork`, (route) => {
    requests++;
    return route.fulfill({ json: { ...chat, id: 'branch-test', title: '분기 채팅' } });
  });
  await page.getByRole('button', { name: /작업 현황.*진행 중/ }).click();
  await page.getByRole('button', { name: '새 채팅으로 분기', exact: true }).click();
  await guard.getByRole('button', { name: '계속 편집' }).click();
  expect(requests).toBe(1);
  await expect(summary).toHaveValue(summaryDraft);
});
