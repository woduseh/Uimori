import { expect, test } from './fixtures/browser-test.js';
import { startFixtureVite, type FixtureVite } from './fixtures/fixture-vite.js';
import { visualReview } from './fixtures/visual-review.js';

test.use({ reducedMotion: 'no-preference' });

let vite: FixtureVite;
let origin: string;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  vite = await startFixtureVite(
    ['react', 'react-dom/client', 'dompurify', 'markdown-it', 'zod'],
    ['/tests/fixtures/story-ui.tsx']
  );
  origin = vite.origin;
});
test.afterAll(async () => {
  await vite?.close();
});
test('renders bound image lists and icons without fetching edited external URLs', async ({
  page,
}, info) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const source = normalizeStoryUiOutput(
    `<a2ui>
$/people = [{name: "미라", portrait: "{{img::미라_미소}}", icon: "person"}, {name: "솔", portrait: "/api/assets/sol", icon: "home"}]
$/portrait = "/api/assets/selected"
item = Row([Image($portrait, description=$name, variant="avatar"), Icon($icon), Text($name)])
root = Column([List(_template($/people, item)), TextField("첫 아이콘", $/people/0/icon), TextField("초상화 경로", $/portrait), Image($/portrait, description="선택한 초상화", fit="scaleDown"), Image("https://outside.invalid/literal.png", description="밖의 그림"), Text("끝")])
</a2ui>`,
    (name) => (name === '미라_미소' ? '/api/package-image-blobs/mira' : undefined)
  );
  const remoteRequests: string[] = [];
  await page.route('**/api/{assets,package-image-blobs}/*', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#507ba8"/></svg>',
    })
  );
  await page.route('https://outside.invalid/**', (route) => {
    remoteRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto(origin);
  await page.evaluate(async (text) => {
    const path = '/tests/fixtures/story-ui-images.tsx';
    (await import(path)).mountImages(document.getElementById('mount'), text);
  }, source);
  await expect(page.getByRole('img', { name: '미라', exact: true })).toHaveAttribute(
    'src',
    '/api/package-image-blobs/mira'
  );
  await expect(page.getByRole('img', { name: '미라', exact: true })).toHaveJSProperty(
    'naturalWidth',
    40
  );
  await expect(page.getByRole('img', { name: '솔', exact: true })).toHaveAttribute(
    'src',
    '/api/assets/sol'
  );
  await expect(page.getByText('끝', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: '밖의 그림' })).toHaveCount(0);
  await expect(page.getByText('밖의 그림')).toHaveCount(0);
  await expect(page.locator('svg.lucide')).toHaveCount(2);
  await expect(page.locator('svg.lucide-user-round')).toBeVisible();
  await expect(page.locator('svg.lucide-house')).toBeVisible();
  await expect(page.getByText('person', { exact: true })).toHaveCount(0);
  await page.getByLabel('첫 아이콘').fill('warning');
  await expect(page.locator('svg.lucide-triangle-alert')).toBeVisible();
  await expect(page.locator('svg.lucide-user-round')).toHaveCount(0);
  const selected = page.getByRole('img', { name: '선택한 초상화', exact: true });
  await expect(selected).toHaveCSS('object-fit', 'scale-down');
  await page.getByLabel('초상화 경로').fill('https://outside.invalid/portrait.png');
  await expect(selected).toHaveCount(0);
  await page.getByLabel('초상화 경로').fill('/api/package-image-blobs/changed');
  await expect(selected).toHaveAttribute('src', '/api/package-image-blobs/changed');
  expect(remoteRequests).toEqual([]);
  if (visualReview) await page.screenshot({ path: info.outputPath('story-ui-bound-images.png') });
});

