import { test, expect, type Page } from '@playwright/test';
import type { ReaderDestination } from '../core/reader-target.js';
import { fixtureTranscript, postFixtureChat } from './fixtures/chat.js';
import { createReadingChat } from './fixtures/personal-workspace.js';
import { visualReview } from './fixtures/visual-review.js';
import { navigationAction, selectSettingsSection, sourceAction } from './ui-navigation.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';

test.setTimeout(60000);

test('PWUI06 push consent is explicit, preferences are acknowledged before changing, and server opt-out survives browser unsubscribe failure', async ({
  page,
}, info) => {
  const { createECDH, randomBytes } = await import('node:crypto');
  const { generateVAPIDKeys } = await import('web-push');
  const keys = generateVAPIDKeys();
  const ec = createECDH('prime256v1');
  ec.generateKeys();
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/browser-fixture-only',
    keys: {
      p256dh: ec.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
  await page.addInitScript(
    ({ value }) => {
      let permission: NotificationPermission = 'default';
      let subscribed = false;
      let appKey: ArrayBuffer | null = null;
      Reflect.set(window, 'pushPermissionCalls', 0);
      Reflect.set(window, 'pushSubscribeCalls', 0);
      Object.defineProperty(Notification, 'permission', {
        configurable: true,
        get: () => permission,
      });
      Notification.requestPermission = async () => {
        Reflect.set(
          window,
          'pushPermissionCalls',
          Number(Reflect.get(window, 'pushPermissionCalls')) + 1
        );
        permission = 'granted';
        return permission;
      };
      const item = () =>
        ({
          endpoint: value.endpoint,
          expirationTime: null,
          options: { userVisibleOnly: true, applicationServerKey: appKey },
          toJSON: () => value,
          getKey: () => null,
          unsubscribe: async () => {
            throw new Error('Synthetic browser-side unsubscribe failure');
          },
        }) as PushSubscription;
      PushManager.prototype.getSubscription = async () => (subscribed ? item() : null);
      PushManager.prototype.subscribe = async (options) => {
        Reflect.set(
          window,
          'pushSubscribeCalls',
          Number(Reflect.get(window, 'pushSubscribeCalls')) + 1
        );
        appKey = (options!.applicationServerKey as Uint8Array<ArrayBuffer>).buffer;
        subscribed = true;
        return item();
      };
    },
    { value: subscription }
  );
  const defaults = {
    main: true,
    failures: true,
    translation: false,
    illustration: false,
    showTitle: true,
  };
  let device: { revision: number; preferences: typeof defaults; lastError: null } | null = null;
  let rejectNextChange = true,
    prepareCalls = 0,
    subscribeCalls = 0,
    testCalls = 0,
    disabled = false;
  await page.route('**/api/push**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    const body = request.method() === 'GET' ? null : request.postDataJSON();
    if (path === '/api/push/prepare') prepareCalls++;
    if (path === '/api/push/subscription' && request.method() === 'POST') {
      subscribeCalls++;
      expect(body.subscription).toEqual(subscription);
      device = { revision: 1, preferences: body.preferences, lastError: null };
    }
    if (path === '/api/push/subscription' && request.method() === 'PUT') {
      if (rejectNextChange) {
        rejectNextChange = false;
        await route.fulfill({
          status: 409,
          json: { code: 'REVISION_CONFLICT' },
        });
        return;
      }
      device = { revision: device!.revision + 1, preferences: body.preferences, lastError: null };
    }
    if (path === '/api/push/subscription' && request.method() === 'DELETE') {
      disabled = true;
      device = null;
    }
    if (path === '/api/push/test') {
      testCalls++;
      await route.fulfill({ status: 202, json: { status: 'queued' } });
      return;
    }
    await route.fulfill({
      json: { available: true, publicKey: keys.publicKey, device },
    });
  });
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '일반');
  const panel = page.getByRole('region', { name: '작업 완료 알림', exact: true });
  const enabled = panel.getByRole('switch', { name: '작업 완료 알림', exact: true });
  await expect(enabled).not.toBeChecked();
  expect(await page.evaluate(() => Reflect.get(window, 'pushPermissionCalls'))).toBe(0);
  expect(prepareCalls).toBe(0);
  await enabled.click();
  await expect(enabled).toBeChecked();
  expect(await page.evaluate(() => Reflect.get(window, 'pushPermissionCalls'))).toBe(1);
  expect(await page.evaluate(() => Reflect.get(window, 'pushSubscribeCalls'))).toBe(1);
  expect(prepareCalls).toBe(1);
  expect(subscribeCalls).toBe(1);
  await panel.locator('summary').filter({ hasText: '알림 옵션' }).click();
  await expect(panel.getByLabel('요청 완료 (자동 번역 시 번역 후)', { exact: true })).toBeChecked();
  await expect(panel.getByLabel('개별 번역 결과', { exact: true })).not.toBeChecked();
  const title = panel.getByLabel('채팅 제목 표시 (잠금 화면에도 표시될 수 있어요)', {
    exact: true,
  });
  await title.click();
  await expect(panel.getByRole('alert')).toContainText('먼저 반영됐어요');
  await expect(title).toBeChecked();
  await title.click();
  await expect(title).not.toBeChecked();
  await panel.getByRole('button', { name: '테스트 알림 보내기', exact: true }).click();
  await expect(page.locator('.transient-notice[role="status"]')).toContainText('발송 대기열');
  expect(testCalls).toBe(1);
  for (const width of [DESKTOP_WIDTH, MOBILE_WIDTH]) {
    await page.setViewportSize({ width, height: 1000 });
    await panel.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    if (visualReview)
      await page.screenshot({ path: info.outputPath(`push-settings-${width}.png`) });
  }
  await enabled.click();
  await expect(enabled).not.toBeChecked();
  await expect(panel).toContainText('서버 알림은 껐어요.');
  expect(disabled).toBe(true);
  await page.reload();
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '일반');
  await expect(enabled).not.toBeChecked();
  expect(subscribeCalls).toBe(1);
});

