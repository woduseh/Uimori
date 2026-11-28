import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { expect, test, type Page, type Request, type Route } from './fixtures/browser-test.js';
import { emptyTheme } from '../core/themes.js';
import type { ThemeCatalog } from '../core/themes.js';
import type { Chat } from '../core/types.js';
import { postFixtureChat } from './fixtures/chat.js';
import { restoreGlobalThemeSelection } from './fixtures/theme-selection.js';
import { visualReview } from './fixtures/visual-review.js';
import { navigationAction, selectSettingsSection } from './ui-navigation.js';

type WriteLog = Window & { settingWrites: string[] };

const presentationKeys = [
  'uimori:theme',
  'uimori:font',
  'uimori:font-size',
  'uimori:reading-width',
  'uimori:readability',
  'uimori:reading-language',
  'uimori:response-display',
  'uimori:enter-send',
  'uimori:sidebar-width',
  'uimori:sidebar-collapsed',
  'uimori:scene-navigator',
  'uimori:illustrations-collapsed',
  'uimori:panel-width',
];
const settingEndpoints =
  /^\/api\/(?:themes\/(?:selection|background)|font-preferences|fonts|palettes|illustration-presets\/selection|resources\/save)/u;

async function recordSettingWrites(page: Page) {
  const requests: string[] = [];
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (entry.method() !== 'GET' && settingEndpoints.test(path))
      requests.push(`${entry.method()} ${path}`);
  });
  await page.addInitScript((keys) => {
    const log = window as unknown as WriteLog;
    log.settingWrites = [];
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (this === window.localStorage && keys.includes(key)) log.settingWrites.push(key);
      return write.call(this, key, value);
    };
  }, presentationKeys);
  return {
    requests,
    storage: () => page.evaluate(() => (window as unknown as WriteLog).settingWrites),
  };
}

async function openSettings(page: Page, section: string) {
  await navigationAction(page, '설정');
  await selectSettingsSection(page, section);
}

