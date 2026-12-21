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
test('renders pinned and local images without fetching external URLs', async ({ page }, info) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const source = normalizeStoryUiOutput(
    `<story-ui>
  <Row>
    <Image src="{{img::미라_미소}}" alt="미라" variant="avatar" />
    <Image src="/api/assets/sol" alt="솔" variant="avatar" />
    <Text>미라와 솔</Text>
  </Row>
  <Image src="/api/assets/selected" alt="선택한 초상화" fit="contain" />
  <Image src="https://outside.invalid/literal.png" alt="밖의 그림" />
  <Text>끝</Text>
</story-ui>`,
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
  await expect(page.getByRole('img', { name: '선택한 초상화', exact: true })).toHaveCSS(
    'object-fit',
    'contain'
  );
  expect(remoteRequests).toEqual([]);
  if (visualReview) await page.screenshot({ path: info.outputPath('story-ui-bound-images.png') });
});

test('switches original and translated UI while preserving local Field drafts', async ({
  page,
}) => {
  const original =
    '<story-ui>\n  <Text>Original</Text>\n  <Field name="draft" label="Draft" />\n</story-ui>';
  const translated =
    '<story-ui>\n  <Text>번역 문구</Text>\n  <Field name="draft" label="Draft" />\n</story-ui>';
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
  const source = normalizeStoryUiOutput(`<story-ui>
  <style>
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
  </style>
  <Card look="scan"><Text variant="label">INSERT COIN</Text></Card>
  <Column look="escape" />
  <Column look="escaped-fixed" />
</story-ui>`);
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

test('handles Layer 1 interactive Tabs, Details, Field, and Layer 2 Canvas Shadow DOM isolation & actions', async ({
  page,
}, info) => {
  const source = `<story-ui>
  <Frame title="작전 준비" subtitle="출발 전 확인" kind="system">
    <Tabs>
      <Tab title="장비">
        <Row>
          <Badge>검</Badge>
          <Badge>방패</Badge>
        </Row>
      </Tab>
      <Tab title="입력">
        <Field name="callsign" label="호출 부호" placeholder="ABC" />
        <Field name="agree" label="출발 동의" type="checkbox" />
        <Field name="route" label="경로" type="choice">
          <Option value="north">북쪽</Option>
          <Option value="south">남쪽</Option>
        </Field>
        <Details summary="세부 지침">비상시 무전을 유지하세요.</Details>
        <Button action="depart">출발</Button>
      </Tab>
      <Tab title="레이더">
        <Canvas>
          <style>
            .radar { padding: 12px; border: 1px solid var(--story-line); border-radius: 10px; background: var(--story-surface); }
            .radar-title { font-weight: 700; color: var(--story-accent); }
            [data-ui-tab-panel][hidden] { display: none; }
          </style>
          <script>window.__canvasXss = true;</script>
          <div class="radar">
            <div class="radar-title">SECTOR RADAR</div>
            <div>
              <button type="button" data-ui-tab="t1" aria-selected="true">Alpha</button>
              <button type="button" data-ui-tab="t2" aria-selected="false">Beta</button>
            </div>
            <div data-ui-tab-panel="t1">Alpha Active</div>
            <div data-ui-tab-panel="t2" hidden>Beta Active</div>
            <button type="button" data-action="scan" data-sector="B2">스캔 실행</button>
          </div>
        </Canvas>
      </Tab>
    </Tabs>
  </Frame>
</story-ui>`;
  await page.goto(origin);
  await page.evaluate(async (value) => {
    const path = '/tests/fixtures/story-ui.tsx';
    await (await import(path)).mountGallery(document.getElementById('mount'), [value]);
  }, source);

  // First tab content visible
  await expect(page.getByText('검', { exact: true })).toBeVisible();
  await expect(page.getByText('방패', { exact: true })).toBeVisible();

  // Switch to second tab + interactive Field, Details, Button
  await page.getByRole('tab', { name: '입력' }).click();
  await page.getByLabel('호출 부호').fill('FOX');
  await expect(page.getByLabel('호출 부호')).toHaveValue('FOX');
  await page.getByLabel('출발 동의').check();
  await expect(page.getByLabel('출발 동의')).toBeChecked();
  await page.getByRole('button', { name: '북쪽' }).click();
  await expect(page.getByRole('button', { name: '북쪽' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByText('세부 지침').click();
  await expect(page.getByText('비상시 무전을 유지하세요.')).toBeVisible();
  await page.getByRole('button', { name: '출발' }).click();
  await expect(page.getByRole('status')).toContainText('이 장면에서 분기한 뒤 선택할 수 있어요.');

  // Switch to Layer 2 Canvas tab: verify Shadow DOM isolation, zero XSS, declarative tab toggle, and data-action dispatch
  await page.getByRole('tab', { name: '레이더' }).click();
  const canvasHost = page.locator('.story-ui-canvas-host');
  await expect(canvasHost).toBeVisible();
  const xssFlag = await page.evaluate(() =>
    Boolean((window as unknown as { __canvasXss?: boolean }).__canvasXss)
  );
  expect(xssFlag).toBe(false);
  await expect(canvasHost.getByText('SECTOR RADAR')).toBeVisible();
  await expect(canvasHost.getByText('Alpha Active')).toBeVisible();
  await canvasHost.getByRole('button', { name: 'Beta' }).click();
  await expect(canvasHost.getByText('Beta Active')).toBeVisible();
  await expect(canvasHost.getByText('Alpha Active')).toBeHidden();
  await canvasHost.getByRole('button', { name: '스캔 실행' }).click();
  await expect(page.getByRole('status')).toContainText('이 장면에서 분기한 뒤 선택할 수 있어요.');
  if (visualReview) {
    await page.screenshot({ path: info.outputPath('story-ui-canvas-and-core.png') });
  }
});

test('legacy <a2ui> blocks render a safe collapsed fallback without crashing', async ({ page }) => {
  const legacySource = {
    id: 'legacy-source',
    chatId: 'chat',
    parentRevision: null,
    runId: 'run',
    text: '앞 산문입니다.\n\n<a2ui>\nroot = Text("구버전 블록")\n</a2ui>\n\n뒤 산문입니다.',
    hash: 'hash-legacy',
  };
  await page.goto(origin);
  await page.evaluate(async (source) => {
    const path = '/tests/fixtures/story-ui.tsx';
    await (await import(path)).mountReader(document.getElementById('mount'), source, []);
  }, legacySource);
  await expect(page.getByText('앞 산문입니다.')).toBeVisible();
  await expect(page.getByText('뒤 산문입니다.')).toBeVisible();
  await expect(page.locator('.story-ui-legacy')).toBeVisible();
  await page.locator('.story-ui-legacy > summary').click();
  await expect(page.locator('.story-ui-legacy pre')).toContainText('구버전 블록');
});

test('DirectingPanel applies storyUi.boardCss immediately and ThemeSettings separates Story UI-only themes', async ({
  page,
  request,
}) => {
  const { normalizeStoryUiOutput } = await import('../server/story/story-ui.js');
  const { nativeContent } = await import('./fixtures/native-content.js');
  const { navigationAction, selectSettingsSection } = await import('./ui-navigation.js');
  const opening = normalizeStoryUiOutput(`현황 브리핑입니다.

<story-ui pin="status">
  <Frame title="관제 현황" kind="system">
    <Stat label="신호" value="정상" />
  </Frame>
</story-ui>`);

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

test('all 6 built-in styles preserve contrast in light and dark modes with clean cards and terminal headers', async ({
  page,
}, info) => {
  const sample = `<story-ui>
  <Frame title="왕국 기록" subtitle="제3장" kind="app">
    <Text>본문 텍스트</Text>
    <Row>
      <Card><Text>기본 카드</Text></Card>
      <Card surface="outline"><Text>외곽선 카드</Text></Card>
    </Row>
  </Frame>
</story-ui>`;
  const terminal = `<story-ui>
  <Frame title="SYS.LOG" subtitle="OK" kind="terminal">
    <Text>READY</Text>
  </Frame>
</story-ui>`;

  const styles = ['default', 'modern', 'editorial', 'east-asian', 'tactical', 'neon'] as const;
  await page.setViewportSize({ width: 1080, height: 900 });
  await page.goto(origin);
  await page.evaluate(
    async ({ sampleMarkup, terminalMarkup, styleList }) => {
      const path = '/tests/fixtures/story-ui.tsx';
      const mod = await import(path);
      const mount = document.getElementById('mount')!;
      for (const style of styleList) {
        const div = document.createElement('div');
        div.id = `style-${style}`;
        mount.append(div);
        await mod.mountGallery(div, [sampleMarkup, terminalMarkup], style);
      }
    },
    { sampleMarkup: sample, terminalMarkup: terminal, styleList: styles }
  );

  for (const style of styles) {
    const title = page.locator(`#style-${style} .story-ui-frame-title`).first();
    await expect(title).toBeVisible();
    const colors = await title.evaluate((el) => {
      const head = el.closest('.story-ui-frame-head')!;
      return {
        titleColor: getComputedStyle(el).color,
        headBg: getComputedStyle(head).backgroundColor,
      };
    });
    expect(colors.titleColor, `${style} header contrast`).not.toBe(colors.headBg);
  }

  const neonOutline = page.locator('#style-neon .story-ui-card[data-surface="outline"]');
  await expect(neonOutline).toBeVisible();
  await expect(neonOutline).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  if (visualReview) {
    await page.screenshot({
      path: info.outputPath('story-ui-6-styles-light.png'),
      fullPage: true,
    });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await page.screenshot({
      path: info.outputPath('story-ui-6-styles-dark.png'),
      fullPage: true,
    });
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme;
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
  await expect(preview.locator('.story-ui-message').first()).toBeVisible();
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
      '@keyframes cardPulse { 0% { opacity: 0.7; } 100% { opacity: 1; } }\n& { --story-paper: light-dark(#f6f2e8, #191d24); --story-ink: light-dark(#1f1d19, #edeae2); }\n.story-ui-notice { animation: cardPulse 1s infinite; }'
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
  const noticeAnimCount = await preview
    .locator('.story-ui-notice')
    .evaluate((el) => el.getAnimations().length);
  expect(noticeAnimCount).toBeGreaterThanOrEqual(1);

  const noteTab = preview.getByRole('tab', { name: '수첩', exact: true });
  await noteTab.click();
  await expect(noteTab).toHaveAttribute('aria-selected', 'true');
  await noteTab.press('ArrowLeft');
  await expect(preview.getByRole('tab', { name: '지도', exact: true })).toHaveAttribute(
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

test('authored packageStart with raw <story-ui> compiles on storyUi chats, previews in PackageStartPicker, exposes pinned board, and runs roll', async ({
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

<story-ui pin="status">
  <Frame title="{{char}} 현황" subtitle="동행: {{user}}" kind="system">
    <Image src="{{img::mira_smile}}" alt="{{char}} 초상화" />
    <Text>초기 소지금: {{getvar::gold}}G</Text>
    <Button action="roll" roll="1d20">주사위 굴리기</Button>
  </Frame>
</story-ui>`;

  const altGreeting = `등대 꼭대기에서 부는 바닷바람이 차갑습니다.

<story-ui pin="status">
  <Frame title="등대 경보" kind="system">
    <Text>대체 도입문으로 전환됐어요, {{user}}.</Text>
    <Button action="roll" roll="1d20">주사위 굴리기</Button>
  </Frame>
</story-ui>`;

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

test('sanitizes untrusted CSS and external URLs across Risu messages, ThemeFrame, and Story UI', async ({
  page,
}) => {
  await page.goto(origin);
  const result = await page.evaluate(async () => {
    const risuMessagePath = '/web/features/reader/risu-message.ts';
    const storyUiThemePath = '/web/features/reader/story-ui-theme.ts';
    const themeFramePath = '/web/features/settings/ThemeFrame.tsx';
    const { prepareRisuMessage } = await import(risuMessagePath);
    const { scopedStoryBoardCss, scopedStoryUiCss } = await import(storyUiThemePath);
    const { parseThemeTemplate } = await import(themeFramePath);

    const prepared = prepareRisuMessage(
      [
        '<style>',
        '@import url("https://evil.invalid/import.css");',
        '.leak { color: green; background-image: url("https://evil.invalid/bg.png"); }',
        '.safe { background-image: url("/api/assets/local_img_1"); }',
        '</style>',
        '<img id="bad-img" src="https://evil.invalid/img.png" srcset="https://evil.invalid/s.png 1x, /api/assets/local_img_1 2x">',
        '<img id="good-img" src="/api/package-image-blobs/blob_1">',
        '<img id="data-img" src="data:image/png;base64,iVBORw0KGgo=">',
        '<video id="bad-vid" poster="https://evil.invalid/poster.png" src="https://evil.invalid/v.mp4"></video>',
        '<div id="styled" style="color: blue; background-image: url(https://evil.invalid/inline.png)">ok</div>',
      ].join('\n'),
      '@import "https://evil.invalid/extra.css"; .extra { color: red; background: url("https://evil.invalid/x.png"); }'
    );

    const parsedTheme = parseThemeTemplate(
      [
        '<style>@import url("https://evil.invalid/t.css"); .frame { color: purple; background: url("https://evil.invalid/t.png"); } .ok { background: url("/api/theme-assets/hash_1"); }</style>',
        '<img id="theme-bad" src="https://evil.invalid/theme.png">',
        '<img id="theme-good" src="/api/theme-assets/hash_1">',
        '<slot name="request"></slot><slot name="heading"></slot><slot name="body"></slot><slot name="actions"></slot>',
      ].join('')
    );
    const themeWrap = document.createElement('div');
    themeWrap.append(parsedTheme.fragment);

    const boardCss = scopedStoryBoardCss(
      '@import url("https://evil.invalid/b.css"); .b { color: teal; background: url("https://evil.invalid/b.png"); } .ok { background: url("/api/illustration-images/ill_1"); }',
      'board-1'
    );
    const uiCss = scopedStoryUiCss(
      '@import "https://evil.invalid/u.css"; .u { color: navy; background: url("https://evil.invalid/u.png"); } .ok { background: url("/api/fonts/font_1/file"); }',
      'ui-1'
    );

    return {
      risuHtml: prepared.html,
      risuCss: prepared.css,
      themeHtml: themeWrap.innerHTML,
      themeStrippedCount: parsedTheme.strippedCount,
      boardCss,
      uiCss,
    };
  });

  expect(result.risuHtml).not.toContain('evil.invalid');
  expect(result.risuHtml).not.toContain('@import');
  expect(result.risuHtml).toContain('color: green');
  expect(result.risuHtml).toContain('/api/assets/local_img_1');
  expect(result.risuHtml).toContain('/api/package-image-blobs/blob_1');
  expect(result.risuHtml).toContain('data:image/png;base64,iVBORw0KGgo=');
  expect(result.risuHtml).toContain('color: blue');
  expect(result.risuCss).not.toContain('evil.invalid');
  expect(result.risuCss).not.toContain('@import');
  expect(result.risuCss).toContain('color: red');

  expect(result.themeHtml).not.toContain('evil.invalid');
  expect(result.themeHtml).not.toContain('@import');
  expect(result.themeHtml).toContain('color: purple');
  expect(result.themeHtml).toContain('/api/theme-assets/hash_1');
  expect(result.themeStrippedCount).toBeGreaterThan(0);

  expect(result.boardCss).not.toContain('evil.invalid');
  expect(result.boardCss).not.toContain('@import');
  expect(result.boardCss).toContain('color: teal');
  expect(result.boardCss).toContain('/api/illustration-images/ill_1');

  expect(result.uiCss).not.toContain('evil.invalid');
  expect(result.uiCss).not.toContain('@import');
  expect(result.uiCss).toContain('color: navy');
  expect(result.uiCss).toContain('/api/fonts/font_1/file');
});

test('RisuAI card with external CSS and image URLs triggers zero cross-origin requests under strict CSP', async ({
  page,
  request,
}) => {
  const { createServer } = await import('node:http');
  const receivedCanaryRequests: string[] = [];
  const canaryServer = createServer((req, res) => {
    receivedCanaryRequests.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('canary');
  });
  await new Promise<void>((resolve) => canaryServer.listen(0, '127.0.0.1', resolve));
  const address = canaryServer.address();
  const canaryOrigin =
    typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : '';

  try {
    const docRes = await request.get('/');
    expect(docRes.status()).toBe(200);
    const csp = docRes.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain("media-src 'self' blob:");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("form-action 'self'");

    const firstMes = [
      '<style>',
      `@import url("${canaryOrigin}/css-import-canary.css");`,
      `.canary-box { width: 16px; height: 16px; background-image: url("${canaryOrigin}/css-bg-canary.png"); color: rgb(20, 120, 80); }`,
      '</style>',
      '<div class="canary-box">canary</div>',
      `<img src="${canaryOrigin}/img-canary.png" alt="canary">`,
    ].join('\n');

    const { nativeContent } = await import('./fixtures/native-content.js');
    const createdBot = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title: 'CSP Canary Bot',
        description: 'Canary card',
        text: 'Canary body',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent(
          {
            name: 'CSP Canary Bot',
            description: 'Canary card',
            first_mes: firstMes,
          },
          { id: 'csp-canary-bot' }
        ),
      },
    });
    expect(createdBot.ok(), await createdBot.text()).toBe(true);
    const bot = (await createdBot.json()) as {
      id: string;
      revision: number;
      package?: { starts?: { id: string }[] };
    };

    const chatRes = await request.post('/api/chats', {
      data: { botId: bot.id, title: 'CSP Canary Chat' },
    });
    expect(chatRes.ok(), await chatRes.text()).toBe(true);
    const chat = (await chatRes.json()) as { id: string; settingsRevision: number };
    const profile = (await (await request.get(`/api/chats/${chat.id}/profile`)).json()) as {
      revision: number;
    };

    const startRes = await request.post(`/api/chats/${chat.id}/package-start`, {
      data: {
        packageId: bot.id,
        packageRevision: bot.revision,
        startId: bot.package?.starts?.[0]?.id,
        expectedSettingsRevision: chat.settingsRevision,
        expectedProfileRevision: profile.revision,
        idempotencyKey: 'csp-canary-start',
      },
    });
    expect(startRes.ok(), await startRes.text()).toBe(true);

    await page.goto(`/?chat=${encodeURIComponent(chat.id)}`);
    await expect(page.getByTestId('source-text')).toContainText('canary');
    await page.waitForTimeout(300);

    expect(receivedCanaryRequests).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => canaryServer.close(() => resolve()));
  }
});
