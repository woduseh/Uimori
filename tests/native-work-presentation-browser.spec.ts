import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';

async function apiJson<T>(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  data?: unknown
): Promise<T> {
  const res =
    method === 'GET'
      ? await request.get(url)
      : method === 'POST'
        ? await request.post(url, { data })
        : method === 'PATCH'
          ? await request.patch(url, { data })
          : method === 'PUT'
            ? await request.put(url, { data })
            : await request.delete(url);
  expect(res.ok(), `${method} ${url} failed (${res.status()}): ${await res.text()}`).toBe(true);
  return res.json() as Promise<T>;
}

async function openLibrary(page: Page) {
  const library = page.getByTestId('library-panel');
  if (!(await library.isVisible().catch(() => false))) {
    const libraryBtn = page.getByRole('button', { name: '서재', exact: true });
    if (await libraryBtn.isVisible().catch(() => false)) {
      await libraryBtn.click();
    } else {
      await page.goto('/');
    }
  }
  await expect(library).toBeVisible();
  return library;
}

async function openWorkNewStory(page: Page, title: string) {
  const library = await openLibrary(page);
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const card = library.locator('.library-card', { hasText: title }).first();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: /새 채팅/ }).click();
  const form = page.locator('form.new-story');
  await expect(form).toBeVisible();
  return form;
}

test('Native Work presentation: reader colors in light/dark, zero botThemes pollution, zero variable-sync calls, and Studio editor', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `만화경 표현 테스트 ${suffix}`;

  const openingFormUi = `부실 책상 위에 원고지와 메모장이 놓여 있었다.

<story-ui>
  <Frame title="작업실 메모" kind="note">
    <Text variant="title">동아리 메모장</Text>
    <Field name="note" label="부원 메모" value="첫 메모" />
  </Frame>
</story-ui>`;

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '만화경 동아리실의 계절과 마감 이야기.';
  work.worldMd = '학교 뒤편 별관 2층.';
  work.defaultOpeningId = null;
  work.openings = [
    { id: 'ep-blank-alt', title: '동아리실 첫날', textMd: openingFormUi },
    { id: 'ep-second', title: '별관 옥상', textMd: '옥상 난간에 바람이 스쳤다.' },
  ];
  work.presentation = {
    reader: {
      baseThemeId: 'builtin:letter',
      colors: {
        light: { bg: '#fdf4e3', accent: '#b83b5e' },
        dark: { bg: '#1b1420', accent: '#f08a5d' },
      },
    },
  };

  const createdWork = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: '작품 내장 리더 표현 E2E 테스트',
    work,
  });

  // Track variable-sync calls — Native Work chats MUST make zero story-ui/inputs or chat variables calls
  const variableSyncRequests: string[] = [];
  page.on('request', (req) => {
    if (
      /\/api\/chats\/[^/]+\/story-ui\/inputs$/.test(req.url()) ||
      /\/api\/chats\/[^/]+\/variables$/.test(req.url())
    ) {
      variableSyncRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  // 1. Desktop light mode: create Turn-0 chat (defaultOpeningId: null -> no opening scene yet!)
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const form = await openWorkNewStory(page, workTitle);
  const createChatRes = page.waitForResponse(
    (r) => /\/api\/chats$/.test(r.url()) && r.request().method() === 'POST'
  );
  await form.getByRole('button', { name: '채팅 만들기' }).click();
  const chatCreated = (await (await createChatRes).json()) as {
    id: string;
    settingsRevision: number;
  };
  await expect(page.getByLabel('다음 장면 요청')).toBeVisible();

  // 2. Verify reader theme applied from presentation.reader (light mode) with ZERO botThemes/botStoryUiThemes mutation
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:letter');
  await expect
    .poll(async () =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
      )
    )
    .toBe('#fdf4e3');
  const themesCatalog = await apiJson<{
    preferences: { botThemes: Record<string, string>; botStoryUiThemes?: Record<string, string> };
  }>(request, 'GET', '/api/themes');
  expect(themesCatalog.preferences.botThemes[createdWork.id]).toBeUndefined();
  expect(themesCatalog.preferences.botStoryUiThemes?.[createdWork.id]).toBeUndefined();

  // 3. Switch to Dark Mode -> reader --bg switches cleanly to dark palette!
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect
    .poll(async () =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
      )
    )
    .toBe('#1b1420');

  // Switch back to light mode
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');

  // 4. Enable Story UI, apply authored opening containing <a2ui> TextField and verify zero variable-sync calls
  const chatForUi = await apiJson<{
    chat: { id: string; settingsRevision: number; settings: Record<string, unknown> };
  }>(request, 'GET', `/api/chats/${chatCreated.id}`);
  await apiJson(request, 'PATCH', `/api/chats/${chatCreated.id}/settings`, {
    ...chatForUi.chat.settings,
    expectedSettingsRevision: chatForUi.chat.settingsRevision,
    storyUi: true,
  });
  const chatBeforeStart = await apiJson<{ chat: { id: string; settingsRevision: number } }>(
    request,
    'GET',
    `/api/chats/${chatCreated.id}`
  );
  const profileBeforeStart = await apiJson<{ revision: number }>(
    request,
    'GET',
    `/api/chats/${chatCreated.id}/profile`
  );
  await apiJson(request, 'POST', `/api/chats/${chatCreated.id}/package-start`, {
    packageId: createdWork.id,
    packageRevision: createdWork.revision,
    startId: 'ep-blank-alt',
    expectedSettingsRevision: chatBeforeStart.chat.settingsRevision,
    expectedProfileRevision: profileBeforeStart.revision,
    idempotencyKey: `presentation-start-${suffix}`,
  });

  await expect(page.getByTestId('source')).toHaveCount(1);
  const sceneMemoInput = page.getByTestId('source').first().getByLabel('부원 메모');
  await expect(sceneMemoInput).toBeVisible();
  await sceneMemoInput.fill('로컬 입력 테스트');
  await page.waitForTimeout(500);
  expect(variableSyncRequests).toEqual([]);

  // 5. Studio '표현과 UI' section renders cleanly on desktop & mobile without horizontal overflow
  const libraryEditor = await openLibrary(page);
  await libraryEditor.getByLabel('서재 검색', { exact: true }).fill(workTitle);
  await libraryEditor.locator('.library-open-content', { hasText: workTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: '표현과 UI' }).click();
  await expect(studio.getByText('리더 기본 표현')).toBeVisible();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(studio.getByText('리더 기본 표현')).toBeVisible();
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
  );
  expect(hasOverflow).toBe(false);
});

