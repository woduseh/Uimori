import { test, expect, type Page } from '@playwright/test';
import type { AcpSessionDetail, AcpStatus } from '../core/acp.js';
import { DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { createReadingChat } from './fixtures/personal-workspace.js';

async function openHelper(
  page: Page,
  chatId: string,
  history: 'new' | 'empty' | 'retry' | 'approval' | 'login'
) {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const status: AcpStatus = {
    state: history === 'login' ? 'login_required' : 'idle',
    executable: 'mock',
    version: null,
    accountTier: null,
    idleShutdownMs: 900_000,
    activeSessions: 0,
    configOptions: [
      {
        id: 'model',
        name: '모델',
        currentValue: 'A',
        options: [
          { value: 'A', name: '모델 A' },
          { value: 'B', name: '모델 B' },
        ],
      },
    ],
    loginCommand: '',
    customInstructions: '',
    error: null,
  };
  const now = new Date().toISOString();
  const detail: AcpSessionDetail = {
    session: {
      id: 'helper-recovery',
      scopeKey: `chat:${chatId}`,
      scope: { kind: 'chat', chatId },
      chatId,
      title: '점검 대화',
      modelId: 'A',
      thoughtLevel: null,
      createdAt: now,
      updatedAt: now,
    },
    messages: [],
    running: false,
    pendingPermissions: [],
    configOptions: status.configOptions,
    usage: null,
    loadedFromAcp: history !== 'retry',
  };
  // Keep the real workspace invalidation stream without subscribing to a fake ACP id.
  await page.route('**/api/events*', (route) => {
    const url = new URL(route.request().url());
    url.searchParams.delete('acp');
    return route.continue({ url: url.href });
  });
  await page.route('**/api/acp/status*', (route) => route.fulfill({ json: status }));
  const sent: string[] = [];
  let reads = 0;
  let listReads = 0;
  let pending = 1;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/acp/sessions**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/acp/sessions') {
      if (req.method() === 'POST') {
        expect(req.postDataJSON()).toMatchObject({ modelId: 'B' });
        return route.fulfill({ status: 409, json: { code: 'ACP_CONFIG_REJECTED' } });
      }
      listReads++;
      const sessions =
        history === 'new' || history === 'login'
          ? []
          : [{ ...detail.session, running: false, pendingPermissions: 0 }];
      if (history === 'approval') {
        sessions.push(
          {
            ...detail.session,
            id: 'review-1',
            title: '원고 정리',
            running: true,
            pendingPermissions: pending,
          },
          {
            ...detail.session,
            id: 'review-2',
            title: '오탈자 검사',
            running: true,
            pendingPermissions: 0,
          }
        );
      }
      return route.fulfill({ json: sessions });
    }
    if (path.endsWith('/messages')) {
      sent.push(req.postDataJSON().text);
      await gate;
      return route.fulfill({ status: 409, json: { code: 'ACP_TURN_BUSY' } });
    }
    reads++;
    if (history === 'retry' && reads > 1) {
      detail.loadedFromAcp = true;
      detail.messages = [
        {
          id: 'restored',
          role: 'assistant',
          text: '이전 작업을 확인했어요.',
          createdAt: now,
          stopReason: 'end_turn',
        },
      ];
    }
    return route.fulfill({ json: detail });
  });
  await page.goto(`/?chat=${chatId}`);
  await page.getByTestId('source').first().waitFor();
  await page.locator('button[aria-controls="helper-panel"][aria-label="도우미"]').click();
  const panel = page.locator('#helper-panel');
  await expect(panel).toBeVisible();
  return {
    panel,
    input: panel.getByLabel('도우미 요청 입력', { exact: true }),
    sent,
    release,
    status,
    listReads: () => listReads,
    setPending: (value: number) => {
      pending = value;
    },
  };
}

