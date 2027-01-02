import { expect, test } from '@playwright/test';
import { buffer } from 'node:stream/consumers';
import { createEmptyNativeCreativeProgram } from '../core/native-creative-program.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT } from '../core/product.js';
import { nativeArchiveStream } from '../server/library/native-transfer-archive-codec.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { fixtureBotInput, postFixtureChat } from './fixtures/chat.js';
import { createReadingChat } from './fixtures/personal-workspace.js';
import {
  navigationAction,
  openChatSettings,
  selectChatSettingsSection,
  selectSettingsSection,
  visibleNavigation,
} from './ui-navigation.js';

test('variable drafts flag concurrent edits and retain the original revision across reloads', async ({
  page,
  request,
}) => {
  const chat = await (await postFixtureChat(request, { data: { title: '변수 동시 편집' } })).json();
  const path = `/api/chats/${chat.id}/variables`;
  const initial = await (await request.put(path, { data: { set: { name: 'Mira' } } })).json();
  await page.goto('/?chat=' + chat.id);
  const open = async () => {
    await openChatSettings(page);
    await selectChatSettingsSection(page, '채팅 변수');
  };
  await open();
  const field = page.getByLabel('name 문자열 값', { exact: true });
  const save = page.getByRole('button', { name: '채팅 변수 저장', exact: true });
  await field.fill('Lina');
  // The other editor saves a different key between the browser read and write.
  await page.route('**' + path, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const other = await request.put(path, { data: { set: { mood: 'happy' } } });
    expect(other.ok()).toBe(true);
    await route.continue();
  });
  const rejected = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === 'PUT'
  );
  await save.click();
  const response = await rejected;
  expect(response.request().postDataJSON()).toMatchObject({
    expectedRevision: initial.revision,
    values: { name: 'Lina' },
  });
  expect(response.status()).toBe(409);
  const conflict = page
    .getByRole('alert')
    .filter({ hasText: '입력하는 동안 채팅 변수가 바뀌었어요.' });
  await expect(conflict).toBeVisible();
  await expect(save).toBeDisabled();
  await page.reload();
  await open();
  await expect(field).toHaveValue('Lina');
  await expect(conflict).toBeVisible();
  await conflict.getByText('현재 서버 값 확인').click();
  await expect(conflict.getByText(/happy/)).toBeVisible();
  await expect(save).toBeDisabled();
  await page.getByRole('button', { name: '서버 값으로 되돌리기' }).click();
  await expect(field).toHaveValue('Mira');
  await expect(page.getByLabel('mood 문자열 값')).toHaveValue('happy');
});

test('an uncertain backup can retry with the same request or immediately pick another file', async ({
  page,
}) => {
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '백업과 복원');
  const uploads: { preparedId: string; digest: string; idempotencyKey: string }[] = [];
  let nextPrepared = 0;
  const titlesByUpload = new Map<string, string>();
  await page.route('**/api/uploads*', async (route) => {
    const id = `${++nextPrepared}`.padStart(32, '0');
    const body = route.request().postDataBuffer()?.toString('utf8') ?? '';
    const titleMatch = /"title":"([^"]+)"/u.exec(body);
    titlesByUpload.set(id, titleMatch?.[1] ?? `Backup ${nextPrepared}`);
    await route.fulfill({ status: 200, json: { uploadId: id } });
  });
  await page.route('**/api/chats/prepare-backup-archive', async (route) => {
    const { uploadId } = route.request().postDataJSON() as { uploadId: string };
    const title = titlesByUpload.get(uploadId) ?? 'Backup';
    await route.fulfill({
      status: 200,
      json: {
        preparedId: uploadId,
        digest: uploadId.repeat(2),
        summary: { contents: 1, prompts: 0, combinations: 0, images: 0, imageBytes: 0 },
        entries: [],
        warnings: [],
        backup: { title, chats: 1, sources: 0 },
      },
    });
  });
  await page.route('**/api/chats/import-backup-archive', async (route) => {
    uploads.push(route.request().postDataJSON());
    await route.abort('failed');
  });
  const input = page.getByLabel('백업 파일 선택', { exact: true });
  const choose = async (title: string) => {
    const archive = await buffer(
      nativeArchiveStream([
        {
          name: 'manifest.json',
          read: () =>
            Buffer.from(
              JSON.stringify({
                format: 'uimori-archive',
                version: 1,
                kind: 'chat',
                backup: { title },
              })
            ),
        },
      ])
    );
    await input.setInputFiles({
      name: title + '.chat.uimori',
      mimeType: 'application/zip',
      buffer: archive,
    });
  };
  const apply = page.getByRole('button', { name: '새 채팅으로 가져오기', exact: true });
  const retry = page.getByRole('button', { name: '같은 요청으로 다시 확인', exact: true });
  await choose('A');
  await apply.click();
  await expect(retry).toBeEnabled();
  await expect(input).toBeEnabled();
  await retry.click();
  await expect(retry).toBeEnabled();
  expect(uploads).toHaveLength(2);
  expect(uploads[1]).toEqual(uploads[0]);
  await choose('B');
  await apply.click();
  await expect(retry).toBeEnabled();
  expect(uploads.map((u) => titlesByUpload.get(u.preparedId))).toEqual(['A', 'A', 'B']);
  expect(uploads[2]!.idempotencyKey).not.toBe(uploads[0]!.idempotencyKey);
});

