import { readIllustrationAppearanceProfiles } from '../core/illustration-profiles.js';
import {
  emptyIllustrationPreset,
  type IllustrationPresetCatalog,
} from '../core/illustration-presets.js';
import { NATIVE_WORK_FORMAT, type Content, type NativeWorkContent } from '../core/product.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { PackageImage } from '../core/package-images.js';
import sharp from 'sharp';
import { control } from './fixtures/browser-test.js';
import { MOBILE_WIDTH, DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Chat, ChatDetail, Run } from '../core/types.js';
import type {
  Illustration,
  IllustrationReferences,
  IllustrationSettings,
} from '../core/illustration.js';
import { fixtureBotInput, fixtureTranscript, postFixtureChat } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';
import { captureThemes, visualReview } from './fixtures/visual-review.js';
import {
  navigationAction,
  openChatSettings,
  openSourceActions,
  selectChatSettingsSection,
  selectEditorSection,
  selectSettingsSection,
} from './ui-navigation.js';

test.setTimeout(60000);

async function detail(request: APIRequestContext, id: string): Promise<ChatDetail> {
  const response = await request.get(`/api/chats/${id}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

function defaultScene() {
  const botInput = fixtureBotInput();
  botInput.package.nativeRisu!.card.extensions = { risuai: { backgroundHTML: '' } };
  return {
    botInput,
    title: 'Illustration synthetic',
    key: 'illustration',
    scene: 'Synthetic scene: a lantern lights the quiet river.',
  };
}

type SceneFixture = Omit<ReturnType<typeof defaultScene>, 'botInput'> & {
  botInput: ReturnType<typeof fixtureBotInput> | Omit<NativeWorkContent, 'id' | 'revision'>;
};

async function seed(
  request: APIRequestContext,
  { botInput, title, key, scene }: SceneFixture = defaultScene()
) {
  const bot = await request.post('/api/content', { data: botInput });
  expect(bot.ok(), await bot.text()).toBe(true);
  const created = await request.post('/api/chats', {
    data: { title: `${title} ${Date.now()}`, botId: (await bot.json()).id },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const chat = (await created.json()) as Chat;
  expect(
    (
      await request.patch(`/api/chats/${chat.id}/settings`, {
        data: { ...chat.settings, expectedSettingsRevision: 1 },
      })
    ).ok()
  ).toBeTruthy();
  const before = await detail(request, chat.id);
  const started = await request.post(`/api/chats/${chat.id}/runs`, {
    data: {
      request: scene,
      expectedRevision: before.chat.headRevision,
      expectedSettingsRevision: before.chat.settingsRevision,
      idempotencyKey: `${key}-${chat.id}`,
    },
  });
  expect(started.ok()).toBe(true);
  const run = (await started.json()) as Run;
  await expect
    .poll(
      async () => (await detail(request, chat.id)).runs.find((item) => item.id === run.id)?.status
    )
    .toBe('completed');
  const after = await detail(request, chat.id);
  return { chat, source: after.sources.find((item) => item.runId === run.id)! };
}
async function settings(request: APIRequestContext, patch: Partial<IllustrationSettings>) {
  const current = await request.get('/api/illustration-settings');
  expect(current.ok()).toBeTruthy();
  const { revision, ...body } = (await current.json()) as IllustrationSettings;
  const saved = await request.put('/api/illustration-settings', {
    data: { expectedRevision: revision, ...body, ...patch },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  return (await saved.json()) as IllustrationSettings;
}
async function illustrations(request: APIRequestContext, chatId: string) {
  const response = await request.get(`/api/chats/${chatId}/illustrations`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Illustration[];
}

async function mockReaderImage(page: Page, svg: string) {
  const picture = await sharp(Buffer.from(svg)).webp().toBuffer();
  await page.route('**/api/illustration-images/*', (route) =>
    route.fulfill({ contentType: 'image/webp', body: picture })
  );
  await page.route('**/api/chats/*/reader?*', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    for (const item of body.illustrations ?? [])
      for (const image of item.images) {
        image.width = 800;
        image.height = 450;
      }
    await route.fulfill({ response, json: body });
  });
}

async function planIllustrations(
  request: APIRequestContext,
  chatId: string,
  sourceId: string,
  maxTargets: number,
  fixture?: { delayMs: number }
) {
  const updatedDetail = await detail(request, chatId);
  const currentSource = updatedDetail.sources.find((item) => item.id === sourceId)!;
  const planResp = await request.post(`/api/sources/${sourceId}/illustrations`, {
    data: { expectedSourceHash: currentSource.hash, maxTargets, fixture },
  });
  expect(planResp.ok(), await planResp.text()).toBe(true);
}

async function completedRenders(request: APIRequestContext, chatId: string) {
  return (await illustrations(request, chatId)).filter(
    (item) => item.task === 'render' && item.status === 'completed'
  ).length;
}

function inlinePositions(scene: Locator) {
  return scene.evaluate((root) => {
    const shadow = root.querySelector('.risu-message-surface')?.shadowRoot;
    if (!shadow) return [];
    return [...shadow.querySelectorAll('slot[data-uimori-illustration-slot]')].map((slot) =>
      (slot.previousElementSibling?.textContent ?? '').trim()
    );
  });
}

const byStatus = (status: string) => `[data-testid="illustration"][data-status="${status}"]`;

for (const width of [360]) {
  test(`character profiles keep linked roles reversible and protect drafts on refresh at ${width}px`, async ({
    page,
    request,
  }) => {
    const created = await postFixtureChat(request, { data: { title: `인물 외형 ${width}` } });
    expect(created.ok()).toBe(true);
    const chat = (await created.json()) as Chat;
    const image = await sharp({
      create: { width: 80, height: 80, channels: 3, background: '#6688aa' },
    })
      .png()
      .toBuffer();
    const uploaded = await request.post(`/api/chats/${chat.id}/assets`, {
      data: {
        title: '미라 초상',
        description: '',
        actor: '',
        outfit: '',
        location: '',
        allowedUse: 'both',
        base64: image.toString('base64'),
      },
    });
    expect(uploaded.ok()).toBe(true);
    const asset = await uploaded.json();
    const path = `/api/chats/${chat.id}/illustration-references`;
    const seeded = await request.put(path, {
      data: { expectedRevision: 0, references: [{ ref: asset.id, role: 'style' }] },
    });
    expect(seeded.ok()).toBe(true);
    await page.setViewportSize({ width, height: 915 });
    await page.goto(`/?chat=${chat.id}`);
    await openChatSettings(page);
    await selectChatSettingsSection(page, '이미지');
    const dialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
    const references = dialog.getByRole('region', { name: '삽화 참고', exact: true });
    const role = references.getByLabel('미라 초상 참고 역할');
    await expect(role).toHaveValue('style');
    await references.getByRole('button', { name: '인물 추가' }).click();
    const profile = references.locator('.illustration-character-profile').first();
    await profile.getByLabel('이름', { exact: true }).fill('미라');
    await profile
      .getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
      .fill('짧은 은발과 초록 눈');
    await expect(
      references.getByText('직접 선택 1 / 8, 인물과 착장 포함 1 / 64', { exact: true })
    ).toBeVisible();
    await profile.getByRole('button', { name: '참조 이미지 선택', exact: true }).click();
    await page
      .getByRole('dialog', { name: '참조 이미지 선택', exact: true })
      .getByRole('button', { name: '미라 초상', exact: true })
      .click();
    await expect(profile.getByText('미라 초상', { exact: true })).toBeVisible();
    await expect(role).toHaveValue('character');
    await expect(role).toBeDisabled();
    await references.getByRole('button', { name: '삽화 참고 저장' }).click();
    await expect(references.getByRole('button', { name: '삽화 참고 저장' })).toBeDisabled();
    const saved = (await (await request.get(path)).json()) as IllustrationReferences;
    expect(saved.references).toEqual([{ ref: asset.id, role: 'style' }]);
    expect(saved.characterProfiles).toMatchObject([
      { name: '미라', appearance: '짧은 은발과 초록 눈', referenceRef: asset.id },
    ]);
    await profile.getByRole('button', { name: '이미지 연결 해제', exact: true }).click();
    await expect(role).toHaveValue('style');
    await expect(role).toBeEnabled();
    await profile
      .getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
      .fill('초안: 짧은 은발');
    const remote = await request.put(path, {
      data: {
        expectedRevision: saved.revision,
        references: saved.references,
        characterProfiles: [{ ...saved.characterProfiles[0], appearance: '다른 창에서 바뀐 외형' }],
      },
    });
    expect(remote.ok()).toBe(true);
    await dialog.locator('.chat-settings-image-management > summary').click();
    const assets = dialog.getByRole('region', { name: '이 이야기의 이미지', exact: true });
    await expect(assets.getByText('v2.0 제거 예정')).toBeVisible();
    await expect(assets.getByRole('button', { name: '이미지 등록', exact: true })).toHaveCount(0);
    const extraUploaded = await request.post(`/api/chats/${chat.id}/assets`, {
      data: {
        title: '새 참고',
        description: '새 이미지',
        allowedUse: 'both',
        base64: image.toString('base64'),
      },
    });
    expect(extraUploaded.ok(), await extraUploaded.text()).toBe(true);
    await assets.getByText('정보 편집', { exact: true }).first().click();
    await assets.getByRole('button', { name: '이미지 정보 저장', exact: true }).click();
    await expect(references.getByLabel('새 참고 참고 역할')).toBeVisible();
    await expect(
      profile.getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
    ).toHaveValue('초안: 짧은 은발');
    const savedRequest = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith(path));
    await references.getByRole('button', { name: '삽화 참고 저장' }).click();
    await expect(page.getByRole('alertdialog', { name: '삽화 참고 저장본 확인' })).toHaveCount(0);
    await expect(
      profile.getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
    ).toHaveValue('초안: 짧은 은발');
    expect((await savedRequest).postDataJSON()).not.toHaveProperty('expectedRevision');
    await expect(references.getByRole('button', { name: '삽화 참고 저장' })).toBeDisabled();
    const final = (await (await request.get(path)).json()) as IllustrationReferences;
    expect(final.characterProfiles[0]).toMatchObject({
      name: '미라',
      appearance: '초안: 짧은 은발',
    });
    expect(final.characterProfiles[0].referenceRef).toBeUndefined();
    expect(final.references).toEqual([{ ref: asset.id, role: 'style' }]);
  });
}

test('ILUI01 scene menu requests an illustration, shows the stored image, retries a failure and deletes', async ({
  page,
  request,
}, info) => {
  const { chat, source } = await seed(request);
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 3,
    maxAutoRetries: 0,
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.getByTestId('source').first();
  await expect(scene).toBeVisible();
  await expect(page.getByTestId('illustrations')).toHaveCount(0);
  await openSourceActions(scene);
  const illustrate = page.getByTestId('illustrate');
  await expect(illustrate).toHaveText(/삽화 생성/u);
  await illustrate.click();
  await page
    .getByRole('dialog', { name: '삽화 생성', exact: true })
    .getByRole('button', { name: '삽화 만들기', exact: true })
    .click();
  const strip = page.getByTestId('illustrations').filter({ visible: true });
  await expect(strip).toHaveCount(1);
  const card = strip.getByTestId('illustration').first();
  await expect(card).toHaveAttribute('data-status', 'completed');
  const expand = card.getByRole('button', { name: /펼치기$/u });
  if (await expand.isVisible()) await expand.click();
  const image = card.locator('img');
  await expect(image).toBeVisible();
  expect(
    await image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)
  ).toBe(true);
  await expect(card).toContainText('모의 삽화');
  await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  await card.getByRole('button', { name: '생성 상세', exact: true }).click();
  const detailDialog = page.getByRole('dialog', { name: '삽화 생성 상세', exact: true });
  await expect(detailDialog).toContainText('직접 요청');
  await page.keyboard.press('Escape');
  const stored = (await illustrations(request, chat.id)).filter((item) => item.task === 'render');
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    status: 'completed',
    sourceRevision: source.id,
    origin: 'manual',
  });
  await page.reload();
  await expect(page.getByTestId('illustration').first()).toHaveAttribute(
    'data-status',
    'completed'
  );
  const failing = await request.post(`/api/sources/${source.id}/illustrations`, {
    data: { fixture: { failures: 1 } },
  });
  expect(failing.ok()).toBeTruthy();
  const failedCard = page.locator(byStatus('failed'));
  await expect(failedCard).toHaveCount(1);
  await expect(failedCard.getByRole('alert')).toHaveText('모의 실패예요.');
  await failedCard.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  await failedCard.getByRole('button', { name: '생성 상세', exact: true }).click();
  await expect(detailDialog).toContainText('오류 코드: FIXTURE_FAILURE');
  await page.keyboard.press('Escape');
  await expect(failedCard.getByRole('button', { name: /다시 요청/u })).toHaveAttribute(
    'title',
    /사용량이 추가/u
  );
  await failedCard.getByRole('button', { name: /다시 요청/u }).click();
  await expect(page.locator(byStatus('completed'))).toHaveCount(2);
  await page
    .getByTestId('illustration')
    .last()
    .getByLabel('삽화 작업 메뉴', { exact: true })
    .click();
  await page
    .getByTestId('illustration')
    .last()
    .getByRole('button', { name: /삽화 삭제/u })
    .click();
  const confirm = page.getByRole('alertdialog', { name: '삭제 확인', exact: true });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '삽화 삭제', exact: true }).click();
  await expect(page.getByTestId('illustration')).toHaveCount(1);
  expect(
    (await illustrations(request, chat.id)).filter((item) => item.task === 'render')
  ).toHaveLength(1);
  if (visualReview) await page.screenshot({ path: info.outputPath('illustration-desktop.png') });
  expect((await detail(request, chat.id)).sources[0].text).toBe(source.text);
});

for (const width of [360]) {
  test(`ILUI-DIRECTION manual direction and redraw changes preserve drafts and submit once at ${width}px`, async ({
    page,
    request,
  }, info) => {
    const { chat, source } = await seed(request);
    await settings(request, {
      generator: 'fixture',
      automatic: false,
      maxPerSource: 3,
      maxAutoRetries: 0,
    });
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: width === 360 ? 'light' : 'dark' });
    const manualRequests: Record<string, unknown>[] = [];
    let rejectManual = true;
    await page.route(`**/api/sources/${source.id}/illustrations`, async (route) => {
      manualRequests.push(route.request().postDataJSON());
      if (rejectManual)
        return route.fulfill({ status: 400, json: { error: '합성 삽화 요청 실패' } });
      return route.continue();
    });
    await page.goto(`/?chat=${chat.id}`);
    const scene = page.getByTestId('source').first();
    const openManual = async () => {
      await scene.getByLabel('장면 작업 메뉴', { exact: true }).scrollIntoViewIfNeeded();
      await openSourceActions(scene);
      await page.getByTestId('illustrate').click();
    };
    await openManual();
    const manual = page.getByRole('dialog', { name: '삽화 생성', exact: true });
    const direction = manual.getByRole('textbox', { name: '이번 삽화 연출 (선택)', exact: true });
    const directionText = '비 오는 강가에서 인물의 손과 등불을 가까이 보여 주세요.';
    await expect(direction).toHaveAttribute('maxlength', '8000');
    await direction.fill(directionText);
    await page.keyboard.press('Escape');
    expect(manualRequests).toEqual([]);
    await openManual();
    await expect(direction).toHaveValue(directionText);
    await manual.getByRole('button', { name: '삽화 만들기', exact: true }).click();
    await expect(manual.getByRole('alert')).toHaveText('요청을 처리할 수 없어요. (400)');
    await expect(direction).toHaveValue(directionText);
    if (visualReview)
      await page.screenshot({ path: info.outputPath(`illustration-direction-${width}.png`) });
    await page.keyboard.press('Escape');
    await openManual();
    await expect(direction).toHaveValue(directionText);
    rejectManual = false;
    await manual.getByRole('button', { name: '삽화 만들기', exact: true }).click();
    await expect(manual).toBeHidden();
    expect(manualRequests).toHaveLength(2);
    expect(manualRequests[0]).toEqual(manualRequests[1]);
    expect(manualRequests[1]).toMatchObject({ direction: directionText, maxTargets: 1 });
    const card = page.getByTestId('illustration').first();
    await expect(card).toHaveAttribute('data-status', 'completed');
    const originalImage = (await illustrations(request, chat.id)).find(
      (item) => item.task === 'render' && item.status === 'completed'
    )!;
    const redrawRequests: Record<string, unknown>[] = [];
    let rejectRedraw = true;
    await page.route(`**/api/illustrations/*/regenerate`, async (route) => {
      expect(new URL(route.request().url()).pathname).toBe(
        `/api/illustrations/${originalImage.id}/regenerate`
      );
      redrawRequests.push(route.request().postDataJSON());
      if (rejectRedraw)
        return route.fulfill({ status: 400, json: { error: '합성 다시 그리기 실패' } });
      return route.continue();
    });
    const openRedraw = async () => {
      await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
      await card.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
    };
    await openRedraw();
    const redraw = page.getByRole('dialog', { name: '현재 설정으로 다시 그리기', exact: true });
    const changes = redraw.getByRole('textbox', { name: '변경 요청 (선택)', exact: true });
    const changesText = '구도는 유지하고 등불의 빛을 조금 더 따뜻하게 해 주세요.';
    await expect(changes).toHaveAttribute('maxlength', '8000');
    await changes.fill(changesText);
    await page.keyboard.press('Escape');
    await expect(card.getByLabel('삽화 작업 메뉴', { exact: true })).toBeFocused();
    expect(redrawRequests).toEqual([]);
    await openRedraw();
    await expect(changes).toHaveValue(changesText);
    await redraw.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
    await expect(redraw.getByRole('alert')).toHaveText('요청을 처리할 수 없어요. (400)');
    await expect(changes).toHaveValue(changesText);
    if (visualReview)
      await page.screenshot({ path: info.outputPath(`illustration-redraw-${width}.png`) });
    rejectRedraw = false;
    await redraw.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
    await expect(redraw).toBeHidden();
    expect(redrawRequests).toEqual([
      { changeRequest: changesText },
      { changeRequest: changesText },
    ]);
    await expect.poll(() => completedRenders(request, chat.id)).toBe(2);
    const redrawn = (await illustrations(request, chat.id)).find(
      (item) =>
        item.task === 'render' && item.id !== originalImage.id && item.status === 'completed'
    )!;
    await expect(card).toHaveAttribute('data-illustration-id', redrawn.id);
    await expect(card).toHaveAttribute('data-status', 'completed');
    await expect(card.locator('img').first()).toHaveJSProperty('complete', true);
    expect((await detail(request, chat.id)).sources[0].text).toBe(source.text);
    await openManual();
    await expect(direction).toHaveValue('');
    await page.keyboard.press('Escape');
    await openRedraw();
    await expect(changes).toHaveValue('');
    expect(await redraw.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
}

test('scene list switches saved translations in place and follows a subsequent scroll', async ({
  page,
  request,
}) => {
  const empty = await postFixtureChat(request, { data: { title: '등대의 일지' } });
  const transcript = await fixtureTranscript(request, await empty.json());
  transcript.entries.push(
    { request: '', text: '항구에 닿았다.', translation: null },
    {
      request: '등대의 일지를 펼친다.',
      text: Array.from({ length: 56 }, (_, i) => `Page ${i}. The boat arrived.`).join('\n\n'),
      translation: Array.from(
        { length: 73 },
        (_, i) => `기록 ${i}. ${'안개 속 어선이 부두로 천천히 들어왔다. '.repeat(14)}`
      ).join('\n\n'),
    },
    { request: '책을 덮는다.', text: '종이 조각이 떨어졌다.', translation: null }
  );
  const imported = await request.post('/api/chats/import-transcript', {
    data: { transcript, idempotencyKey: crypto.randomUUID() },
  });
  expect(imported.ok(), await imported.text()).toBeTruthy();
  const { chat } = await imported.json();
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/(sources|jobs)\//u.test(req.url()))
      writes.push(req.url());
  });
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.getByTestId('source').nth(1);
  const paragraph = scene.locator('p').filter({ hasText: /^기록 30\./u });
  await expect(paragraph).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const opener = page.getByRole('button', { name: '장면 목록 열기' });
  const list = page.getByRole('dialog', { name: '장면 목록', exact: true });
  const switcher = list.getByRole('button', { name: '읽던 위치에서 원문과 번역 전환' });
  const toggle = async (next: 'translation' | 'original') => {
    await opener.click();
    await expect(switcher).toBeVisible();
    await switcher.click();
    await expect(list).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(scene).toHaveAttribute('data-representation', next);
  };
  const position = () => paragraph.evaluate((node) => node.getBoundingClientRect().top);
  await opener.click();
  await expect(list).toBeVisible();
  await expect(switcher).toHaveCount(0);
  await list.getByRole('button', { name: /^1번째 장면,/u }).click();
  await expect(opener).toBeFocused();
  // The next scene can already peek below a short opening. Wait for the
  // requested scene to reach the top before scrolling into the passage.
  await expect
    .poll(() =>
      scene.evaluate((node) => {
        const reader = node.closest<HTMLElement>('[data-reader-scrollport]')!;
        return Math.abs(node.getBoundingClientRect().top - reader.getBoundingClientRect().top);
      })
    )
    .toBeLessThan(2);
  await paragraph.evaluate((node) => {
    node.scrollIntoView({ block: 'start', behavior: 'instant' });
    const reader = node.closest<HTMLElement>('[data-reader-scrollport]')!;
    reader.scrollTop += node.getBoundingClientRect().height / 2;
  });
  await expect(paragraph).toBeInViewport();
  const before = await position();
  await toggle('original');
  await expect(scene.getByText(/^Page 23\./u)).toBeInViewport();
  await toggle('translation');
  await expect(paragraph).toBeInViewport();
  expect(Math.abs((await position()) - before)).toBeLessThan(2);
  await toggle('original');
  await scene
    .getByText(/^Page 45\./u)
    .evaluate((line) => line.scrollIntoView({ block: 'start', behavior: 'instant' }));
  await toggle('translation');
  await expect(scene.getByText(/^기록 59\./u)).toBeInViewport();
  expect(writes).toEqual([]);
});

async function openTranslatedPassage(page: Page, request: APIRequestContext) {
  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 9 });
  const title = '삽화가 도착하는 동안 읽기';
  const { chat, source } = await seed(request, {
    botInput: {
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title,
      description: '',
      work: createEmptyNativeWork(),
    },
    title,
    key: 'reading-position',
    scene: '저녁 무렵의 항구를 묘사해 줘.',
  });
  const paragraphs = Array.from({ length: 45 }, (_, i) => i + 1);
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: {
      text: paragraphs
        .map(
          (i) =>
            `Entry ${i}. A fishing boat approached the pier and a lantern lit up in the distance.`
        )
        .join('\n\n'),
      expectedRevision: 0,
    },
  });
  expect(edited.ok(), await edited.text()).toBeTruthy();
  const current = (await detail(request, chat.id)).sources.find((item) => item.id === source.id)!;
  const translated = await request.put(`/api/sources/${source.id}/translation`, {
    data: {
      text: paragraphs
        .map((i) => `기록 ${i}. 어선 한 척이 부두로 다가오고 저 멀리 등불 하나가 켜졌다.`)
        .join('\n\n'),
      expectedRevision: 0,
      expectedSourceHash: current.hash,
    },
  });
  expect(translated.ok(), await translated.text()).toBeTruthy();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.goto(`/?chat=${chat.id}`);
  const paragraph = page
    .locator('[data-representation="translation"] p')
    .filter({ hasText: /^기록 25\./u });
  await expect(paragraph).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { chat, source, paragraph };
}

test('scene task details load completed translation and cumulative illustration records on demand', async ({
  page,
  request,
}) => {
  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 3 });
  const { chat, source } = await seed(request);
  await page.goto(`/?chat=${chat.id}`);
  await page.getByRole('button', { name: '번역 생성', exact: true }).click();
  const activity = page.getByTestId('turn-activity');
  const trigger = activity.locator('.turn-activity-trigger');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  const translation = activity.getByTestId('job-translation');
  await expect(translation).toContainText('완료');
  const jobId = await translation.getAttribute('data-job-id');
  await planIllustrations(request, chat.id, source.id, 1);
  await expect(activity.getByTestId('job-illustration')).toContainText('완료');
  await expect(activity.getByRole('button', { name: '원본 기록' })).toHaveCount(0);
  const usagePath = `/api/sources/${source.id}/illustration-usage`;
  const jobPath = `/api/jobs/${jobId}`;
  const reads: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path === usagePath || path === jobPath) reads.push(path);
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => sessionStorage.setItem('copied-record', text) },
    });
  });
  const copied = () =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem('copied-record') ?? 'null'));
  await activity.getByRole('button', { name: '작업 현황에서 보기' }).click();
  const row = page.getByRole('dialog', { name: '작업 현황' }).getByTestId('run');
  await expect(row).toHaveAttribute('data-run-id', source.runId!);
  await expect(row.getByText('번역 기록', { exact: true })).toBeVisible();
  await expect(row.getByText('삽화 누적 사용량', { exact: true })).toBeVisible();
  expect(reads).toEqual([]);
  await row.getByText('번역 기록', { exact: true }).click();
  await expect(row.locator('pre')).toContainText(jobId!);
  await row.getByRole('button', { name: '번역 JSON 복사' }).click();
  expect(await copied()).toMatchObject({
    jobId,
    sourceRevision: source.id,
    sourceHash: source.hash,
  });
  expect(reads).toEqual([jobPath]);
  await row.getByText('삽화 누적 사용량', { exact: true }).click();
  await expect(row.locator('.illustration-phases dt')).toHaveText([
    '장면 선택',
    '그림 생성',
    '번역 위치 연결',
  ]);
  await row.getByRole('button', { name: '삽화 사용량 JSON 복사' }).click();
  expect(await copied()).toEqual(await (await request.get(usagePath)).json());
  expect(reads).toEqual([jobPath, usagePath]);
  await row.getByRole('button', { name: '원본 JSON 보기' }).click();
  await expect(row.locator('.trace-footer pre')).toContainText('"snapshot"');

  // Hold the next jobs read so that a transient empty list cannot silently remount the fold.
  const jobsPath = `/api/chats/${chat.id}/jobs`;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${jobsPath}?**`, async (route) => {
    await pending;
    await route.continue();
  });
  const changed = page.waitForRequest((req) => new URL(req.url()).pathname === jobsPath);
  try {
    const update = await request.put(`/api/chats/${chat.id}/variables`, {
      data: { set: { weather: '맑음' } },
    });
    expect(update.ok()).toBe(true);
    await changed;
    await expect(
      row.locator('details[open] > summary').filter({ hasText: '번역 기록' })
    ).toBeVisible();
  } finally {
    release();
  }
  await expect(row.getByRole('button', { name: '번역 JSON 복사' })).toBeVisible();
});

test('historical illustration calls stay in the trace without exposing usage for edited text', async ({
  page,
  request,
}) => {
  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 3 });
  const { chat, source } = await seed(request);
  await planIllustrations(request, chat.id, source.id, 1);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(1);
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: { text: 'A different scene after editing.', expectedRevision: 0 },
  });
  expect(edited.ok(), await edited.text()).toBe(true);
  const usage = await request.get(`/api/sources/${source.id}/illustration-usage`);
  expect((await usage.json()).total.modelCalls).toBe(0);
  // The fixture image backend has no provider attempts. Supply a historical call in its trace.
  await page.route(`**/api/chats/${chat.id}/attempts?**`, async (route) => {
    const response = await route.fetch();
    const calls = await response.json();
    const historical = {
      ...calls[0],
      id: 'older-image',
      modelId: 'historical-image-model',
      sceneRunId: source.runId,
      owner: 'illustration',
      kind: 'illustration',
    };
    await route.fulfill({ response, json: [...calls, historical] });
  });
  await page.goto(`/?chat=${chat.id}`);
  const activity = page.getByTestId('turn-activity');
  const trigger = activity.locator('.turn-activity-trigger');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await activity.getByRole('button', { name: '작업 현황에서 보기' }).click();
  const row = page.getByRole('dialog', { name: '작업 현황' }).getByTestId('run');
  const trace = row.getByTestId('run-calls-fold');
  await trace.locator('summary').first().click();
  await expect(trace.getByText('historical-image-model')).toBeVisible();
  await expect(row.getByText('삽화 누적 사용량', { exact: true })).toHaveCount(0);
});

test('in-progress cuts and the expanded job status keep the same paragraph on screen', async ({
  page,
  request,
}) => {
  const { chat, source, paragraph } = await openTranslatedPassage(page, request);
  const trigger = page.getByTestId('turn-activity').locator('.turn-activity-trigger');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await paragraph.scrollIntoViewIfNeeded();
  await expect(paragraph).toBeInViewport();
  const position = () => paragraph.evaluate((node) => node.getBoundingClientRect().top);
  const before = await position();
  // Exercise both the first in-flight update and the final transition to quiet
  // status. Without a delay the local fixture can finish in a single refresh.
  await planIllustrations(request, chat.id, source.id, 9, { delayMs: 180 });
  await expect(page.locator(byStatus('running')).first()).toBeVisible();
  expect(Math.abs((await position()) - before)).toBeLessThan(2);
  await expect(page.locator(byStatus('completed'))).toHaveCount(9);
  await expect(trigger.locator('.sr-only')).toContainText('작업 현황');
  await expect(paragraph).toBeInViewport();
  expect(Math.abs((await position()) - before)).toBeLessThan(2);
});

test('live inline illustrations keep the visible translated paragraph in place', async ({
  page,
  request,
}) => {
  const { chat, source, paragraph } = await openTranslatedPassage(page, request);
  // Let the initial reader position settle before simulating a mid-page read.
  await paragraph.scrollIntoViewIfNeeded();
  await expect(paragraph).toBeInViewport();
  const position = () => paragraph.evaluate((node) => node.getBoundingClientRect().top);
  const before = await position();
  await planIllustrations(request, chat.id, source.id, 9);
  await expect(page.locator(`[data-placement="inline"] ${byStatus('completed')}`)).toHaveCount(8);
  await expect(paragraph).toBeInViewport();
  expect(Math.abs((await position()) - before)).toBeLessThan(2);

  const previews: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/package-image-blobs/')) previews.push(req.url());
  });
  await page.getByRole('button', { name: '장면 목록 열기' }).click();
  const list = page.getByRole('dialog', { name: '장면 목록', exact: true });
  const group = list.locator('.scene-progress-stop summary').first();
  await expect(group).toBeVisible();
  expect((await group.boundingBox())!.width).toBeGreaterThanOrEqual(44);
  expect(previews).toEqual([]);
  await group.click();
  const second = list.getByRole('button', { name: /^2번째 삽화,/u });
  await expect(second.locator('img')).toBeVisible();
  await expect(second.locator('small')).toHaveText(/^\d+%$/u);
  await second.click();
  await expect(list).toBeHidden();
  await expect(page.getByTestId('illustration').nth(1)).toBeInViewport();
});

test('ILUI04 storyboard places a hero and inline cuts, folds persist, and planning never blocks the next chat', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 4,
    maxAutoRetries: 0,
  });
  const { chat, source } = await seed(request);
  const paragraphs = [
    '미라는 창문을 열었다. 비가 그친 도시는 아직 푸른 새벽빛 속에 잠겨 있었다. 젖은 지붕 너머에서 첫 전차가 천천히 움직였다.',
    '옥상 문이 열리고 유나가 모습을 드러냈다. 두 사람은 잠시 서로를 바라보다가 웃음을 터뜨렸다. 미라가 내민 손을 유나는 망설임 없이 잡았다.',
    '해가 떠오르자 두 사람은 나란히 난간에 기대었다. 도시가 깨어나는 소리 사이로 온기를 나누는 두 손만 조용히 남아 있었다.',
  ];
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: { text: paragraphs.join('\n\n'), expectedRevision: 0 },
  });
  expect(edited.ok()).toBe(true);
  await mockReaderImage(
    page,
    '<svg width="800" height="450" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#425e72"/><stop offset="1" stop-color="#dfcbb1"/></linearGradient></defs><rect width="800" height="450" fill="url(#g)"/><circle cx="620" cy="105" r="48" fill="#f7e7ca"/><path d="M0 310L90 260V200H155V285H260V180H330V260H425V220H510V320H620V265H720V320H800V450H0Z" fill="#283c4a"/><text x="32" y="415" font-family="sans-serif" font-size="18" fill="white">SYNTHETIC READER FIXTURE</text></svg>'
  );
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  await expect(scene).toBeVisible();
  await control(request, 'hold', { barrier: 'illustration' });
  await openSourceActions(scene);
  await page.getByTestId('illustrate').click();
  const dialog = page.getByRole('dialog', { name: '삽화 생성', exact: true });
  await dialog.getByLabel('최대 컷 수').selectOption('3');
  await dialog.getByRole('button', { name: '삽화 만들기', exact: true }).click();
  await expect(scene.getByTestId('illustration-task')).toHaveAttribute('data-status', 'running');
  const input = page.getByLabel('다음 장면 요청', { exact: true });
  await input.fill('두 사람의 다음 이야기를 이어줘.');
  await expect(page.getByRole('button', { name: '원문 생성', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '원문 생성', exact: true }).click();
  await expect.poll(async () => (await detail(request, chat.id)).sources.length).toBe(2);
  await control(request, 'release', { barrier: 'illustration' });
  await expect.poll(() => completedRenders(request, chat.id)).toBe(3);
  await page.reload();
  await expect(scene.locator('[data-placement="hero"]')).toHaveCount(1);
  await expect(scene.locator('[data-placement="inline"]')).toHaveCount(2);
  await expect(scene.getByTestId('illustration')).toHaveCount(3);
  const hero = scene.locator('[data-placement="hero"]');
  await hero.scrollIntoViewIfNeeded();
  for (const button of await scene
    .locator('[data-testid="illustration"] button[aria-expanded="false"]')
    .all())
    await button.click();
  const firstInline = scene.locator('[data-placement="inline"]').first();
  const after = await firstInline.getAttribute('data-after-anchor');
  expect(
    await firstInline.evaluate(
      (node) =>
        node.closest('[slot]')?.assignedSlot?.getAttribute('data-uimori-illustration-slot') ??
        node.previousElementSibling?.getAttribute('data-block-anchor')
    )
  ).toBe(after);
  await hero.scrollIntoViewIfNeeded();
  if (visualReview) await page.screenshot({ path: info.outputPath('storyboard-desktop.png') });
  const pages = page.context().pages().length;
  await firstInline.scrollIntoViewIfNeeded();
  const preview = firstInline.getByRole('button', { name: '삽화 크게 보기', exact: true });
  await preview.click();
  const enlarged = page.getByRole('dialog', { name: '삽화 크게 보기', exact: true });
  await expect(enlarged).toBeVisible();
  await expect(enlarged).toHaveCSS('opacity', '1');
  expect((await enlarged.boundingBox())!.width).toBeGreaterThan(1000);
  expect(page.context().pages()).toHaveLength(pages);
  if (visualReview)
    await page.screenshot({ path: info.outputPath('illustration-modal-desktop.png') });
  await page.keyboard.press('Escape');
  await expect(enlarged).toBeHidden();
  await expect(preview).toBeFocused();
  const cutId = await hero.getByTestId('illustration').getAttribute('data-target-id');
  await hero.getByRole('button', { name: '접기', exact: true }).click();
  await page.reload();
  const folded = scene.locator(`[data-target-id="${cutId}"]`);
  const expandFolded = folded.getByRole('button', { name: /펼치기$/u });
  await expect(expandFolded).toBeVisible();
  await expect(expandFolded).toHaveAttribute('aria-expanded', 'false');
  await expect(folded.locator('.illustration-preview-trigger img')).toBeHidden();
  await scene.getByRole('button', { name: '모두 접기', exact: true }).click();
  await expect(scene.locator('.illustration-cut.is-collapsed')).toHaveCount(3);
  await scene.getByRole('button', { name: '모두 펼치기', exact: true }).click();
  await firstInline.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  const promoted = await firstInline.getByTestId('illustration').getAttribute('data-target-id');
  await firstInline.getByRole('button', { name: '대표 삽화로 지정', exact: true }).click();
  await expect(scene.locator('[data-placement="hero"] [data-target-id]')).toHaveAttribute(
    'data-target-id',
    promoted!
  );
  await expect(scene.getByTestId('illustration')).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await detail(request, chat.id)).sources.find((item) => item.id === source.id)?.text).toBe(
    paragraphs.join('\n\n')
  );
});

for (const width of [MOBILE_WIDTH]) {
  test(`ILLUSTRATION-PROFILES dedicated appearance tab saves package image references at ${width}px`, async ({
    page,
    request,
  }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const title = `기본 외형 ${width} ${Date.now()}`;
    const imageResponse = await request.post('/api/package-image-blobs', {
      data: {
        base64: (
          await sharp({
            create: { width: 96, height: 128, channels: 3, background: '#826c94' },
          })
            .png()
            .toBuffer()
        ).toString('base64'),
      },
    });
    expect(imageResponse.ok(), await imageResponse.text()).toBe(true);
    const image = (await imageResponse.json()) as { hash: string; mime: PackageImage['mime'] };
    const input = fixtureBotInput(title, '미라는 녹색 눈과 검은 머리의 인물이다.');
    input.package = nativeContent(input.package.nativeRisu!.card, {
      images: [
        {
          id: 'mira-reference',
          title: '미라 참고 이미지',
          description: '',
          blobHash: image.hash,
          mime: image.mime,
          allowedUse: 'inline',
        },
      ],
    });
    const created = await request.post('/api/content', { data: input });
    expect(created.ok(), await created.text()).toBe(true);
    const bot = (await created.json()) as import('../core/product.js').LegacyRisuContent;
    const open = async () => {
      await page.goto('/');
      await navigationAction(page, '서재');
      await page.getByRole('searchbox', { name: '서재 검색', exact: true }).fill(title);
      await page.getByRole('button', { name: `${title} 편집`, exact: true }).click();
      const navigation = page.getByLabel('자료 편집 영역', { exact: true });
      await expect
        .poll(async () => {
          const titles = await navigation.locator('button').allTextContents();
          const index = titles.indexOf('기본 인물 외형');
          return index > 0 ? titles.slice(index - 1, index + 2) : titles;
        })
        .toEqual(['에셋1', '기본 인물 외형', '번역 지침']);
      await selectEditorSection(page, '기본 정보');
      await expect(page.getByRole('button', { name: '인물 추가', exact: true })).toBeHidden();
      await selectEditorSection(page, '기본 인물 외형');
    };
    await open();
    const editor = page.getByRole('region', { name: '기본 인물 외형', exact: true });
    await editor.getByRole('button', { name: '인물 추가', exact: true }).click();
    await editor.getByLabel('이름', { exact: true }).fill('미라');
    const appearance = '녹색 눈, 검은 머리. 나이와 평소 의상은 정해져 있지 않다.';
    await editor.getByRole('textbox', { name: '외형', exact: true }).fill(appearance);
    await editor.getByRole('button', { name: '참조 이미지 선택', exact: true }).click();
    const picker = page.getByRole('dialog', { name: '참조 이미지 선택', exact: true });
    await expect(picker.locator('img')).toHaveAttribute(
      'src',
      `/api/package-image-blobs/${image.hash}?w=256`
    );
    await picker.getByRole('button', { name: '미라 참고 이미지', exact: true }).click();
    const save = async () => {
      const saving = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/resources/save') && response.request().method() === 'POST'
      );
      await page.getByRole('button', { name: '변경사항 저장', exact: true }).click();
      return saving;
    };
    const savedResponse = await save();
    expect(savedResponse.ok(), await savedResponse.text()).toBe(true);
    const saved = (await savedResponse.json())
      .saved as import('../core/product.js').LegacyRisuContent;
    expect(readIllustrationAppearanceProfiles(saved.package.nativeRisu.card)).toEqual([
      { id: expect.any(String), name: '미라', appearance, referenceImageId: 'mira-reference' },
    ]);
    expect(saved.package.images).toEqual(bot.package.images);
    expect(saved.text).toBe(bot.text);
    await open();
    await expect(editor.getByLabel('이름', { exact: true })).toHaveValue('미라');
    await expect(editor.getByRole('textbox', { name: '외형', exact: true })).toHaveValue(
      appearance
    );
    await expect(
      editor.getByRole('img', { name: '미라 참고 이미지', exact: true })
    ).toHaveAttribute('src', `/api/package-image-blobs/${image.hash}?w=256`);
    expect(
      await editor
        .getByRole('img')
        .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)
    ).toBe(true);
    await editor.scrollIntoViewIfNeeded();
    expect(await editor.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
      true
    );
    if (visualReview)
      await page.screenshot({
        path: info.outputPath(`illustration-default-appearances-${width}.png`),
        fullPage: true,
      });
    const chatResponse = await request.post('/api/chats', {
      data: { title: `외형 상속 ${width}`, botId: bot.id },
    });
    expect(chatResponse.ok(), await chatResponse.text()).toBe(true);
    const chat = (await chatResponse.json()) as Chat;
    const inherited = await request.get(`/api/chats/${chat.id}/illustration-references`);
    expect(inherited.ok(), await inherited.text()).toBe(true);
    expect((await inherited.json()).characterProfiles).toEqual([
      {
        id: expect.any(String),
        name: '미라',
        appearance,
        referenceRef: `package:${bot.id}:bot:mira-reference`,
      },
    ]);
    await editor.getByRole('button', { name: '이미지 연결 해제', exact: true }).click();
    await expect(editor.getByRole('img')).toHaveCount(0);
    const unlinkedResponse = await save();
    expect(unlinkedResponse.ok(), await unlinkedResponse.text()).toBe(true);
    const unlinked = (await unlinkedResponse.json())
      .saved as import('../core/product.js').LegacyRisuContent;
    expect(readIllustrationAppearanceProfiles(unlinked.package.nativeRisu.card)).toEqual([
      { id: expect.any(String), name: '미라', appearance },
    ]);
    expect(unlinked.package.images).toEqual(bot.package.images);
    await open();
    await expect(editor.getByRole('img')).toHaveCount(0);
    await expect(editor.getByLabel('이름', { exact: true })).toHaveValue('미라');
    expect(errors).toEqual([]);
  });
}

test('ILUI02 mobile illustration settings save once and manual reload protects the edited draft', async ({
  page,
  request,
}, info) => {
  await seed(request);
  const before = await settings(request, {
    generator: undefined,
    automatic: false,
    maxPerSource: 2,
    automaticCountMode: 'fixed',
    automaticMinTargets: 2,
    automaticMaxTargets: 2,
  });
  try {
    await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
    await page.goto('/');
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
    const section = page.getByRole('region', { name: '삽화 설정', exact: true });
    await expect(section).toBeVisible();
    const generator = section.getByLabel('테스트 삽화 생성기', { exact: true });
    await expect(generator).toHaveValue('');
    await generator.selectOption('fixture');
    await expect(section.getByLabel('응답 완료 후 자동 삽화 생성', { exact: true })).toBeVisible();
    const limit = section.getByLabel('장면당 최대 삽화 수', { exact: true });
    await limit.fill('3');
    await section.getByLabel('응답 완료 후 자동 삽화 생성', { exact: true }).check();
    await expect(section.getByRole('combobox', { name: '자동 생성 컷 수' })).toHaveCount(0);
    const minimum = section.getByLabel('최소 컷 수', { exact: true });
    const maximum = section.getByLabel('최대 컷 수', { exact: true });
    await expect(minimum).toHaveValue('0');
    await expect(minimum).toHaveAttribute('max', '2');
    // Enabling automation and changing the scene limit must not rewrite the saved fixed plan.
    const save = section.getByRole('button', { name: '삽화 설정 저장', exact: true });
    await save.click();
    await expect
      .poll(async () => (await request.get('/api/illustration-settings')).json())
      .toMatchObject({
        automatic: true,
        automaticCountMode: 'fixed',
        automaticMinTargets: 2,
        revision: before.revision + 1,
      });
    await maximum.fill('3');
    await expect(minimum).toHaveAttribute('max', '3');
    await minimum.fill('2');
    await maximum.fill('1');
    await expect(minimum).toHaveValue('1');
    await maximum.fill('3');
    await minimum.fill('0');
    await section.getByLabel('자동 재시도 횟수', { exact: true }).fill('2');
    await save.click();
    await expect(
      page.locator('.transient-notice[role="status"]').filter({ hasText: '삽화 설정을 저장했어요' })
    ).toBeVisible();
    const saved = await request.get('/api/illustration-settings');
    expect((await saved.json()) as IllustrationSettings).toMatchObject({
      generator: 'fixture',
      maxPerSource: 3,
      automaticCountMode: 'auto',
      automaticMinTargets: 0,
      automaticMaxTargets: 3,
      maxAutoRetries: 2,
      revision: before.revision + 2,
    });
    await limit.fill('4');
    const remote = await settings(request, { maxPerSource: 6 });
    const savedRequest = page.waitForResponse(
      (r) => r.request().method() === 'PUT' && r.url().endsWith('/api/illustration-settings')
    );
    await section.getByRole('button', { name: '삽화 설정 저장', exact: true }).click();
    const response = await savedRequest;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).not.toHaveProperty('expectedRevision');
    await expect
      .poll(async () => (await request.get('/api/illustration-settings')).json())
      .toMatchObject({ maxPerSource: 4, revision: remote.revision + 1 });
    await expect(limit).toHaveValue('4');
    await limit.fill('5');
    await settings(request, { maxAutoRetries: 3 });
    await section.getByRole('button', { name: '저장된 설정 다시 불러오기', exact: true }).click();
    const reloadDialog = page.getByRole('alertdialog', { name: '삽화 설정 다시 불러오기' });
    await expect(reloadDialog.getByRole('button', { name: '계속 편집' })).toBeFocused();
    await reloadDialog.getByRole('button', { name: '계속 편집' }).click();
    await expect(limit).toHaveValue('5');
    await section.getByRole('button', { name: '저장된 설정 다시 불러오기', exact: true }).click();
    await page.route('**/api/illustration-settings', async (route) => {
      if (route.request().method() === 'GET')
        await route.fulfill({ status: 503, body: 'unavailable' });
      else await route.continue();
    });
    await reloadDialog.getByRole('button', { name: '초안 버리고 불러오기' }).click();
    await expect(reloadDialog.getByRole('alert')).toContainText('설정을 불러오지 못했어요');
    await expect(limit).toHaveValue('5');
    await page.unroute('**/api/illustration-settings');
    await reloadDialog.getByRole('button', { name: '초안 버리고 불러오기' }).click();
    await expect(section.getByLabel('자동 재시도 횟수', { exact: true })).toHaveValue('3');
    await expect(limit).toHaveValue('4');
    await limit.fill('10');
    await maximum.fill('11');
    await expect(save).toBeDisabled();
    const automatic = section.getByLabel('응답 완료 후 자동 삽화 생성', { exact: true });
    await automatic.uncheck();
    await expect(maximum).toHaveCount(0);
    await save.click();
    await expect
      .poll(async () => (await request.get('/api/illustration-settings')).json())
      .toMatchObject({
        automatic: false,
        maxPerSource: 10,
        automaticMinTargets: 0,
        automaticMaxTargets: 3,
      });
    await automatic.check();
    await expect(maximum).toHaveValue('3');
    await minimum.fill('');
    await expect(save).toBeDisabled();
    await automatic.uncheck();
    await expect(save).toBeEnabled();
    await automatic.check();
    await expect(minimum).toHaveValue('0');
    await expect(page.locator('body')).not.toHaveCSS('overflow-x', 'scroll');
    if (visualReview)
      await page.screenshot({ path: info.outputPath('illustration-settings-mobile.png') });
  } finally {
    await settings(request, { automatic: false, maxPerSource: 3 }).catch(() => {});
  }
});

for (const width of [DESKTOP_WIDTH, MOBILE_WIDTH]) {
  test(`ILUI-NAI NovelAI status gauge, Anlas breakdown and V5 reference notice render cleanly at ${width}px`, async ({
    page,
    request,
  }, info) => {
    await seed(request);
    await settings(request, { generator: undefined });
    await page.setViewportSize({ width, height: 920 });
    await page.emulateMedia({ colorScheme: 'light' });
    let mode: 'opus' | 'low' | 'error' = 'opus';
    await page.route('**/api/illustration-settings/novelai/test', async (route) => {
      if (mode === 'opus') {
        await route.fulfill({
          status: 200,
          json: {
            ok: true,
            tier: 'Opus',
            active: true,
            anlas: { subscription: 9200, purchased: 745 },
            usage: { percent: 84, secondsUntilNextPercent: 215 },
          },
        });
        return;
      }
      if (mode === 'low') {
        await route.fulfill({
          status: 200,
          json: {
            ok: true,
            tier: 'Opus',
            active: true,
            anlas: { subscription: 0, purchased: 120 },
            usage: { percent: 14, secondsUntilNextPercent: 480 },
          },
        });
        return;
      }
      await route.fulfill({ status: 200, json: { ok: false, code: 'NOVELAI_UNAUTHORIZED' } });
    });

    await page.goto('/');
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
    const section = page.getByRole('region', { name: '삽화 설정', exact: true });
    await expect(section).toBeVisible();
    const disclosure = section
      .locator('details')
      .filter({ has: page.locator('summary', { hasText: 'NovelAI 생성 환경' }) });
    if (!(await disclosure.evaluate((node: HTMLDetailsElement) => node.open))) {
      await disclosure.locator('summary').click();
    }
    const modelInput = disclosure.getByLabel('모델 ID', { exact: true });
    await expect(modelInput).toHaveValue('nai-diffusion-5-full');
    await expect(disclosure).toContainText('참조 1장마다 생성할 때 5 Anlas가 들어요');
    await modelInput.fill('nai-diffusion-4-full');
    await expect(disclosure).toContainText('V4.5와 V5 모델에서 적용돼요');
    await modelInput.fill('nai-diffusion-5-full');

    await disclosure.getByLabel('Persistent API 토큰', { exact: true }).fill('pst-synthetic-token');
    const checkButton = disclosure.getByRole('button', {
      name: '연결 확인',
      exact: true,
    });
    await checkButton.click();

    const panel = disclosure.getByRole('status', { name: 'NovelAI 연결 요약', exact: true });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('연결됨');
    await expect(panel).toContainText('Opus 구독');
    await expect(panel).toContainText('V5 84% 남음');
    await expect(panel).toContainText('9,945 Anlas');
    expect(await panel.textContent()).not.toContain('·');
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await disclosure.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
      true
    );

    await panel.scrollIntoViewIfNeeded();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath(`novelai-status-${width}-light.png`) });
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.screenshot({ path: info.outputPath(`novelai-status-${width}-dark.png`) });
      await page.emulateMedia({ colorScheme: 'light' });
    }

    mode = 'low';
    await checkButton.click();
    await expect(panel).toContainText('V5 14% 남음');
    if (visualReview && width === MOBILE_WIDTH) {
      await page.screenshot({ path: info.outputPath(`novelai-status-low-${width}-light.png`) });
    }

    mode = 'error';
    await checkButton.click();
    await expect(panel).toBeHidden();
    await expect(disclosure.getByRole('alert')).toBeVisible();
    expect(await disclosure.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
      true
    );
    if (visualReview && width === DESKTOP_WIDTH) {
      await page.screenshot({ path: info.outputPath(`novelai-status-error-${width}-light.png`) });
    }
  });

  test(`ILUI-PRESET-CONTROLS NovelAI/ComfyUI preset slots, render overrides, env controls and 5-part outfits render cleanly at ${width}px`, async ({
    page,
    request,
  }, info) => {
    const { chat } = await seed(request);
    await settings(request, { generator: undefined });
    await page.setViewportSize({ width, height: 920 });
    await page.emulateMedia({ colorScheme: 'light' });

    await page.goto(`/?chat=${chat.id}`);
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
    const presetsSection = page.getByRole('region', { name: '삽화 프리셋', exact: true });
    await presetsSection.getByRole('button', { name: '새 삽화 프리셋', exact: true }).click();
    const editor = presetsSection.getByRole('region', { name: '삽화 프리셋 편집기', exact: true });
    const presetName = `NAI V5 화풍 테스트 ${width}`;
    await editor.getByLabel('삽화 프리셋 이름', { exact: true }).fill(presetName);
    await editor.getByLabel('프리셋 삽화 생성기', { exact: true }).selectOption('novelai');
    await editor
      .getByLabel('NovelAI 고정 긍정 앞부분', { exact: true })
      .fill('year 2025, high complexity, artist:sample');
    await editor.getByLabel('NovelAI 고정 네거티브', { exact: true }).fill('watermark, monochrome');
    await expect(editor.getByLabel('NovelAI 컷별 비율 선택', { exact: true })).toHaveValue('auto');
    const aspectGroup = editor.getByRole('group', { name: '허용 비율 목록', exact: true });
    await expect(aspectGroup).toBeVisible();
    await aspectGroup.getByRole('button', { name: '준세로 896×1152', exact: true }).click();
    const overrideDisclosure = editor
      .locator('details')
      .filter({ has: page.locator('summary', { hasText: 'NovelAI 렌더 파라미터 덮어쓰기' }) });
    await overrideDisclosure.locator('summary').click();
    await overrideDisclosure
      .getByLabel('프리셋 NovelAI CFG 리스케일', { exact: true })
      .fill('0.55');
    await overrideDisclosure
      .getByLabel('프리셋 NovelAI 품질 태그', { exact: true })
      .selectOption('false');
    await overrideDisclosure
      .getByLabel('프리셋 NovelAI 다양성 부스트', { exact: true })
      .selectOption('true');
    await expect(overrideDisclosure).toContainText('3개 설정됨');
    expect(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await editor.getByRole('button', { name: '프리셋 저장', exact: true }).click();
    await expect(editor.getByRole('button', { name: '프리셋 저장', exact: true })).toBeDisabled();
    await expect(
      presetsSection.getByRole('button', {
        name: `${presetName} 삽화 프리셋 적용`,
        exact: true,
      })
    ).toBeVisible();
    await aspectGroup.scrollIntoViewIfNeeded();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath(`wave1-preset-${width}-light.png`) });
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.screenshot({ path: info.outputPath(`wave1-preset-${width}-dark.png`) });
      await page.emulateMedia({ colorScheme: 'light' });
    }

    const envSection = page.getByRole('region', { name: '삽화 설정', exact: true });
    const naiDisclosure = envSection
      .locator('details')
      .filter({ has: page.locator('summary', { hasText: 'NovelAI 생성 환경' }) });
    if (!(await naiDisclosure.evaluate((node: HTMLDetailsElement) => node.open))) {
      await naiDisclosure.locator('summary').click();
    }
    await naiDisclosure.getByLabel('CFG 리스케일', { exact: true }).fill('0.5');
    await naiDisclosure.getByLabel('다양성 부스트', { exact: true }).check();
    await naiDisclosure.getByLabel('캐릭터 참조', { exact: true }).check();
    await expect(naiDisclosure.getByLabel('캐릭터 참조 방식', { exact: true })).toBeVisible();
    await naiDisclosure.getByLabel('같은 의상 유지', { exact: true }).check();
    await naiDisclosure.getByLabel('다인물 참조 우선순위', { exact: true }).selectOption('female');
    expect(await naiDisclosure.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
      true
    );
    await envSection.getByRole('button', { name: '삽화 설정 저장', exact: true }).click();
    await expect(
      envSection.getByRole('button', { name: '삽화 설정 저장', exact: true })
    ).toBeDisabled();

    await presetsSection.getByRole('button', { name: '새 삽화 프리셋', exact: true }).click();
    const comfyName = `ComfyUI 단순 워크플로 ${width}`;
    await editor.getByLabel('삽화 프리셋 이름', { exact: true }).fill(comfyName);
    await editor.getByLabel('프리셋 삽화 생성기', { exact: true }).selectOption('comfyui');
    await expect(editor.getByLabel('ComfyUI 프롬프트 코덱', { exact: true })).toHaveCount(0);
    await editor
      .getByLabel('ComfyUI 고정 긍정 앞부분', { exact: true })
      .fill('masterpiece, best quality, @artist_sample');
    await editor
      .getByLabel('ComfyUI 고정 네거티브', { exact: true })
      .fill('lowres, bad anatomy, worst quality');
    const simpleWorkflow = JSON.stringify(
      {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative}}' } },
        '3': { class_type: 'KSampler', inputs: { seed: '{{seed}}' } },
        '4': { class_type: 'KSampler', inputs: { seed: '{{seed_2}}' } },
      },
      null,
      2
    );
    await editor.getByLabel('ComfyUI 워크플로 JSON', { exact: true }).fill(simpleWorkflow);
    await editor
      .locator('details')
      .filter({ has: page.locator('summary', { hasText: '워크플로 도움말' }) })
      .locator('summary')
      .click();
    await expect(editor).toContainText('{{risu_prompt}}');
    await expect(editor).toContainText('{{seed_2}}');
    await expect(editor).toContainText('{{ref_character}}');
    expect(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await editor.getByRole('button', { name: '프리셋 저장', exact: true }).click();
    await expect(editor.getByRole('button', { name: '프리셋 저장', exact: true })).toBeDisabled();

    await page.goto(`/?chat=${chat.id}`);
    await openChatSettings(page);
    await selectChatSettingsSection(page, '이미지');
    const dialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
    const references = dialog.getByRole('region', { name: '삽화 참고', exact: true });
    await references.getByRole('button', { name: '인물 추가', exact: true }).click();
    const profile = references.locator('.illustration-character-profile').first();
    await profile.getByLabel('이름', { exact: true }).fill('미라');
    await profile.getByLabel('미라 성별 태그', { exact: true }).selectOption('girl');
    await profile
      .getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
      .fill('silver hair, red eyes');
    await profile.getByRole('button', { name: '복장 추가', exact: true }).click();
    await expect(
      profile.getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
    ).toHaveAttribute('maxlength', '4000');
    await expect(profile.getByLabel('복장 이름', { exact: true })).toHaveAttribute(
      'maxlength',
      '200'
    );
    await expect(profile.getByLabel('복장 프롬프트', { exact: true })).toHaveAttribute(
      'maxlength',
      '8000'
    );
    await profile
      .getByLabel('복장 프롬프트', { exact: true })
      .fill('navy blazer, white shirt, brown loafers');
    expect(await profile.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await references.getByRole('button', { name: '삽화 참고 저장', exact: true }).click();
    await expect(
      references.getByRole('button', { name: '삽화 참고 저장', exact: true })
    ).toBeDisabled();
    await profile.scrollIntoViewIfNeeded();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath(`wave1-profile-${width}-light.png`) });
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.screenshot({ path: info.outputPath(`wave1-profile-${width}-dark.png`) });
      await page.emulateMedia({ colorScheme: 'light' });
    }
  });
}

test('ILUI-DIRECTING-REROLL directing mode, prompt inspector button, and partial reroll dialog work on desktop and mobile', async ({
  page,
  request,
}, info) => {
  const { chat } = await seed(request);
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 4,
    maxAutoRetries: 0,
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 920 });
  await page.emulateMedia({ colorScheme: 'light' });

  await page.goto(`/?chat=${chat.id}`);
  const scene = page.getByTestId('source').first();
  await scene.getByLabel('장면 작업 메뉴', { exact: true }).scrollIntoViewIfNeeded();
  await openSourceActions(scene);
  await page.getByTestId('illustrate').click();
  const manual = page.getByRole('dialog', { name: '삽화 생성', exact: true });
  await manual.getByLabel('이번 삽화 연출 모드', { exact: true }).selectOption('pov');
  await manual.getByRole('button', { name: '삽화 만들기', exact: true }).click();
  await expect(manual).toBeHidden();

  const card = page.getByTestId('illustration').first();
  await expect(card).toHaveAttribute('data-status', 'completed');

  await card.getByRole('button', { name: '프롬프트', exact: true }).click();
  const inspector = page.getByRole('dialog', { name: '삽화 생성 상세', exact: true });
  await expect(inspector).toBeVisible();
  await inspector.getByRole('button', { name: '삽화 생성 상세 닫기', exact: true }).click();
  await expect(inspector).toBeHidden();

  await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  await card.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
  const redraw = page.getByRole('dialog', { name: '현재 설정으로 다시 그리기', exact: true });
  await redraw
    .getByLabel('리롤 화풍 프리셋', { exact: true })
    .selectOption('builtin:illustration-default');
  await expect(redraw.getByLabel('리롤 비율 변경', { exact: true })).toHaveCount(0);
  await expect(redraw.getByLabel('시드 고정', { exact: true })).toHaveCount(0);
  await redraw.getByLabel('리롤 연출 모드', { exact: true }).selectOption('comic');
  await expect(redraw.getByLabel('프롬프트 재사용', { exact: true })).toBeDisabled();
  await expect(redraw).toContainText('다시 그리면 삽화 프롬프트 모델도 호출돼요.');
  expect(await redraw.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath(`wave4-reroll-${DESKTOP_WIDTH}-light.png`) });
  }
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 920 });
  expect(await redraw.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  if (visualReview) {
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: info.outputPath(`wave4-reroll-${MOBILE_WIDTH}-dark.png`) });
    await page.emulateMedia({ colorScheme: 'light' });
  }
  await redraw.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
  await expect(redraw).toBeHidden();
});

test('ILUI-RECOVER-PREVIEW keeps the saved preview when a file is lost but restores an explicit removal', async ({
  page,
  request,
}) => {
  const title = `항구 그림 ${Date.now()}`;
  const created = await request.post('/api/resources/save', {
    data: { kind: 'illustration-preset', id: null, model: emptyIllustrationPreset(title) },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { saved } = (await created.json()) as { saved: { id: string } };
  const png = (background: string) =>
    sharp({ create: { width: 48, height: 48, channels: 3, background } })
      .png()
      .toBuffer();
  const uploaded = await request.post('/api/package-image-blobs', {
    data: { base64: (await png('#272c5e')).toString('base64') },
  });
  expect(uploaded.ok(), await uploaded.text()).toBe(true);
  const { hash } = (await uploaded.json()) as { hash: string };
  const assigned = await request.post('/api/illustration-presets/organization', {
    data: { action: 'set-preview', presetId: saved.id, imageHash: hash },
  });
  expect(assigned.ok(), await assigned.text()).toBe(true);
  const preview = async () => {
    const response = await request.get('/api/illustration-presets');
    return ((await response.json()) as IllustrationPresetCatalog).preferences.presetPreviews[
      saved.id
    ];
  };
  const open = async () => {
    await page.goto('/');
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
  };
  const waitForRecovery = (needsFile: boolean) =>
    expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise<boolean | undefined>((resolve, reject) => {
              const db = indexedDB.open('uimori-editor-recovery');
              db.onerror = () => reject(db.error);
              db.onsuccess = () => {
                const read = db.result
                  .transaction('buffers')
                  .objectStore('buffers')
                  .get('illustration-preset:active-draft');
                read.onsuccess = () => resolve(read.result?.model?.draft?.needsPreviewFile);
                read.onerror = () => reject(read.error);
                db.result.close();
              };
            })
        )
      )
      .toBe(needsFile);
  const editor = page.getByRole('region', { name: '삽화 프리셋 편집기', exact: true });
  const save = editor.getByRole('button', { name: '프리셋 저장', exact: true });
  const thumb = editor.locator('.illustration-editor-preview-thumb img');
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 900 });
  await open();
  const card = page.locator(`[data-preset-id="${saved.id}"]`);
  await card.getByLabel(`${title} 프리셋 메뉴`, { exact: true }).click();
  await card.getByRole('button', { name: '편집', exact: true }).click();
  await editor.getByLabel('삽화 프리셋 설명').fill('복구할 설명');
  await editor.getByLabel('편집 중인 프리셋 미리보기 이미지 업로드').setInputFiles({
    name: 'replace.png',
    mimeType: 'image/png',
    buffer: await png('#efd577'),
  });
  await expect(thumb).toHaveAttribute('src', /^blob:/);
  await waitForRecovery(true);
  await open();
  await expect(editor).toContainText('교체하려면 파일을 다시 선택해 주세요.');
  await expect(thumb).toHaveAttribute('src', new RegExp(hash));
  await expect(editor.getByLabel('삽화 프리셋 설명')).toHaveValue('복구할 설명');
  await save.click();
  await expect(editor.getByText('저장됨', { exact: true })).toBeVisible();
  expect(await preview()).toBe(hash);

  await editor.getByRole('button', { name: '제거', exact: true }).click();
  await waitForRecovery(false);
  await open();
  await expect(save).toBeEnabled();
  await expect(thumb).toHaveCount(0);
  await save.click();
  await expect.poll(preview).toBeUndefined();
});

test('ILUI-ENTITY-GENDER keeps unknown gender text, explains missing appearance and clears the stored tag', async ({
  page,
  request,
}) => {
  const title = `삽화 투영 ${Date.now()}`;
  const work = createEmptyNativeWork();
  work.premiseMd = '안개가 자욱한 항구 도시의 서점.';
  const created = await request.post('/api/content', {
    data: { format: NATIVE_WORK_FORMAT, kind: 'bot', title, description: work.premiseMd, work },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const content = (await created.json()) as Content;
  const endpoint = `/api/content/${content.id}/narrative-entities`;
  const entity = await request.post(endpoint, {
    data: {
      kind: 'character',
      name: '서하',
      slug: 'seoha',
      summaryMd: '주인',
      projection: { illustration: { gender: '작가가 정한 값' } },
    },
  });
  expect(entity.ok(), await entity.text()).toBe(true);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 920 });
  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('searchbox', { name: '서재 검색', exact: true }).fill(title);
  await page.getByRole('button', { name: `${title} 편집`, exact: true }).click();
  await selectEditorSection(page, '인물과 세계');
  const graph = page.getByTestId('entity-graph-editor');
  const gender = graph.getByRole('combobox', { name: '성별', exact: true });
  const save = async () => {
    const changed = page.waitForResponse(
      (res) => res.url().includes(endpoint + '/') && res.request().method() === 'PATCH'
    );
    await graph.getByRole('button', { name: '항목 저장', exact: true }).click();
    const response = await changed;
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).entity.projection.illustration;
  };
  await expect(graph.getByText('외형 묘사 필요', { exact: true })).toBeVisible();
  await expect(gender).toHaveValue('작가가 정한 값');
  await graph.getByRole('textbox', { name: '외형 묘사', exact: true }).fill('갈색 머리');
  expect(await save()).toMatchObject({ gender: '작가가 정한 값', appearanceMd: '갈색 머리' });
  await gender.selectOption('girl');
  expect(await save()).toMatchObject({ gender: 'girl' });
  await gender.selectOption('');
  expect((await save()).gender).toBeFalsy();
});

test('ILUI-CHARX-OUTFITS inherited charx profiles surface gender and 1-click outfit switching on desktop and mobile', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 920 });
  await page.emulateMedia({ colorScheme: 'light' });
  const title = `검령 복장 ${Date.now()}`;
  const input = fixtureBotInput(title, '테마이아는 백금발에 호박색 눈을 지닌 성검령이다.');
  input.package.nativeRisu!.card.extensions = {
    uimori: {
      illustrationProfiles: [
        {
          id: 'temaia',
          name: '테마이아',
          gender: 'girl',
          appearance: 'platinum-blonde wavy hair, glowing amber-gold eyes',
          outfits: [
            {
              id: 'SaintessGown',
              label: '성검 현현 예복',
              prompt: 'lace veil, ivory halter gown',
              parts: {
                head: 'translucent lace veil',
                top: 'pale gold filigree shawl, ivory halter gown',
                bottom: 'long slit ivory skirt',
              },
            },
            {
              id: 'Nightwear',
              label: '심야 나이트웨어',
              prompt: 'sheer silk camisole negligee',
              parts: {
                top: 'sheer silk camisole negligee',
                bottom: 'matching silk tap pants',
              },
            },
          ],
        },
      ],
    },
  };
  const created = await request.post('/api/content', { data: input });
  expect(created.ok(), await created.text()).toBe(true);
  const bot = (await created.json()) as Content;

  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('searchbox', { name: '서재 검색', exact: true }).fill(title);
  await page.getByRole('button', { name: `${title} 편집`, exact: true }).click();
  await selectEditorSection(page, '기본 인물 외형');
  const editor = page.getByRole('region', { name: '기본 인물 외형', exact: true });
  await expect(editor).toContainText('여성 (girl)');
  await expect(editor).toContainText('복장 2종 (성검 현현 예복, 심야 나이트웨어)');
  await editor.locator('.appearance-outfits summary').first().click();
  await expect(editor.getByRole('combobox', { name: '성별', exact: true })).toHaveValue('girl');
  await editor.getByRole('button', { name: '기본 복장으로 지정', exact: true }).click();
  await expect(editor.getByRole('button', { name: '기본 복장', exact: true })).toBeDisabled();
  await editor
    .getByRole('combobox', { name: '편집할 복장', exact: true })
    .selectOption('Nightwear');
  await expect(editor.getByRole('textbox', { name: '복장 설명', exact: true })).toHaveValue(
    'sheer silk camisole negligee, matching silk tap pants'
  );
  await editor
    .getByRole('textbox', { name: '복장 설명', exact: true })
    .fill('navy cotton nightwear');
  const profileSave = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/resources/save') && response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  const savedProfile = await profileSave;
  expect(savedProfile.ok(), await savedProfile.text()).toBe(true);
  const profileCard = (await savedProfile.json()).saved.package.nativeRisu.card;
  const edited = readIllustrationAppearanceProfiles(profileCard)[0]!;
  expect(edited.outfits?.find((slot) => slot.id === 'SaintessGown')).toEqual({
    id: 'SaintessGown',
    label: '성검 현현 예복',
    prompt:
      'lace veil, ivory halter gown, translucent lace veil, pale gold filigree shawl, long slit ivory skirt',
  });
  expect(edited.outfits?.find((slot) => slot.id === 'Nightwear')).toEqual({
    id: 'Nightwear',
    label: '심야 나이트웨어',
    prompt: 'navy cotton nightwear',
  });
  expect(edited.activeOutfitId).toBe('SaintessGown');
  expect(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 920 });
  expect(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath(`charx-appearance-editor-${MOBILE_WIDTH}.png`) });
  }

  const chatRes = await request.post('/api/chats', {
    data: { title: '검령 대화', botId: bot.id },
  });
  expect(chatRes.ok(), await chatRes.text()).toBe(true);
  const chat = (await chatRes.json()) as Chat;

  await page.goto(`/?chat=${chat.id}`);
  await openChatSettings(page);
  await selectChatSettingsSection(page, '이미지');
  const dialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  const references = dialog.getByRole('region', { name: '삽화 참고', exact: true });
  await expect(references).toContainText('여성');
  await expect(
    references.getByRole('button', { name: '성검 현현 예복 (착용 중)', exact: true })
  ).toBeVisible();
  const nightwearBtn = references.getByRole('button', { name: '심야 나이트웨어', exact: true });
  await expect(nightwearBtn).toBeVisible();
  expect(await references.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 920 });
  expect(await references.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  if (visualReview) {
    await references.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: info.outputPath(`charx-inherited-outfits-${DESKTOP_WIDTH}.png`),
    });
  }

  await nightwearBtn.click();
  await references.getByRole('button', { name: '삽화 참고 저장', exact: true }).click();
  await expect(
    references.getByRole('button', { name: '삽화 참고 저장', exact: true })
  ).toBeDisabled();
  const updated = (await (
    await request.get(`/api/chats/${chat.id}/illustration-references`)
  ).json()) as IllustrationReferences;
  expect(updated.characterProfiles[0]?.activeOutfitId).toBe('Nightwear');
});

for (const width of [DESKTOP_WIDTH, MOBILE_WIDTH]) {
  test(`ILUI-PRESET-STUDIO folders, custom order, generator grouping, builtin removal and quick picker work cleanly at ${width}px`, async ({
    page,
    request,
  }, info) => {
    const { chat } = await seed(request);
    await settings(request, { generator: undefined });

    const createPreset = async (
      title: string,
      generator: 'novelai' | 'comfyui' | 'codex',
      description: string,
      extra: Record<string, unknown> = {}
    ) => {
      const response = await request.post('/api/resources/save', {
        data: {
          kind: 'illustration-preset',
          id: null,
          model: {
            title,
            generator,
            description,
            styleGuidance: `${title} visual style guidance`,
            comfyui: {
              workflow: '',
              fixedPositivePrefix: '',
              fixedPositiveSuffix: '',
              fixedNegative: '',
              negativeGuidance: '',
              aspectMode: 'fixed',
              allowedAspects: ['portrait', 'landscape'],
              ...(extra.comfyui as Record<string, unknown> | undefined),
            },
            novelai: {
              fixedPositivePrefix: '',
              fixedPositiveSuffix: '',
              fixedNegative: '',
              negativeGuidance: '',
              aspectMode: 'auto',
              allowedAspects: ['portrait', 'landscape'],
              ...(extra.novelai as Record<string, unknown> | undefined),
            },
          },
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
      return (await response.json()).saved as { id: string; title: string; revision: number };
    };

    const naiPreset = await createPreset(
      `수채화 NAI ${width}`,
      'novelai',
      '부드러운 빛과 수채화 붓터치',
      { novelai: { fixedPositivePrefix: 'year 2025, high complexity' } }
    );
    const comfyPreset = await createPreset(
      `애니마 Comfy ${width}`,
      'comfyui',
      'API 워크플로 기반 ComfyUI 화풍',
      {
        comfyui: {
          workflow: JSON.stringify({
            '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
            '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative}}' } },
          }),
        },
      }
    );
    const gptPreset = await createPreset(`시네마틱 GPT ${width}`, 'codex', '자연어 영화 조명 화풍');

    try {
      await page.setViewportSize({ width, height: 920 });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.goto(`/?chat=${chat.id}`);

      // Open Settings -> 삽화
      await navigationAction(page, '설정');
      await selectSettingsSection(page, '삽화');
      const presetsSection = page.getByRole('region', { name: '삽화 프리셋', exact: true });
      await expect(presetsSection).toBeVisible();

      await expect(presetsSection.locator('.illustration-preset-card').first()).toBeInViewport({
        ratio: 1,
      });
      if (width === MOBILE_WIDTH) {
        const presetCard = presetsSection.locator(`[data-preset-id="${naiPreset.id}"]`);
        await presetCard.getByLabel(`${naiPreset.title} 프리셋 메뉴`, { exact: true }).click();
        await presetCard.getByRole('button', { name: '편집', exact: true }).click();
        const editor = presetsSection.getByRole('region', { name: '삽화 프리셋 편집기' });
        await expect(editor.getByLabel('삽화 프리셋 이름')).toHaveValue(naiPreset.title);
        await editor.getByRole('button', { name: '편집기 닫기' }).click();
        await expect(editor).toBeHidden();
      }

      await presetsSection.getByRole('button', { name: '새 폴더 만들기', exact: true }).click();
      const folderDialog = page.getByRole('dialog', { name: '새 폴더 만들기', exact: true });
      const folderName = `주력 화풍 ${width}`;
      await folderDialog.getByLabel('삽화 프리셋 폴더 이름', { exact: true }).fill(folderName);
      await folderDialog.getByRole('button', { name: '폴더 만들기', exact: true }).click();
      await expect(folderDialog).toBeHidden();
      await expect(
        presetsSection
          .getByRole('group', { name: '삽화 프리셋 폴더', exact: true })
          .getByRole('button', { name: new RegExp(folderName) })
      ).toBeVisible();

      const movePresetToFolder = async (presetTitle: string, targetFolderName: string) => {
        await presetsSection.getByLabel(`${presetTitle} 프리셋 메뉴`, { exact: true }).click();
        await page.getByRole('button', { name: '폴더로 이동', exact: true }).click();
        const moveDialog = page.getByRole('dialog', { name: '폴더로 이동', exact: true });
        await moveDialog
          .getByLabel('프리셋 이동할 폴더', { exact: true })
          .selectOption({ label: targetFolderName });
        await moveDialog.getByRole('button', { name: '이동', exact: true }).click();
        await expect(moveDialog).toBeHidden();
      };
      await movePresetToFolder(naiPreset.title, folderName);
      await movePresetToFolder(comfyPreset.title, folderName);

      // 2. Pin NAI preset as favorite — folder chip and section count stay 100% in sync (both 2)
      await presetsSection.getByLabel(`${naiPreset.title} 즐겨찾기 추가`, { exact: true }).click();
      await expect(
        presetsSection.getByLabel(`${naiPreset.title} 즐겨찾기 해제`, { exact: true })
      ).toBeVisible();
      const folderBar = presetsSection.getByRole('group', {
        name: '삽화 프리셋 폴더',
        exact: true,
      });
      await expect(
        folderBar.getByRole('button', { name: new RegExp(`${folderName}.*2`) })
      ).toBeVisible();
      const folderSectionToggle = presetsSection.getByRole('button', {
        name: new RegExp(`${folderName}.*2개`),
      });
      await expect(folderSectionToggle).toBeVisible();

      // Favorites filter chip focuses starred presets cleanly
      await folderBar.getByRole('button', { name: /^즐겨찾기/u }).click();
      await expect(
        presetsSection.getByRole('button', {
          name: `${naiPreset.title} 삽화 프리셋 적용`,
          exact: true,
        })
      ).toBeVisible();
      await expect(
        presetsSection.getByRole('button', {
          name: `${comfyPreset.title} 삽화 프리셋 적용`,
          exact: true,
        })
      ).toBeHidden();
      await folderBar.getByRole('button', { name: /^전체 폴더/u }).click();

      // Visual review of Settings -> 삽화 -> 프리셋 (Header + Scope Bar + Folders + NAI/Comfy/GPT)
      await presetsSection
        .getByRole('heading', { name: '프리셋', exact: true })
        .scrollIntoViewIfNeeded();
      expect(
        await presetsSection.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)
      ).toBe(true);
      if (visualReview) {
        await page.screenshot({
          path: info.outputPath(`preset-studio-folders-${width}-light.png`),
        });
        await page.emulateMedia({ colorScheme: 'dark' });
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
        await page.screenshot({ path: info.outputPath(`preset-studio-folders-${width}-dark.png`) });
        await page.emulateMedia({ colorScheme: 'light' });
      }

      const filterMenu = presetsSection.getByLabel(/^보기와 필터/);
      async function pickFilter(group: string, option: RegExp) {
        await filterMenu.click();
        const radios = presetsSection.getByRole('radiogroup', { name: group, exact: true });
        await radios.getByRole('radio', { name: option }).click();
        await expect(radios).toBeHidden();
      }
      const presetSections = presetsSection.locator('.illustration-preset-sections');
      await pickFilter('모아보기', /^종류$/u);
      await expect(filterMenu).toHaveAccessibleName('보기와 필터: 종류');
      await expect(presetSections.getByRole('button', { name: /NovelAI.*\d+개/u })).toBeVisible();
      await expect(presetSections.getByRole('button', { name: /ComfyUI.*\d+개/u })).toBeVisible();
      await expect(
        presetSections.getByRole('button', { name: /Codex \(GPT\).*\d+개/u })
      ).toBeVisible();
      if (visualReview && width === DESKTOP_WIDTH) {
        await page.screenshot({
          path: info.outputPath(`preset-studio-by-generator-${width}-light.png`),
        });
      }

      await folderBar.getByRole('button', { name: new RegExp(folderName) }).click();
      await expect(presetSections.getByRole('button', { name: /NovelAI.*1개/u })).toBeVisible();
      await expect(presetSections.getByRole('button', { name: /ComfyUI.*1개/u })).toBeVisible();
      await folderBar.getByRole('button', { name: /^전체 폴더/u }).click();

      await pickFilter('생성기 필터', /ComfyUI/u);
      await expect(filterMenu).toHaveAccessibleName('보기와 필터: ComfyUI, 종류');
      await expect(
        presetsSection.getByRole('button', {
          name: `${comfyPreset.title} 삽화 프리셋 적용`,
          exact: true,
        })
      ).toBeVisible();
      await expect(
        presetsSection.getByRole('button', {
          name: `${gptPreset.title} 삽화 프리셋 적용`,
          exact: true,
        })
      ).toBeHidden();
      await pickFilter('생성기 필터', /^전체/u);

      await presetsSection.getByLabel('삽화 프리셋 검색', { exact: true }).fill('gpt');
      await expect(
        presetsSection.getByRole('button', {
          name: `${gptPreset.title} 삽화 프리셋 적용`,
          exact: true,
        })
      ).toBeVisible();
      await expect(
        presetsSection.getByRole('button', {
          name: `${comfyPreset.title} 삽화 프리셋 적용`,
          exact: true,
        })
      ).toBeHidden();
      await presetsSection.getByLabel('삽화 프리셋 검색', { exact: true }).fill('');

      await pickFilter('모아보기', /^순서$/u);
      const cardIds = () =>
        presetsSection
          .locator('.illustration-preset-card')
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-preset-id')));
      const cardsBefore = await cardIds();
      expect(cardsBefore.length).toBeGreaterThanOrEqual(2);
      const firstId = cardsBefore[0]!;
      const secondId = cardsBefore[1]!;

      // Real HTML5 drag: drag the 2nd visible card before the 1st visible card (tests both X-axis desktop and Y-axis mobile)
      const firstCard = presetsSection.locator(`[data-preset-id="${firstId}"]`);
      const secondCard = presetsSection.locator(`[data-preset-id="${secondId}"]`);
      await secondCard.dragTo(firstCard, { targetPosition: { x: 8, y: 8 } });
      await expect.poll(async () => (await cardIds())[0]).toBe(secondId);

      // Keyboard Alt+Arrow moves gptPreset cleanly regardless of its post-drag slot
      const gptBeforeKey = (await cardIds()).indexOf(gptPreset.id);
      expect(gptBeforeKey).toBeGreaterThanOrEqual(0);
      const gptCard = presetsSection.locator(`[data-preset-id="${gptPreset.id}"]`);
      const gptApplyBtn = gptCard.getByRole('button', {
        name: `${gptPreset.title} 삽화 프리셋 적용`,
      });
      await expect(gptApplyBtn).toBeEnabled();
      await gptApplyBtn.focus();
      if (gptBeforeKey > 0) {
        await page.keyboard.press('Alt+ArrowUp');
        await expect
          .poll(async () => (await cardIds()).indexOf(gptPreset.id))
          .toBe(gptBeforeKey - 1);
      } else {
        await page.keyboard.press('Alt+ArrowDown');
        await expect.poll(async () => (await cardIds()).indexOf(gptPreset.id)).toBe(1);
        await expect(gptApplyBtn).toBeEnabled();
        await gptApplyBtn.focus();
        await page.keyboard.press('Alt+ArrowUp');
        await expect.poll(async () => (await cardIds()).indexOf(gptPreset.id)).toBe(0);
      }

      // Real HTML5 drag on desktop: drop gptPreset card onto folder chip + drag folder chips to reorder
      const targetFolderChip = folderBar
        .locator('[data-folder-id]')
        .filter({ hasText: folderName });
      if (width === DESKTOP_WIDTH) {
        await gptCard.dragTo(targetFolderChip);
        await expect(
          folderBar.getByRole('button', { name: new RegExp(`${folderName}.*3`) })
        ).toBeVisible();

        await presetsSection.getByRole('button', { name: '새 폴더 만들기', exact: true }).click();
        const folder2Dialog = page.getByRole('dialog', { name: '새 폴더 만들기', exact: true });
        const secondFolderName = `실사 화풍 ${width}`;
        await folder2Dialog
          .getByLabel('삽화 프리셋 폴더 이름', { exact: true })
          .fill(secondFolderName);
        await folder2Dialog.getByRole('button', { name: '폴더 만들기', exact: true }).click();
        await expect(folder2Dialog).toBeHidden();
        const chip2 = folderBar.locator('[data-folder-id]').filter({ hasText: secondFolderName });
        await chip2.dragTo(targetFolderChip, { targetPosition: { x: 4, y: 8 } });
        await expect
          .poll(async () =>
            folderBar
              .locator('[data-folder-id]')
              .evaluateAll((nodes) => nodes.map((n) => n.textContent ?? ''))
          )
          .toEqual(expect.arrayContaining([expect.stringContaining(secondFolderName)]));
        const chipOrder = await folderBar
          .locator('[data-folder-id]')
          .evaluateAll((nodes) => nodes.map((n) => n.textContent ?? ''));
        expect(chipOrder.findIndex((text) => text.includes(secondFolderName))).toBeLessThan(
          chipOrder.findIndex((text) => text.includes(folderName))
        );
      }

      // 5. Remove built-in '기본' preset from list + verify it is gone!
      await presetsSection.getByLabel('기본 프리셋 메뉴', { exact: true }).click();
      await page
        .getByRole('button', { name: '기본 삽화 프리셋 목록에서 제거', exact: true })
        .click();
      await expect(
        presetsSection.getByRole('button', { name: '기본 삽화 프리셋 적용', exact: true })
      ).toBeHidden();

      // Apply NAI preset as global default, then test '기본값 해제'
      await presetsSection
        .getByRole('button', { name: `${naiPreset.title} 삽화 프리셋 적용`, exact: true })
        .click();
      await expect(
        presetsSection.getByRole('button', { name: '기본값 해제', exact: true })
      ).toBeVisible();
      await presetsSection.getByRole('button', { name: '기본값 해제', exact: true }).click();
      await expect(presetsSection).toContainText('적용된 기본 프리셋 없음');
      await presetsSection
        .getByRole('button', { name: `${naiPreset.title} 삽화 프리셋 적용`, exact: true })
        .click();
      await pickFilter('모아보기', /^폴더$/u);

      // Close settings and test Quick Picker directly from Composer More menu!
      await page.keyboard.press('Escape');
      await page.locator('[data-composer-more]').click();
      await page.getByTestId('composer-menu-illustration-preset').click();
      const picker = page.getByRole('dialog', { name: '삽화 프리셋 선택', exact: true });
      await expect(picker).toBeVisible();
      await expect(picker.locator('[data-preset-choice]').first()).toBeVisible();
      await expect(picker).not.toContainText('추가 화풍 지침 없이 Codex로');
      // Active '상위 설정 따르기' must stay enabled and accurately display inherited global default
      const followParentBtn = picker
        .locator('[data-preset-choice]')
        .filter({ hasText: '상위 설정 따르기' });
      await expect(followParentBtn).toBeEnabled();
      await expect(followParentBtn).toContainText(`전체 기본값: ${naiPreset.title}`);
      expect(await picker.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      if (visualReview) {
        await page.screenshot({ path: info.outputPath(`preset-quick-picker-${width}-light.png`) });
        await page.emulateMedia({ colorScheme: 'dark' });
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
        await page.screenshot({ path: info.outputPath(`preset-quick-picker-${width}-dark.png`) });
        await page.emulateMedia({ colorScheme: 'light' });
      }
      // Set bot-level preset = gptPreset so we verify bot preset resolution in Scene dialog!
      await picker
        .getByRole('radiogroup', { name: '적용할 범위', exact: true })
        .getByRole('radio', { name: '이 봇 기본', exact: true })
        .click();
      await picker.locator('[data-preset-choice]').filter({ hasText: gptPreset.title }).click();
      await expect(picker).toBeHidden();

      // Verify Scene '삽화 생성' dialog resolves bot-level preset (gptPreset) AND supports nested '찾아보기' picker + Escape!
      const scene = page.getByTestId('source').first();
      await scene.getByLabel('장면 작업 메뉴', { exact: true }).scrollIntoViewIfNeeded();
      await openSourceActions(scene);
      await page.getByTestId('illustrate').click();
      const manualDialog = page.getByRole('dialog', { name: '삽화 생성', exact: true });
      const scenePresetSelect = manualDialog.getByLabel('이번 삽화 화풍 프리셋', { exact: true });
      await expect(scenePresetSelect).toBeVisible();
      await expect(scenePresetSelect).toContainText(`현재 적용: ${gptPreset.title}`);
      await expect(scenePresetSelect).not.toContainText('기본 (');

      // Open '찾아보기' sibling picker -> Escape closes ONLY picker while keeping '삽화 생성' open!
      await manualDialog.getByRole('button', { name: '화풍 프리셋 찾아보기', exact: true }).click();
      const pickModal = page.getByRole('dialog', {
        name: '이번 삽화 화풍 프리셋 선택',
        exact: true,
      });
      await expect(pickModal).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(pickModal).toBeHidden();
      await expect(manualDialog).toBeVisible();

      // Re-open '찾아보기' -> select comfyPreset -> updates select cleanly
      await manualDialog.getByRole('button', { name: '화풍 프리셋 찾아보기', exact: true }).click();
      await expect(pickModal).toBeVisible();
      await pickModal
        .locator('[data-preset-choice]')
        .filter({ hasText: comfyPreset.title })
        .click();
      await expect(pickModal).toBeHidden();
      await expect(manualDialog).toBeVisible();
      await expect(scenePresetSelect).toHaveValue(comfyPreset.id);
      if (visualReview && width === DESKTOP_WIDTH) {
        await page.screenshot({
          path: info.outputPath(`scene-illustrate-preset-${width}-light.png`),
        });
      }
      await page.keyboard.press('Escape');
      await expect(manualDialog).toBeHidden();

      // Re-open Quick Picker via composer menu, set chat-level override = comfyPreset, verify '이 봇 기본' inherits global (not chat!)
      await page.locator('[data-composer-more]').click();
      await page.getByTestId('composer-menu-illustration-preset').click();
      await expect(picker).toBeVisible();
      await expect(followParentBtn).toContainText(`현재 봇: ${gptPreset.title}`);
      await picker.locator('[data-preset-choice]').filter({ hasText: comfyPreset.title }).click();
      await expect(picker).toBeHidden();

      // Verify Chat Settings -> 이미지 displays the active chat preset cleanly and mounts picker as sibling dialog
      await openChatSettings(page);
      await selectChatSettingsSection(page, '이미지');
      const chatSettings = page.getByRole('dialog', { name: '채팅 설정', exact: true });
      await expect(chatSettings).toContainText(comfyPreset.title);
      await expect(chatSettings).toContainText('현재 채팅');
      await chatSettings.getByRole('button', { name: '프리셋 변경', exact: true }).click();
      const chatSettingsPicker = page.getByRole('dialog', {
        name: '삽화 프리셋 선택',
        exact: true,
      });
      await expect(chatSettingsPicker).toBeVisible();
      // Sibling dialog: Escape closes ONLY the picker while keeping Chat Settings open
      await page.keyboard.press('Escape');
      await expect(chatSettingsPicker).toBeHidden();
      await expect(chatSettings).toBeVisible();
      // Browser back (popstate) also closes ONLY the sibling picker while keeping Chat Settings open
      await chatSettings.getByRole('button', { name: '프리셋 변경', exact: true }).click();
      await expect(chatSettingsPicker).toBeVisible();
      await page.goBack();
      await expect(chatSettingsPicker).toBeHidden();
      await expect(chatSettings).toBeVisible();
      if (visualReview && width === DESKTOP_WIDTH) {
        await page.screenshot({
          path: info.outputPath(`chat-settings-illustration-preset-${width}-light.png`),
        });
      }
      await page.keyboard.press('Escape');
    } finally {
      // Restore built-in '기본' preset and remove test presets/folders so subsequent tests stay order-independent
      await request.post('/api/illustration-presets/organization', {
        data: { action: 'set-builtin-hidden', hidden: false },
      });
      const cleanupCatalogRes = await request.get('/api/illustration-presets');
      if (cleanupCatalogRes.ok()) {
        const cleanupCatalog = (await cleanupCatalogRes.json()) as {
          presets: Array<{ id: string; revision: number }>;
          preferences: { revision: number; folders: Array<{ id: string; title: string }> };
        };
        const createdIds = new Set([naiPreset.id, comfyPreset.id, gptPreset.id]);
        for (const item of cleanupCatalog.presets) {
          if (!createdIds.has(item.id)) continue;
          await request.delete(`/api/illustration-presets/${item.id}`, {
            data: { expectedRevision: item.revision },
          });
        }
        const createdFolders = new Set([`애니메이션 화풍 ${width}`, `실사 화풍 ${width}`]);
        for (const folder of cleanupCatalog.preferences.folders) {
          if (!createdFolders.has(folder.title)) continue;
          await request.post('/api/illustration-presets/organization', {
            data: { action: 'delete-folder', folderId: folder.id },
          });
        }
      }
    }
  });
}

test('ILUI-PRESET-EDGE-CASES active-folder new preset persistence, reroll picker Escape, missing-default guard, and empty-catalog builtin restore', async ({
  page,
  request,
}) => {
  const { chat } = await seed(request);
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 3,
    maxAutoRetries: 0,
  });

  try {
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 920 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`/?chat=${chat.id}`);

    // (a) Create a new preset while a folder chip is active -> must persist into that folder
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
    const presetsSection = page.getByRole('region', { name: '삽화 프리셋', exact: true });
    await expect(presetsSection).toBeVisible();

    const folderName = `자동배정 폴더 ${Date.now()}`;
    await presetsSection.getByRole('button', { name: '새 폴더 만들기', exact: true }).click();
    const folderDialog = page.getByRole('dialog', { name: '새 폴더 만들기', exact: true });
    await folderDialog.getByLabel('삽화 프리셋 폴더 이름', { exact: true }).fill(folderName);
    await folderDialog.getByRole('button', { name: '폴더 만들기', exact: true }).click();
    await expect(folderDialog).toBeHidden();

    const folderBar = presetsSection.getByRole('group', {
      name: '삽화 프리셋 폴더',
      exact: true,
    });
    const folderChip = folderBar.getByRole('button', { name: new RegExp(folderName) });
    await folderChip.click();
    await expect(folderChip).toHaveAttribute('aria-pressed', 'true');
    // Empty active folder displays dedicated empty-folder guidance and direct creation CTA
    await expect(presetsSection).toContainText('이 폴더에는 아직 삽화 프리셋이 없어요.');

    await presetsSection.getByRole('button', { name: '새 프리셋 만들기', exact: true }).click();
    const editor = presetsSection.getByRole('region', { name: '삽화 프리셋 편집기', exact: true });
    const folderSelect = editor.getByLabel('삽화 프리셋 폴더', { exact: true });
    const selectedFolderId = await folderSelect.inputValue();
    expect(selectedFolderId).not.toBe('');

    // Use PR #148 ComfyUI starter and save without changing the folder select
    await editor.getByRole('button', { name: 'ComfyUI 워크플로', exact: true }).click();
    const newPresetTitle = `폴더 직행 프리셋 ${Date.now()}`;
    await editor.getByLabel('삽화 프리셋 이름', { exact: true }).fill(newPresetTitle);
    await editor.getByLabel('ComfyUI 워크플로 JSON', { exact: true }).fill(
      JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
      })
    );
    await editor.getByRole('button', { name: '프리셋 저장', exact: true }).click();
    await expect(editor.getByRole('button', { name: '프리셋 저장', exact: true })).toBeDisabled();

    // Confirm both UI chip count and backend catalog record the preset inside the active folder
    await expect(
      folderBar.getByRole('button', { name: new RegExp(`${folderName}.*1`) })
    ).toBeVisible();
    await expect(
      presetsSection.getByRole('button', {
        name: `${newPresetTitle} 삽화 프리셋 적용`,
        exact: true,
      })
    ).toBeVisible();

    // Duplicate while folder chip is active -> copy also persists into the active folder
    await editor.getByRole('button', { name: '편집기 닫기', exact: true }).click();
    await presetsSection.getByLabel(`${newPresetTitle} 프리셋 메뉴`, { exact: true }).click();
    await page
      .getByRole('button', { name: `${newPresetTitle} 삽화 프리셋 복제`, exact: true })
      .click();
    await expect(folderSelect).toHaveValue(selectedFolderId);
    await editor.getByRole('button', { name: '프리셋 저장', exact: true }).click();
    await expect(editor.getByRole('button', { name: '프리셋 저장', exact: true })).toBeDisabled();
    await expect(
      folderBar.getByRole('button', { name: new RegExp(`${folderName}.*2`) })
    ).toBeVisible();

    // Import .uimori-illustration.json while folder chip is active -> imported preset lands in that folder
    await editor.getByRole('button', { name: '편집기 닫기', exact: true }).click();
    const importedTitle = `가져온 폴더 프리셋 ${Date.now()}`;
    await presetsSection.locator('input[aria-label="삽화 프리셋 파일"]').setInputFiles({
      name: 'imported.uimori-illustration.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          format: 'uimori-illustration-preset',
          version: 2,
          preset: {
            title: importedTitle,
            generator: 'novelai',
            description: '파일에서 가져온 NAI 프리셋',
            styleGuidance: 'clean cel shading',
            novelai: { aspectMode: 'auto', allowedAspects: ['portrait', 'landscape'] },
          },
        }),
        'utf8'
      ),
    });
    await expect(editor).toBeVisible();
    await expect(folderSelect).toHaveValue(selectedFolderId);
    await editor.getByRole('button', { name: '프리셋 저장', exact: true }).click();
    await expect(editor.getByRole('button', { name: '프리셋 저장', exact: true })).toBeDisabled();
    await expect(
      folderBar.getByRole('button', { name: new RegExp(`${folderName}.*3`) })
    ).toBeVisible();

    const afterCreateRes = await request.get('/api/illustration-presets');
    expect(afterCreateRes.ok()).toBe(true);
    const afterCreateCatalog = (await afterCreateRes.json()) as {
      presets: Array<{ id: string; title: string; revision: number }>;
      preferences: {
        revision: number;
        folders: Array<{ id: string; title: string }>;
        presetFolders: Record<string, string>;
        hideBuiltinDefault: boolean;
      };
    };
    const savedNewPreset = afterCreateCatalog.presets.find((item) => item.title === newPresetTitle);
    const duplicatedPreset = afterCreateCatalog.presets.find(
      (item) => item.title.startsWith(newPresetTitle) && item.id !== savedNewPreset?.id
    );
    const importedPreset = afterCreateCatalog.presets.find((item) => item.title === importedTitle);
    expect(savedNewPreset).toBeDefined();
    expect(duplicatedPreset).toBeDefined();
    expect(importedPreset).toBeDefined();
    expect(afterCreateCatalog.preferences.presetFolders[savedNewPreset!.id]).toBe(selectedFolderId);
    expect(afterCreateCatalog.preferences.presetFolders[duplicatedPreset!.id]).toBe(
      selectedFolderId
    );
    expect(afterCreateCatalog.preferences.presetFolders[importedPreset!.id]).toBe(selectedFolderId);

    // Open editor stays synced when moving the edited preset to another folder via card menu
    const secondFolderRes = await request.post('/api/illustration-presets/organization', {
      data: { action: 'create-folder', title: `이동 대상 폴더 ${Date.now()}` },
    });
    expect(secondFolderRes.ok(), await secondFolderRes.text()).toBe(true);
    const secondFolder = (
      (await secondFolderRes.json()) as { folder: { id: string; title: string } }
    ).folder;
    await expect(
      folderBar.getByRole('button', { name: new RegExp(secondFolder.title) })
    ).toBeVisible();

    await presetsSection.getByLabel(`${importedTitle} 프리셋 메뉴`, { exact: true }).click();
    await page.getByRole('button', { name: '폴더로 이동', exact: true }).click();
    const moveDialog = page.getByRole('dialog', { name: '폴더로 이동', exact: true });
    await moveDialog
      .getByLabel('프리셋 이동할 폴더', { exact: true })
      .selectOption(secondFolder.id);
    await moveDialog.getByRole('button', { name: '이동', exact: true }).click();
    await expect(moveDialog).toBeHidden();
    // Open editor for importedTitle must immediately reflect secondFolder.id (not stale selectedFolderId)
    await expect(folderSelect).toHaveValue(secondFolder.id);

    // External folder deletion while open editor targets that folder clears ghost folder cleanly (no 404 trap)
    await editor.getByRole('button', { name: '편집기 닫기', exact: true }).click();
    await folderBar.getByRole('button', { name: new RegExp(secondFolder.title) }).click();
    await presetsSection.getByRole('button', { name: '새 삽화 프리셋', exact: true }).click();
    await expect(folderSelect).toHaveValue(secondFolder.id);
    const externalDelRes = await request.post('/api/illustration-presets/organization', {
      data: { action: 'delete-folder', folderId: secondFolder.id },
    });
    expect(externalDelRes.ok(), await externalDelRes.text()).toBe(true);
    await expect(folderSelect).toHaveValue('');
    const recoveredTitle = `외부삭제 복구 프리셋 ${Date.now()}`;
    await editor.getByLabel('삽화 프리셋 이름', { exact: true }).fill(recoveredTitle);
    await editor.getByRole('button', { name: '프리셋 저장', exact: true }).click();
    await expect(editor.getByRole('button', { name: '프리셋 저장', exact: true })).toBeDisabled();

    // Close editor & settings
    await editor.getByRole('button', { name: '편집기 닫기', exact: true }).click();
    await page.keyboard.press('Escape');

    // (b) Generate a completed fixture cut, then verify cut reroll '찾아보기' picker + Escape + selection
    const scene = page.getByTestId('source').first();
    await openSourceActions(scene);
    await page.getByTestId('illustrate').click();
    await page
      .getByRole('dialog', { name: '삽화 생성', exact: true })
      .getByRole('button', { name: '삽화 만들기', exact: true })
      .click();
    const card = page.getByTestId('illustration').first();
    await expect(card).toHaveAttribute('data-status', 'completed');

    await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
    await card.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
    const redrawDialog = page.getByRole('dialog', {
      name: '현재 설정으로 다시 그리기',
      exact: true,
    });
    await expect(redrawDialog).toBeVisible();
    await redrawDialog
      .getByRole('button', { name: '리롤 화풍 프리셋 찾아보기', exact: true })
      .click();
    const rerollPicker = page.getByRole('dialog', { name: '리롤 화풍 프리셋 선택', exact: true });
    await expect(rerollPicker).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(rerollPicker).toBeHidden();
    await expect(redrawDialog).toBeVisible();

    await redrawDialog
      .getByRole('button', { name: '리롤 화풍 프리셋 찾아보기', exact: true })
      .click();
    await expect(rerollPicker).toBeVisible();
    await rerollPicker
      .locator('[data-preset-choice]')
      .filter({ has: page.locator('strong', { hasText: new RegExp(`^${newPresetTitle}$`) }) })
      .click();
    await expect(rerollPicker).toBeHidden();
    await expect(redrawDialog).toBeVisible();
    await expect(redrawDialog.getByLabel('리롤 화풍 프리셋', { exact: true })).toHaveValue(
      savedNewPreset!.id
    );
    await expect(redrawDialog.getByLabel('프롬프트 재사용', { exact: true })).toBeDisabled();
    await expect(redrawDialog.getByLabel('프롬프트 재사용', { exact: true })).not.toBeChecked();
    await page.keyboard.press('Escape');
    await expect(redrawDialog).toBeHidden();

    // (c) Empty catalog + missing-default submit guards + "내장 '기본' 프리셋 복원" in picker
    const currentCatalogRes = await request.get('/api/illustration-presets');
    expect(currentCatalogRes.ok()).toBe(true);
    const currentCatalog = (await currentCatalogRes.json()) as {
      presets: Array<{ id: string; revision: number }>;
    };
    for (const preset of currentCatalog.presets) {
      if (preset.id.startsWith('builtin:')) continue;
      const del = await request.delete(`/api/illustration-presets/${preset.id}`, {
        data: { expectedRevision: preset.revision },
      });
      expect(del.ok(), await del.text()).toBe(true);
    }
    const hideRes = await request.post('/api/illustration-presets/organization', {
      data: { action: 'set-builtin-hidden', hidden: true },
    });
    expect(hideRes.ok(), await hideRes.text()).toBe(true);

    // Scene '삽화 생성' must warn and disable submit while no effective preset exists
    await openSourceActions(scene);
    await page.getByTestId('illustrate').click();
    const emptyManualDialog = page.getByRole('dialog', { name: '삽화 생성', exact: true });
    await expect(emptyManualDialog).toContainText('적용된 기본 프리셋이 없어요');
    await expect(
      emptyManualDialog.getByRole('button', { name: '삽화 만들기', exact: true })
    ).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(emptyManualDialog).toBeHidden();

    // Cut reroll dialog must also warn and disable submit while no effective preset exists
    await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
    await card.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
    await expect(redrawDialog).toContainText('적용된 기본 프리셋이 없어요');
    await expect(
      redrawDialog.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true })
    ).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(redrawDialog).toBeHidden();

    // Quick picker empty catalog -> "내장 '기본' 프리셋 복원" restores built-in preset cleanly
    await page.locator('[data-composer-more]').click();
    await page.getByTestId('composer-menu-illustration-preset').click();
    const emptyPicker = page.getByRole('dialog', { name: '삽화 프리셋 선택', exact: true });
    await expect(emptyPicker).toContainText('선택할 수 있는 삽화 프리셋이 없어요.');
    const restoreButton = emptyPicker.getByRole('button', {
      name: "내장 '기본' 프리셋 복원",
      exact: true,
    });
    await expect(restoreButton).toBeVisible();
    await restoreButton.click();
    await expect(
      emptyPicker.locator('[data-preset-choice]').filter({ hasText: '기본' }).first()
    ).toBeVisible();
    const restoredRes = await request.get('/api/illustration-presets');
    expect(restoredRes.ok()).toBe(true);
    const restoredCatalog = (await restoredRes.json()) as {
      presets: Array<{ id: string }>;
      preferences: { hideBuiltinDefault: boolean };
    };
    expect(restoredCatalog.preferences.hideBuiltinDefault).toBe(false);
    expect(restoredCatalog.presets.some((item) => item.id === 'builtin:illustration-default')).toBe(
      true
    );

    // Zero-folder catalog with a pinned preset uses '기타 프리셋' instead of '미분류'
    const zeroFolderCatalog = (await (await request.get('/api/illustration-presets')).json()) as {
      preferences: { folders: Array<{ id: string }> };
    };
    for (const folder of zeroFolderCatalog.preferences.folders) {
      await request.post('/api/illustration-presets/organization', {
        data: { action: 'delete-folder', folderId: folder.id },
      });
    }
    const extraRes = await request.post('/api/resources/save', {
      data: {
        kind: 'illustration-preset',
        id: null,
        model: {
          title: `무폴더 확인 프리셋 ${Date.now()}`,
          generator: 'novelai',
          description: '',
          styleGuidance: '',
          comfyui: { workflow: '', aspectMode: 'fixed', allowedAspects: ['portrait'] },
          novelai: { aspectMode: 'auto', allowedAspects: ['portrait'] },
        },
      },
    });
    expect(extraRes.ok(), await extraRes.text()).toBe(true);
    const extraPreset = ((await extraRes.json()) as { saved: { id: string } }).saved;
    await request.post('/api/illustration-presets/organization', {
      data: { action: 'toggle-pin', presetId: extraPreset.id, pinned: true },
    });
    await emptyPicker.locator('.illustration-picker-grouping-menu > summary').click();
    await emptyPicker
      .getByRole('radiogroup', { name: '모아보기', exact: true })
      .getByRole('radio', { name: '폴더', exact: true })
      .click();
    await expect(emptyPicker).toContainText('즐겨찾기');
    await expect(emptyPicker).toContainText('기타 프리셋');
    await expect(emptyPicker).not.toContainText('미분류');
    await page.keyboard.press('Escape');
  } finally {
    await request.post('/api/illustration-presets/organization', {
      data: { action: 'set-builtin-hidden', hidden: false },
    });
    const finalCatalogRes = await request.get('/api/illustration-presets');
    if (finalCatalogRes.ok()) {
      const finalCatalog = (await finalCatalogRes.json()) as {
        presets: Array<{ id: string; revision: number }>;
        preferences: { revision: number; defaultPresetId: string };
      };
      for (const preset of finalCatalog.presets) {
        if (preset.id.startsWith('builtin:')) continue;
        await request.delete(`/api/illustration-presets/${preset.id}`, {
          data: { expectedRevision: preset.revision },
        });
      }
      if (!finalCatalog.preferences.defaultPresetId) {
        await request.post('/api/illustration-presets/selection', {
          data: {
            scope: 'global',
            presetId: 'builtin:illustration-default',
            expectedRevision: finalCatalog.preferences.revision,
          },
        });
      }
    }
  }
});

test('Wave B outfit reference crop, cut promotion, and NovelAI img2img redraw work on desktop and mobile', async ({
  page,
  request,
}, info) => {
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 3,
    maxAutoRetries: 0,
  });
  const { chat, source } = await seed(request);
  const sampleImage = await sharp({
    create: { width: 240, height: 320, channels: 3, background: '#5b7aa6' },
  })
    .png()
    .toBuffer();
  const uploaded = await request.post(`/api/chats/${chat.id}/assets`, {
    data: {
      title: '미라 교복 원화',
      description: '',
      actor: '',
      outfit: '',
      location: '',
      allowedUse: 'both',
      base64: sampleImage.toString('base64'),
    },
  });
  expect(uploaded.ok()).toBe(true);
  const asset = await uploaded.json();

  const naiPresetRes = await request.post('/api/resources/save', {
    data: {
      kind: 'illustration-preset',
      id: null,
      model: {
        title: `Wave B NAI ${Date.now()}`,
        generator: 'novelai',
        description: '',
        styleGuidance: 'masterpiece',
        comfyui: { workflow: '', aspectMode: 'fixed', allowedAspects: ['portrait'] },
        novelai: { aspectMode: 'auto', allowedAspects: ['portrait', 'landscape'] },
      },
    },
  });
  expect(naiPresetRes.ok(), await naiPresetRes.text()).toBe(true);
  const naiPreset = ((await naiPresetRes.json()) as { saved: { id: string; revision: number } })
    .saved;

  try {
    await settings(request, {
      generator: 'fixture',
      automatic: false,
      maxPerSource: 3,
      maxAutoRetries: 0,
    });
    const createdJob = await request.post(`/api/sources/${source.id}/illustrations`, {
      data: { maxTargets: 1 },
    });
    expect(createdJob.ok(), await createdJob.text()).toBe(true);
    await expect
      .poll(
        async () =>
          (await illustrations(request, chat.id)).find(
            (item) => item.task === 'render' && item.status === 'completed'
          )?.id ?? ''
      )
      .not.toBe('');

    // Desktop light: outfit reference + crop dialog in chat settings
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`/?chat=${chat.id}`);
    await openChatSettings(page);
    await selectChatSettingsSection(page, '이미지');
    const settingsDialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
    const references = settingsDialog.getByRole('region', { name: '삽화 참고', exact: true });
    await references.getByRole('button', { name: '인물 추가' }).click();
    const profile = references.locator('.illustration-character-profile').first();
    await profile.getByLabel('이름', { exact: true }).fill('미라');
    await profile
      .getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
      .fill('silver hair, green eyes');
    await profile.getByRole('button', { name: '복장 추가' }).click();
    await profile.getByRole('button', { name: '복장 1 의상 참고 이미지 선택' }).click();
    await page
      .getByRole('dialog', { name: '참조 이미지 선택', exact: true })
      .getByRole('button', { name: '미라 교복 원화', exact: true })
      .click();
    await profile.getByRole('button', { name: '복장 1 의상 이미지 크롭' }).click();
    const cropDialog = page.getByRole('dialog', { name: /영역 크롭/u });
    await expect(cropDialog).toBeVisible();
    await cropDialog.getByRole('button', { name: '의상 중심', exact: true }).click();
    await expect(cropDialog.getByTestId('illustration-crop-selection')).toBeVisible();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath('wave-b-crop-desktop-light.png') });
    }
    await cropDialog.getByRole('button', { name: '영역 적용', exact: true }).click();
    await expect(profile.getByText('크롭됨', { exact: true })).toBeVisible();
    await references.getByRole('button', { name: '삽화 참고 저장' }).click();
    await expect(references.getByRole('button', { name: '삽화 참고 저장' })).toBeDisabled();

    const savedRefs = (await (
      await request.get(`/api/chats/${chat.id}/illustration-references`)
    ).json()) as IllustrationReferences;
    expect(savedRefs.characterProfiles[0]?.outfits?.[0]).toMatchObject({
      referenceRef: asset.id,
      referenceCrop: { x: 0.15, y: 0.22, w: 0.7, h: 0.68 },
    });
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toBeHidden();

    // Desktop light: Redraw dialog with NovelAI preset -> img2img toggle + tier buttons
    const card = page.getByTestId('illustration').first();
    const expand = card.getByRole('button', { name: /펼치기$/u });
    if (await expand.isVisible()) await expand.click();
    let capturedRedrawBody: Record<string, unknown> | undefined;
    await page.route('**/api/illustrations/*/regenerate', async (route) => {
      capturedRedrawBody = route.request().postDataJSON();
      await route.fulfill({ status: 400, json: { error: 'captured' } });
    });
    await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
    await card.getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true }).click();
    const redrawDialog = page.getByRole('dialog', {
      name: '현재 설정으로 다시 그리기',
      exact: true,
    });
    await redrawDialog.getByLabel('리롤 화풍 프리셋', { exact: true }).selectOption(naiPreset.id);
    await redrawDialog.getByLabel('리롤 비율 변경', { exact: true }).selectOption('landscape');
    const img2imgCheck = redrawDialog.getByLabel('현재 구도 유지 (img2img)');
    await expect(img2imgCheck).toBeVisible();
    await img2imgCheck.check();
    await redrawDialog.getByRole('button', { name: '미세 교정 (0.35)', exact: true }).click();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath('wave-b-redraw-img2img-desktop-light.png') });
    }
    await redrawDialog
      .getByRole('button', { name: '현재 설정으로 다시 그리기', exact: true })
      .click();
    await expect.poll(() => capturedRedrawBody?.img2imgStrength).toBe(0.35);
    expect(capturedRedrawBody?.aspectOverride).toBe('landscape');
    expect(capturedRedrawBody?.reusePrompt).toBeUndefined();
    await page.unroute('**/api/illustrations/*/regenerate');
    await redrawDialog.getByRole('button', { name: '닫기', exact: true }).click();
    await expect(redrawDialog).toBeHidden();

    // Mobile dark: Promote generated cut -> character reference with crop
    await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await card.getByLabel('삽화 작업 메뉴', { exact: true }).click();
    await card.getByRole('button', { name: '레퍼런스로 승격', exact: true }).click();
    const promoteDialog = page.getByRole('dialog', { name: '레퍼런스로 승격', exact: true });
    await expect(promoteDialog).toBeVisible();
    await promoteDialog.getByLabel('연결할 인물').selectOption(savedRefs.characterProfiles[0]!.id);
    await promoteDialog.getByRole('button', { name: /영역 크롭/u }).click();
    const promoteCropDialog = page.getByRole('dialog', { name: /영역 크롭/u });
    await promoteCropDialog.getByRole('button', { name: '얼굴과 상반신', exact: true }).click();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath('wave-b-crop-mobile-dark.png') });
    }
    await promoteCropDialog.getByRole('button', { name: '영역 적용', exact: true }).click();
    if (visualReview) {
      await page.screenshot({ path: info.outputPath('wave-b-promote-mobile-dark.png') });
    }
    await promoteDialog.getByRole('button', { name: '레퍼런스로 승격', exact: true }).click();
    await expect(promoteDialog).toBeHidden();
    await expect(page.getByText('이 컷을 삽화 참고 이미지로 승격했어요.')).toBeVisible();

    const promotedRefs = (await (
      await request.get(`/api/chats/${chat.id}/illustration-references`)
    ).json()) as IllustrationReferences;
    expect(promotedRefs.characterProfiles[0]?.referenceRef).toBeTruthy();
    expect(promotedRefs.characterProfiles[0]?.referenceCrop).toEqual({
      x: 0.2,
      y: 0.04,
      w: 0.6,
      h: 0.45,
    });
  } finally {
    await request.delete(`/api/illustration-presets/${naiPreset.id}`, {
      data: { expectedRevision: naiPreset.revision },
    });
  }
});

test('Wave C PNG metadata extracts style preset and preserved WebP asset extracts character profile', async ({
  page,
  request,
}, info) => {
  const created = await postFixtureChat(request, { data: { title: `Wave C 메타 ${Date.now()}` } });
  expect(created.ok()).toBe(true);
  const chat = (await created.json()) as Chat;

  const basePng = await sharp({
    create: { width: 96, height: 128, channels: 3, background: '#3e5c76' },
  })
    .png()
    .toBuffer();
  const makeChunk = (type: string, data: Buffer) => {
    let crc = 0xffffffff;
    const payload = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    for (const b of payload) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, payload, crcBuf]);
  };
  const iendPos = basePng.lastIndexOf(Buffer.from('IEND', 'ascii')) - 4;
  const naiComment = JSON.stringify({
    steps: 28,
    scale: 5.4,
    cfg_rescale: 0.3,
    sampler: 'k_euler_ancestral',
    noise_schedule: 'karras',
    qualityToggle: true,
    ucPreset: 0,
    skip_cfg_above_sigma: 19,
    v4_prompt: {
      caption: {
        base_caption:
          '1girl, moonlit library, high complexity, year 2025, 0.8::artist:wavec_demo ::',
        char_captions: [{ char_caption: 'girl, long indigo hair, golden eyes, white ribbon' }],
      },
    },
    v4_negative_prompt: { caption: { base_caption: 'lowres, bad hands', char_captions: [] } },
  });
  const naiPng = Buffer.concat([
    basePng.subarray(0, iendPos),
    makeChunk('tEXt', Buffer.from('Software\0NovelAI', 'latin1')),
    makeChunk('tEXt', Buffer.from('Source\0NovelAI Diffusion V5 Full', 'latin1')),
    makeChunk('tEXt', Buffer.from(`Comment\0${naiComment}`, 'utf8')),
    basePng.subarray(iendPos),
  ]);

  // Upload PNG to chat assets -> server converts to WebP while preserving generation metadata
  const uploaded = await request.post(`/api/chats/${chat.id}/assets`, {
    data: {
      title: '세라 원화 PNG',
      description: '',
      actor: '',
      outfit: '',
      location: '',
      allowedUse: 'both',
      base64: naiPng.toString('base64'),
    },
  });
  expect(uploaded.ok(), await uploaded.text()).toBe(true);

  // Desktop light: extract style preset draft from PNG in Settings > 삽화
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`/?chat=${chat.id}`);
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '삽화');
  const presetsSection = page.getByRole('region', { name: '삽화 프리셋', exact: true });
  await presetsSection.getByLabel('화풍 추출용 이미지 파일', { exact: true }).setInputFiles({
    name: 'moonlit_style.png',
    mimeType: 'image/png',
    buffer: naiPng,
  });
  const editorRegion = presetsSection.getByRole('region', {
    name: '삽화 프리셋 편집기',
    exact: true,
  });
  await expect(editorRegion).toBeVisible();
  await expect(editorRegion.getByLabel('삽화 프리셋 이름', { exact: true })).toHaveValue(
    'moonlit style 화풍'
  );
  await expect(editorRegion.getByLabel('NovelAI 고정 긍정 뒷부분', { exact: true })).toHaveValue(
    'high complexity, year 2025, 0.8::artist:wavec_demo ::'
  );
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('wave-c-preset-meta-desktop-light.png') });
  }
  await editorRegion.getByRole('button', { name: '편집기 닫기', exact: true }).click();
  await page
    .getByRole('alertdialog', { name: '프리셋 편집기 닫기', exact: true })
    .getByRole('button', { name: '변경 내용 버리고 닫기', exact: true })
    .click();
  await page.keyboard.press('Escape');

  // Mobile dark: 1-click extract character appearance from preserved WebP asset metadata
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await openChatSettings(page);
  await selectChatSettingsSection(page, '이미지');
  const chatSettingsDialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  const references = chatSettingsDialog.getByRole('region', { name: '삽화 참고', exact: true });
  const metaExtractBtn = references.getByRole('button', {
    name: '세라 원화 PNG 메타에서 외형 추출',
    exact: true,
  });
  await expect(metaExtractBtn).toBeVisible();
  await metaExtractBtn.click();
  const profile = references.locator('.illustration-character-profile').first();
  await expect(profile.getByLabel('이름', { exact: true })).toHaveValue('세라 원화 PNG');
  await expect(
    profile.getByRole('textbox', { name: '고정 외형 (머리, 눈, 체형)', exact: true })
  ).toHaveValue('long indigo hair, golden eyes, white ribbon');
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('wave-c-refs-meta-mobile-dark.png') });
  }
});

test('DOM-ANCHOR places inline illustrations cleanly across CBS, editdisplay HTML wrappers, flex-row dialogue cards, and Story UI', async ({
  page,
  request,
}, info) => {
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 4,
    maxAutoRetries: 0,
  });
  const botInput = fixtureBotInput(`DOM 앵커 봇 ${Date.now()}`);
  botInput.package.nativeRisu!.card.name = '미라';
  botInput.package.nativeRisu!.card.extensions = {
    risuai: {
      backgroundHTML: `<style>
        .novel-paper { padding: 16px; border: 1px solid rgba(128,128,128,.25); border-radius: 12px; }
        .dialogue-card { display: flex; flex-direction: row; gap: 12px; align-items: flex-start; padding: 10px; margin: 10px 0; border-radius: 8px; background: rgba(128,128,128,.08); }
        .dialogue-avatar { flex: none; width: 44px; height: 44px; border-radius: 50%; background: rgba(120,140,180,.35); display: flex; align-items: center; justify-content: center; font-weight: 700; }
        .dialogue-bubble { flex: 1; min-width: 0; }
        .say { font-weight: 600; }
        .hidden-meta { display: none; }
      </style>`,
      customScripts: [
        {
          type: 'editdisplay',
          in: '"([^"]+)"',
          out: '<span class="say">“$1”</span>',
          flag: 'g',
        },
        {
          type: 'editdisplay',
          in: '\\[DIALOGUE\\|([^\\]|]+)\\|([^\\]]+)\\]',
          out: '<div class="dialogue-card"><div class="dialogue-avatar">$1</div><div class="dialogue-bubble"><p><span class="say">“$2”</span></p></div></div>',
          flag: 'g',
        },
        {
          type: 'editdisplay',
          in: '<hidden>([\\s\\S]*?)</hidden>',
          out: '<div class="hidden-meta">$1</div>',
          flag: 'g',
        },
        {
          type: 'editdisplay',
          in: '^[\\s\\S]+$',
          out: '<div class="novel-paper">$&</div>',
          flag: 'g',
        },
      ],
    },
  };
  const { chat, source } = await seed(request, {
    botInput,
    title: 'DOM Anchor HTML',
    key: 'dom-anchor',
    scene: '화려한 HTML 변환이 들어간 장면을 보여줘.',
  });

  const storyBlock = `<story-ui>\n<Card>현재 위치: 푸른 부두</Card>\n</story-ui>`;

  const text = [
    '<hidden>내부 숨김 상태 메타데이터</hidden>',
    '{{char}}는 비가 개인 뒤의 푸른 항구 난간에 기대어 바다를 바라보았다.',
    '먼 수평선 위로 저녁노을이 번지며 잔잔한 물결이 금빛으로 반짝였다.',
    '[DIALOGUE|미라|유나야, 저기 등대 불빛이 막 켜졌어. 잠깐만 이쪽으로 와 봐.]',
    '두 사람은 젖은 돌계단 위에서 손을 맞잡고 "정말 아름답다"고 속삭였다.',
    storyBlock,
  ].join('\n\n');

  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: { text, expectedRevision: 0 },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await mockReaderImage(
    page,
    '<svg width="800" height="450" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#2c4966"/><stop offset="1" stop-color="#d9b99b"/></linearGradient></defs><rect width="800" height="450" fill="url(#g)"/><circle cx="620" cy="110" r="46" fill="#fbe9c8"/><text x="32" y="410" font-family="sans-serif" font-size="22" fill="white">DOM ANCHOR FIXTURE</text></svg>'
  );

  await planIllustrations(request, chat.id, source.id, 4);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(4);

  // Desktop light verification
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  await expect(scene).toBeVisible();
  await expect(scene.getByText('현재 위치: 푸른 부두')).toBeVisible();

  await expect(scene.locator('[data-placement="hero"]')).toHaveCount(1);
  await expect(scene.locator('[data-placement="inline"]')).toHaveCount(3);
  await expect(scene.getByTestId('illustration-supplement')).toHaveCount(0);

  const dialoguePlacement = await scene.evaluate((root) => {
    const surface = root.querySelector('.risu-message-surface');
    const shadow = surface?.shadowRoot;
    if (!shadow) return null;
    const slots = [...shadow.querySelectorAll('slot[data-uimori-illustration-slot]')];
    return slots.map((slot) => ({
      parentClass: slot.parentElement?.className ?? '',
      prevClass: slot.previousElementSibling?.className ?? '',
      prevTag: slot.previousElementSibling?.tagName ?? '',
      width: slot.getBoundingClientRect().width,
      paperWidth: shadow.querySelector('.novel-paper')?.getBoundingClientRect().width ?? 0,
    }));
  });
  expect(dialoguePlacement).not.toBeNull();
  expect(dialoguePlacement).toHaveLength(3);
  // None of the slots should sit directly inside the flex-row .dialogue-card
  for (const slot of dialoguePlacement!) {
    expect(slot.parentClass).not.toContain('dialogue-card');
    expect(slot.parentClass).not.toContain('dialogue-bubble');
  }
  const afterDialogue = dialoguePlacement!.find((slot) => slot.prevClass.includes('dialogue-card'));
  expect(afterDialogue).toBeDefined();
  expect(afterDialogue!.width).toBeGreaterThan(afterDialogue!.paperWidth * 0.7);

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('dom-anchor-desktop-light.png') });
  }

  // Mobile dark verification
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(scene).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('dom-anchor-mobile-dark.png') });
  }
});

test('SUBBLOCK-AND-PIN places multiple cuts inside blank-line-free HTML blocks and persists manual pin-to-paragraph', async ({
  page,
  request,
}, info) => {
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 4,
    maxAutoRetries: 0,
  });
  const botInput = fixtureBotInput(`서브블록 핀 봇 ${Date.now()}`);
  botInput.package.nativeRisu!.card.name = '미라';
  botInput.package.nativeRisu!.card.extensions = {
    risuai: {
      backgroundHTML: `<style>
        .dense-scene { padding: 14px 16px; border: 1px solid rgba(128,128,128,.25); border-radius: 10px; }
        .dense-scene p { margin: 0 0 12px; }
      </style>`,
      customScripts: [
        {
          type: 'editdisplay',
          in: '^[\\s\\S]+$',
          out: '<div class="dense-scene">$&</div>',
          flag: 'g',
        },
      ],
    },
  };
  const { chat, source } = await seed(request, {
    botInput,
    title: 'Subblock Pin',
    key: 'subblock-pin',
    scene: '빈 줄 없는 HTML 장면으로 보여줘.',
  });

  // Single splitSource block with no blank lines, separated only by <p>...</p> tags
  const denseHtml = [
    '<p>첫 번째 문단에서 미라는 서재의 높은 창문을 열어 젖혔다.</p>',
    '<p>두 번째 문단에서 푸른 유리 등불이 바람에 흔들리며 반짝였다.</p>',
    '<p>세 번째 문단에서 유나가 책상 위에 오래된 지도를 펼쳐 보였다.</p>',
  ].join('\n');
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: { text: denseHtml, expectedRevision: 0 },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await mockReaderImage(
    page,
    '<svg width="800" height="450" xmlns="http://www.w3.org/2000/svg"><rect width="800" height="450" fill="#364f6b"/><circle cx="240" cy="140" r="56" fill="#fc5185"/><text x="32" y="410" font-family="sans-serif" font-size="22" fill="white">SUBBLOCK PIN FIXTURE</text></svg>'
  );

  await planIllustrations(request, chat.id, source.id, 3);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(3);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  await expect(scene).toBeVisible();

  // Even though splitSource has only 1 block, sub-block endExcerpt places 1 hero + 2 inline cuts after distinct <p> tags!
  await expect(scene.locator('[data-placement="hero"]')).toHaveCount(1);
  await expect(scene.locator('[data-placement="inline"]')).toHaveCount(2);
  await expect(scene.getByTestId('illustration-supplement')).toHaveCount(0);

  const initialPositions = await inlinePositions(scene);
  expect(initialPositions).toHaveLength(2);
  expect(initialPositions[0]).toContain('첫 번째 문단');
  expect(initialPositions[1]).toContain('세 번째 문단');

  // Open menu on the second inline cut (currently after 3rd paragraph) and move it manually after the 2nd paragraph
  const secondInline = scene.locator('[data-placement="inline"]').nth(1);
  await secondInline.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  await secondInline.getByRole('button', { name: '문단 위치 옮기기', exact: true }).click();
  await expect(scene.getByTestId('illustration-pin-banner')).toBeVisible();

  if (visualReview) {
    await page.screenshot({ path: info.outputPath('subblock-pin-picker-desktop-light.png') });
  }

  // Click the pin target after the 2nd paragraph inside Shadow DOM
  const pinCount = await scene.evaluate((root) => {
    const shadow = root.querySelector('.risu-message-surface')?.shadowRoot;
    const buttons = [
      ...(shadow?.querySelectorAll<HTMLButtonElement>('button[data-uimori-pin-picker]') ?? []),
    ];
    const target = buttons.find((btn) =>
      (btn.getAttribute('aria-label') ?? '').includes('두 번째 문단')
    );
    target?.click();
    return buttons.length;
  });
  expect(pinCount).toBe(3);
  await expect(scene.getByTestId('illustration-pin-banner')).toHaveCount(0);

  // Verify the cut moved after the 2nd paragraph and survives reload
  await expect
    .poll(() => inlinePositions(scene))
    .toEqual([
      '첫 번째 문단에서 미라는 서재의 높은 창문을 열어 젖혔다.',
      '두 번째 문단에서 푸른 유리 등불이 바람에 흔들리며 반짝였다.',
    ]);

  await page.reload();
  const reloadedScene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  await expect(reloadedScene.locator('[data-placement="inline"]')).toHaveCount(2);
  await expect
    .poll(() => inlinePositions(reloadedScene))
    .toEqual([
      '첫 번째 문단에서 미라는 서재의 높은 창문을 열어 젖혔다.',
      '두 번째 문단에서 푸른 유리 등불이 바람에 흔들리며 반짝였다.',
    ]);

  // Mobile dark check with pin mode open
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const movedCut = reloadedScene.locator('[data-placement="inline"]').nth(1);
  await movedCut.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  await expect(
    movedCut.getByRole('button', { name: '자동 위치로 되돌리기', exact: true })
  ).toBeVisible();
  await movedCut.getByRole('button', { name: '문단 위치 옮기기', exact: true }).click();
  await expect(reloadedScene.getByTestId('illustration-pin-banner')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('subblock-pin-picker-mobile-dark.png') });
  }
  await page.keyboard.press('Escape');
  await expect(reloadedScene.getByTestId('illustration-pin-banner')).toHaveCount(0);

  // Restore automatic placement
  await movedCut.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  await movedCut.getByRole('button', { name: '자동 위치로 되돌리기', exact: true }).click();
  await expect
    .poll(() => inlinePositions(reloadedScene))
    .toEqual([
      '첫 번째 문단에서 미라는 서재의 높은 창문을 열어 젖혔다.',
      '세 번째 문단에서 유나가 책상 위에 오래된 지도를 펼쳐 보였다.',
    ]);
});

test('Illustration Gallery displays generated artwork across chats and opens the scene in the preferred view', async ({
  page,
  request,
}, info) => {
  await settings(request, { generator: 'fixture', maxPerSource: 4 });
  const seeded = await seed(request);

  const translated = await request.put(`/api/sources/${seeded.source.id}/translation`, {
    data: {
      expectedRevision: 0,
      expectedSourceHash: seeded.source.hash,
      text: '등불이 고요한 강을 비췄다.',
    },
  });
  expect(translated.ok(), await translated.text()).toBeTruthy();

  const req1 = await request.post(`/api/sources/${seeded.source.id}/illustrations`, {
    data: {
      expectedSourceHash: seeded.source.hash,
      maxTargets: 2,
      idempotencyKey: `gallery-ill-${seeded.chat.id}`,
    },
  });
  expect(req1.ok(), await req1.text()).toBeTruthy();

  await expect.poll(() => completedRenders(request, seeded.chat.id)).toBeGreaterThanOrEqual(1);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${seeded.chat.id}`);
  await page.getByTestId('sidebar-illustration-gallery').click();

  const gallery = page.getByTestId('illustration-gallery');
  await expect(gallery).toBeVisible();
  await expect(page.getByTestId('gallery-plate').first()).toBeVisible();

  if (visualReview) await captureThemes(page, info, 'illustration-gallery-desktop', 'light');

  // Open lightbox and inspect desktop light/dark
  await page.getByTestId('gallery-plate').first().click();
  const lightbox = page.getByTestId('gallery-lightbox');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByTestId('gallery-open-scene')).toBeInViewport();
  await expect(lightbox.getByText('해상도', { exact: true })).toBeHidden();
  await lightbox.getByText('생성 정보와 재사용', { exact: true }).click();
  await expect(lightbox.getByText('해상도', { exact: true })).toBeVisible();

  if (visualReview)
    await captureThemes(page, info, 'illustration-gallery-lightbox-desktop', 'light');

  // Mobile visual check of gallery grid
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(page.getByTestId('gallery-plate').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  if (visualReview) await captureThemes(page, info, 'illustration-gallery-mobile', 'light');

  // Jump back to the translated scene from the lightbox.
  await gallery.getByRole('searchbox', { name: '삽화 검색' }).fill(seeded.chat.title);
  await page.waitForResponse(
    (res) => new URL(res.url()).searchParams.get('q') === seeded.chat.title
  );
  await page.getByTestId('gallery-plate').first().click();
  await expect(page.getByTestId('gallery-open-scene')).toBeInViewport();
  await page.getByTestId('gallery-open-scene').click();
  const scene = page.locator(`[data-testid="source"][data-source-id="${seeded.source.id}"]`);
  await expect(scene).toBeVisible();
  await expect(scene).toHaveAttribute('data-representation', 'translation');
  expect(new URL(page.url()).searchParams.has('mode')).toBe(false);
  expect(
    await page.evaluate((id) => sessionStorage.getItem('reader-mode:' + id), seeded.source.id)
  ).toBeNull();
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.getByTestId('sidebar-illustration-gallery').click();
  await expect(gallery.getByRole('searchbox', { name: '삽화 검색' })).toHaveValue(
    seeded.chat.title
  );
});

