import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { ReaderActivity } from '../core/types.js';
import { fixtureTranscript, postFixtureChat } from './fixtures/chat.js';

async function setup(page: Page) {
  const empty = await postFixtureChat(page.request, { data: { title: '삽화 이력' } });
  const transcript = await fixtureTranscript(page.request, await empty.json());
  transcript.entries.push({ request: '등대의 일지', text: '기록을 펼쳤다.', translation: null });
  const response = await page.request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: randomUUID() },
  });
  expect(response.ok()).toBeTruthy();
  const { chat } = await response.json();
  return String(chat.id);
}

function activity(i: number, status = 'completed'): ReaderActivity {
  const at = new Date(1700000000000 - i).toISOString();
  return {
    id: 'image-' + i,
    kind: 'illustration',
    status,
    generation: 1,
    sourceRevision: null,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: at,
    summary: { subject: '삽화 번호 ' + i, generator: 'fixture', illustrationTask: 'render' },
  };
}

async function open(page: Page, id: string) {
  await page.goto('/?chat=' + id);
  await expect(page.getByTestId('source')).toHaveCount(1);
  await page.locator('.chat-menu > summary').click();
  await page.getByRole('button', { name: '작업 현황', exact: true }).click();
  return page.getByRole('dialog', { name: '작업 현황', exact: true });
}

test('illustration history counts earlier failures and pages only the active filter', async ({
  page,
}) => {
  const id = await setup(page);
  const keys: string[] = [];
  const illustrationCounts = { all: 101, running: 0, issue: 1 };
  const earlier = activity(101, 'failed');
  await page.route('**/api/chats/' + id + '/activities?**', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const filter = query.get('illustrationFilter');
    const before = query.get('before');
    keys.push(filter + '-' + before);
    const first = filter === 'all' && !before;
    await route.fulfill({
      json: {
        illustrationCounts,
        items: first ? Array.from({ length: 100 }, (_, i) => activity(i)) : [earlier],
        nextCursor: first ? 'earlier' : null,
      },
    });
  });
  const panel = await open(page, id);
  const issue = panel.getByRole('radio', { name: /확인 필요/ });
  await expect(issue).toContainText('1');
  await expect(panel.getByRole('radio', { name: /전체/ })).toContainText('101');
  await expect(panel.getByTestId('illustration-task')).toHaveCount(100);
  await panel.getByRole('button', { name: '이전 삽화 더 보기' }).click();
  await expect(panel.getByTestId('illustration-task')).toHaveCount(101);
  await issue.click();
  await expect.poll(() => keys.includes('issue-null')).toBe(true);
  await expect(panel.getByTestId('illustration-task')).toHaveCount(1);
  await expect(panel.getByTestId('illustration-task')).toContainText('삽화 번호 101');
  await expect(panel.getByRole('button', { name: '이전 삽화 더 보기' })).toHaveCount(0);
  expect(keys).toContain('all-earlier');
  expect(keys).not.toContain('issue-earlier');
});

test('legacy activity responses can still load illustrations after a page of only writing runs', async ({
  page,
}) => {
  const id = await setup(page);
  const filters: string[] = [];
  await page.route('**/api/chats/' + id + '/activities?**', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has('illustrationFilter')) {
      filters.push(String(query.get('illustrationFilter')));
      return route.fulfill({
        status: 400,
        json: { code: 'INVALID_REQUEST', error: 'INVALID_REQUEST' },
      });
    }
    const first = !query.has('before');
    return route.fulfill({
      json: {
        items: first ? [{ ...activity(1), kind: 'main' }] : [activity(2, 'failed')],
        nextCursor: first ? 'old-page' : null,
      },
    });
  });
  const panel = await open(page, id);
  await panel.getByRole('button', { name: '이전 작업 더 보기' }).click();
  await expect(panel.getByTestId('illustration-task')).toContainText('삽화 번호 2');
  await expect(panel.getByRole('radio', { name: /확인 필요/ })).toContainText('1');
  expect(filters).toEqual(['all']);
});