test('SETSYNC01 opening a tab writes no settings, and per-browser reading choices follow in other tabs', async ({
  page,
  context,
}) => {
  await page.goto('/');
  await openSettings(page, '일반');
  const mode = page.getByLabel('앱 화면 테마', { exact: true });
  const font = page.getByLabel('본문 글꼴', { exact: true });
  await mode.selectOption('dark');
  await font.selectOption('serif');
  await page.evaluate(() => localStorage.setItem('uimori:font-size', '99'));

  const other = await context.newPage();
  try {
    const writes = await recordSettingWrites(other);
    await other.goto('/');
    await expect(other.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(other.locator('html')).toHaveAttribute('data-reading-font', 'serif');
    await expect(other.locator('html')).toHaveAttribute('data-uimori-theme', /.+/u);
    expect(await writes.storage()).toEqual([]);
    expect(writes.requests).toEqual([]);
    expect(await other.evaluate(() => localStorage.getItem('uimori:font-size'))).toBe('99');

    await mode.selectOption('light');
    await font.selectOption('sans');
    await expect(other.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(other.locator('html')).toHaveAttribute('data-reading-font', 'sans');
    await openSettings(other, '일반');
    await expect(other.getByLabel('앱 화면 테마', { exact: true })).toHaveValue('light');
    await expect(other.getByLabel('본문 글꼴', { exact: true })).toHaveValue('sans');
    expect(await writes.storage()).toEqual([]);
    expect(writes.requests).toEqual([]);
  } finally {
    await other.close();
    await mode.selectOption('system');
    await page.evaluate(() => localStorage.removeItem('uimori:font-size'));
  }
});

test('SETSYNC02 theme and font changes reach another open tab through the live stream and keep its unsaved theme draft', async ({
  page,
  context,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const baseline = ((await (await request.get('/api/themes')).json()) as ThemeCatalog).preferences;
  const other = await context.newPage();
  await other.setViewportSize({ width: 1440, height: 1000 });
  try {
    await page.goto('/');
    await openSettings(page, '테마와 색상');
    await page.getByRole('button', { name: '기본 테마 적용', exact: true }).click();

    await other.goto('/');
    await expect(other.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:forest');
    await openSettings(other, '테마와 색상');
    const advanced = other.locator('.theme-advanced:not([open]) > summary');
    if (await advanced.isVisible()) await advanced.click();
    await other.getByRole('button', { name: '복제해서 꾸미기', exact: true }).first().click();
    const draftName = other.getByLabel('테마 이름', { exact: true });
    await draftName.fill('다른 탭의 미저장 초안');

    await page.getByRole('button', { name: '편지지 테마 적용', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:letter');
    await expect(other.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:letter');
    await expect(draftName).toHaveValue('다른 탭의 미저장 초안');

    const title = `Synced elsewhere ${Date.now()}`;
    const saved = await request.post('/api/resources/save', {
      data: { kind: 'theme', model: emptyTheme(title) },
    });
    expect(saved.ok()).toBe(true);
    await expect(
      other.getByRole('button', { name: `${title} 테마 적용`, exact: true })
    ).toBeVisible();
    await expect(draftName).toHaveValue('다른 탭의 미저장 초안');
    const theme = (await saved.json()).saved;
    await request.delete(`/api/themes/${theme.id}`, {
      data: { expectedRevision: theme.revision },
    });

    const fontRead = other.waitForRequest(
      (entry) => entry.method() === 'GET' && new URL(entry.url()).pathname === '/api/fonts'
    );
    const { preferences } = await (await request.get('/api/fonts')).json();
    const selected = await request.put('/api/font-preferences', {
      data: {
        expectedRevision: preferences.revision,
        appFontId: preferences.appFontId,
        readerFontId: preferences.readerFontId,
      },
    });
    expect(selected.ok()).toBe(true);
    await fontRead;
  } finally {
    await other.close();
    await restoreGlobalThemeSelection(request, baseline);
  }
});

test('SETSYNC03 a chat deleted outside this tab leaves its chat list through the live stream', async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const kept = (await (
    await postFixtureChat(request, { data: { title: `남는 채팅 ${stamp}` } })
  ).json()) as Chat;
  const doomed = (await (
    await request.post('/api/chats', {
      data: { title: `바깥에서 지운 채팅 ${stamp}`, botId: kept.botId },
    })
  ).json()) as Chat;
  let listReads = 0;
  let failNextRead = false;
  let failedReads = 0;
  await page.route('**/api/chats', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    listReads++;
    if (!failNextRead) return route.continue();
    failNextRead = false;
    failedReads++;
    return route.fulfill({ status: 503, json: { code: 'SYNTHETIC_UNAVAILABLE' } });
  });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/?chat=${kept.id}`);
    await expect(page.getByText(doomed.title, { exact: true }).first()).toBeVisible();
    await expect.poll(() => listReads).toBeGreaterThanOrEqual(2);
    await page.waitForLoadState('networkidle');

    failNextRead = true;
    expect((await request.delete(`/api/chats/${doomed.id}`)).ok()).toBe(true);
    await expect(page.getByText(doomed.title, { exact: true })).toHaveCount(0);
    expect(failedReads).toBe(1);
    await expect(page.getByText(kept.title, { exact: true }).first()).toBeVisible();
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('SETSYNC04 a helper or MCP switch saves at once, reaches another open tab and leaves a 역할별 모델 draft saveable', async ({
  page,
  context,
  request,
}, info) => {
  const permissions = async () => (await request.get('/api/agent-permissions')).json();
  const models = async () => (await request.get('/api/model-workspace')).json();
  const { revision: _revision, ...modelsBefore } = await models();
  const other = await context.newPage();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/');
    await openSettings(page, '역할별 모델');
    const timeout = page.getByLabel('도우미 작업 제한 시간 (분)', { exact: true });
    await timeout.fill('77');
    await selectSettingsSection(page, '도우미와 MCP');
    const paid = page.getByRole('switch', { name: '유료 생성 전에 확인', exact: true });
    const deletion = page.getByRole('switch', {
      name: 'MCP에서 삭제도 확인 없이 허용',
      exact: true,
    });
    await expect(paid).not.toBeChecked();
    await expect(deletion).not.toBeChecked();

    await other.goto('/');
    await openSettings(other, '도우미와 MCP');
    const otherDeletion = other.getByRole('switch', {
      name: 'MCP에서 삭제도 확인 없이 허용',
      exact: true,
    });
    await expect(otherDeletion).not.toBeChecked();

    await deletion.check();
    await expect
      .poll(permissions)
      .toEqual({ helperConfirmPaidGeneration: false, mcpAllowDelete: true });
    await expect(otherDeletion).toBeChecked();
    await paid.check();
    await expect
      .poll(permissions)
      .toEqual({ helperConfirmPaidGeneration: true, mcpAllowDelete: true });

    await selectSettingsSection(page, '역할별 모델');
    await expect(timeout).toHaveValue('77');
    await page.getByRole('button', { name: '역할별 모델 설정 저장', exact: true }).click();
    await expect.poll(async () => (await models()).helperTaskTimeoutMinutes).toBe(77);

    await page.reload();
    await openSettings(page, '도우미와 MCP');
    await expect(paid).toBeChecked();
    await expect(deletion).toBeChecked();
    if (visualReview) {
      for (const width of [DESKTOP_WIDTH, MOBILE_WIDTH]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(deletion).toBeVisible();
        await page.screenshot({ path: info.outputPath(`agent-permissions-${width}.png`) });
      }
      await page.getByRole('button', { name: '설정 목록으로', exact: true }).click();
      await page.screenshot({ path: info.outputPath(`settings-menu-${MOBILE_WIDTH}.png`) });
    }
  } finally {
    await other.close();
    await request.put('/api/agent-permissions', {
      data: { helperConfirmPaidGeneration: false, mcpAllowDelete: false },
    });
    await request.put('/api/model-workspace', {
      data: { ...modelsBefore, expectedRevision: (await models()).revision },
    });
  }
});

function heldResponse() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: Request | undefined;
  return {
    fetched: () => held !== undefined,
    async hold(route: Route) {
      const response = await route.fetch();
      held = route.request();
      await released;
      await route.fulfill({ response });
    },
    release,
    async deliver(page: Page) {
      const finished = page.waitForEvent('requestfinished', (entry) => entry === held);
      release();
      await finished;
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
          )
      );
    },
  };
}
const agentSwitches = (page: Page) => ({
  paid: page.getByRole('switch', { name: '유료 생성 전에 확인', exact: true }),
  deletion: page.getByRole('switch', { name: 'MCP에서 삭제도 확인 없이 허용', exact: true }),
});

test('SETSYNC05 a switch is saved when it is clicked, and a held save response neither replays a choice nor touches the other switch', async ({
  page,
  request,
}) => {
  const set = (data: Record<string, boolean>) => request.put('/api/agent-permissions', { data });
  const permissions = async () => (await request.get('/api/agent-permissions')).json();
  const held = heldResponse();
  let saves = 0;
  await set({ helperConfirmPaidGeneration: false, mcpAllowDelete: true });
  await page.route('**/api/agent-permissions', (route) =>
    route.request().method() === 'PUT' && ++saves === 1 ? held.hold(route) : route.continue()
  );
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/');
    await openSettings(page, '도우미와 MCP');
    const { paid, deletion } = agentSwitches(page);
    await expect(deletion).toBeChecked();

    await paid.check();
    await expect.poll(held.fetched).toBe(true);
    await deletion.uncheck();
    await deletion.check();
    await expect.poll(() => saves).toBe(3);
    await expect
      .poll(permissions)
      .toEqual({ helperConfirmPaidGeneration: true, mcpAllowDelete: true });

    await set({ mcpAllowDelete: false });
    await expect(deletion).not.toBeChecked();
    await held.deliver(page);
    await expect(paid).toBeChecked();
    await expect(deletion).not.toBeChecked();
    expect(saves).toBe(3);
    expect(await permissions()).toEqual({
      helperConfirmPaidGeneration: true,
      mcpAllowDelete: false,
    });
  } finally {
    held.release();
    await page.unrouteAll({ behavior: 'wait' });
    await set({ helperConfirmPaidGeneration: false, mcpAllowDelete: false });
  }
});

test('SETSYNC06 a held first read does not undo a newer one, and a later successful read clears a failed save', async ({
  page,
  request,
}) => {
  const set = (data: Record<string, boolean>) => request.put('/api/agent-permissions', { data });
  const held = heldResponse();
  let reads = 0;
  let failSave = false;
  await set({ helperConfirmPaidGeneration: false, mcpAllowDelete: false });
  await page.route('**/api/agent-permissions', (route) => {
    if (route.request().method() === 'GET')
      return ++reads === 1 ? held.hold(route) : route.continue();
    return failSave ? route.abort() : route.continue();
  });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/');
    await openSettings(page, '도우미와 MCP');
    const { paid, deletion } = agentSwitches(page);
    await expect.poll(held.fetched).toBe(true);
    await set({ mcpAllowDelete: true });
    await expect(deletion).toBeChecked();
    await held.deliver(page);
    await expect(deletion).toBeChecked();

    failSave = true;
    await paid.click();
    const failure = page
      .getByRole('tabpanel', { name: '도우미와 MCP', exact: true })
      .getByRole('alert');
    await expect(failure).toBeVisible();
    await expect(paid).not.toBeChecked();
    failSave = false;
    await set({ helperConfirmPaidGeneration: true });
    await expect(paid).toBeChecked();
    await expect(failure).toBeHidden();
  } finally {
    held.release();
    await page.unrouteAll({ behavior: 'wait' });
    await set({ helperConfirmPaidGeneration: false, mcpAllowDelete: false });
  }
});