test('Illustration Gallery keeps long captions in the body and advances across album pages', async ({
  page,
  request,
}) => {
  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 4 });
  const { chat, source } = await seed(request, { ...defaultScene(), title: '작품별 보기' });
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: {
      text: ['방파제 끝으로 노란 우산이 사라졌다. ', '날이 밝아 올 때까지 등대는 깜박였다. ']
        .map((text) => text.repeat(7))
        .join('\n\n'),
      expectedRevision: 0,
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);
  await planIllustrations(request, chat.id, source.id, 2);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(2);
  await page.route('**/api/illustrations/gallery?*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('view') === 'scenes') url.searchParams.set('limit', '1');
    await route.continue({ url: url.toString() });
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await page.getByTestId('sidebar-illustration-gallery').click();
  const gallery = page.getByTestId('illustration-gallery');
  await gallery.getByRole('radio', { name: '작품별' }).click();
  const filtered = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/illustrations/gallery' && url.searchParams.get('q') === chat.title
    );
  });
  await gallery.getByRole('searchbox', { name: '삽화 검색' }).fill(chat.title);
  await filtered;
  await expect(gallery.getByText('총 1작품')).toBeVisible();
  const plates = gallery.getByTestId('gallery-plate');
  await expect(plates).toHaveCount(1);
  await expect(plates).toContainText('2점');
  await page.setViewportSize({ width: 360, height: 740 });
  await plates.click();
  await expect(gallery.getByRole('radio', { name: '장면순' })).toBeChecked();
  await expect(gallery.getByRole('button', { name: '삽화 더 보기' })).toBeVisible();
  await expect(plates.locator('img').first()).toHaveJSProperty('complete', true);
  expect(
    await plates
      .locator('img')
      .first()
      .evaluate((image: HTMLImageElement) => image.naturalWidth)
  ).toBeGreaterThan(0);
  await plates.click();
  const dialog = page.getByRole('dialog', { name: '삽화 상세', exact: true });
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText('삽화 상세');
  await expect(dialog.getByText(/모의 삽화: (방파제|날이)/)).toBeVisible();
  await expect(dialog.getByText('1 / 2')).toBeVisible();
  const image = dialog.getByRole('img');
  const before = await image.getAttribute('src');
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByText('2 / 2')).toBeVisible();
  await expect(image).not.toHaveAttribute('src', before!);
  await expect(dialog.getByRole('button', { name: '다음 삽화' })).toBeDisabled();
  await dialog.getByRole('button', { name: '이전 삽화' }).click();
  await expect(image).toHaveAttribute('src', before!);
  await page.keyboard.press('Escape');
  await gallery.getByRole('button', { name: '작품 목록으로' }).click();
  await expect(plates).toHaveCount(1);
  await expect(plates).toContainText(chat.title);
});