test('helper shows a waiting conversation without revealing the approval details or refetching on input', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '도우미 승인 표시', 1);
  const { panel, input, release, listReads, setPending } = await openHelper(
    page,
    chat.id,
    'approval'
  );
  release();
  const picker = panel.getByLabel('도우미 대화 선택');
  await expect(picker.locator('option[value="review-1"]')).toHaveText('[승인 대기] 원고 정리');
  await expect(picker.locator('option[value="review-2"]')).toHaveText('오탈자 검사 (진행 중)');
  await panel.getByRole('button', { name: '도우미 크게 보기' }).click();
  const row = page.locator('.acp-sidebar-link').filter({ hasText: '원고 정리' });
  await expect(row).toContainText('승인 대기');
  await expect(page.locator('.acp-sidebar-waiting')).toHaveCount(1);
  const before = listReads();
  await input.pressSequentially('draft text');
  expect(listReads()).toBe(before);
  for (const count of [0, 1]) {
    setPending(count);
    const result = await request.post('/api/test/live-frame', {
      data: { event: 'invalidate', data: { name: 'acp-sessions' } },
    });
    expect(result.ok()).toBe(true);
    await expect(row.locator('.acp-sidebar-waiting')).toHaveCount(count);
  }
  await expect(input).toHaveValue('draft text');
});

test('a completed but rejected helper login returns to a fresh start without submitting the old code again', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '도우미 로그인 재시작', 1);
  await page.addInitScript(() => {
    window.open = () => null;
  });
  let starts = 0;
  let submissions = 0;
  await page.route('**/api/acp/login/start', (route) => {
    starts++;
    return route.fulfill({ json: { authUrl: 'https://example.invalid/test-login' } });
  });
  const { panel, release, status } = await openHelper(page, chat.id, 'login');
  release();
  await page.route('**/api/acp/login/complete', (route) => {
    submissions++;
    return route.fulfill({ json: { ok: false, error: '로그인 세션이 만료됐어요.', status } });
  });
  const start = panel.getByRole('button', { name: 'Google 계정으로 로그인', exact: true });
  const field = panel.getByLabel('인증 코드 또는 완료 페이지 주소');
  await start.click();
  await field.fill('SYNTHETIC');
  await panel.getByRole('button', { name: '로그인 완료', exact: true }).click();
  await expect(panel.getByText('로그인 세션이 만료됐어요.')).toBeVisible();
  await expect(field).toHaveCount(0);
  await start.click();
  await expect(field).toHaveValue('');
  expect(starts).toBe(2);
  expect(submissions).toBe(1);
});

test('a rejected helper request stays recoverable alongside a second draft', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '도우미 입력 보존', 1);
  const { panel, input, sent, release } = await openHelper(page, chat.id, 'empty');
  const first = '첫 장면의 날짜를 확인해 주세요.';
  const next = '두 번째 장면도 검토해 주세요.';
  await input.fill(first);
  await input.press('Control+Enter');
  try {
    await expect.poll(() => sent).toEqual([first]);
    await input.fill(next);
  } finally {
    release();
  }
  const recover = panel.getByRole('button', { name: '입력 앞에 붙이기' });
  await expect(recover).toBeVisible();
  await expect(input).toHaveValue(next);
  await recover.click();
  await expect(input).toHaveValue(`${first}\n\n${next}`);
  await expect(recover).toBeHidden();
  expect(sent).toEqual([first]);
});

test('a rejected helper model keeps the draft without sending a prompt', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '도우미 모델 오류', 1);
  const { panel, input, sent, release } = await openHelper(page, chat.id, 'new');
  release();
  await panel.getByRole('button', { name: /도우미 모델 선택/ }).click();
  await page
    .getByRole('dialog', { name: '도우미 모델 선택' })
    .getByRole('button', { name: /모델 B/ })
    .click();
  const requestText = '문장을 검토해 주세요.';
  await input.fill(requestText);
  await input.press('Control+Enter');
  await expect(panel.getByText(/선택한 모델이나 사고 수준을 적용하지 못했어요/)).toBeVisible();
  await expect(input).toHaveValue(requestText);
  expect(sent).toEqual([]);
});

test('an unavailable helper replay offers retry instead of suggesting an empty conversation', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '도우미 이력 복구', 1);
  const { panel, input, sent, release } = await openHelper(page, chat.id, 'retry');
  release();
  await expect(panel.getByText(/이전 도우미 대화를 불러오지 못했어요/)).toBeVisible();
  await expect(panel.getByText('지금까지의 전개 요약')).toBeHidden();
  await expect(input).toBeDisabled();
  await panel.getByRole('button', { name: '다시 불러오기' }).click();
  await expect(panel.getByText('이전 작업을 확인했어요.')).toBeVisible();
  await expect(input).toBeEnabled();
  expect(sent).toEqual([]);
});
