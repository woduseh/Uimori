import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { createReadingChat } from './fixtures/personal-workspace.js';

test.use({ hasTouch: true, isMobile: true });

const portrait = { width: 390, height: 844 };
const landscape = { width: 844, height: 390 };
const draft = '물안개가 걷히고 나서야 항구 쪽에 걸린 종이 보였다.\n'.repeat(40);

async function openManuscript(page: Page, title: string) {
  const { chat } = await createReadingChat(page.request, title, 1);
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('source').first()).toBeVisible();
  return page.getByRole('textbox', { name: '다음 장면 요청', exact: true });
}

test('landscape navigation menu receives the same tap as the draft grows', async ({ page }) => {
  await page.setViewportSize(landscape);
  const input = await openManuscript(page, '항구의 안개');
  const menu = page.locator('[data-navigation-menu]');
  await expect(page.locator('.scene-navigator')).toBeVisible();
  for (const text of [draft, '짧은 편지를 건넨다.']) {
    await input.fill(text);
    await expect(input).toHaveValue(text);
    const box = await menu.boundingBox();
    expect(box).not.toBeNull();
    // A locator click could retry or choose a different point under an overlapping rail.
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
    const drawer = page.locator('dialog.navigation-dialog[open]');
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  }
});

test('landscape photo attachments keep the draft, remove and send controls in view', async ({
  page,
}) => {
  await page.setViewportSize(portrait);
  const input = await openManuscript(page, '두 장의 참고 사진');
  await input.fill(draft);
  await page.getByLabel('참고 이미지 파일', { exact: true }).setInputFiles(
    await Promise.all(
      ['#375780', '#702052'].map(async (background, i) => ({
        name: `photo-${i}.png`,
        mimeType: 'image/png',
        buffer: await sharp({ create: { width: 32, height: 32, channels: 3, background } })
          .png()
          .toBuffer(),
      }))
    )
  );
  await expect(page.locator('.draft-request-images .request-image')).toHaveCount(2);
  const send = page.getByRole('button', { name: '원문 생성', exact: true });
  const more = page.getByRole('button', { name: '입력창 더보기', exact: true });
  const remove = page.getByRole('button', { name: 'photo-1.png 제거', exact: true });
  await input.focus();
  for (const height of [300, 240]) {
    await page.setViewportSize({ ...landscape, height });
    for (const control of [input, more, send, remove]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      await control.tap({ trial: true });
    }
  }
  await remove.tap();
  await expect(page.locator('.draft-request-images .request-image')).toHaveCount(1);
  await page.setViewportSize(portrait);
  await expect(input).toHaveValue(draft);
  await expect(send).toBeInViewport({ ratio: 1 });
});

test('a short model picker still scrolls a matching model into reach', async ({
  page,
  request,
}) => {
  const title = `모바일 모델 ${randomUUID().slice(0, 8)}`;
  const connection = await request.post('/api/connections', {
    data: {
      title,
      protocol: 'openai-responses-v1',
      endpoint: 'http://127.0.0.1:9/v1',
      apiKey: 'MOBILE_LAYOUT_SYNTHETIC_KEY',
      enabled: true,
    },
  });
  expect(connection.ok()).toBe(true);
  const preset = await request.post('/api/model-presets', {
    data: {
      title,
      connectionId: (await connection.json()).id,
      modelId: 'synthetic-model',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    },
  });
  expect(preset.ok()).toBe(true);
  await page.setViewportSize(portrait);
  await openManuscript(page, '새로운 모델');
  await page.getByRole('button', { name: '입력창 더보기' }).tap();
  await page.getByTestId('composer-menu-model').tap();
  await page.getByRole('searchbox', { name: '모델 검색' }).fill(title);
  const choice = page.locator('[data-model-choice]').filter({ hasText: title }).last();
  for (const viewport of [
    { width: 390, height: 280 },
    { width: 844, height: 240 },
  ]) {
    await page.setViewportSize(viewport);
    await choice.scrollIntoViewIfNeeded();
    await expect(choice).toBeInViewport({ ratio: 1 });
    await choice.tap({ trial: true });
  }
});

test('a bottom sheet follows a visual-only keyboard without double shifting after a pan or zoom', async ({
  page,
}) => {
  await page.setViewportSize(portrait);
  await openManuscript(page, '키보드를 열고 모델을 검색한다');
  await page.getByRole('button', { name: '입력창 더보기' }).tap();
  await page.getByTestId('composer-menu-model').tap();
  const sheet = page.locator('dialog.chat-model-picker-dialog[open]');
  const search = sheet.getByRole('searchbox', { name: '모델 검색' });
  await search.focus();
  const bottom = () => sheet.evaluate((node) => Math.round(node.getBoundingClientRect().bottom));
  const shift = async (height: number, offsetTop = 0, scale = 1, event = 'resize') => {
    await page.evaluate(
      ({ height, offsetTop, scale, event }) => {
        const viewport = window.visualViewport!;
        Object.defineProperties(viewport, {
          height: { configurable: true, value: height },
          offsetTop: { configurable: true, value: offsetTop },
          scale: { configurable: true, value: scale },
        });
        viewport.dispatchEvent(new Event(event));
      },
      { height, offsetTop, scale, event }
    );
  };
  await shift(405);
  await expect.poll(bottom).toBe(405);
  expect(await search.evaluate((node) => node.getBoundingClientRect().bottom)).toBeLessThan(405);
  await shift(405, 185, 1, 'scroll');
  await expect.poll(bottom).toBe(590);
  await shift(405, 439, 1, 'scroll');
  await expect.poll(bottom).toBe(portrait.height);
  await shift(405);
  await expect.poll(bottom).toBe(405);
  await shift(300, 0, 2);
  await expect.poll(bottom).toBe(portrait.height);
  await shift(portrait.height);
  await expect.poll(bottom).toBe(portrait.height);
});

test('author notes keep the selected line and focus across keyboard resize and rotation', async ({
  page,
}) => {
  await page.setViewportSize(portrait);
  await openManuscript(page, '접었다 펼친 편지');
  await page.getByLabel('채팅 메뉴', { exact: true }).tap();
  await page.getByTestId('chat-menu-directing-panel').tap();
  await page.getByRole('tab', { name: '작가 노트', exact: true }).tap();
  const editor = page.getByRole('textbox', { name: '채팅 작가 노트', exact: true });
  const notes = Array.from({ length: 60 }, (_, index) => `${index + 1}번째 편지`).join('\n');
  await editor.fill(notes);
  await editor.press('Control+End');
  await editor.press('ArrowUp');
  await editor.press('Shift+ArrowLeft');
  const selection = () =>
    editor.evaluate((node: HTMLTextAreaElement) => {
      const style = getComputedStyle(node);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const line = node.value.slice(0, node.selectionStart).split('\n').length - 1;
      const top = line * lineHeight + Number.parseFloat(style.paddingTop) - node.scrollTop;
      return {
        start: node.selectionStart,
        end: node.selectionEnd,
        visible: top >= -1 && top + lineHeight <= node.clientHeight + 1,
      };
    });
  const initial = await selection();
  expect(initial.end - initial.start).toBe(1);
  expect(initial.visible).toBe(true);
  for (const viewport of [{ ...portrait, height: 405 }, landscape, portrait]) {
    await page.setViewportSize(viewport);
    await expect(page.locator('.directing-panel .side-panel-tabs')).toHaveCount(
      viewport === landscape ? 1 : 0
    );
    await expect(editor).toBeFocused();
    await expect.poll(selection).toEqual(initial);
    await expect(editor).toHaveValue(notes);
  }
});