test('switches original and translated UI when both start at the same offset', async ({ page }) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const { parseStoryUi, encodeStoryUi } = await import('#story-ui');
  const original = normalizeStoryUiOutput(
    '<a2ui>root = Column([Text("Original"), TextField("Draft", $/draft)])</a2ui>'
  );
  const part = parseStoryUi(original).find((item) => item.kind === 'ui');
  if (!part || part.kind !== 'ui') throw new Error('invalid fixture');
  const messages = structuredClone(part.messages);
  const message = messages[0] as any;
  message.createSurface.components.find(
    (component: { component: string }) => component.component === 'Text'
  ).text = '번역 문구';
  const translated = encodeStoryUi(part.expression, messages);
  const source = {
    id: 'translation-source',
    chatId: 'chat',
    parentRevision: null,
    runId: 'run',
    text: original,
    hash: 'hash',
  };
  const jobs = [
    {
      id: 'translation-job',
      chatId: 'chat',
      sourceRevision: source.id,
      sourceHash: source.hash,
      kind: 'translation',
      status: 'completed',
      attempt: 1,
      error: null,
      result: { mock: false, text: translated, sourceRevision: source.id, sourceHash: source.hash },
    },
  ];
  await page.goto(origin);
  await page.evaluate(
    async (values) => {
      localStorage.setItem('uimori:reading-language', 'original');
      const path = '/tests/fixtures/story-ui.tsx';
      await (await import(path)).mountReader(
        document.getElementById('mount'),
        values.source,
        values.jobs
      );
    },
    { source, jobs }
  );
  await expect(page.getByText('Original', { exact: true })).toBeVisible();
  await page.getByLabel('Draft', { exact: true }).fill('아직 보내지 않은 답장');
  await page.getByRole('button', { name: '번역 보기' }).click();
  await expect(page.getByText('번역 문구', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Draft', { exact: true })).toHaveValue('아직 보내지 않은 답장');
  await page.getByRole('button', { name: '원문 보기' }).click();
  await expect(page.getByText('Original', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Draft', { exact: true })).toHaveValue('아직 보내지 않은 답장');
});

test('block CSS written by the model stays inside its block and loads nothing remote', async ({
  page,
}) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const source = normalizeStoryUiOutput(`<a2ui>
$/_uimori/css = r"""
& { --story-ink: #f3e9ff; color-scheme: dark; }
.look-scan { border: 1px solid #3df2ff !important; background-image: url("https://outside.invalid/track.png"); }
.look-escape { position: fixed; inset: -200px; opacity: 0; }
@font-face { font-family: Evil; src: url("https://outside.invalid/font.woff2"); }
@import url("https://outside.invalid/sheet.css");
"""
root = Column([Card(Text("INSERT COIN", variant="label"), look="scan"), Column([], look="escape")])
</a2ui>`);
  const remoteRequests: string[] = [];
  await page.route('https://outside.invalid/**', (route) => {
    remoteRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto(origin);
  await page.evaluate(async (value) => {
    const path = '/tests/fixtures/story-ui.tsx';
    await (await import(path)).mountGallery(document.getElementById('mount'), [value]);
  }, source);
  const authored = page.locator('.story-ui[data-story-ui-authored]');
  await expect(authored).toHaveCSS('color', 'rgb(243, 233, 255)');
  expect(await authored.locator('style').textContent()).not.toMatch(
    /outside\.invalid|important|@font-face|@import/
  );
  await expect(authored.locator('.look-scan')).toHaveCSS('background-image', 'none');
  const escaped = (await authored.locator('.look-escape').boundingBox())!;
  const host = (await page.locator('.story-ui-block[data-authored]').boundingBox())!;
  expect(escaped.x).toBeGreaterThanOrEqual(host.x - 200);
  expect(escaped.width).toBeLessThanOrEqual(host.width + 400);
  expect(remoteRequests).toEqual([]);
});

test('handles interactive form validation, tabs, templates with @index, modal and actions', async ({
  page,
}) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const source = normalizeStoryUiOutput(`<a2ui>
$/code = ""
$/agree = false
$/route = []
$/items = [{name: "검"}, {name: "방패"}]
row = Row([Text(formatString("[\${@index(offset:1)}] \${name}")), Badge($name)])
root = Frame(body, "작전 준비", "출발 전 확인", kind="system", accent="indigo")
body = Column([
  Tabs([
    {title: "장비", child: List(_template($/items, row))},
    {title: "입력", child: form}
  ])
])
form = Column([
  TextField("호출 부호", $/code, "ABC", ?required("필수 입력"), ?regex("^[A-Z]{3}$", "대문자 3글자")),
  CheckBox("출발 동의", $/agree),
  ChoicePicker("경로", "mutuallyExclusive", ["북쪽", "남쪽"], $/route, displayStyle="chips"),
  Details("세부 지침", Text("비상시 무전을 유지하세요.")),
  Modal(Badge("도움말"), Text("호출 부호는 영문 대문자 3글자입니다.")),
  Button(Text("출발"), action=Event("depart", {code: $/code, agree: $/agree, route: $/route}), ?required($/code), ?regex($/code, "^[A-Z]{3}$"))
])
</a2ui>`);
  await page.goto(origin);
  await page.evaluate(async (value) => {
    const path = '/tests/fixtures/story-ui.tsx';
    await (await import(path)).mountGallery(document.getElementById('mount'), [value]);
  }, source);

  // Template + @index rendered on first tab
  await expect(page.getByText('[1] 검', { exact: true })).toBeVisible();
  await expect(page.getByText('[2] 방패', { exact: true })).toBeVisible();

  // Switch to second tab
  await page.getByRole('tab', { name: '입력' }).click();
  await expect(page.getByRole('alert')).toContainText('필수 입력');
  await expect(page.getByRole('button', { name: '출발' })).toBeDisabled();

  // Typing invalid then valid code updates checks and enables button
  await page.getByLabel('호출 부호').fill('ab');
  await expect(page.getByRole('alert')).toContainText('대문자 3글자');
  await expect(page.getByRole('button', { name: '출발' })).toBeDisabled();
  await page.getByLabel('호출 부호').fill('FOX');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '출발' })).toBeEnabled();

  // Interactive checkbox, chips, details, modal
  await page.getByLabel('출발 동의').check();
  await expect(page.getByLabel('출발 동의')).toBeChecked();
  await page.getByRole('button', { name: '북쪽' }).click();
  await expect(page.getByRole('button', { name: '북쪽' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByText('세부 지침').click();
  await expect(page.getByText('비상시 무전을 유지하세요.')).toBeVisible();
  await page.getByText('도움말', { exact: true }).click();
  await expect(page.getByText('호출 부호는 영문 대문자 3글자입니다.')).toBeVisible();
  await page.getByRole('button', { name: '닫기' }).click();
  await expect(page.getByText('호출 부호는 영문 대문자 3글자입니다.')).toBeHidden();

  // Action button dispatches event
  await expect(page.getByRole('status')).toHaveCount(0);
  await page.getByRole('button', { name: '출발' }).click();
  await expect(page.getByRole('status')).toContainText('이 장면에서 분기한 뒤 선택할 수 있어요.');
});

test('interactive Story UI input widgets auto-register and sync into chat variables', async ({
  page,
  request,
}, info) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const { nativeContent } = await import('./fixtures/native-content.js');
  const opening = normalizeStoryUiOutput(`작전 브리핑입니다.

<a2ui>
$/callsign = ""
$/ready = false
$/route = []
$/power = 30
root = Frame(body, "작전 설정", kind="system")
body = Column([
  TextField("호출 부호", $/callsign, "FOX"),
  CheckBox("출발 준비", $/ready),
  ChoicePicker("경로", "mutuallyExclusive", ["북쪽", "남쪽"], $/route, displayStyle="chips"),
  Slider("출력", 0, 100, $/power)
])
</a2ui>`);

  const createdBot = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title: 'Story UI Variable Sync Bot',
      description: 'Interactive input sync test',
      text: 'Bot body',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: 'Story UI Variable Sync Bot',
          description: 'Bot body',
          first_mes: opening,
        },
        { id: 'story-ui-var-sync-bot' }
      ),
    },
  });
  expect(createdBot.ok(), await createdBot.text()).toBe(true);
  const bot = (await createdBot.json()) as {
    id: string;
    revision: number;
    package?: { starts?: { id: string }[] };
  };
  const startId = bot.package?.starts?.[0]?.id;
  expect(startId).toBeTruthy();

  const createdChat = await request.post('/api/chats', {
    data: { title: 'Story UI 변수 자동 연동', botId: bot.id },
  });
  expect(createdChat.ok(), await createdChat.text()).toBe(true);
  const chat = (await createdChat.json()) as { id: string; settingsRevision: number };
  const profile = (await (await request.get(`/api/chats/${chat.id}/profile`)).json()) as {
    revision: number;
  };
  const started = await request.post(`/api/chats/${chat.id}/package-start`, {
    data: {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'story-ui-var-sync-start',
    },
  });
  expect(started.ok(), await started.text()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByLabel('호출 부호')).toBeVisible();

  const checkFlexDir = await page
    .locator('.story-ui .story-ui-check > label')
    .first()
    .evaluate((el) => getComputedStyle(el).flexDirection);
  expect(checkFlexDir).toBe('row');

  await page.getByLabel('호출 부호').fill('NOVA');
  await page.getByLabel('출발 준비').check();
  await page.getByRole('button', { name: '남쪽', exact: true }).click();
  await page.getByLabel('출력').fill('80');

  const activeChipRadius = await page
    .locator('.story-ui .story-ui-chip[aria-pressed="true"]')
    .first()
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).borderRadius));
  expect(activeChipRadius).toBeGreaterThanOrEqual(100);

  await expect
    .poll(async () => {
      const response = await request.get(`/api/chats/${chat.id}/variables`);
      const body = (await response.json()) as { values: Record<string, string> };
      return body.values;
    })
    .toMatchObject({
      callsign: 'NOVA',
      ready: 'true',
      route: '남쪽',
      power: '80',
    });

  if (visualReview)
    await page.screenshot({ path: info.outputPath('story-ui-variable-sync-desktop.png') });

  // Clearing local sessionStorage draft and reloading hydrates widgets from chat_variable_states.
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(page.getByLabel('호출 부호')).toHaveValue('NOVA');
  await expect(page.getByLabel('출발 준비')).toBeChecked();
  await expect(page.getByRole('button', { name: '남쪽', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.getByLabel('출력')).toHaveValue('80');

  const currentVars = (await (await request.get(`/api/chats/${chat.id}/variables`)).json()) as {
    revision: number;
    sourceHash: string | null;
    values: Record<string, string>;
  };
  const externalPut = await request.put(`/api/chats/${chat.id}/variables`, {
    data: {
      expectedRevision: currentVars.revision,
      expectedSourceHash: currentVars.sourceHash,
      idempotencyKey: 'story-ui-external-live-update',
      values: { ...currentVars.values, callsign: 'ORION', ready: 'false' },
    },
  });
  expect(externalPut.ok(), await externalPut.text()).toBe(true);
  await expect(page.getByLabel('호출 부호')).toHaveValue('ORION');
  await expect(page.getByLabel('출발 준비')).not.toBeChecked();
});

