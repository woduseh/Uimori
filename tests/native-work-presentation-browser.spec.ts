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

test('Native Work presentation: reader colors & Story UI looks in light/dark, Turn-0 starterPins override & Story UI OFF hiding, NewStory hint respecting generationDefaults, zero variable-sync calls, and Studio editor', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `만화경 표현 테스트 ${suffix}`;

  const starterStatusPin = `<a2ui>
$/_uimori/pin = "status"
root = Frame(Column([
  Text("초기 동아리실 현황", variant="title"),
  Stat("원고 마감", "D-7", tone="accent"),
  Button(Text("현황 점검"), action=Event("inspect", {slot: "status"}))
]), "동아리 현황", subtitle="시작 보드", kind="system", look="club")
</a2ui>`;

  const starterGuidePin = `<a2ui>
$/_uimori/pin = "guide"
root = Frame(Column([
  Text("동아리 수첩", variant="title"),
  Text("0턴부터 표시되는 안내 현황판입니다.")
]), "안내 보드", kind="note")
</a2ui>`;

  const openingFormUi = `부실 책상 위에 원고지와 메모장이 놓여 있었다.

<a2ui>
$/note = "첫 메모"
root = Frame(Column([
  Text("동아리 메모장", variant="title"),
  TextField("부원 메모", $/note)
]), "작업실 메모", kind="note", look="club")
</a2ui>`;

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
    storyUi: {
      guideMd: '만화경 동아리에서는 상태판에 status 슬롯과 club look을 사용한다.',
      baseStyle: 'period',
      tokens: {
        light: {
          paper: '#fffaf0',
          surface: '#f4ebda',
          ink: '#241b17',
          border: '#c7b299',
          accent: '#a63a50',
          accentInk: '#fffaf0',
        },
        dark: {
          paper: '#1d1816',
          surface: '#28211e',
          ink: '#f3ebe1',
          border: '#5e4c41',
          accent: '#f08a5d',
          accentInk: '#1d1816',
        },
        radius: 6,
      },
      looks: {
        club: {
          light: {
            paper: '#eef7f0',
            border: '#6ba37a',
            accent: '#1b7a43',
          },
          dark: {
            paper: '#102418',
            border: '#2e6b46',
            accent: '#5be391',
          },
          radius: 10,
        },
      },
      starterPins: [starterStatusPin, starterGuidePin],
    },
  };

  const createdWork = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: '작품 내장 표현 + 시작 현황판 E2E 테스트',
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

  // 1. Desktop light mode: NewStory shows work Story UI toggle defaulting ON when generationDefaults.revision === 0
  const initialGenDefaults = await apiJson<
    Record<string, unknown> & { revision: number; storyUi: boolean }
  >(request, 'GET', '/api/chat-generation-defaults');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const form = await openWorkNewStory(page, workTitle);
  const storyUiHint = form.getByTestId('new-story-work-story-ui');
  await expect(storyUiHint).toBeVisible();
  const storyUiSwitch = storyUiHint.getByRole('switch', { name: '이야기 UI' });
  if (initialGenDefaults.revision === 0) {
    await expect(storyUiSwitch).toBeChecked();
  } else if (initialGenDefaults.storyUi) {
    await expect(storyUiSwitch).toBeChecked();
  } else {
    await expect(storyUiSwitch).not.toBeChecked();
    await storyUiSwitch.click();
    await expect(storyUiSwitch).toBeChecked();
  }

  // Create Turn-0 chat (defaultOpeningId: null -> no opening scene yet!)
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

  // 3. Open DirectingPanel -> Turn-0 starterPins render in light mode with data-story-ui-work (NOT custom) & .look-club colors
  const directingToggle = page.getByRole('button', { name: '현황판 2' });
  await expect(directingToggle).toBeVisible();
  await directingToggle.click();
  const panel = page.getByTestId('directing-panel');
  await expect(panel).toBeVisible();
  await panel.getByRole('tab', { name: /현황판/ }).click();
  // Select "동아리 현황" slot (since slots are sorted alphabetically: guide, status)
  await panel.getByRole('tab', { name: '동아리 현황' }).click();
  await expect(panel).toContainText('초기 동아리실 현황');

  const uiSection = panel.locator('section.story-ui').first();
  await expect(uiSection).toHaveAttribute('data-story-ui-style', 'period');
  await expect(uiSection).toHaveAttribute('data-story-ui-work', /.+/);
  expect(await uiSection.getAttribute('data-story-ui-custom')).toBeNull();

  const clubFrame = panel.locator('.look-club').first();
  await expect(clubFrame).toBeVisible();
  await expect
    .poll(async () => clubFrame.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(238, 247, 240)'); // #eef7f0 light look-club paper

  // Starter pin button is strictly read-only
  await panel.getByRole('button', { name: '현황 점검' }).click();
  await expect(panel).toContainText('시작 현황판은 읽기 전용이에요.');

  // 4. Switch to Dark Mode -> BOTH reader --bg AND .look-club paper switch cleanly to dark palette!
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect
    .poll(async () =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
      )
    )
    .toBe('#1b1420');
  await expect
    .poll(async () => clubFrame.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(16, 36, 24)'); // #102418 dark look-club paper

  // Switch back to light mode
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');

  // 5. Turn Story UI OFF on Turn-0 chat -> starter pins hide cleanly
  const latestChat = await apiJson<{
    chat: { id: string; settingsRevision: number; settings: Record<string, unknown> };
  }>(request, 'GET', `/api/chats/${chatCreated.id}`);
  await apiJson(request, 'PATCH', `/api/chats/${chatCreated.id}/settings`, {
    ...latestChat.chat.settings,
    expectedSettingsRevision: latestChat.chat.settingsRevision,
    storyUi: false,
  });
  const emptyBoardTab = panel.getByRole('tab', { name: '현황판', exact: true });
  await expect(emptyBoardTab).toBeVisible();
  await emptyBoardTab.click();
  await expect(panel).toContainText('고정된 이야기 UI(<a2ui>) 현황판이 아직 없어요.');

  // Turn Story UI back ON, apply authored opening (zero LLM calls), and edit Scene 1 to emit a real scene pin on slot "status" -> overrides starter pin!
  const reEnabledChat = await apiJson<{
    chat: { id: string; settingsRevision: number; settings: Record<string, unknown> };
  }>(request, 'GET', `/api/chats/${chatCreated.id}`);
  await apiJson(request, 'PATCH', `/api/chats/${chatCreated.id}/settings`, {
    ...reEnabledChat.chat.settings,
    expectedSettingsRevision: reEnabledChat.chat.settingsRevision,
    storyUi: true,
  });
  await expect(panel.getByRole('tab', { name: '동아리 현황' })).toBeVisible();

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
  const detailAfterStart = await apiJson<{
    sources: { id: string; editRevision?: number }[];
  }>(request, 'GET', `/api/chats/${chatCreated.id}/reader`);
  const firstSource = detailAfterStart.sources[0]!;
  // Edit scene to include a real scene pin on "status" + a TextField bound to $/note (verify Trap #5 zero variable-sync!)
  await apiJson(request, 'PUT', `/api/sources/${firstSource.id}/text`, {
    expectedRevision: firstSource.editRevision ?? 0,
    text: `장면이 이어졌다.\n\n<a2ui>\n$/_uimori/pin = "status"\n$/note = "장면 초안"\nroot = Frame(Column([\n  Text("실제 장면에서 갱신된 현황판", variant="title"),\n  TextField("부원 메모", $/note)\n]), "동아리 현황", kind="system", look="club")\n</a2ui>`,
  });
  await panel.getByRole('tab', { name: '동아리 현황' }).click();
  await expect(panel).toContainText('실제 장면에서 갱신된 현황판');
  // Other starter pin ("안내 보드") still coexists
  await expect(panel.getByRole('tab', { name: '안내 보드' })).toBeVisible();

  // Type into the TextField inside the scene's Story UI -> local state updates, ZERO server variable-sync requests!
  const sceneMemoInput = page.getByTestId('source').first().getByLabel('부원 메모');
  await expect(sceneMemoInput).toBeVisible();
  await sceneMemoInput.fill('로컬 입력 테스트');
  await page.waitForTimeout(500);
  expect(variableSyncRequests).toEqual([]);

  // 6. Explicit user generationDefaults (revision > 0, storyUi: false) MUST be respected by NewStory!
  const currentGenDefaults = await apiJson<Record<string, unknown> & { revision: number }>(
    request,
    'GET',
    '/api/chat-generation-defaults'
  );
  const { revision: genDefaultsRev, ...genDefaultsFields } = currentGenDefaults;
  await apiJson(request, 'PUT', '/api/chat-generation-defaults', {
    ...genDefaultsFields,
    expectedRevision: genDefaultsRev,
    storyUi: false,
  });
  try {
    const formAfterExplicitDefaults = await openWorkNewStory(page, workTitle);
    const hintAfterDefaults = formAfterExplicitDefaults.getByTestId('new-story-work-story-ui');
    await expect(hintAfterDefaults).toBeVisible();
    await expect(hintAfterDefaults.getByRole('switch', { name: '이야기 UI' })).not.toBeChecked();
    await page.keyboard.press('Escape');
    await expect(formAfterExplicitDefaults).toBeHidden();
  } finally {
    if (initialGenDefaults.storyUi) {
      const latestGen = await apiJson<Record<string, unknown> & { revision: number }>(
        request,
        'GET',
        '/api/chat-generation-defaults'
      );
      const { revision: restoreRev, ...restoreFields } = latestGen;
      await apiJson(request, 'PUT', '/api/chat-generation-defaults', {
        ...restoreFields,
        expectedRevision: restoreRev,
        storyUi: initialGenDefaults.storyUi,
      });
    }
  }

  // 7. Studio '표현과 UI' section renders cleanly on desktop & mobile without horizontal overflow
  const libraryEditor = await openLibrary(page);
  await libraryEditor.getByLabel('서재 검색', { exact: true }).fill(workTitle);
  await libraryEditor.locator('.library-open-content', { hasText: workTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: '표현과 UI' }).click();
  await expect(studio.getByText('리더 기본 표현')).toBeVisible();
  await expect(studio.getByText('작품 이야기 UI (<a2ui>)')).toBeVisible();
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
      htmlTemplate: `<div class="hud-box">
        <strong class="hud-title">{{title}}</strong>
        <span class="hud-loc">{{location}} / HP {{hp}}</span>
        <span class="hud-tension" data-testid="hud-tension">긴장도: {{state.tension}}</span>
        <p class="hud-slot">{{slot}}</p>
        <button type="button" data-ui-inc-state="tension:1">긴장도 +1</button>
      </div>`,
      css: `.hud-box { padding: 12px 14px; border-radius: 10px; border: 1px solid var(--_cv-border); background: var(--_cv-surface); display: grid; gap: 6px; }`,
      includeInPrompt: true,
    },
  ];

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
  await expect(studio.getByText('실시간 Shadow DOM 및 0토큰 액션 미리보기')).toBeVisible();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(studio.getByText('실시간 Shadow DOM 및 0토큰 액션 미리보기')).toBeVisible();
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
  );
  expect(hasOverflow).toBe(false);
  void createdBot;
});