async function openNotification(page: Page, target: ReaderDestination) {
  await page.evaluate(async (payload) => {
    const registration = await navigator.serviceWorker.ready;
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', {
        source: registration.active,
        data: { type: 'uimori:notification-open', payload },
      })
    );
  }, target);
}

for (const representation of ['original', 'translation'] as const) {
  test(`legacy worker ${representation} link shows the translation when it arrives after navigation`, async ({
    page,
    request,
  }) => {
    const empty = await postFixtureChat(request, { data: { title: '본문 완료 알림' } });
    const transcript = await fixtureTranscript(request, await empty.json());
    transcript.entries.push({ request: '', text: 'A lantern.', translation: null });
    const imported = await request.post('/api/chats/import-transcript', {
      data: { transcript, idempotencyKey: crypto.randomUUID() },
    });
    expect(imported.ok(), await imported.text()).toBeTruthy();
    const { chat } = await imported.json();
    if (representation === 'translation')
      await page.addInitScript(() => localStorage.setItem('uimori:reading-language', 'original'));
    await page.goto('/');
    await openNotification(page, { chatId: chat.id, sourceId: chat.headRevision, representation });
    const scene = page.getByTestId('source');
    await expect(scene).toHaveAttribute('data-representation', 'original');
    const explicit = representation === 'translation' ? 'translation' : null;
    expect(new URL(page.url()).searchParams.get('mode')).toBe(explicit);
    expect(
      await page.evaluate((id) => sessionStorage.getItem('reader-mode:' + id), chat.headRevision)
    ).toBe(explicit);
    const translated = await request.put(`/api/sources/${chat.headRevision}/translation`, {
      data: {
        text: '등불 하나.',
        expectedRevision: 0,
        expectedSourceHash: await scene.getAttribute('data-content-hash'),
      },
    });
    expect(translated.ok(), await translated.text()).toBeTruthy();
    await expect(scene).toHaveAttribute('data-representation', 'translation');
    await expect(scene.getByTestId('translation-text')).toContainText('등불 하나.');
  });
}