test('DirectingPanel applies storyUi.boardCss immediately and ThemeSettings separates Story UI-only themes', async ({
  page,
  request,
}) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const { nativeContent } = await import('./fixtures/native-content.js');
  const { navigationAction, selectSettingsSection } = await import('./ui-navigation.js');
  const opening = normalizeStoryUiOutput(`현황 브리핑입니다.

<a2ui>
$/_uimori/pin = "status"
root = Frame(Stat("신호", "정상"), "관제 현황", kind="system")
</a2ui>`);

  const createdTheme = await request.post('/api/resources/save', {
    data: {
      kind: 'theme',
      id: null,
      model: {
        title: '관제실 전용 UI',
        description: '이야기 UI와 현황판만 꾸미는 테마',
        colors: { light: {}, dark: {} },
        appCss: '',
        messageCss: '',
        templateHtml: '',
        templateCss: '',
        storyUi: {
          baseStyle: 'modern',
          css: '& { --story-paper: #162230; --story-surface: #1e2d3f; --story-ink: #eaf2fb; --story-accent: #56b4ff; }',
          boardCss: '& { --board-paper: rgb(17, 34, 51); --board-ink: rgb(234, 242, 251); }',
        },
      },
    },
  });
  expect(createdTheme.ok(), await createdTheme.text()).toBe(true);
  const savedTheme = ((await createdTheme.json()) as { saved: { id: string } }).saved;

  const createdBot = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title: 'Board CSS Theme Bot',
      description: 'Story UI boardCss test',
      text: 'Bot body',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: 'Board CSS Theme Bot',
          description: 'Bot body',
          first_mes: opening,
        },
        { id: 'board-css-theme-bot' }
      ),
    },
  });
  expect(createdBot.ok(), await createdBot.text()).toBe(true);
  const bot = (await createdBot.json()) as {
    id: string;
    revision: number;
    package?: { starts?: { id: string }[] };
  };

  const bound = await request.post('/api/themes/selection', {
    data: {
      dimension: 'storyUi',
      scope: 'bot',
      targetId: bot.id,
      themeId: savedTheme.id,
    },
  });
  expect(bound.ok(), await bound.text()).toBe(true);

  const createdChat = await request.post('/api/chats', {
    data: { title: '현황판 테마 테스트', botId: bot.id },
  });
  expect(createdChat.ok(), await createdChat.text()).toBe(true);
  const chat = (await createdChat.json()) as { id: string; settingsRevision: number };
  const profile = (await (await request.get(`/api/chats/${chat.id}/profile`)).json()) as {
    revision: number;
  };
  const started = await request.post(`/api/chats/${chat.id}/package-start`, {
    data: {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: bot.package?.starts?.[0]?.id,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'board-css-theme-start',
    },
  });
  expect(started.ok(), await started.text()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByText('관제 현황', { exact: true }).first()).toBeVisible();

  await page.getByTestId('world-hub-button').click();
  const pinnedTab = page.getByRole('tab', { name: /^현황판/ });
  await expect(pinnedTab).toBeVisible();
  await pinnedTab.click();
  const boardBody = page.locator('.directing-section > .story-board-body[data-story-board-custom]');
  await expect(boardBody).toBeVisible();
  await expect(boardBody).toHaveCSS('background-color', 'rgb(17, 34, 51)');

  await navigationAction(page, '설정');
  await selectSettingsSection(page, '테마와 색상');
  const layoutGrid = page.getByLabel('저장된 레이아웃', { exact: true });
  const storyUiGrid = page.getByLabel('저장된 이야기 UI 테마', { exact: true });
  await expect(layoutGrid).toBeVisible();
  await expect(layoutGrid.getByText('관제실 전용 UI')).toHaveCount(0);
  await expect(storyUiGrid.getByText('관제실 전용 UI', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '현재 봇에 적용하기', exact: true }).click();
  const cardButton = storyUiGrid.getByRole('button', {
    name: '관제실 전용 UI 이야기 UI 테마 적용',
    exact: true,
  });
  await expect(cardButton).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '모델 스타일 따르기', exact: true }).click();
  await expect(cardButton).toHaveAttribute('aria-pressed', 'false');
});

