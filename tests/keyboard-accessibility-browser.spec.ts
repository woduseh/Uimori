import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Chat } from '../core/types.js';
import { control } from './fixtures/browser-test.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { postFixtureChat } from './fixtures/chat.js';
import { createReadingChat } from './fixtures/personal-workspace.js';
import { navigationAction, selectSettingsSection } from './ui-navigation.js';

test('stop confirmation ignores held keys and cannot follow a different run', async ({
  page,
  request,
}) => {
  const first = await postFixtureChat(request, { data: { title: '첫 번째 생성' } });
  expect(first.ok()).toBeTruthy();
  const a = (await first.json()) as Chat;
  const second = await request.post('/api/chats', {
    data: { title: '다른 생성 ' + randomUUID(), botId: a.botId },
  });
  expect(second.ok()).toBeTruthy();
  const b = (await second.json()) as Chat;
  const start = async (chat: Chat) => {
    const res = await request.post(`/api/chats/${chat.id}/runs`, {
      data: {
        request: 'SYNTHETIC_FIRST: At the pier.',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: randomUUID(),
      },
    });
    expect(res.ok()).toBeTruthy();
    return (await res.json()).id as string;
  };
  const cancellations: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST' && path.endsWith('/cancel')) cancellations.push(path);
  });
  await control(request, 'hold', { barrier: 'run' });
  try {
    await start(a);
    const runB = await start(b);
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
    await page.clock.install();
    await page.goto('/?chat=' + a.id);
    const stop = page.getByRole('button', { name: '원문 생성 취소', exact: true });
    const hint = page.getByText('Esc 키를 한 번 더 누르면 원문 생성을 취소해요.', { exact: true });
    await expect(stop).toBeEnabled();
    await page.keyboard.down('Escape');
    await expect(hint).toBeVisible();
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await page.getByRole('button', { name: b.title, exact: true }).click();
    await expect(page.getByRole('heading', { name: b.title, exact: true })).toBeVisible();
    await expect(stop).toBeEnabled();
    await expect(hint).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(hint).toBeVisible();
    await page.clock.fastForward(2100);
    await expect(hint).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(hint).toBeVisible();
    expect(cancellations).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(hint).toBeHidden();
    await expect(stop).toBeHidden();
    expect(cancellations).toEqual([`/api/runs/${runB}/cancel`]);
  } finally {
    await control(request, 'release', { barrier: 'run' });
  }
});

test('a custom palette key can include Shift+Enter without sending a draft', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '보내기와 단축키', 1);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/?chat=' + chat.id);
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '일반');
  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  await dialog.getByRole('button', { name: '변경', exact: true }).click();
  const record = dialog.getByRole('button', { name: '명령 팔레트 열기 단축키 변경' });
  await record.click();
  await expect(dialog.getByRole('button', { name: '취소', exact: true })).toBeFocused();
  await page.keyboard.press('Control+Enter');
  await expect(dialog.getByRole('alert')).toContainText('입력창에서 보내기나 저장');
  await page.keyboard.press('Control+Shift+Enter');
  await expect(record).toBeVisible();
  await dialog.getByRole('button', { name: '설정 닫기' }).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  const sent: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/runs'))
      sent.push(req.url());
  });
  const input = page.getByRole('textbox', { name: '다음 장면 요청' });
  await input.fill('전송하지 않을 원고');
  await input.press('Control+Shift+Enter');
  await expect(page.getByRole('dialog', { name: '명령 팔레트' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('전송하지 않을 원고');
  expect(sent).toEqual([]);
});

test('palette searches command aliases without suggesting the opposite pin action', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '명령 별칭', 1);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/?chat=' + chat.id);
  await expect(page.getByTestId('source').first()).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '명령 팔레트' });
  const input = palette.getByRole('combobox');
  await input.fill('고정 해제');
  await expect(palette.getByRole('option', { name: '이 채팅 상단 고정' })).toHaveCount(0);
  for (const [alias, name] of [
    ['핀', '이 채팅 상단 고정'],
    ['텍스트 저장', '원고 내보내기'],
    ['모델 변경', '이 채팅의 본문 모델'],
    ['이름 바꾸기', '채팅 제목 변경'],
    ['작업 상태', '작업 현황'],
    ['작업 알림', '작업 현황'],
    ['북마크', '장면 목록 및 책갈피'],
  ]) {
    await input.fill(alias);
    await expect(palette.getByRole('option', { name, exact: true })).toBeVisible();
  }
  await input.press('Enter');
  await expect(page.getByRole('dialog', { name: '장면 목록', exact: true })).toBeVisible();
});

test('only the visible attachment control is in the composer tab order', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '키보드로 첨부', 1);
  await page.goto('/?chat=' + chat.id);
  const input = page.getByRole('textbox', { name: '다음 장면 요청' });
  await input.press('Shift+Tab');
  await expect(page.getByLabel('참고 이미지 파일', { exact: true })).not.toBeFocused();
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '입력창 더보기' })).toBeFocused();
  await page.keyboard.press('Enter');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '참고 이미지 첨부', exact: true }).press('Enter'),
  ]);
  await chooser.setFiles([]);
  await expect(page.getByRole('button', { name: '입력창 더보기' })).toBeFocused();
});

test('forced colors preserve a visible switch state on wide and narrow layouts', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '일반');
  const toggle = page.getByRole('switch', { name: '키보드 단축키', exact: true });
  for (const width of [DESKTOP_WIDTH, MOBILE_WIDTH]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(toggle).toHaveCSS('appearance', 'auto');
    await expect(toggle).toBeChecked();
    const on = await toggle.screenshot();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.mouse.move(0, 0);
    await page.getByRole('tab', { name: '일반', exact: true }).focus();
    expect((await toggle.screenshot()).equals(on)).toBe(false);
    await toggle.click();
  }
});