test('Native Work custom views (<ui:tag>), WorkAudioPlayer dock, 0-LLM Shadow DOM actions, and Studio Views & Media panel', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `커스텀 뷰 0토큰 테스트 ${suffix}`;

  const mp3Bytes = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x10moonlight-bgm', 'binary');
  const uploadedAudio = await apiJson<{ hash: string; mime: string }>(
    request,
    'POST',
    '/api/package-media-blobs',
    {
      kind: 'audio',
      mime: 'audio/mpeg',
      base64: mp3Bytes.toString('base64'),
    }
  );

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '만월 저택의 심야 수사록.';
  work.defaultOpeningId = 'op-main';
  work.openings = [
    {
      id: 'op-main',
      title: '심야의 서재',
      textMd:
        '{{bgm::night}}\n\n촛불이 흔들리는 서재에 들어섰다.\n\n<ui:status-card title="수사 현황" location="만월 서재" hp="92">단서를 조사하세요.</ui:status-card>',
    },
  ];
  work.presentation = {
    css: {
      readerCss: '.prose { letter-spacing: -0.005em; }',
      viewCss: ':host { --card-accent: var(--_cv-accent); }',
    },
  };
  work.audio = {
    tracks: [
      {
        id: 'moon-sonata',
        kind: 'bgm',
        title: '달빛 소나타',
        subtitle: '1악장 Adagio',
        blobHash: uploadedAudio.hash,
        mime: 'audio/mpeg',
        loop: true,
      },
    ],
    themes: {
      night: {
        label: '심야 테마',
        trackIds: ['moon-sonata'],
        crossfadeMs: 600,
      },
    },
  };
  work.views = [
    {
      tag: 'status-card',
      title: '수사 상태창',
      placement: 'block',
      props: [
        { name: 'title', type: 'string', default: '현황', translatable: true },
        { name: 'location', type: 'string', default: '저택', translatable: true },
        { name: 'hp', type: 'number', default: '100' },
      ],
      slots: [{ name: 'default', translatable: true }],
      css: `.hud-box { padding: 12px 14px; border-radius: 10px; border: 1px solid var(--_cv-border); background: var(--_cv-surface); display: grid; gap: 6px; }`,
      includeInPrompt: true,
    },
  ];
  work.scripts = {
    entry: 'main.js',
    modules: [
      {
        id: 'main.js',
        language: 'js',
        source: `export function renderView(ctx) {
  if (ctx.tag !== 'status-card') return null;
  const e = ctx.escapeHtml;
  const tension = Number(ctx.state.tension ?? 0);
  return \`<div class="hud-box">
    <strong class="hud-title">\${e(ctx.props.title)}</strong>
    <span class="hud-loc">\${e(ctx.props.location)} / HP \${e(ctx.props.hp)}</span>
    <span class="hud-tension" data-testid="hud-tension">긴장도: \${e(tension)}</span>
    <p class="hud-slot">\${e(ctx.slots.default ?? '')}</p>
    <button type="button" data-ui-script="incTension">긴장도 +1</button>
  </div>\`;
}
export function onAction(ctx) {
  if (ctx.action.name === 'incTension') {
    ctx.incState('tension', 1);
  }
}`,
      },
    ],
  };

  const createdBot = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: 'Shadow DOM 뷰 + BGM + 0토큰 액션 검증',
    work,
  });

  const runRequests: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chats\/[^/]+\/runs$/u.test(req.url())) {
      runRequests.push(req.url());
    }
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 860 });
  await page.goto('/');
  const form = await openWorkNewStory(page, workTitle);
  await form.getByRole('button', { name: '채팅 만들기', exact: true }).click();

  // Audio player dock & Shadow DOM custom view mount cleanly
  const audioDock = page.getByTestId('work-audio-dock');
  await expect(audioDock).toBeVisible();
  await expect(audioDock).toContainText('달빛 소나타');
  await expect(audioDock.getByRole('slider', { name: 'BGM 음량' })).toHaveValue('0.65');

  const viewHost = page.locator('[data-custom-view="status-card"]').first();
  await expect(viewHost).toBeVisible();
  await expect(viewHost).toContainText('수사 현황');
  await expect(viewHost).toContainText('만월 서재 / HP 92');
  await expect(viewHost).toContainText('단서를 조사하세요.');

  // Click 0-LLM state action button inside Shadow DOM twice -> live state updates with ZERO LLM runs!
  const incBtn = viewHost.getByRole('button', { name: '긴장도 +1' });
  await incBtn.click();
  await expect(viewHost).toContainText('긴장도: 1');
  await incBtn.click();
  await expect(viewHost).toContainText('긴장도: 2');
  expect(runRequests).toEqual([]);

  // Studio '커스텀 뷰와 미디어' section renders cleanly on desktop & mobile without overflow
  const libraryEditor = await openLibrary(page);
  await libraryEditor.getByLabel('서재 검색', { exact: true }).fill(workTitle);
  await libraryEditor.locator('.library-open-content', { hasText: workTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: '커스텀 뷰와 미디어' }).click();
  await expect(studio.getByText('실시간 Shadow DOM 미리보기 (renderView 훅 실행)')).toBeVisible();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(studio.getByText('실시간 Shadow DOM 미리보기 (renderView 훅 실행)')).toBeVisible();
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
  );
  expect(hasOverflow).toBe(false);
  await studio
    .getByText(/오디오와 BGM \(/)
    .first()
    .click();
  await studio.getByLabel('오디오 집필 지침').fill('심야 장면에서만 재생');
  const crossfade = studio.getByRole('spinbutton', { name: '크로스페이드 (밀리초)' });
  await expect(crossfade).toHaveValue('600');
  await crossfade.fill('0');
  const saveAudio = async () => {
    const saved = page.waitForResponse('**/api/resources/save');
    await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
    expect((await saved).ok()).toBe(true);
    return apiJson<Content>(request, 'GET', `/api/content/${createdBot.id}`);
  };
  await expect(saveAudio()).resolves.toMatchObject({
    work: { audio: { themes: { night: { crossfadeMs: 0 } } } },
  });
  await studio.getByRole('combobox', { name: '종류', exact: true }).selectOption('sfx');
  await expect(studio.getByRole('button', { name: '테마 추가' })).toBeDisabled();
  await studio.getByRole('button', { name: '삭제', exact: true }).first().click();
  await expect(studio.getByText('내장된 오디오 트랙이 없어요')).toBeVisible();
  await expect(saveAudio()).resolves.toMatchObject({
    work: { audio: { guideMd: '심야 장면에서만 재생' } },
  });
});