test('PWUI07 a worker notification focuses a semantic scene without reloading; an open manuscript editor defers the navigation', async ({
  page,
  request,
}, info) => {
  const first = await createReadingChat(request, `알림 현재 원고 ${Date.now()}`, 2);
  const next = await createReadingChat(request, `알림 이동 원고 ${Date.now()}`, 2);
  // Transcript imports can create both scenes in the same millisecond.
  // Detail rows break timestamp ties by UUID, not by manuscript order.
  const firstScene = first.detail.sources.find((source) => source.parentRevision === null)!;
  const nextScene = next.detail.sources.find(
    (source) => source.id === next.detail.chat.headRevision
  )!;
  expect(firstScene.text).toContain('Scene 1.');
  expect(nextScene.text).toContain('Scene 2.');
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  await page.goto(`/?chat=${first.chat.id}`);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  const scene = page.locator('[data-testid="source"]').first();
  await sourceAction(scene, '원문 보기');
  await sourceAction(scene, '원문 수정');
  const editor = scene.getByRole('textbox', { name: '원문 수정 내용', exact: true });
  await expect(editor).toHaveValue(firstScene.text);
  await editor.fill('저장하지 않은 원고 초안');
  const before = page.url();
  const initialDocument = await page.evaluate(() => {
    Reflect.set(window, 'notificationDocumentIdentity', crypto.randomUUID());
    return Reflect.get(window, 'notificationDocumentIdentity');
  });
  await openNotification(page, {
    chatId: next.chat.id,
    sourceId: nextScene.id,
    representation: 'translation',
  });
  const banner = page.getByRole('status', { name: '알림의 장면 이동', exact: true });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole('button', { name: '알림으로 이동', exact: true })).toBeDisabled();
  expect(page.url()).toBe(before);
  await expect(editor).toHaveValue('저장하지 않은 원고 초안');
  if (visualReview)
    await page.screenshot({ path: info.outputPath('notification-edit-preserved.png') });
  await scene.getByRole('button', { name: '편집 취소', exact: true }).click();
  await page
    .getByRole('alertdialog', { name: '편집 취소', exact: true })
    .getByRole('button', { name: '초안 버리고 닫기', exact: true })
    .click();
  await banner.getByRole('button', { name: '알림으로 이동', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('source')).toBe(nextScene.id);
  await expect(page.locator(`[data-source-id="${nextScene.id}"]`)).toHaveAttribute(
    'data-representation',
    'translation'
  );
  expect(await page.evaluate(() => Reflect.get(window, 'notificationDocumentIdentity'))).toBe(
    initialDocument
  );
  const markedScene = page.locator(`[data-source-id="${nextScene.id}"]`);
  await markedScene.getByRole('button', { name: '책갈피 추가', exact: true }).click();
  await markedScene.getByRole('button', { name: '책갈피 추가됨, 메모 편집', exact: true }).click();
  const bookmarkEditor = page.getByRole('dialog', { name: '책갈피 편집', exact: true });
  await bookmarkEditor.getByLabel('책갈피 메모').fill('알림으로 이동해도 남아야 하는 메모');
  const bookmarkUrl = page.url();
  await openNotification(page, {
    chatId: first.chat.id,
    sourceId: firstScene.id,
    representation: 'original',
  });
  expect(page.url()).toBe(bookmarkUrl);
  await expect(bookmarkEditor.getByLabel('책갈피 메모')).toHaveValue(
    '알림으로 이동해도 남아야 하는 메모'
  );
  await expect(banner.getByRole('button', { name: '알림으로 이동', exact: true })).toBeDisabled();
  await bookmarkEditor.getByRole('button', { name: '책갈피 변경 저장', exact: true }).click();
  await expect(bookmarkEditor).not.toBeVisible();
  await banner.getByRole('button', { name: '알림으로 이동', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('chat')).toBe(first.chat.id);
  expect(new URL(page.url()).searchParams.has('mode')).toBe(false);
  await expect(page.locator(`[data-source-id="${firstScene.id}"]`)).toHaveAttribute(
    'data-representation',
    'original'
  );
  const savedBookmarks = await (await request.get(`/api/chats/${next.chat.id}/bookmarks`)).json();
  expect(savedBookmarks[0].note).toBe('알림으로 이동해도 남아야 하는 메모');
});