test('an empty workspace opens provider setup and keeps the new chat through model settings', async ({
  page,
  request,
}) => {
  const botName = '항구의 등대 ' + Date.now();
  await page.route(
    (url) => url.pathname === '/api/library',
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), connections: [], models: [] },
      });
    }
  );
  const bot = await request.post('/api/content', { data: fixtureBotInput(botName) });
  expect(bot.ok()).toBe(true);
  const creates: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/chats')
      creates.push(req.url());
  });
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.goto('/');
  const open = async () => {
    await visibleNavigation(page);
    await page
      .getByRole('dialog', { name: '탐색', exact: true })
      .getByRole('button', { name: '새 채팅', exact: true })
      .click();
  };
  await open();
  const form = page.getByRole('dialog', { name: '새 채팅', exact: true });
  const botPicker = form.getByRole('button', { name: '시작할 봇', exact: true });
  await botPicker.click();
  const picker = page.getByRole('dialog', { name: '시작할 봇', exact: true });
  await picker.getByRole('searchbox').fill(botName);
  await picker.getByRole('button', { name: new RegExp(botName) }).click();
  const more = form.getByText('모듈 또는 채팅 제목', { exact: true });
  await more.click();
  const title = form.getByLabel('새 채팅 제목');
  await title.fill('항구의 마지막 편지');
  await form.getByRole('button', { name: '프로바이더와 모델', exact: true }).click();
  await expect(page.getByRole('button', { name: '프로바이더 추가', exact: true })).toBeVisible();
  await selectSettingsSection(page, '역할별 모델');
  await expect(page.getByRole('region', { name: '역할별 모델 설정', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(title).toBeVisible();
  await expect(title).toHaveValue('항구의 마지막 편지');
  await expect(botPicker).toContainText(botName);
  await form.getByRole('button', { name: '새 채팅 닫기', exact: true }).click();
  await expect(form).toBeHidden();
  await open();
  await more.click();
  await expect(title).toHaveValue('');
  expect(creates).toEqual([]);
});

test('illustration scope follows both picker routes and ordinary settings stay global', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '범위 확인', 1);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/?chat=' + chat.id);
  const chatSettings = page.getByRole('button', { name: '채팅 설정', exact: true });
  await expect(chatSettings).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '명령 팔레트' });
  await palette.getByRole('combobox').fill('삽화 프리셋 선택');
  await palette.getByRole('option', { name: '삽화 프리셋 선택', exact: true }).click();
  const manage = page.getByRole('button', { name: '프리셋 관리와 폴더 편집', exact: true });
  const target = (name: string) =>
    page
      .getByRole('radiogroup', { name: '삽화 프리셋 적용 범위' })
      .getByRole('radio', { name, exact: true });
  const close = page.getByRole('button', { name: '설정 닫기', exact: true });
  await manage.click();
  await expect(target('현재 채팅')).toBeChecked();
  await close.click();
  await chatSettings.click();
  await selectChatSettingsSection(page, '이미지');
  await page.getByRole('button', { name: '프리셋 변경', exact: true }).click();
  await page.getByRole('radio', { name: '이 봇 기본', exact: true }).click();
  await manage.click();
  await expect(target('현재 봇')).toBeChecked();
  await close.click();
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '삽화');
  await expect(target('전체 기본값')).toBeChecked();
});