test('Manual illustration dialog aligns max cut options with maxPerSource and remaining scene slots', async ({
  page,
  request,
}, info) => {
  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 12 });
  const { chat, source } = await seed(request);
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: {
      text: Array.from(
        { length: 12 },
        (_, index) => `${index + 1}번째 문단. 비가 갠 창가에서 미라가 등불을 들어 올렸다.`
      ).join('\n\n'),
      expectedRevision: 0,
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  await expect(scene).toBeVisible();

  const openDialog = async () => {
    await openSourceActions(scene);
    await page.getByTestId('illustrate').click();
    return page.getByRole('dialog', { name: '삽화 생성', exact: true });
  };

  let dialog = await openDialog();
  const countSelect = dialog.getByLabel('최대 컷 수');
  await expect(countSelect.locator('option')).toHaveCount(12);
  await countSelect.selectOption('10');
  await expect(countSelect).toHaveValue('10');
  await page.keyboard.press('Escape');

  await planIllustrations(request, chat.id, source.id, 2);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(2);
  await page.reload();
  await expect(scene.getByTestId('illustration')).toHaveCount(2);

  dialog = await openDialog();
  await expect(dialog.getByLabel('최대 컷 수').locator('option')).toHaveCount(10);
  await expect(dialog.getByText('12컷 중 2컷 사용, 10컷 남음')).toBeVisible();
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('manual-illustration-remaining-slots.png') });
  }
  await page.keyboard.press('Escape');

  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 2 });
  await page.reload();
  dialog = await openDialog();
  await expect(dialog.getByText('장면당 2컷을 모두 썼어요.')).toBeVisible();
  await expect(dialog.getByLabel('최대 컷 수')).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '삽화 만들기', exact: true })).toBeDisabled();
});

