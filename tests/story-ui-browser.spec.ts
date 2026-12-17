import { expect, test } from '@playwright/test';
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
@keyframes scanPulse { 0% { opacity: 0.7; } 100% { opacity: 1; } }
@keyframes "breakout{} body { background: url(https://outside.invalid/kf.png) !important; } @keyframes y" { from { opacity: 0; } }
@supports (--x: "{") {
  [data-x=") {} } } body { background-image: url(https://outside.invalid/exfil.png) !important; position: fixed !important; } /*"] { color: red; }
}
& { --story-ink: #f3e9ff; color-scheme: dark; }
.look-scan { animation: scanPulse 1s infinite; border: 1px solid #3df2ff !important; background-image: url("https://outside.invalid/track.png"); }
.look-escape { position: fixed; inset: -200px; opacity: 0; }
.look-escaped-fixed { position: fix\\65 d; inset: 0; }
@font-face { font-family: Evil; src: url("https://outside.invalid/font.woff2"); }
@import url("https://outside.invalid/sheet.css");
"""
root = Column([Card(Text("INSERT COIN", variant="label"), look="scan"), Column([], look="escape"), Column([], look="escaped-fixed")])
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
  await expect(authored.locator('.look-escaped-fixed')).toHaveCSS('position', 'static');
  await expect(page.locator('body')).toHaveCSS('position', 'static');
  await expect(page.locator('body')).toHaveCSS('background-image', 'none');
  const scanAnimations = await authored
    .locator('.look-scan')
    .evaluate((el) => el.getAnimations().length);
  expect(scanAnimations).toBeGreaterThanOrEqual(1);
  const escaped = (await authored.locator('.look-escape').boundingBox())!;
  const host = (await page.locator('.story-ui-block[data-authored]').boundingBox())!;
  expect(escaped.x).toBeGreaterThanOrEqual(host.x - 200);
  expect(escaped.width).toBeLessThanOrEqual(host.width + 400);
  expect(remoteRequests).toEqual([]);
});

test('Risu message DOM clobbering and theme CSS layer breakout are safely contained', async ({
  page,
}) => {
  await page.goto(origin);
  const result = await page.evaluate(async () => {
    const risuMessagePath = '/web/features/reader/risu-message.ts';
    const risuSurfacePath = '/web/features/reader/risu-message-surface.ts';
    const themeStylePath = '/web/features/settings/theme-message-style.ts';
    const { prepareRisuMessage } = await import(risuMessagePath);
    const { mountRisuMessageSurface } = await import(risuSurfacePath);
    const { wrapMessageThemeLayer } = await import(themeStylePath);

    const wrapped = wrapMessageThemeLayer(
      '} body { background: red !important; } p { color: green; }'
    );
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(wrapped);
    const topRules = [...sheet.cssRules].map((rule) => rule.constructor.name);

    // Names not caught by DOMPurify's _isClobbered when SANITIZE_DOM is false.
    const bypassClobberInputs = [
      'getAttribute',
      'hasAttribute',
      'firstChild',
      'nextSibling',
      'appendChild',
      'replaceChild',
      'remove',
      'parentElement',
      'parentNode',
      'tagName',
      'classList',
      'querySelectorAll',
      'replaceWith',
      'closest',
    ]
      .map((name) => `<input name="${name}">`)
      .join('');

    const html1 = `<form class="risu-chat-text" risu-form="safe" data-uimori-prose data-extra="1">${bypassClobberInputs}<span class="risu-background">bg</span><p data-uimori-prose>ok</p></form>trailing-text`;
    const html2 = `<form class="risu-chat-text" risu-form="safe" data-next="2">${bypassClobberInputs}<p data-uimori-prose>updated</p></form>`;
    const first = prepareRisuMessage(html1, '');
    const second = prepareRisuMessage(html2, '');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const surface = mountRisuMessageSurface(host, first, () => {});
    surface.updateMessage(second, true);
    const form = surface.content.querySelector('form')!;
    const updatedText = surface.content.textContent ?? '';
    const hasExtraAttr = Element.prototype.hasAttribute.call(form, 'data-extra');
    const hasNextAttr = Element.prototype.getAttribute.call(form, 'data-next');
    surface.destroy();
    host.remove();
    return {
      topRules,
      actionsCount: first.actions.size,
      updatedText,
      hasExtraAttr,
      hasNextAttr,
      formClobberedGetAttr: typeof (form as unknown as Record<string, unknown>).getAttribute,
    };
  });

  expect(result.topRules).toEqual(['CSSLayerBlockRule']);
  expect(result.actionsCount).toBe(1);
  expect(result.formClobberedGetAttr).toBe('object');
  expect(result.updatedText).toContain('updated');
  expect(result.updatedText).not.toContain('trailing-text');
  expect(result.hasExtraAttr).toBe(false);
  expect(result.hasNextAttr).toBe('2');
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
  const chat = (await createdChat.json()) as {
    id: string;
    settingsRevision: number;
    settings: Record<string, unknown>;
  };
  const enabledStoryUi = await request.patch(`/api/chats/${chat.id}/settings`, {
    data: {
      ...chat.settings,
      expectedSettingsRevision: chat.settingsRevision,
      storyUi: true,
    },
  });
  expect(enabledStoryUi.ok(), await enabledStoryUi.text()).toBe(true);
  const updatedChat = (await enabledStoryUi.json()) as { settingsRevision: number };
  const profile = (await (await request.get(`/api/chats/${chat.id}/profile`)).json()) as {
    revision: number;
  };
  const started = await request.post(`/api/chats/${chat.id}/package-start`, {
    data: {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId,
      expectedSettingsRevision: updatedChat.settingsRevision,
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

  await page.getByTestId('directing-panel-button').click();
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
    colors: {
      light: { accent: '#ff0066', line: '#ff0066' },
      dark: { accent: '#ff4d94', line: '#ff4d94' },
    },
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
    const border = getComputedStyle(node).getPropertyValue('--border').trim();
    const bg = getComputedStyle(node).getPropertyValue('--bg').trim();
    const host = node.querySelector('.risu-message-surface');
    const prose = host?.shadowRoot?.querySelector<HTMLElement>('[data-uimori-prose]');
    const proseColor = prose ? getComputedStyle(prose).color : null;
    return { accent, border, bg, proseColor };
  });
  expect(sampleMetrics.accent).toBe(DEFAULT_PALETTE_COLORS.light.accent);
  expect(sampleMetrics.border).toBe(DEFAULT_PALETTE_COLORS.light.line);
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

test('base styles preserve fantasy app header contrast, neon Card surfaces, and clean terminal headers', async ({
  page,
}, info) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const fantasySource = normalizeStoryUiOutput(`<a2ui>
root = Frame(Text("본문"), "왕국 기록", "제3장", kind="app")
</a2ui>`);
  const neonSource = normalizeStoryUiOutput(`<a2ui>
root = Column([
  Card(Text("기본 카드")),
  Card(Text("외곽선 카드"), surface="outline")
])
</a2ui>`);
  const terminalSource = normalizeStoryUiOutput(`<a2ui>
root = Frame(Text("READY"), "SYS.LOG", "OK", kind="terminal")
</a2ui>`);

  await page.setViewportSize({ width: 960, height: 800 });
  await page.goto(origin);
  await page.evaluate(
    async ({ fantasy, neon, terminal }) => {
      const path = '/tests/fixtures/story-ui.tsx';
      const mod = await import(path);
      const mount = document.getElementById('mount')!;
      const makeHost = (id: string) => {
        const div = document.createElement('div');
        div.id = id;
        mount.append(div);
        return div;
      };
      await mod.mountGallery(makeHost('fantasy-host'), [fantasy], 'fantasy');
      await mod.mountGallery(makeHost('neon-host'), [neon], 'neon');
      await mod.mountGallery(makeHost('romance-host'), [terminal], 'romance');
      await mod.mountGallery(makeHost('romance-app-host'), [fantasy], 'romance');
      await mod.mountGallery(makeHost('idol-host'), [terminal], 'idol');
      await mod.mountGallery(makeHost('ba-terminal-host'), [terminal], 'blue-archive');
      await mod.mountGallery(makeHost('pop-terminal-host'), [terminal], 'pop');
    },
    { fantasy: fantasySource, neon: neonSource, terminal: terminalSource }
  );

  const fantasyTitle = page.locator('#fantasy-host .story-ui-frame-title');
  await expect(fantasyTitle).toBeVisible();
  const fantasyColors = await fantasyTitle.evaluate((el) => {
    const head = el.closest('.story-ui-frame-head')!;
    return {
      titleColor: getComputedStyle(el).color,
      headColor: getComputedStyle(head).color,
      headBg: getComputedStyle(head).backgroundColor,
    };
  });
  expect(fantasyColors.titleColor).toBe(fantasyColors.headColor);
  expect(fantasyColors.titleColor).not.toBe(fantasyColors.headBg);

  const neonOutline = page.locator('#neon-host .story-ui-card[data-surface="outline"]');
  await expect(neonOutline).toBeVisible();
  await expect(neonOutline).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  const romanceTerminalHead = page.locator('#romance-host .story-ui-frame-head');
  await expect(romanceTerminalHead).toHaveCSS('border-bottom-style', 'solid');
  const romanceAppHead = page.locator('#romance-app-host .story-ui-frame-head');
  await expect(romanceAppHead).toHaveCSS('border-bottom-style', 'none');
  await expect(page.locator('#romance-app-host .story-ui-frame-title')).toHaveCSS(
    'background-image',
    'none'
  );
  const idolTerminalSub = page.locator('#idol-host .story-ui-frame-subtitle');
  await expect(idolTerminalSub).toHaveCSS('clip-path', 'none');
  const baTerminalTitle = page.locator('#ba-terminal-host .story-ui-frame-title');
  await expect(baTerminalTitle).toHaveCSS('color', 'rgb(213, 221, 230)');
  await expect(baTerminalTitle).toHaveCSS('font-style', 'normal');
  const popTerminalPrompt = await page
    .locator('#pop-terminal-host .story-ui-frame-title')
    .evaluate((el) => getComputedStyle(el, '::before').content);
  expect(popTerminalPrompt).toBe('">_"');

  // Pop Frame header: dark ink in light mode, dark slate + bright ink + accent border in dark mode & preview dark mode.
  const popPanelSource = normalizeStoryUiOutput(`<a2ui>
root = Frame(Text("공지 본문"), "만화경 309호 게시판", "청남대학교 중앙동아리", kind="panel")
</a2ui>`);
  await page.evaluate(async (panelSrc) => {
    const path = '/tests/fixtures/story-ui.tsx';
    const mod = await import(path);
    const mount = document.getElementById('mount')!;
    const makePreviewHost = (id: string, previewTheme?: 'light' | 'dark') => {
      const div = document.createElement('div');
      div.id = id;
      if (previewTheme) div.setAttribute('data-preview-theme', previewTheme);
      mount.append(div);
      return div;
    };
    await mod.mountGallery(makePreviewHost('pop-panel-default'), [panelSrc], 'pop');
    await mod.mountGallery(makePreviewHost('pop-panel-preview-dark', 'dark'), [panelSrc], 'pop');
    await mod.mountGallery(makePreviewHost('pop-panel-preview-light', 'light'), [panelSrc], 'pop');
  }, popPanelSource);

  const sampleRgb = async (selector: string, prop: 'backgroundColor' | 'color') =>
    page.locator(selector).evaluate((el, cssProp) => {
      const raw = getComputedStyle(el)[cssProp];
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = raw;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return { raw, r, g, b };
    }, prop);

  // Light mode root: default pop header has dark ink bg + light text, preview-dark has dark slate bg + bright text.
  const lightHeadBg = await sampleRgb('#pop-panel-default .story-ui-frame-head', 'backgroundColor');
  const lightHeadFg = await sampleRgb('#pop-panel-default .story-ui-frame-head', 'color');
  expect(lightHeadBg.r).toBeLessThan(50);
  expect(lightHeadFg.r).toBeGreaterThan(200);

  const previewDarkBg = await sampleRgb(
    '#pop-panel-preview-dark .story-ui-frame-head',
    'backgroundColor'
  );
  const previewDarkFg = await sampleRgb('#pop-panel-preview-dark .story-ui-frame-head', 'color');
  expect(
    previewDarkBg.r,
    `pop preview-dark bg should stay dark: ${previewDarkBg.raw}`
  ).toBeLessThan(95);
  expect(
    previewDarkBg.g,
    `pop preview-dark bg should stay dark: ${previewDarkBg.raw}`
  ).toBeLessThan(95);
  expect(
    previewDarkBg.b,
    `pop preview-dark bg should stay dark: ${previewDarkBg.raw}`
  ).toBeLessThan(110);
  expect(
    previewDarkFg.r,
    `pop preview-dark ink should stay bright: ${previewDarkFg.raw}`
  ).toBeGreaterThan(200);

  // Root dark mode: default pop header uses dark slate surface + bright text, while preview-light restores light header.
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  const rootDarkBg = await sampleRgb('#pop-panel-default .story-ui-frame-head', 'backgroundColor');
  const rootDarkFg = await sampleRgb('#pop-panel-default .story-ui-frame-head', 'color');
  expect(rootDarkBg.r, `pop dark header bg should stay dark: ${rootDarkBg.raw}`).toBeLessThan(95);
  expect(rootDarkBg.g, `pop dark header bg should stay dark: ${rootDarkBg.raw}`).toBeLessThan(95);
  expect(rootDarkBg.b, `pop dark header bg should stay dark: ${rootDarkBg.raw}`).toBeLessThan(110);
  expect(
    rootDarkFg.r,
    `pop dark header text should stay bright: ${rootDarkFg.raw}`
  ).toBeGreaterThan(200);
  await expect(page.locator('#pop-panel-default .story-ui-frame-head')).not.toHaveCSS(
    'border-bottom-width',
    '0px'
  );

  const previewLightUnderDarkBg = await sampleRgb(
    '#pop-panel-preview-light .story-ui-frame-head',
    'backgroundColor'
  );
  const previewLightUnderDarkFg = await sampleRgb(
    '#pop-panel-preview-light .story-ui-frame-head',
    'color'
  );
  expect(previewLightUnderDarkBg.r).toBeLessThan(50);
  expect(previewLightUnderDarkFg.r).toBeGreaterThan(200);

  await page.evaluate(() => {
    delete document.documentElement.dataset.theme;
  });

  if (visualReview) {
    await page.screenshot({
      path: info.outputPath('story-ui-base-style-fixes.png'),
      fullPage: true,
    });
  }
});

test('Story UI-only theme editor collapses app colors, keeps dark modern inputs readable, and toggles preview mode', async ({
  page,
  request,
}, info) => {
  const { MOBILE_HEIGHT, MOBILE_WIDTH } = await import('./fixtures/browser-viewports.js');
  const { navigationAction, selectSettingsSection } = await import('./ui-navigation.js');

  const createdTheme = await request.post('/api/resources/save', {
    data: {
      kind: 'theme',
      id: null,
      model: {
        title: '심야 모던 카드',
        description: '어두운 모던 기반 이야기 UI 테스트',
        colors: { light: {}, dark: {} },
        appCss: '',
        messageCss: '',
        templateHtml: '',
        templateCss: '',
        storyUi: {
          baseStyle: 'modern',
          css: '& { --story-paper: #162230; --story-surface: #1e2d3f; --story-ink: #eaf2fb; --story-muted: #9eb4cc; --story-accent: #56b4ff; --story-accent-ink: #08131f; }',
          boardCss: '& { --board-paper: #111b27; --board-ink: #eaf2fb; }',
        },
      },
    },
  });
  expect(createdTheme.ok(), await createdTheme.text()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '테마와 색상');

  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '심야 모던 카드 편집', exact: true }).click();

  const appColorsDetails = dialog.locator('details.theme-code', {
    hasText: '앱 색상과 자료 파일 (선택)',
  });
  await expect(appColorsDetails).toBeVisible();
  await expect(appColorsDetails).not.toHaveAttribute('open', '');

  const preview = dialog.locator('.theme-story-ui-preview');
  await expect(preview.locator('.story-ui-dialogue')).toBeVisible();
  await expect(preview.getByRole('button', { name: '열쇠로 연다', exact: true })).toBeVisible();

  const inputBg = await preview.locator('.story-ui-field input').evaluate((el) => {
    const raw = getComputedStyle(el).backgroundColor;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return { raw, r, g, b };
  });
  expect(inputBg.r, `unexpected light modern input bg: ${inputBg.raw}`).toBeLessThan(80);
  expect(inputBg.g, `unexpected light modern input bg: ${inputBg.raw}`).toBeLessThan(90);
  expect(inputBg.b, `unexpected light modern input bg: ${inputBg.raw}`).toBeLessThan(110);

  if (visualReview) {
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('story-ui-editor-desktop.png') });
  }

  await dialog.getByLabel('기본 스타일', { exact: true }).selectOption('default');
  await dialog
    .getByLabel('이야기 UI CSS', { exact: true })
    .fill(
      '@keyframes cardPulse { 0% { opacity: 0.7; } 100% { opacity: 1; } }\n& { --story-paper: light-dark(#f6f2e8, #191d24); --story-ink: light-dark(#1f1d19, #edeae2); }\n.story-ui-dialogue-box { animation: cardPulse 1s infinite; }'
    );
  const previewSurface = preview.locator('.story-ui');
  const previewMode = dialog.getByLabel('이야기 UI 미리보기 모드', { exact: true });
  await previewMode.selectOption('light');
  await expect(previewSurface).toHaveCSS('background-color', 'rgb(246, 242, 232)');
  await previewMode.selectOption('dark');
  await expect(previewSurface).toHaveCSS('background-color', 'rgb(25, 29, 36)');
  const darkPreviewBorder = await preview
    .locator('[data-preview-theme="dark"]')
    .evaluate((el) => getComputedStyle(el).getPropertyValue('--border').trim());
  expect(darkPreviewBorder).toBe('#353a47');
  const dialogueAnimCount = await preview
    .locator('.story-ui-dialogue-box')
    .evaluate((el) => el.getAnimations().length);
  expect(dialogueAnimCount).toBeGreaterThanOrEqual(1);

  const relTab = preview.getByRole('tab', { name: '관계도', exact: true });
  await relTab.click();
  await expect(relTab).toHaveAttribute('aria-selected', 'true');
  await relTab.press('ArrowLeft');
  await expect(preview.getByRole('tab', { name: '현황', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  await dialog.getByLabel('현황 패널 CSS', { exact: true }).fill('/* comment only */');
  await expect(preview.locator('.story-board-preview')).toHaveCount(0);
  await expect(preview.locator('.story-ui-preview-stage[data-preview-theme="dark"]')).toBeVisible();

  await appColorsDetails.locator('summary').click();
  await expect(appColorsDetails).toHaveAttribute('open', '');
  await appColorsDetails.getByLabel('어두운 색 바탕 색상', { exact: true }).fill('#223344');
  await expect(appColorsDetails).toHaveAttribute('open', '');
  const darkDialogueBg = await preview.locator('.story-ui-dialogue-box').evaluate((el) => {
    const raw = getComputedStyle(el).backgroundColor;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return { raw, r, g, b };
  });
  expect(
    darkDialogueBg.r,
    `unexpected light dialogue bg in dark preview: ${darkDialogueBg.raw}`
  ).toBeLessThan(80);
  expect(
    darkDialogueBg.g,
    `unexpected light dialogue bg in dark preview: ${darkDialogueBg.raw}`
  ).toBeLessThan(80);
  expect(
    darkDialogueBg.b,
    `unexpected light dialogue bg in dark preview: ${darkDialogueBg.raw}`
  ).toBeLessThan(90);
  const darkBubbleInk = await preview
    .locator('.story-ui-message[data-side="right"] .story-ui-bubble')
    .evaluate((el) => {
      const raw = getComputedStyle(el).color;
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = raw;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return { raw, r, g, b };
    });
  expect(
    darkBubbleInk.r,
    `unexpected light ink on dark accent bubble: ${darkBubbleInk.raw}`
  ).toBeLessThan(60);
  expect(
    darkBubbleInk.g,
    `unexpected light ink on dark accent bubble: ${darkBubbleInk.raw}`
  ).toBeLessThan(60);
  expect(
    darkBubbleInk.b,
    `unexpected light ink on dark accent bubble: ${darkBubbleInk.raw}`
  ).toBeLessThan(60);

  if (visualReview) {
    await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('story-ui-editor-mobile.png') });
  }
});

test('authored packageStart with raw <a2ui> compiles on storyUi chats, previews in PackageStartPicker, exposes pinned board, and runs Event("roll")', async ({
  page,
  request,
}, info) => {
  const sharp = (await import('sharp')).default;
  const { nativeContent } = await import('./fixtures/native-content.js');
  const png = await sharp({
    create: { width: 40, height: 40, channels: 4, background: { r: 72, g: 132, b: 184, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const upload = await request.post('/api/package-image-blobs', {
    data: { base64: png.toString('base64') },
  });
  expect(upload.ok(), await upload.text()).toBe(true);
  const { hash: blobHash, mime: blobMime } = (await upload.json()) as {
    hash: string;
    mime: 'image/webp' | 'image/png' | 'image/jpeg' | 'image/avif' | 'image/gif';
  };

  const firstMes = `"어서 와, {{user}}!" {{char}}가 나침반을 내밀었다.

<a2ui>
$/_uimori/pin = "status"
root = Frame(body, "{{char}} 현황", "동행: {{user}}", kind="system")
body = Column([
  Image("{{img::mira_smile}}", description="{{char}} 초상화"),
  Text("초기 소지금: {{getvar::gold}}G"),
  Button(Text("주사위 굴리기"), action=Event("roll", {sides: 20, count: 1}))
])
</a2ui>`;

  const altGreeting = `등대 꼭대기에서 부는 바닷바람이 차갑습니다.

<a2ui>
$/_uimori/pin = "status"
root = Frame(body, "등대 경보", kind="system")
body = Column([
  Text("대체 도입문으로 전환됐어요, {{user}}."),
  Button(Text("주사위 굴리기"), action=Event("roll", {sides: 20, count: 1}))
])
</a2ui>`;

  const pkg = nativeContent(
    {
      name: '미라',
      description: 'Authored opening Story UI test bot',
      first_mes: firstMes,
      alternate_greetings: [altGreeting],
      extensions: {
        risuai: {
          defaultVariables: 'gold=250',
        },
      },
    },
    {
      id: 'authored-opening-sui-e2e',
      images: [
        {
          id: 'img-mira',
          title: 'mira_smile',
          description: '미라 초상화',
          blobHash,
          mime: blobMime,
          allowedUse: 'inline',
        },
      ],
    }
  );
  pkg.nativeRisu!.assets = [
    {
      name: 'mira_smile',
      uri: 'embeded://assets/mira_smile.png',
      imageId: 'img-mira',
    },
  ];

  const personaRes = await request.post('/api/content', {
    data: {
      kind: 'persona',
      title: '서진',
      description: '항해사',
      text: '항해사 페르소나',
      loading: 'pinned',
      relatedIds: [],
    },
  });
  expect(personaRes.ok(), await personaRes.text()).toBe(true);
  const persona = (await personaRes.json()) as { id: string; revision: number };

  const botRes = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title: '미라',
      description: 'Authored opening Story UI E2E bot',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    },
  });
  expect(botRes.ok(), await botRes.text()).toBe(true);
  const bot = (await botRes.json()) as { id: string; revision: number };

  const chatRes = await request.post('/api/chats', {
    data: {
      title: '작성된 도입문 Story UI E2E',
      botId: bot.id,
      persona: { id: persona.id, revision: persona.revision },
    },
  });
  expect(chatRes.ok(), await chatRes.text()).toBe(true);
  const chat = (await chatRes.json()) as {
    id: string;
    settingsRevision: number;
    settings: Record<string, unknown>;
  };

  const settingsRes = await request.patch(`/api/chats/${chat.id}/settings`, {
    data: { ...chat.settings, expectedSettingsRevision: chat.settingsRevision, storyUi: true },
  });
  expect(settingsRes.ok(), await settingsRes.text()).toBe(true);
  const updatedChat = (await settingsRes.json()) as { settingsRevision: number };
  const profile = (await (await request.get(`/api/chats/${chat.id}/profile`)).json()) as {
    revision: number;
  };

  const started = await request.post(`/api/chats/${chat.id}/package-start`, {
    data: {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-0',
      expectedSettingsRevision: updatedChat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'authored-opening-sui-e2e-start-0',
    },
  });
  expect(started.ok(), await started.text()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?chat=${chat.id}`);

  // 1. Authored opening compiles cleanly and renders Story UI + card asset image + CBS without invalid banner.
  await expect(page.getByText('이야기 화면을 표시할 수 없어요.')).toHaveCount(0);
  await expect(page.getByText('미라 현황')).toBeVisible();
  await expect(page.getByText('동행: 서진')).toBeVisible();
  await expect(page.getByText('초기 소지금: 250G')).toBeVisible();
  const portrait = page.getByRole('img', { name: '미라 초상화' });
  await expect(portrait).toHaveAttribute('src', `/api/package-image-blobs/${blobHash}`);
  await expect(portrait).toHaveJSProperty('naturalWidth', 40);

  // 2. Directing Board pinned slot shows the authored opening's $/_uimori/pin status board.
  await page.getByTestId('directing-panel-button').click();
  const directingPanel = page.getByTestId('directing-panel');
  await expect(directingPanel).toBeVisible();
  await directingPanel.getByRole('tab', { name: /현황판 \(1\)/ }).click();
  await expect(directingPanel.getByText('초기 소지금: 250G')).toBeVisible();
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('authored-opening-story-ui-desktop.png') });
  }
  await page.keyboard.press('Escape');
  await expect(directingPanel).toBeHidden();

  // 3. PackageStartPicker preview renders the alternate greeting's Story UI cleanly and switching applies it.
  const firstScene = page.getByTestId('source').first();
  await firstScene.locator('.action-menu > summary').click();
  await firstScene.getByRole('button', { name: '더 보기' }).click();
  await firstScene.getByRole('button', { name: '첫 메시지 바꾸기' }).click();
  const pickerDialog = page.getByRole('dialog', { name: '첫 메시지 바꾸기' });
  await expect(pickerDialog).toBeVisible();
  await pickerDialog.getByLabel('첫 메시지 선택').selectOption('start-1');
  await pickerDialog.locator('.package-start-preview > summary').click();
  await expect(pickerDialog.getByText('등대 경보')).toBeVisible();
  await expect(pickerDialog.getByText('대체 도입문으로 전환됐어요, 서진.')).toBeVisible();
  await pickerDialog.getByRole('button', { name: '주사위 굴리기' }).click();
  await expect(pickerDialog.getByText('미리보기에서는 선택을 실행하지 않아요.')).toBeVisible();
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('authored-opening-picker-preview.png') });
  }
  await pickerDialog.getByRole('button', { name: '첫 메시지 바꾸기', exact: true }).click();
  await expect(pickerDialog).toBeHidden();
  await expect(page.getByTestId('source-text').getByText('등대 경보')).toBeVisible();
  await expect(directingPanel.getByText('등대 경보')).toBeAttached();

  // 4. Event("roll") button on the authored opening submits a real roll turn.
  await page.getByTestId('source-text').getByRole('button', { name: '주사위 굴리기' }).click();
  await page
    .getByTestId('source-text')
    .getByRole('button', { name: '보내기', exact: true })
    .click();
  await expect(page.getByTestId('source')).toHaveCount(2);
  await expect(page.locator('[data-uimori-part="request"]').last()).toContainText('🎲 1d20 →');
});

test('mobile settings index and theme favorites find layouts without applying them', async ({
  page,
}) => {
  const { navigationAction } = await import('./ui-navigation.js');
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/');
  await navigationAction(page, '설정');
  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  await button('설정 전체 항목').click();
  const index = dialog.getByRole('navigation', { name: '설정 탐색' });
  await expect(index.locator('button[aria-current="page"]')).toBeFocused();
  await expect(index.getByRole('button', { name: /^앱 정보/ })).toBeInViewport();
  await button('테마와 색상').click();
  await expect(index).toBeHidden();
  const search = dialog.getByRole('searchbox', { name: '레이아웃 검색' });
  await expect(search).toBeVisible();
  const currentTheme = await page.locator('html').getAttribute('data-uimori-theme');
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/themes/selection') && request.method() === 'POST')
      requests.push(request.url());
  });
  await search.fill('시네 마틱');
  await expect(button('편지지 테마 적용')).toHaveCount(0);
  await button('시네마틱 테마 즐겨찾기 추가').click();
  await expect(button('시네마틱 테마 즐겨찾기 해제')).toHaveAttribute('aria-pressed', 'true');
  await button('설정 닫기').click();
  await expect(dialog).toHaveCount(0);
  await navigationAction(page, '설정');
  await button('레이아웃 즐겨찾기만 보기').click();
  await expect(button('시네마틱 테마 적용')).toBeVisible();
  await expect(button('편지지 테마 적용')).toHaveCount(0);
  await button('시네마틱 테마 즐겨찾기 해제').click();
  await expect(button('레이아웃 즐겨찾기만 보기')).toBeFocused();
  await expect(dialog.getByText('즐겨찾기한 테마가 없어요.')).toBeVisible();
  await button('레이아웃 즐겨찾기만 보기').click();
  await expect(button('편지지 테마 적용')).toBeVisible();
  expect(await page.locator('html').getAttribute('data-uimori-theme')).toBe(currentTheme);
  expect(requests).toEqual([]);
});