test('manuscript export downloads Markdown through the unified download endpoint', async ({
  page,
  request,
}) => {
  const { chat } = await createReadingChat(request, '마크다운 다운로드', 1);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/?chat=' + chat.id);
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  await page.route(`**/api/chats/${chat.id}/manuscript-export/download`, async (route) => {
    requests.push({
      url: route.request().url(),
      body: route.request().postDataJSON() as Record<string, unknown>,
    });
    await route.continue();
  });
  await page.getByLabel('채팅 메뉴', { exact: true }).click();
  await page.getByRole('button', { name: '원고 내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '원고 내보내기', exact: true });
  await expect(dialog).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Markdown 다운로드', exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.md$/u);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.body).toMatchObject({ format: 'markdown', mode: 'source' });
  await expect(dialog).toBeHidden();
});

test('pure native chat hides empty chat variables tab and search entry, showing it once variables exist', async ({
  page,
  request,
}) => {
  const workBody = createEmptyNativeWork();
  workBody.premiseMd = '안개 낀 항구.';
  const workRes = await request.post('/api/content', {
    data: {
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: `네이티브 변수 숨김 테스트 ${Date.now()}`,
      description: '순수 네이티브 작품',
      work: workBody,
    },
  });
  expect(workRes.ok(), await workRes.text()).toBe(true);
  const work = (await workRes.json()) as { id: string };
  const chatRes = await request.post('/api/chats', {
    data: { title: '순수 네이티브 채팅', botId: work.id },
  });
  expect(chatRes.ok()).toBe(true);
  const chat = (await chatRes.json()) as { id: string };

  // An inherited Risu preset can declare variables even when the chat has no stored values.
  const preset = await request.post('/api/prompt-presets', {
    data: {
      title: `빈 변수 프리셋 ${chat.id}`,
      role: 'main',
      program: createEmptyNativeCreativeProgram(),
      values: {},
    },
  });
  expect(preset.ok(), await preset.text()).toBe(true);
  const profile = await request.put(`/api/chats/${chat.id}/profile`, {
    data: { pinned: { mainPromptPresetId: (await preset.json()).id } },
  });
  expect(profile.ok(), await profile.text()).toBe(true);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/?chat=' + chat.id);
  await openChatSettings(page);

  const dialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('tab', { name: '사용 자료', exact: true })).toBeVisible();
  await expect(dialog.getByRole('tab', { name: '채팅 변수', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('tab', { name: '로어 컨텍스트', exact: true })).toHaveCount(0);

  const search = dialog.getByRole('combobox', { name: '설정 검색', exact: true });
  await search.fill('채팅 변수');
  await expect(dialog.getByRole('option', { name: /채팅 변수/ })).toHaveCount(0);
  await search.fill('로어 컨텍스트');
  await expect(dialog.getByRole('option', { name: /로어 컨텍스트/ })).toHaveCount(0);
  await search.fill('프롬프트 프리픽스');
  await expect(dialog.getByRole('option', { name: /프롬프트 프리픽스/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: '채팅 설정 닫기', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Once a stored variable exists, the tab and search entry appear.
  const writeVarRes = await request.put(`/api/chats/${chat.id}/variables`, {
    data: {
      expectedSourceHash: null,
      idempotencyKey: `var-${Date.now()}`,
      values: { harbor_flag: 'lit' },
    },
  });
  expect(writeVarRes.ok()).toBe(true);

  await page.reload();
  await openChatSettings(page);
  await expect(dialog.getByRole('tab', { name: '채팅 변수', exact: true })).toBeVisible();
  await search.fill('채팅 변수');
  await expect(dialog.getByRole('option', { name: /채팅 변수/ })).toHaveCount(1);
});