test('Mobile collapsed illustration bar keeps expand toggle inside viewport with long summary and supports full-bar tap', async ({
  page,
  request,
}, info) => {
  await settings(request, { generator: 'fixture', automatic: false, maxPerSource: 4 });
  const { chat, source } = await seed(request);
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: {
      text: [
        '하루미도리를 건너는 바람에는 이미 밤 냄새가 섞여 있었다.',
        '긴자에서 쓰키지로 이어지는 하늘은 깊은 군청빛으로 가라앉아 있었고 가로수 일루미네이션이 차례로 켜졌다.',
        '두 사람은 유자와 호박이 담긴 종이봉투를 들고 잠시 걸음을 멈추었다.',
      ].join('\n\n'),
      expectedRevision: 0,
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await planIllustrations(request, chat.id, source.id, 2);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(2);

  const longFocus =
    '冬至の夕暮れ、銀座の通りでかぼちゃと柚子の袋を覗き込んで頬を膨らませるソアと、それを穏やかに見守る歌乃';
  await page.route('**/api/chats/*/reader?*', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    for (const item of body.illustrations ?? []) {
      if (item.target) item.target.focus = longFocus;
      for (const image of item.images ?? []) {
        image.caption = longFocus;
      }
    }
    await route.fulfill({ response, json: body });
  });

  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.goto(`/?chat=${chat.id}`);
  const scene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  const hero = scene.locator('[data-placement="hero"] [data-testid="illustration"]');
  await expect(hero).toBeVisible();

  await hero.getByRole('button', { name: '접기', exact: true }).click();
  await expect(hero).toHaveClass(/is-collapsed/u);
  const expandButton = hero.getByRole('button', { name: /펼치기$/u });
  await expect(expandButton).toBeVisible();
  await expect(expandButton).toHaveAttribute('aria-expanded', 'false');
  await expect(expandButton).toBeFocused();
  await expect(
    hero.locator('.illustration-actions').getByRole('button', { name: '프롬프트', exact: true })
  ).toHaveCount(0);

  const geometry = await hero.evaluate((card) => {
    const head = card.querySelector<HTMLElement>('.illustration-head')!;
    const toggle = card.querySelector<HTMLElement>('.illustration-expand-toggle')!;
    const label = card.querySelector<HTMLElement>('.illustration-expand-label')!;
    const summary = card.querySelector<HTMLElement>('.illustration-summary')!;
    const menu = card.querySelector<HTMLElement>('.action-menu > summary')!;
    return {
      innerWidth: window.innerWidth,
      headRight: head.getBoundingClientRect().right,
      headOverflow: head.scrollWidth > head.clientWidth + 1,
      toggleWidth: toggle.getBoundingClientRect().width,
      toggleHeight: toggle.getBoundingClientRect().height,
      toggleRight: toggle.getBoundingClientRect().right,
      labelRight: label.getBoundingClientRect().right,
      summaryWidth: summary.getBoundingClientRect().width,
      menuRight: menu.getBoundingClientRect().right,
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });

  expect(geometry.headOverflow).toBe(false);
  expect(geometry.docOverflow).toBe(false);
  expect(geometry.headRight).toBeLessThanOrEqual(geometry.innerWidth);
  expect(geometry.toggleRight).toBeLessThanOrEqual(geometry.innerWidth);
  expect(geometry.labelRight).toBeLessThanOrEqual(geometry.innerWidth);
  expect(geometry.menuRight).toBeLessThanOrEqual(geometry.innerWidth);
  expect(geometry.toggleHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.summaryWidth).toBeGreaterThanOrEqual(120);

  if (visualReview) {
    await page.screenshot({ path: info.outputPath('mobile-collapsed-illustration.png') });
  }

  // Collapsed prompt stays accessible inside the action menu.
  await hero.getByLabel('삽화 작업 메뉴', { exact: true }).click();
  const menuPrompt = hero
    .locator('.action-menu-body')
    .getByRole('button', { name: '프롬프트', exact: true });
  await expect(menuPrompt).toBeVisible();
  await menuPrompt.click();
  const detailDialog = page.getByRole('dialog', { name: '삽화 생성 상세', exact: true });
  await expect(detailDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(detailDialog).toBeHidden();

  // Tapping the summary side of the collapsed bar expands the illustration again.
  await hero.locator('.illustration-summary').click();
  await expect(hero).not.toHaveClass(/is-collapsed/u);
  const collapseButton = hero.getByRole('button', { name: '접기', exact: true });
  await expect(collapseButton).toBeVisible();
  await expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
  await expect(
    hero.locator('.illustration-actions').getByRole('button', { name: '프롬프트', exact: true })
  ).toBeVisible();
  await expect(hero.locator('.illustration-preview-trigger img')).toBeVisible();

  if (visualReview) {
    await page.screenshot({ path: info.outputPath('mobile-expanded-illustration.png') });
  }

  // Keyboard toggle preserves focus across collapsed/expanded transitions.
  await collapseButton.focus();
  await page.keyboard.press('Enter');
  await expect(expandButton).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(collapseButton).toBeFocused();
});

test('Illustration supplement auto-expands for active, failed, cancelled, and unmapped fallback cuts, stays closed when settled, and opens on expand-all', async ({
  page,
  request,
}) => {
  await settings(request, {
    generator: 'fixture',
    automatic: false,
    maxPerSource: 4,
    maxAutoRetries: 0,
  });
  const { chat, source } = await seed(request);
  const edited = await request.put(`/api/sources/${source.id}/text`, {
    data: {
      text: [
        '첫 번째 문단에서 등불이 강물 위에 비쳤다.',
        '두 번째 문단에서 작은 배가 안개를 가르고 다가왔다.',
        '세 번째 문단에서 두 사람은 나루터에 발을 디뎠다.',
      ].join('\n\n'),
      expectedRevision: 0,
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await planIllustrations(request, chat.id, source.id, 2);
  await expect.poll(() => completedRenders(request, chat.id)).toBe(2);

  type SupplementScenario =
    | 'settled'
    | 'queued'
    | 'running'
    | 'failed'
    | 'cancelled'
    | 'needsMapping'
    | 'mappingActive';
  let scenario: SupplementScenario = 'settled';

  await page.route('**/api/chats/*/reader?*', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = (await response.json()) as {
      illustrations?: Illustration[];
      sources?: Array<{ id: string; hash: string }>;
    };
    const items = body.illustrations ?? [];
    const fallbackItem = items.find((item) => item.task === 'render' && !item.display?.hero);
    if (fallbackItem) {
      if (fallbackItem.target) {
        fallbackItem.target = {
          ...fallbackItem.target,
          endAnchor: 'unmatched-anchor',
          endExcerpt: undefined,
        };
      }
      if (fallbackItem.display) {
        fallbackItem.display = {
          ...fallbackItem.display,
          translation: undefined,
          pinned: undefined,
        };
      }
      if (scenario === 'queued') {
        fallbackItem.status = 'queued';
        fallbackItem.images = [];
      } else if (scenario === 'running') {
        fallbackItem.status = 'running';
        fallbackItem.diagnostic = undefined;
        fallbackItem.images = [];
      } else if (scenario === 'failed') {
        fallbackItem.status = 'failed';
        fallbackItem.error = 'FIXTURE_FAILURE';
        fallbackItem.images = [];
      } else if (scenario === 'cancelled') {
        fallbackItem.status = 'cancelled';
        fallbackItem.error = 'ILLUSTRATION_CANCELLED';
        fallbackItem.images = [];
      } else if (scenario === 'mappingActive') {
        items.push({
          ...fallbackItem,
          id: 'placement-active-job',
          task: 'placement',
          status: 'running',
          images: [],
          target: undefined,
          display: undefined,
        });
      }
    }
    await route.fulfill({ response, json: body });
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const scene = page.locator(`[data-testid="source"][data-source-id="${source.id}"]`);
  const supplement = scene.getByTestId('illustration-supplement');
  const summary = supplement.locator('> summary');
  const supplementCard = supplement.getByTestId('illustration').first();

  // 1. Settled completed fallback cut stays closed by default with plain summary.
  scenario = 'settled';
  await page.goto(`/?chat=${chat.id}`);
  await expect(supplement).toBeVisible();
  await expect(supplement).not.toHaveAttribute('open', '');
  await expect(summary).toHaveText('본문 밖 삽화 1컷');
  await expect(supplementCard).toBeHidden();

  // 2. Clicking '모두 펼치기' opens a closed supplement disclosure and shows fallback cards.
  await scene.getByRole('button', { name: '모두 접기', exact: true }).click();
  await expect(scene.getByRole('button', { name: '모두 펼치기', exact: true })).toBeVisible();
  await expect(supplement).not.toHaveAttribute('open', '');
  await scene.getByRole('button', { name: '모두 펼치기', exact: true }).click();
  await expect(supplement).toHaveAttribute('open', '');
  await expect(supplementCard).toBeVisible();

  // 3. Queued, running, failed, and cancelled fallback cuts auto-expand and keep summary cues when manually collapsed.
  const statusCases: Array<{
    mode: SupplementScenario;
    summaryText: string;
    role: 'status' | 'alert';
    cardText: string;
  }> = [
    {
      mode: 'queued',
      summaryText: '본문 밖 삽화 1컷, 생성 중',
      role: 'status',
      cardText: '그릴 차례를 기다리고 있어요.',
    },
    {
      mode: 'running',
      summaryText: '본문 밖 삽화 1컷, 생성 중',
      role: 'status',
      cardText: '이 순간을 그리고 있어요.',
    },
    {
      mode: 'failed',
      summaryText: '본문 밖 삽화 1컷, 확인할 작업 있음',
      role: 'alert',
      cardText: '모의 실패예요.',
    },
    {
      mode: 'cancelled',
      summaryText: '본문 밖 삽화 1컷, 확인할 작업 있음',
      role: 'alert',
      cardText: '삽화 생성을 취소했어요.',
    },
  ];

  for (const item of statusCases) {
    scenario = item.mode;
    await page.reload();
    await expect(supplement).toHaveAttribute('open', '');
    await expect(summary).toHaveText(item.summaryText);
    await expect(supplementCard.getByRole(item.role)).toHaveText(item.cardText);

    // Manually collapsing an auto-expanded supplement keeps it closed with the cue visible.
    await summary.click();
    await expect(supplement).not.toHaveAttribute('open', '');
    await expect(summary).toHaveText(item.summaryText);
    await expect(supplementCard).toBeHidden();
  }

  // 4. Manually closing while settled, then receiving a new failed fallback cut via live refresh re-opens it.
  scenario = 'settled';
  await page.reload();
  await expect(supplement).not.toHaveAttribute('open', '');
  await summary.click();
  await expect(supplement).toHaveAttribute('open', '');
  await summary.click();
  await expect(supplement).not.toHaveAttribute('open', '');

  scenario = 'failed';
  const liveFailed = await request.post(`/api/sources/${source.id}/illustrations`, {
    data: { fixture: { failures: 1 } },
  });
  expect(liveFailed.ok(), await liveFailed.text()).toBe(true);
  await expect(supplement).toHaveAttribute('open', '');
  await expect(summary).toHaveText(/확인할 작업 있음/u);
  await expect(supplement.getByRole('alert').first()).toHaveText('모의 실패예요.');
  await expect(supplement.getByRole('button', { name: /다시 요청/u }).first()).toBeVisible();

  // 5. Translation mode unmapped fallback cuts auto-expand and expose IllustrationPlacementButton.
  const latestSource = (await detail(request, chat.id)).sources.find(
    (item) => item.id === source.id
  )!;
  const translated = await request.put(`/api/sources/${source.id}/translation`, {
    data: {
      text: [
        '첫 번째 번역 문단에서 등불이 강물 위에 비쳤다.',
        '두 번째 번역 문단에서 작은 배가 안개를 가르고 다가왔다.',
        '세 번째 번역 문단에서 두 사람은 나루터에 발을 디뎠다.',
      ].join('\n\n'),
      expectedRevision: 0,
      expectedSourceHash: latestSource.hash,
    },
  });
  expect(translated.ok(), await translated.text()).toBe(true);

  scenario = 'needsMapping';
  await page.reload();
  await expect(supplement).toHaveAttribute('open', '');
  await expect(summary).toHaveText(/번역 위치 연결 필요/u);
  await expect(
    supplement.getByRole('button', { name: '번역 위치 다시 연결', exact: true })
  ).toBeVisible();
  await expect(supplementCard).toBeVisible();
  await summary.click();
  await expect(supplement).not.toHaveAttribute('open', '');
  await expect(summary).toHaveText(/번역 위치 연결 필요/u);

  scenario = 'mappingActive';
  await page.reload();
  await expect(supplement).toHaveAttribute('open', '');
  await expect(summary).toHaveText(/번역 위치 연결 중/u);
  await expect(
    supplement.getByRole('button', { name: '번역 위치 연결 중…', exact: true })
  ).toBeVisible();
});

test('illustration settings warn on same-model fallback selection and persist refusalFallbackModel', async ({
  page,
  request,
}) => {
  const originalSettingsRes = await request.get('/api/illustration-settings');
  expect(originalSettingsRes.ok()).toBe(true);
  const originalSettings = (await originalSettingsRes.json()) as IllustrationSettings;
  const originalWorkspaceRes = await request.get('/api/model-workspace');
  expect(originalWorkspaceRes.ok()).toBe(true);
  const originalWorkspace = (await originalWorkspaceRes.json()) as {
    revision: number;
    illustrationPromptModel?: { id: string } | null;
  };

  const connRes = await request.post('/api/connections', {
    data: {
      title: `IllusFallback Conn ${Date.now()}`,
      protocol: 'openai-responses-v1',
      endpoint: 'http://127.0.0.1:9/v1',
      apiKey: 'SYNTHETIC_KEY',
      enabled: true,
    },
  });
  expect(connRes.ok(), await connRes.text()).toBe(true);
  const conn = (await connRes.json()) as { id: string; revision: number };

  const createModel = async (title: string) => {
    const res = await request.post('/api/model-presets', {
      data: {
        title,
        connectionId: conn.id,
        modelId: 'synthetic-model',
        maxOutputTokens: 8192,
        temperature: null,
        enabled: true,
      },
    });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json()) as { id: string; revision: number };
  };
  const primaryModel = await createModel('Illus Primary Prompt');
  const fallbackModel = await createModel('Illus Refusal Fallback');

  try {
    const setPrompt = await request.put('/api/model-workspace', {
      data: {
        expectedRevision: originalWorkspace.revision,
        illustrationPromptModel: { id: primaryModel.id },
      },
    });
    expect(setPrompt.ok(), await setPrompt.text()).toBe(true);

    await page.goto('/');
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
    const section = page.getByRole('region', { name: '삽화 설정', exact: true });
    await expect(section).toBeVisible();

    const refusalSelect = section.getByLabel('거절 시 대체 모델 (선택)', { exact: true });
    const splitSelect = section.getByLabel('장면 분할 보조 모델 (선택)', { exact: true });

    await refusalSelect.selectOption(primaryModel.id);
    await expect(section).toContainText(
      '현재 삽화 프롬프트 모델과 같아요. 거절 시 우회하려면 다른 모델을 선택하세요.'
    );
    await splitSelect.selectOption(primaryModel.id);
    await expect(section).toContainText(
      '현재 삽화 프롬프트 모델과 같아요. 비워둔 상태(자동 경량화)와 동일하게 동작해요.'
    );

    await refusalSelect.selectOption(fallbackModel.id);
    await splitSelect.selectOption('');
    await expect(section).not.toContainText(
      '현재 삽화 프롬프트 모델과 같아요. 거절 시 우회하려면 다른 모델을 선택하세요.'
    );
    await expect(section).not.toContainText(
      '현재 삽화 프롬프트 모델과 같아요. 비워둔 상태(자동 경량화)와 동일하게 동작해요.'
    );

    await section.getByRole('button', { name: '삽화 설정 저장', exact: true }).click();
    await expect
      .poll(async () => {
        const res = await request.get('/api/illustration-settings');
        return ((await res.json()) as IllustrationSettings).refusalFallbackModel?.id ?? null;
      })
      .toBe(fallbackModel.id);

    await page.reload();
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '삽화');
    await expect(
      page
        .getByRole('region', { name: '삽화 설정', exact: true })
        .getByLabel('거절 시 대체 모델 (선택)', { exact: true })
    ).toHaveValue(fallbackModel.id);
  } finally {
    const latestSettingsRes = await request.get('/api/illustration-settings');
    if (latestSettingsRes.ok()) {
      const latestSettings = (await latestSettingsRes.json()) as IllustrationSettings;
      const { revision: _r, ...origBody } = originalSettings;
      await request.put('/api/illustration-settings', {
        data: { expectedRevision: latestSettings.revision, ...origBody },
      });
    }
    const latestWorkspaceRes = await request.get('/api/model-workspace');
    if (latestWorkspaceRes.ok()) {
      const latestWorkspace = (await latestWorkspaceRes.json()) as { revision: number };
      await request.put('/api/model-workspace', {
        data: {
          expectedRevision: latestWorkspace.revision,
          illustrationPromptModel: originalWorkspace.illustrationPromptModel ?? null,
        },
      });
    }
  }
});
