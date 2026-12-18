import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
} from './fixtures/browser-viewports.js';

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

test('QuickJS-NG Web Worker renderView, persistent chrome dock drawer, hover SFX, Turn-0 launcher switch with state preservation, 0-LLM script actions, and Studio validation', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `309호 철문 런처 E2E ${suffix}`;

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '만화경 309호 동아리실의 철문 앞에서 시작하는 이야기.';
  work.worldMd = '별관 3층 309호.';
  work.controls = [
    {
      id: 'hardMode',
      label: '하드 모드',
      type: 'boolean',
      default: false,
      intent: '긴장감과 돌발 사건을 강화한다.',
    },
  ];
  work.openings = [
    {
      id: 'door-309',
      title: '309호 철문 앞',
      textMd: '복도 끝에 309호 철문이 서 있다.\n\n<ui:door-launcher />',
    },
    {
      id: 'room-club',
      title: '동아리실 내부',
      textMd: '철문이 열리고 동아리실 안쪽이 드러났다.',
    },
  ];
  work.views = [
    {
      tag: 'door-launcher',
      title: '309호 철문 런처',
      placement: 'block',
      includeInPrompt: false,
    },
    {
      tag: 'keychain',
      title: '열쇠고리 서랍장',
      placement: 'dock',
      dock: {
        label: '열쇠고리',
        icon: 'key',
        badgeStateKey: 'items',
        presentation: 'drawer',
        position: 'bottom-right',
        order: 1,
      },
      includeInPrompt: false,
    },
  ];
  work.scripts = {
    entry: 'main.ts',
    modules: [
      {
        id: 'main.ts',
        language: 'ts',
        source: `export function onAction(ctx: ActionContext) {
  if (ctx.action.name === 'addCharm') {
    ctx.appendState('items', { id: 'charm-1', name: '행운의 부적' }, { dedupeBy: 'id' });
    ctx.notify('열쇠고리에 행운의 부적을 달았어요.');
    return;
  }
  if (ctx.action.name === 'openDoor') {
    ctx.setControl('hardMode', true);
    ctx.setState('roomKey', '309');
    ctx.selectOpening('room-club');
    ctx.notify('309호 철문을 열었어요.');
  }
}

export function renderView(ctx: RenderViewContext) {
  if (ctx.tag === 'door-launcher') {
    const canSwitch = ctx.meta.canChangeOpening;
    return {
      html: \`<div class="launcher">
        <strong class="title">309호 철문 런처</strong>
        <span class="status">모드: \${ctx.controls.hardMode ? '하드' : '일반'}</span>
        <div class="btns">
          <button type="button" data-ui-hover-sfx="door_tick" data-ui-open-dock="keychain">열쇠고리 열기</button>
          <button type="button" data-ui-script="openDoor" \${canSwitch ? '' : 'disabled'}>309호 철문 열기</button>
        </div>
      </div>\`,
      css: \`@container (width < 480px) { .btns { flex-direction: column; } }
.launcher { padding: 12px; border: 1px solid var(--_cv-border); border-radius: 10px; background: var(--_cv-surface); display: grid; gap: 8px; }
.btns { display: flex; gap: 8px; }\`,
    };
  }
  if (ctx.tag === 'keychain') {
    const items = Array.isArray(ctx.state.items) ? (ctx.state.items as { id: string; name: string }[]) : [];
    const roomKey = String(ctx.state.roomKey ?? '미보유');
    const itemsHtml = items.length
      ? items.map((it) => \`<li>\${ctx.escapeHtml(it.name)}</li>\`).join('')
      : '<li>비어 있음</li>';
    return {
      html: \`<div class="drawer-root">
        <svg class="badge-svg" viewBox="0 0 80 24" width="80" height="24">
          <defs>
            <linearGradient id="kgrad"><stop offset="0%" stop-color="#c97d32" /><stop offset="100%" stop-color="#f2c46d" /></linearGradient>
            <marker id="karrow" markerWidth="6" markerHeight="6"><path d="M0,0 L6,3 L0,6 Z" /></marker>
          </defs>
          <rect width="80" height="24" rx="6" fill="url(#kgrad)" marker-end="url(#karrow)" />
        </svg>
        <div role="tablist" class="tabs">
          <button type="button" data-ui-tab="key:items" data-active>소지품</button>
          <button type="button" data-ui-tab="key:status">상태</button>
        </div>
        <section data-ui-tab-group="key" data-ui-tab-panel="items">
          <ul class="item-list">\${itemsHtml}</ul>
          <button type="button" data-ui-script="addCharm">부적 추가 (0토큰)</button>
        </section>
        <section data-ui-tab-group="key" data-ui-tab-panel="status" hidden>
          <p class="room-key-val">보유 열쇠: \${ctx.escapeHtml(roomKey)}</p>
          <p class="hard-val">하드 모드: \${ctx.controls.hardMode ? 'ON' : 'OFF'}</p>
        </section>
      </div>\`,
      css: \`.drawer-root { display: grid; gap: 10px; } .tabs { display: flex; gap: 6px; }\`,
    };
  }
  return null;
}

export function renderOpening(ctx: RenderOpeningContext) {
  if (ctx.opening.id === 'room-club') {
    const mode = ctx.controls.hardMode ? '[하드]' : '[일반]';
    const key = ctx.state.roomKey ? \`열쇠:\${ctx.state.roomKey}\` : '열쇠:없음';
    return \`\${mode} \${ctx.opening.textMd} (\${key})\`;
  }
  return ctx.opening.textMd;
}`,
      },
    ],
  };

  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: 'QuickJS-NG Wasm + 상시 독 + 0턴 런처 전환 E2E',
    work,
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const runRequests: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chats\/[^/]+\/runs$/u.test(req.url())) {
      runRequests.push(req.url());
    }
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 860 });
  await page.goto('/');

  // Capture uimori:work-audio commands dispatched by hover SFX
  await page.evaluate(() => {
    const log: unknown[] = [];
    (window as unknown as { __audioEvents?: unknown[] }).__audioEvents = log;
    window.addEventListener('uimori:work-audio', (ev) => {
      log.push((ev as CustomEvent).detail);
    });
  });

  const form = await openWorkNewStory(page, workTitle);
  await form.getByRole('button', { name: '채팅 만들기', exact: true }).click();

  // 1. Web Worker QuickJS-NG 0-RTT renderView renders the inline launcher inside Shadow DOM
  const launcherHost = page.locator('[data-custom-view="door-launcher"]').first();
  await expect(launcherHost).toBeVisible();
  await expect(launcherHost).toContainText('309호 철문 런처', { timeout: 10_000 });
  await expect(launcherHost).toContainText('모드: 일반');

  // 2. Hover SFX dispatches work-audio playSfx command
  await launcherHost.getByRole('button', { name: '열쇠고리 열기' }).hover();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __audioEvents?: { track?: string }[] }).__audioEvents ?? []
      )
    )
    .toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'playSfx', track: 'door_tick' })])
    );

  // 3. Inline button opens persistent chrome dock drawer via work-dock-events
  await launcherHost.getByRole('button', { name: '열쇠고리 열기' }).click();
  const dockPanel = page.getByTestId('work-dock-panel-keychain');
  await expect(dockPanel).toBeVisible();
  await expect(dockPanel).toContainText('비어 있음', { timeout: 10_000 });

  // Verify safe procedural SVG (<marker> + fill="url(#kgrad)") mounted in Shadow DOM
  const svgValid = await dockPanel.evaluate((el) => {
    const host = el.querySelector('[data-custom-view="keychain"]');
    const shadow = host?.shadowRoot;
    const rect = shadow?.querySelector('svg rect');
    const marker = shadow?.querySelector('svg marker');
    return Boolean(rect && marker && rect.getAttribute('fill') === 'url(#kgrad)');
  });
  expect(svgValid).toBe(true);

  // 4. 0-LLM script onAction inside persistent dock updates state + FAB badge live without closing drawer
  await dockPanel.getByRole('button', { name: '부적 추가 (0토큰)' }).click();
  await expect(dockPanel).toContainText('행운의 부적');
  const dockFab = page.getByTestId('work-dock-fab-keychain');
  await expect(dockFab).toContainText('1');

  // Close drawer, then trigger Turn-0 opening switch from launcher
  await dockPanel.getByRole('button', { name: '닫기' }).click();
  await expect(dockPanel).toBeHidden();

  await launcherHost.getByRole('button', { name: '309호 철문 열기' }).click();

  // 5. Opening switches to room-club with freshly chosen hardMode=true + roomKey=309 preserved!
  const reader = page.locator('section.reader');
  await expect(reader).toContainText('[하드] 철문이 열리고 동아리실 안쪽이 드러났다. (열쇠:309)', {
    timeout: 10_000,
  });

  // Zero paid LLM runs were created during all 0-LLM interactions & opening switch!
  expect(runRequests).toEqual([]);

  // 6. Reload page and verify state, controls, opening, and dock FAB badge persist!
  await page.reload();
  await expect(page.locator('section.reader')).toContainText(
    '[하드] 철문이 열리고 동아리실 안쪽이 드러났다. (열쇠:309)',
    { timeout: 10_000 }
  );
  await expect(page.getByTestId('work-dock-fab-keychain')).toContainText('1');
  await page.getByTestId('work-dock-fab-keychain').click();
  const reopenedDock = page.getByTestId('work-dock-panel-keychain');
  await expect(reopenedDock).toContainText('행운의 부적', { timeout: 10_000 });
  await reopenedDock.getByRole('button', { name: '상태' }).click();
  await expect(reopenedDock).toContainText('보유 열쇠: 309');
  await expect(reopenedDock).toContainText('하드 모드: ON');
  await reopenedDock.getByRole('button', { name: '닫기' }).click();

  // 7. Studio Scripts tab validates TS syntax & displays detected hook badges
  const libraryEditor = await openLibrary(page);
  await libraryEditor.getByLabel('서재 검색', { exact: true }).fill(workTitle);
  await libraryEditor.locator('.library-open-content', { hasText: workTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: '커스텀 뷰와 미디어' }).click();
  await studio.getByRole('radio', { name: /스크립트/ }).click();
  await studio.getByTestId('validate-work-scripts-btn').click();
  await expect(studio).toContainText('스크립트 구문과 모듈 연결이 정상이에요.');
  await expect(studio).toContainText('onAction');
  await expect(studio).toContainText('renderView');
  await expect(studio).toContainText('renderOpening');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('dock FAB clears expanding mobile composer, supports custom Shadow DOM trigger, auto position, drag edge-snap persistence, and frameless panel chrome', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `결계 인장 독 검증 ${suffix}`;

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '환상향 결계 인장 테스트.';
  work.worldMd = '하쿠레이 신사.';
  work.openings = [
    {
      id: 'spring-shrine',
      title: '봄 신사',
      textMd: '벚꽃 잎이 툇마루 위로 천천히 내려앉았다.',
    },
  ];
  work.views = [
    {
      tag: 'barrier-seal',
      title: '결계 인장',
      placement: 'dock',
      dock: {
        label: '결계 인장',
        icon: 'compass',
        badgeStateKey: 'unreadDispatches',
        presentation: 'drawer',
        position: 'auto',
        chrome: 'frameless',
        customTrigger: true,
        order: 10,
      },
      includeInPrompt: false,
    },
  ];
  work.scripts = {
    entry: 'main.ts',
    modules: [
      {
        id: 'main.ts',
        language: 'ts',
        source: `export function renderView(ctx: RenderViewContext) {
  if (ctx.tag !== 'barrier-seal') return null;
  if (ctx.surface === 'trigger') {
    return {
      html: '<div class="seal-orb"><svg viewBox="0 0 36 36" width="32" height="32"><circle cx="18" cy="18" r="16" fill="#b52429" stroke="#e6c67e" stroke-width="2" /></svg></div>',
      css: '.seal-orb { width: 48px; height: 48px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; background: #8f191e; border: 1.5px solid #e6c67e; }',
    };
  }
  return {
    html: '<div class="seal-card"><header class="seal-head"><strong>환상향 결계 인장</strong><button type="button" class="seal-x" data-ui-close-dock="barrier-seal" aria-label="인장 닫기">×</button></header><div class="seal-body">결계가 안정되어 있습니다.</div></div>',
    css: '.seal-card { display: grid; } .seal-head { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; background: #2b1618; color: #fffaf0; } .seal-body { padding: 14px; }',
  };
}`,
      },
    ],
  };

  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: '모바일 입력창 회피, 드래그 스냅, 커스텀 트리거, 프레임리스 독 E2E',
    work,
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Desktop: position="auto" puts custom trigger at top-right, custom Shadow DOM SVG mounts
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const form = await openWorkNewStory(page, workTitle);
  await form.getByRole('button', { name: '채팅 만들기', exact: true }).click();

  const fab = page.getByTestId('work-dock-fab-barrier-seal');
  await expect(fab).toBeVisible({ timeout: 10_000 });
  await expect(fab).toHaveAttribute('data-custom-trigger', 'true', { timeout: 10_000 });

  const desktopPlacement = await page.evaluate(() => {
    const group = document.querySelector<HTMLElement>('.work-dock-fab-group');
    const stage = document.querySelector<HTMLElement>('.reader-stage');
    const triggerHost = document.querySelector<HTMLElement>(
      '[data-custom-view-trigger="barrier-seal"]'
    );
    const svgCircle = triggerHost?.shadowRoot?.querySelector('svg circle');
    if (!group || !stage) return null;
    const g = group.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    return {
      position: group.dataset.position,
      hasSvg: Boolean(svgCircle),
      topOffset: g.top - s.top,
      rightOffset: s.right - g.right,
    };
  });
  expect(desktopPlacement?.position).toBe('top-right');
  expect(desktopPlacement?.hasSvg).toBe(true);
  expect(desktopPlacement!.topOffset).toBeGreaterThanOrEqual(8);
  expect(desktopPlacement!.topOffset).toBeLessThan(80);
  expect(desktopPlacement!.rightOffset).toBeGreaterThanOrEqual(8);

  // Opening frameless panel hides FAB visually, omits redundant host header, and closes via internal [data-ui-close-dock]
  await fab.click();
  const panel = page.getByTestId('work-dock-panel-barrier-seal');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-chrome', 'frameless');
  await expect(panel).toContainText('결계가 안정되어 있습니다.', { timeout: 10_000 });
  await expect(panel.locator('.work-dock-header')).toHaveCount(0);
  await expect(panel.locator('.work-dock-floating-controls')).toHaveCount(0);
  const groupOpenAttr = await page.locator('.work-dock-fab-group').getAttribute('data-dock-open');
  expect(groupOpenAttr).toBe('true');

  // Close using work's own internal data-ui-close-dock button inside Shadow DOM
  await panel.getByRole('button', { name: '인장 닫기' }).click();
  await expect(panel).toBeHidden();

  // 2. Mobile: position="auto" switches to bottom-right AND never overlaps growing multiline composer
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await expect(fab).toBeVisible();

  const checkClearsComposer = async () => {
    const rects = await page.evaluate(() => {
      const fabEl = document.querySelector<HTMLElement>(
        '[data-testid="work-dock-fab-barrier-seal"]'
      );
      const composerEl = document.querySelector<HTMLElement>('.composer-dock');
      const stageEl = document.querySelector<HTMLElement>('.reader-stage');
      if (!fabEl || !composerEl || !stageEl) return null;
      const f = fabEl.getBoundingClientRect();
      const c = composerEl.getBoundingClientRect();
      const s = stageEl.getBoundingClientRect();
      return {
        fabBottom: f.bottom,
        fabTop: f.top,
        composerTop: c.top,
        stageTop: s.top,
        stageBottom: s.bottom,
      };
    });
    expect(rects).not.toBeNull();
    expect(rects!.fabBottom).toBeLessThanOrEqual(rects!.composerTop + 1);
    expect(rects!.fabTop).toBeGreaterThanOrEqual(rects!.stageTop - 1);
  };

  await checkClearsComposer();

  // Type 8 lines into the mobile composer to grow it significantly
  const composerInput = page.locator('.composer textarea');
  await composerInput.fill(
    Array.from({ length: 8 }, (_, i) => `모바일 장문 입력 줄 테스트 ${i + 1} 가나다라마바사`).join(
      '\n'
    )
  );
  await checkClearsComposer();

  // 3. Drag FAB across to the left edge -> snaps to left & persists across reload
  const fabBox = await fab.boundingBox();
  expect(fabBox).not.toBeNull();
  const startX = fabBox!.x + fabBox!.width / 2;
  const startY = fabBox!.y + fabBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(48, Math.max(140, startY - 120), { steps: 10 });
  await page.mouse.up();

  // Must not open panel on drag, and must snap to left edge
  await expect(panel).toBeHidden();
  const snappedGroup = page.locator('.work-dock-fab-group[data-anchored="true"]');
  await expect(snappedGroup).toHaveAttribute('data-edge', 'left');

  // Reload and confirm persisted left-edge anchor still clears composer
  await page.reload();
  await expect(fab).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.work-dock-fab-group[data-anchored="true"]')).toHaveAttribute(
    'data-edge',
    'left'
  );
  await checkClearsComposer();

  // Home key resets dragged position back to work default
  await fab.focus();
  await page.keyboard.press('Home');
  await expect(page.locator('.work-dock-fab-group[data-anchored="true"]')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