test('sidebar bot menu opens bot-scoped ThemeSettings and supports switching bots on desktop and mobile', async ({
  page,
  request,
}, info) => {
  const { MOBILE_HEIGHT, MOBILE_WIDTH } = await import('./fixtures/browser-viewports.js');
  const { navigationAction, selectSettingsSection, visibleNavigation } = await import(
    './ui-navigation.js'
  );

  async function createBotAndChat(title: string, chatTitle: string) {
    const botRes = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title,
        description: `${title} description`,
        text: `${title} prompt`,
        loading: 'pinned',
        relatedIds: [],
      },
    });
    expect(botRes.ok(), await botRes.text()).toBe(true);
    const bot = (await botRes.json()) as { id: string; title: string };
    const chatRes = await request.post('/api/chats', {
      data: { title: chatTitle, botId: bot.id },
    });
    expect(chatRes.ok(), await chatRes.text()).toBe(true);
    const chat = (await chatRes.json()) as { id: string };
    return { bot, chat };
  }

  const alpha = await createBotAndChat('알파 봇', '알파 첫 채팅');
  const beta = await createBotAndChat('베타 봇', '베타 첫 채팅');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?chat=${alpha.chat.id}`);
  const nav = await visibleNavigation(page);
  const betaBranch = nav.locator(`.bot-branch[data-bot-id="${beta.bot.id}"]`);
  await expect(betaBranch).toBeVisible();

  await betaBranch.locator('.bot-branch-heading').hover();
  await betaBranch.getByLabel('베타 봇 관리', { exact: true }).click();
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('bot-menu-desktop.png') });
  }
  await betaBranch.getByRole('button', { name: '봇 테마', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  await expect(dialog).toBeVisible();
  const scopeGroup = dialog.getByRole('radiogroup', { name: '테마 적용 범위', exact: true });
  await expect(scopeGroup.getByRole('radio', { name: '봇별', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  const botSelect = dialog.getByLabel('대상 봇', { exact: true });
  await expect(botSelect).toHaveValue(beta.bot.id);
  await expect(
    dialog.getByText('현재 열린 화면이 아니라 ‘베타 봇’ 봇의 채팅에 적용돼요.', { exact: true })
  ).toBeVisible();
  await expect(dialog.getByText('작업실 전체에 적용돼요.', { exact: true })).toBeVisible();
  await expect(
    dialog.getByRole('heading', { name: '선택한 봇 테마로 예문 보기', exact: true })
  ).toBeVisible();

  const cinematicButton = dialog.getByRole('button', { name: '시네마틱 테마 적용', exact: true });
  await cinematicButton.click();
  await expect(cinematicButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:forest');
  await expect(botSelect.locator(`option[value="${beta.bot.id}"]`)).toContainText('지정됨');
  await expect(dialog.locator('.theme-sample-isolated')).toBeVisible();

  if (visualReview) {
    await page.screenshot({ path: info.outputPath('bot-theme-desktop-other-bot-light.png') });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await page.screenshot({ path: info.outputPath('bot-theme-desktop-other-bot-dark.png') });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
  }

  await dialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.goto(`/?chat=${beta.chat.id}`);
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:cinematic');

  await navigationAction(page, '서재');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '테마와 색상');
  await expect(scopeGroup.getByRole('radio', { name: '현재 채팅', exact: true })).toHaveCount(0);
  await scopeGroup.getByRole('radio', { name: '봇별', exact: true }).click();
  await botSelect.selectOption(beta.bot.id);
  await expect(cinematicButton).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: '레이아웃 상위 설정 따르기', exact: true }).click();
  await expect(cinematicButton).toHaveAttribute('aria-pressed', 'false');
  await dialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.goto(`/?chat=${alpha.chat.id}`);
  const mobileNav = await visibleNavigation(page);
  const mobileBetaBranch = mobileNav.locator(`.bot-branch[data-bot-id="${beta.bot.id}"]`);
  await expect(mobileBetaBranch).toBeVisible();
  await mobileBetaBranch.getByLabel('베타 봇 관리', { exact: true }).click();
  await mobileBetaBranch.getByRole('button', { name: '봇 테마', exact: true }).click();

  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('대상 봇', { exact: true })).toHaveValue(beta.bot.id);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('bot-theme-mobile.png') });
  }
});

test('bot theme isolated preview blocks color and messageCss bleed, preserves safe mode, and opens from library', async ({
  page,
  request,
}, info) => {
  const { DEFAULT_PALETTE_COLORS } = await import('../core/theme-palettes.js');
  const { MOBILE_HEIGHT, MOBILE_WIDTH } = await import('./fixtures/browser-viewports.js');
  const { navigationAction, visibleNavigation } = await import('./ui-navigation.js');

  const saveTheme = async (model: Record<string, unknown>) => {
    const res = await request.post('/api/resources/save', {
      data: { kind: 'theme', id: null, model },
    });
    expect(res.ok(), await res.text()).toBe(true);
    return ((await res.json()) as { saved: { id: string } }).saved;
  };

  const alphaTheme = await saveTheme({
    title: '알파 전용 격리 테마',
    description: '강렬한 강조색과 분홍 본문 CSS',
    colors: { light: { accent: '#ff0066' }, dark: { accent: '#ff4d94' } },
    appCss: '',
    messageCss: '[data-uimori-prose] { color: rgb(255, 0, 102); }',
    templateHtml: '',
    templateCss: '',
  });
  const betaTheme = await saveTheme({
    title: '베타 전용 격리 테마',
    description: 'accent 키 생략 + 파랑 본문 CSS',
    colors: { light: { bg: '#eef7ff' }, dark: { bg: '#102030' } },
    appCss: '',
    messageCss: '[data-uimori-prose] { color: rgb(0, 102, 204); }',
    templateHtml: '',
    templateCss: '',
  });

  const createBotAndChat = async (title: string, chatTitle: string, themeId: string) => {
    const botRes = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title,
        description: `${title} description`,
        text: `${title} prompt`,
        loading: 'pinned',
        relatedIds: [],
      },
    });
    expect(botRes.ok(), await botRes.text()).toBe(true);
    const bot = (await botRes.json()) as { id: string; title: string };
    const bindRes = await request.post('/api/themes/selection', {
      data: { dimension: 'theme', scope: 'bot', targetId: bot.id, themeId },
    });
    expect(bindRes.ok(), await bindRes.text()).toBe(true);
    const chatRes = await request.post('/api/chats', {
      data: { title: chatTitle, botId: bot.id },
    });
    expect(chatRes.ok(), await chatRes.text()).toBe(true);
    const chat = (await chatRes.json()) as { id: string };
    return { bot, chat };
  };

  const alpha = await createBotAndChat('색상격리 알파', '색상격리 알파 채팅', alphaTheme.id);
  const longBetaTitle = '띄어쓰기없는아주긴봇이름모바일오버플로우검증용테스트봇이름확인';
  const beta = await createBotAndChat(longBetaTitle, '색상격리 베타 채팅', betaTheme.id);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?chat=${alpha.chat.id}`);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', alphaTheme.id);

  const nav = await visibleNavigation(page);
  const betaBranch = nav.locator(`.bot-branch[data-bot-id="${beta.bot.id}"]`);
  await expect(betaBranch).toBeVisible();
  await betaBranch.locator('.bot-branch-heading').hover();
  await betaBranch.getByLabel(`${longBetaTitle} 관리`, { exact: true }).click();
  await betaBranch.getByRole('button', { name: '봇 테마', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  await expect(dialog).toBeVisible();
  const isolated = dialog.locator('.theme-sample-isolated');
  await expect(isolated).toBeVisible();

  const sampleMetrics = await isolated.evaluate((node) => {
    const accent = getComputedStyle(node).getPropertyValue('--accent').trim();
    const bg = getComputedStyle(node).getPropertyValue('--bg').trim();
    const host = node.querySelector('.risu-message-surface');
    const prose = host?.shadowRoot?.querySelector<HTMLElement>('[data-uimori-prose]');
    const proseColor = prose ? getComputedStyle(prose).color : null;
    return { accent, bg, proseColor };
  });
  expect(sampleMetrics.accent).toBe(DEFAULT_PALETTE_COLORS.light.accent);
  expect(sampleMetrics.bg).toBe('#eef7ff');
  expect(sampleMetrics.proseColor).toBe('rgb(0, 102, 204)');

  const scopeGroup = dialog.getByRole('radiogroup', { name: '테마 적용 범위', exact: true });
  await scopeGroup.getByRole('radio', { name: '전체 기본값', exact: true }).click();
  await expect(
    dialog.getByRole('heading', { name: '선택한 범위 예문 보기', exact: true })
  ).toBeVisible();
  await expect(isolated).toBeVisible();

  await dialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await navigationAction(page, '서재');
  const libraryPanel = page.getByTestId('library-panel');
  await libraryPanel.getByRole('tab', { name: '봇', exact: true }).click();
  await libraryPanel.getByLabel('서재 검색', { exact: true }).fill(longBetaTitle);
  const betaLibraryItem = libraryPanel
    .locator('.library-list-item, .library-card')
    .filter({
      has: page.getByRole('button', { name: `${longBetaTitle} 새 채팅`, exact: true }),
    })
    .first();
  await betaLibraryItem.getByLabel(`${longBetaTitle} 메뉴`, { exact: true }).click();
  await betaLibraryItem.getByRole('button', { name: '봇 테마', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('대상 봇', { exact: true })).toHaveValue(beta.bot.id);
  await dialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.goto(`/?chat=${alpha.chat.id}&theme-safe=1`);
  const mobileNav = await visibleNavigation(page);
  const mobileBetaBranch = mobileNav.locator(`.bot-branch[data-bot-id="${beta.bot.id}"]`);
  await expect(mobileBetaBranch).toBeVisible();
  await mobileBetaBranch.getByLabel(`${longBetaTitle} 관리`, { exact: true }).click();
  await mobileBetaBranch.getByRole('button', { name: '봇 테마', exact: true }).click();

  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText('이 탭에서는 사용자 테마를 잠시 껐어요.', { exact: false })
  ).toBeVisible();
  await dialog.getByRole('button', { name: '편지지 테마 적용', exact: true }).click();
  await expect(
    dialog.getByRole('button', { name: '편지지 테마 적용', exact: true })
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    dialog.getByText('이 탭에서는 사용자 테마를 잠시 껐어요.', { exact: false })
  ).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('bot-theme-mobile-long-title.png') });
  }
});
