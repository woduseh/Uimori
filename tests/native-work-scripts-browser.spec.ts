import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  extractCustomViewTranslatables,
  extractStandaloneCustomViewTag,
  renderNativeWorkCustomViewsGuide,
  scanCustomViewTags,
} from '../core/custom-views.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { visualReview } from './fixtures/visual-review.js';
import { NATIVE_WORK_FORMAT, type Content, type NativeWorkContent } from '../core/product.js';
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

test('QuickJS-NG Web Worker renderView, explicit frameless launcher, persistent stage dock modal via data-ui-open-dock, hover SFX, Turn-0 launcher switch with state preservation, 0-LLM script actions, and Studio validation', async ({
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
      frameless: true,
      includeInPrompt: false,
    },
    {
      tag: 'keychain',
      title: '열쇠고리 서랍장',
      placement: 'stage',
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
      html: \`<button type="button" class="keychain-fab" data-ui-draggable="keychain" data-ui-open-modal="drawer">열쇠고리 <span class="badge">\${items.length}</span></button>
      <dialog class="drawer-dialog" data-ui-modal="drawer" aria-label="열쇠고리 서랍장">
        <div class="drawer-root">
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
          <button type="button" data-ui-close-modal="drawer">닫기</button>
        </div>
      </dialog>\`,
      css: \`.keychain-fab { position: fixed; right: 16px; bottom: 16px; pointer-events: auto; padding: 8px 12px; border-radius: 999px; } .drawer-root { display: grid; gap: 10px; } .tabs { display: flex; gap: 6px; }\`,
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

  // 1. Web Worker QuickJS-NG 0-RTT renderView renders the explicit frameless launcher inside Shadow DOM
  await expect(page.getByTestId('source').first()).toHaveAttribute(
    'data-standalone-launcher',
    'true'
  );
  const launcherHost = page.locator('[data-custom-view="door-launcher"]').first();
  await expect(launcherHost).toBeVisible();
  await expect(launcherHost).toContainText('309호 철문 런처', { timeout: 10_000 });
  await expect(launcherHost).toContainText('모드: 일반');
  if (visualReview) await page.screenshot({ path: test.info().outputPath('native-launcher.png') });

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

  // 3. Inline button opens persistent stage modal via data-ui-open-dock (work-dock-events)
  await launcherHost.getByRole('button', { name: '열쇠고리 열기' }).click();
  const stageHost = page.locator('[data-custom-view="keychain"]');
  const dockDialog = stageHost.locator('dialog[data-ui-modal="drawer"]');
  await expect(dockDialog).toHaveAttribute('open', '');
  await expect(dockDialog).toContainText('비어 있음', { timeout: 10_000 });

  // Verify safe procedural SVG (<marker> + fill="url(#kgrad)") mounted in Shadow DOM
  const svgValid = await stageHost.evaluate((host) => {
    const shadow = host.shadowRoot;
    const rect = shadow?.querySelector('svg rect');
    const marker = shadow?.querySelector('svg marker');
    return Boolean(rect && marker && rect.getAttribute('fill') === 'url(#kgrad)');
  });
  expect(svgValid).toBe(true);
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('native-dock-drawer.png') });

  // 4. 0-LLM script onAction inside persistent stage modal updates state + FAB badge live without closing modal
  await dockDialog.getByRole('button', { name: '부적 추가 (0토큰)' }).click();
  await expect(dockDialog).toContainText('행운의 부적');
  const keychainFab = stageHost.locator('.keychain-fab');
  await expect(keychainFab).toContainText('1');

  // Close dialog, then trigger Turn-0 opening switch from launcher
  await dockDialog.getByRole('button', { name: '닫기' }).click();
  await expect(dockDialog).not.toHaveAttribute('open', '');

  await launcherHost.getByRole('button', { name: '309호 철문 열기' }).click();

  // 5. Opening switches to room-club with freshly chosen hardMode=true + roomKey=309 preserved!
  const reader = page.locator('section.reader');
  await expect(reader).toContainText('[하드] 철문이 열리고 동아리실 안쪽이 드러났다. (열쇠:309)', {
    timeout: 10_000,
  });

  // Zero paid LLM runs were created during all 0-LLM interactions & opening switch!
  expect(runRequests).toEqual([]);

  // 6. Reload page and verify state, controls, opening, and stage FAB badge persist!
  await page.reload();
  await expect(page.locator('section.reader')).toContainText(
    '[하드] 철문이 열리고 동아리실 안쪽이 드러났다. (열쇠:309)',
    { timeout: 10_000 }
  );
  const reloadedStage = page.locator('[data-custom-view="keychain"]');
  await expect(reloadedStage.locator('.keychain-fab')).toContainText('1');
  await reloadedStage.locator('.keychain-fab').click();
  const reopenedDock = reloadedStage.locator('dialog[data-ui-modal="drawer"]');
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

test('stage layer traps custom floating UI inside reader-stage, opens Top Layer dialog, and persists flush drag edge-snap', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `결계 인장 스테이지 검증 ${suffix}`;

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '환상향 결계 인장 스테이지 레이어 테스트.';
  work.worldMd = '하쿠레이 신사.';
  work.openings = [
    {
      id: 'spring-shrine',
      title: '봄 신사',
      textMd: '벚꽃 잎이 툇마루 위로 천천히 내려앉았다.\n\n<ui:opener-bridge />',
    },
  ];
  work.views = [
    {
      tag: 'opener-bridge',
      title: '본문 브리지',
      placement: 'block',
      includeInPrompt: false,
    },
    {
      tag: 'barrier-stage',
      title: '결계 인장 스테이지',
      placement: 'stage',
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
  if (ctx.action.name === 'saveNote') {
    const note = String(ctx.action.form?.note ?? '');
    ctx.setState('savedNote', note);
    ctx.notify('저장됨:' + note);
    return;
  }
  if (ctx.action.name === 'overflowHit') {
    ctx.setState('overflowHits', Number(ctx.state.overflowHits ?? 0) + 1);
    ctx.notify('OVF_HIT');
    return;
  }
}

export function renderView(ctx: RenderViewContext) {
  if (ctx.tag === 'opener-bridge') {
    return '<button type="button" data-ui-open-modal="barrier-stage:seal">본문에서 인장 열기</button>';
  }
  if (ctx.tag !== 'barrier-stage') return null;
  return {
    html: \`
      <button type="button" class="seal-orb" data-ui-draggable="orb" data-ui-open-modal="seal" aria-label="결계 인장 열기">
        <svg viewBox="0 0 36 36" width="32" height="32"><circle cx="18" cy="18" r="16" fill="#b52429" stroke="#e6c67e" stroke-width="2" /></svg>
      </button>
      <button type="button" class="pull-tab" data-ui-draggable="tab" data-ui-drag-flush data-ui-open-modal="seal" aria-label="기록 탭 열기">기록</button>
      <button type="button" class="overflow-probe" data-ui-script="overflowHit" aria-label="영역 침범 테스트">침범</button>
      <dialog class="seal-dialog" data-ui-modal="seal" aria-label="환상향 결계 인장">
        <header class="seal-head">
          <strong>환상향 결계 인장</strong>
          <button type="button" class="seal-reset" data-ui-reset-drag aria-label="위치 초기화">초기화</button>
          <button type="button" class="seal-x" data-ui-close-modal="seal" aria-label="인장 닫기">×</button>
        </header>
        <div class="seal-body">
          <p>결계가 안정되어 있습니다.</p>
          <form class="seal-form" data-ui-script="saveNote">
            <input type="text" name="note" value="초기값" aria-label="메모 입력" />
            <button type="submit">메모 저장</button>
          </form>
          <button type="button" data-ui-close-modal="seal" data-ui-open-modal="locked">필수 설정 열기</button>
        </div>
      </dialog>
      <dialog class="locked-dialog" data-ui-modal="locked" closedby="none" aria-label="필수 결계 설정">
        <div class="seal-body">
          <p>필수 설정 창입니다.</p>
          <button type="button" data-ui-close-modal="locked">필수 창 닫기</button>
        </div>
      </dialog>
    \`,
    css: \`
      .seal-orb {
        position: fixed;
        right: 16px;
        bottom: 14px;
        width: 50px;
        height: 50px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: #8f191e;
        border: 1.5px solid #e6c67e;
        pointer-events: auto;
      }
      .pull-tab {
        position: fixed;
        right: 0;
        top: 50%;
        transform: translateY(-50%);
        width: 44px;
        height: 58px;
        border: 1px solid #d4a373;
        border-right: none;
        border-radius: 12px 0 0 12px;
        background: #fefae0;
        color: #4a3728;
        pointer-events: auto;
      }
      .pull-tab[data-edge="left"] {
        border-right: 1px solid #d4a373;
        border-left: none;
        border-radius: 0 12px 12px 0;
      }
      [data-cv-root][data-modal-open] .seal-orb,
      [data-cv-root][data-modal-open] .pull-tab {
        opacity: 0;
        pointer-events: none;
      }
      .seal-dialog {
        width: min(374px, calc(100vw - 24px));
        margin: 16px 16px auto auto;
        padding: 0;
        border-radius: 14px;
        border: 1.5px solid #c69a52;
        background: #fffaf0;
        color: #2b1618;
      }
      .seal-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        padding: 12px 14px;
        background: #2b1618;
        color: #fffaf0;
      }
      .seal-body { padding: 14px; display: grid; gap: 10px; }
      .seal-form { display: flex; gap: 6px; }
      .seal-form input { flex: 1; min-width: 0; }
      .overflow-probe {
        position: fixed;
        left: 24px;
        bottom: -40px;
        width: 240px;
        height: 50px;
        background: #d62828;
        color: #fff;
        pointer-events: auto;
      }
      .locked-dialog {
        width: 260px;
        margin: auto;
        padding: 0;
        border-radius: 12px;
        border: 1.5px solid #c69a52;
        background: #fffaf0;
        color: #2b1618;
      }
      @media (max-width: 760px) {
        .seal-dialog {
          width: 100%;
          max-width: none;
          margin: auto 0 0 0;
          border-radius: 18px 18px 0 0;
        }
      }
    \`,
  };
}`,
      },
    ],
  };

  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description:
      'stage 레이어 안전 격리, Top Layer 모달, flush 드래그 스냅, dock 팝오버 백드롭 E2E',
    work,
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Desktop: stage layer mounts custom orb & flush pull-tab, opens Top Layer dialog, and bridges from prose view
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const form = await openWorkNewStory(page, workTitle);
  await form.getByRole('button', { name: '채팅 만들기', exact: true }).click();

  const stageLayer = page.getByTestId('work-stage-layer');
  await expect(stageLayer).toBeVisible({ timeout: 10_000 });
  const sealOrb = stageLayer.getByRole('button', { name: '결계 인장 열기' });
  const pullTab = stageLayer.getByRole('button', { name: '기록 탭 열기' });
  const sealDialog = stageLayer.locator('dialog[data-ui-modal="seal"]');
  await expect(sealOrb).toBeVisible({ timeout: 10_000 });
  await expect(pullTab).toBeVisible({ timeout: 10_000 });

  const actionCalls: { action: string; form?: Record<string, unknown> }[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/work-script-actions')) {
      try {
        actionCalls.push(req.postDataJSON() as { action: string; form?: Record<string, unknown> });
      } catch {
        // ignore unparseable body
      }
    }
  });

  // Open via orb -> dialog enters Top Layer (open), root gets data-modal-open, closes via internal close button
  await sealOrb.click();
  await expect(sealDialog).toHaveAttribute('open', '');
  await expect(sealDialog).toContainText('결계가 안정되어 있습니다.');
  const rootHasModalOpen = await stageLayer.evaluate((el) => {
    const host = el.querySelector('[data-custom-view="barrier-stage"]');
    return Boolean(
      host?.shadowRoot?.querySelector('[data-cv-root]')?.hasAttribute('data-modal-open')
    );
  });
  expect(rootHasModalOpen).toBe(true);
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('native-stage-dialog-desktop.png') });

  // Form clicks inside <form data-ui-script="saveNote"> must NOT misfire on input clicks or intercept submit
  const noteInput = sealDialog.getByRole('textbox', { name: '메모 입력' });
  await noteInput.click();
  await noteInput.fill('새 결계 메모');
  expect(actionCalls).toEqual([]);
  await sealDialog.getByRole('button', { name: '메모 저장' }).click();
  await expect(stageLayer.locator('.custom-view-notice')).toContainText('저장됨:새 결계 메모');
  expect(actionCalls).toEqual([
    expect.objectContaining({
      action: 'saveNote',
      form: { note: '새 결계 메모' },
    }),
  ]);

  // closedby="none" dialogs stay open on Escape and outside click, closing via explicit button
  const lockedDialog = stageLayer.locator('dialog[data-ui-modal="locked"]');
  await sealDialog.getByRole('button', { name: '필수 설정 열기' }).click();
  await expect(lockedDialog).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(lockedDialog).toHaveAttribute('open', '');
  await page.mouse.click(8, 8);
  await expect(lockedDialog).toHaveAttribute('open', '');
  await lockedDialog.getByRole('button', { name: '필수 창 닫기' }).click();
  await expect(lockedDialog).not.toHaveAttribute('open', '');

  // Cross-view bridge: inline prose view button opens stage dialog via tag:modalId
  await page.getByRole('button', { name: '본문에서 인장 열기' }).click();
  await expect(sealDialog).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(sealDialog).not.toHaveAttribute('open', '');

  // 2. Mobile: position: fixed stage FAB stays trapped inside .reader-stage ABOVE 8-line expanding composer
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await expect(sealOrb).toBeVisible();

  const checkClearsComposer = async () => {
    const rects = await page.evaluate(() => {
      const host = document.querySelector<HTMLElement>('[data-custom-view="barrier-stage"]');
      const orbEl = host?.shadowRoot?.querySelector<HTMLElement>('.seal-orb');
      const composerEl = document.querySelector<HTMLElement>('.composer-dock');
      const stageEl = document.querySelector<HTMLElement>('.reader-stage');
      if (!orbEl || !composerEl || !stageEl) return null;
      const f = orbEl.getBoundingClientRect();
      const c = composerEl.getBoundingClientRect();
      const s = stageEl.getBoundingClientRect();
      return {
        fabBottom: f.bottom,
        fabTop: f.top,
        composerTop: c.top,
        stageTop: s.top,
      };
    });
    expect(rects).not.toBeNull();
    expect(rects!.fabBottom).toBeLessThanOrEqual(rects!.composerTop + 1);
    expect(rects!.fabTop).toBeGreaterThanOrEqual(rects!.stageTop - 1);
  };

  await checkClearsComposer();

  // Overhanging non-dialog stage button (bottom: -40px) is clipped by .work-stage-layer (overflow: clip)
  // and must NOT intercept clicks aimed at .composer-dock
  const stageOverflow = await stageLayer.evaluate((el) => getComputedStyle(el).overflow);
  expect(stageOverflow).toBe('clip');
  const hitTestOverComposer = await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>('[data-custom-view="barrier-stage"]');
    const probeEl = host?.shadowRoot?.querySelector<HTMLElement>('.overflow-probe');
    const composerEl = document.querySelector<HTMLElement>('.composer-dock');
    const stageEl = document.querySelector<HTMLElement>('.reader-stage');
    if (!probeEl || !composerEl || !stageEl) return null;
    const p = probeEl.getBoundingClientRect();
    const c = composerEl.getBoundingClientRect();
    const s = stageEl.getBoundingClientRect();
    const probeX = Math.min(s.left + 120, c.right - 20);
    const probeY = c.top + 16;
    const topEl = document.elementFromPoint(probeX, probeY);
    return {
      probeX,
      probeY,
      probeOverhangsComposer: p.bottom > c.top + 20 && probeX >= p.left && probeX <= p.right,
      insideStageLayer: Boolean(topEl?.closest('.work-stage-layer')),
      tag: topEl?.tagName ?? null,
    };
  });
  expect(hitTestOverComposer).not.toBeNull();
  expect(hitTestOverComposer!.probeOverhangsComposer).toBe(true);
  expect(hitTestOverComposer!.insideStageLayer).toBe(false);
  const callsBeforeComposerClick = actionCalls.length;
  await page.mouse.click(hitTestOverComposer!.probeX, hitTestOverComposer!.probeY);
  await page.waitForTimeout(150);
  expect(actionCalls.length).toBe(callsBeforeComposerClick);

  const composerInput = page.locator('.composer textarea');
  await composerInput.fill(
    Array.from({ length: 8 }, (_, i) => `모바일 장문 입력 줄 테스트 ${i + 1} 가나다라마바사`).join(
      '\n'
    )
  );
  await checkClearsComposer();

  // 3. Drag flush pull-tab to left wall -> flips data-edge="left", snaps to left=0, suppresses click, persists across reload
  const tabBox = await pullTab.boundingBox();
  expect(tabBox).not.toBeNull();
  await page.mouse.move(tabBox!.x + tabBox!.width / 2, tabBox!.y + tabBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(22, Math.max(120, tabBox!.y - 40), { steps: 10 });
  await page.mouse.up();

  await expect(sealDialog).not.toHaveAttribute('open', '');
  await expect(pullTab).toHaveAttribute('data-edge', 'left');
  const flushLeft = await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>('[data-custom-view="barrier-stage"]');
    const tab = host?.shadowRoot?.querySelector<HTMLElement>('.pull-tab');
    const stage = document.querySelector<HTMLElement>('.reader-stage');
    if (!tab || !stage) return null;
    return Math.round(tab.getBoundingClientRect().left - stage.getBoundingClientRect().left);
  });
  expect(flushLeft).toBe(0);

  await page.reload();
  await expect(pullTab).toBeVisible({ timeout: 10_000 });
  await expect(pullTab).toHaveAttribute('data-edge', 'left');
  await checkClearsComposer();

  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('native-stage-mobile.png') });
  // Reset drag position via [data-ui-reset-drag] inside modal
  await pullTab.click();
  await expect(sealDialog).toHaveAttribute('open', '');
  if (visualReview)
    await page.screenshot({ path: test.info().outputPath('native-stage-dialog-mobile.png') });
  await sealDialog.getByRole('button', { name: '위치 초기화' }).click();
  await sealDialog.getByRole('button', { name: '인장 닫기' }).click();
  await expect(pullTab).toHaveAttribute('data-edge', 'right');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('custom view authoring keeps prompt defaults, explicit frames, enum values and translated slots consistent', async ({
  page,
  request,
}) => {
  const title = `커스텀 뷰 편집 ${Date.now()}`;
  const work = createEmptyNativeWork('roleplay');
  work.openings = [{ id: 'start', title: '시작', textMd: '<ui:launch />' }];
  work.views = [
    { tag: 'panel', title: '정보', placement: 'stage' },
    { tag: 'launch', title: '시작', includeInPrompt: false, frameless: true },
    { tag: 'note', title: '기록', slots: [{ name: 'default', markdown: true }] },
  ];
  const bot = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: '',
    work,
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const library = await openLibrary(page);
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await studio.getByRole('tab', { name: '커스텀 뷰와 미디어' }).click();
  const prompt = studio.getByRole('switch', { name: '집필 프롬프트에 태그 사용법 포함' });
  await expect(prompt).not.toBeChecked();
  await studio.getByRole('tab', { name: '<ui:launch>' }).click();
  const frame = studio.getByRole('combobox', { name: /프레임리스/ });
  await expect(frame).toHaveValue('on');
  await frame.selectOption('off');
  await studio.getByRole('tab', { name: '<ui:note>' }).click();
  await expect(frame).toHaveValue('auto');
  await expect(prompt).toBeChecked();
  await studio.getByRole('button', { name: '속성 추가' }).click();
  await studio.getByLabel('속성 이름').fill('mode');
  await studio.getByLabel('속성 타입').selectOption('enum');
  await studio.getByLabel('mode 허용값').fill('easy | hard');
  await studio.getByRole('button', { name: '슬롯 추가' }).click();
  await studio.getByLabel('슬롯 이름').last().fill('key');
  await studio.getByLabel('key 슬롯 번역').uncheck();
  const sample = await studio.getByLabel('미리보기용 태그 예시').inputValue();
  const parsed = scanCustomViewTags(sample)[0]!;
  expect(parsed.attrs.mode).toBe('easy');
  expect(parsed.slots.key).toBeTruthy();
  expect(parsed.slots.default).toBeTruthy();
  const saved = page.waitForResponse('**/api/resources/save');
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  expect((await saved).ok()).toBe(true);
  const latest = await apiJson<NativeWorkContent>(request, 'GET', `/api/content/${bot.id}`);
  const views = latest.work.views!;
  expect(views[1]?.frameless).toBe(false);
  expect(extractStandaloneCustomViewTag('<ui:launch />', views)).toBeNull();
  expect(views[2]?.slots?.[0]).toEqual({ name: 'default', markdown: true });
  expect(extractCustomViewTranslatables(parsed, views[2]).texts).toEqual([parsed.slots.default]);
  const guide = renderNativeWorkCustomViewsGuide(views);
  expect(guide).not.toContain('<ui:panel');
  expect(guide).toContain('<ui:note mode="easy|hard"><slot:key>');
});

test('off-screen non-stage CustomViewSurface defers worker rendering until scrolled near viewport while stage HUD updates immediately', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `뷰포트 게이팅 E2E ${suffix}`;

  const fillerParagraphs = Array.from(
    { length: 28 },
    (_, i) =>
      `장면 문단 ${i + 1}: 낡은 별관 복도를 따라 발걸음이 길게 이어진다. 창밖으로는 늦가을 빗줄기가 천천히 흘러내리고 있었다.`
  ).join('\n\n');

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '긴 대화에서 오프스크린 커스텀 뷰 지연 렌더링과 스테이지 HUD 우선 갱신 테스트.';
  work.openings = [
    {
      id: 'op-long',
      title: '긴 장면 시작',
      textMd: `<ui:scene-card slot="top" />\n\n${fillerParagraphs}\n\n<ui:scene-card slot="bottom" />`,
    },
  ];
  work.views = [
    {
      tag: 'scene-card',
      title: '장면 카드',
      placement: 'block',
      props: [{ name: 'slot', type: 'string' }],
      includeInPrompt: false,
    },
    {
      tag: 'stage-hud',
      title: '스테이지 HUD',
      placement: 'stage',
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
  if (ctx.action.name === 'bump') {
    ctx.incState('clicks', 1);
  }
}

export function renderView(ctx: RenderViewContext) {
  const clicks = Number(ctx.state.clicks ?? 0);
  if (ctx.tag === 'stage-hud') {
    return {
      html: \`<div class="hud-pill"><span class="hud-count">클릭: \${clicks}</span><button type="button" class="hud-bump" data-ui-script="bump">+1</button></div>\`,
      css: \`.hud-pill { position: fixed; right: 16px; bottom: 16px; pointer-events: auto; display: flex; gap: 8px; align-items: center; padding: 8px 12px; border-radius: 999px; background: var(--_cv-surface); border: 1px solid var(--_cv-border); }\`,
    };
  }
  if (ctx.tag === 'scene-card') {
    const slot = String(ctx.props.slot ?? 'unknown');
    return {
      html: \`<div class="scene-badge" data-slot="\${ctx.escapeHtml(slot)}">카드(\${ctx.escapeHtml(slot)}): \${clicks}</div>\`,
      css: \`.scene-badge { padding: 10px 14px; border-radius: 8px; border: 1px solid var(--_cv-border); background: var(--_cv-surface); }\`,
    };
  }
  return null;
}`,
      },
    ],
  };

  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: 'IntersectionObserver visibility gating & warm worker E2E',
    work,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const form = await openWorkNewStory(page, workTitle);
  await form.getByRole('button', { name: '채팅 만들기', exact: true }).click();

  const stageLayer = page.getByTestId('work-stage-layer');
  await expect(stageLayer).toBeVisible();

  const hudCount = stageLayer.locator('.hud-count');
  await expect(hudCount).toHaveText('클릭: 0');

  const sceneCards = page.locator('[data-custom-view-surface="scene-card"]');
  await expect(sceneCards).toHaveCount(2);

  // Top card is scrolled off-screen or bottom card is visible depending on initial scroll;
  // Scroll explicitly to top so top card is in view and bottom card is far below (> 400px).
  await sceneCards.first().scrollIntoViewIfNeeded();
  await expect(sceneCards.first().locator('.scene-badge')).toHaveText('카드(top): 0');

  // Verify the bottom card is genuinely outside the viewport + 400px preload margin.
  const bottomOffscreen = await sceneCards.last().evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return rect.top > window.innerHeight + 400;
  });
  expect(bottomOffscreen).toBe(true);

  // Click stage HUD action button while bottom card is off-screen.
  await stageLayer.locator('.hud-bump').click();
  await expect(hudCount).toHaveText('클릭: 1');
  await expect(sceneCards.first().locator('.scene-badge')).toHaveText('카드(top): 1');

  // Off-screen bottom card should not have updated to '1' while outside the 400px margin.
  const bottomBeforeScroll = await sceneCards.last().evaluate((el) => {
    const host = el.querySelector('.custom-view-host');
    return host?.shadowRoot?.textContent?.trim() ?? '';
  });
  expect(bottomBeforeScroll).not.toContain('카드(bottom): 1');

  // Now scroll bottom card into view -> IntersectionObserver triggers render with latest state.
  await sceneCards.last().scrollIntoViewIfNeeded();
  await expect(sceneCards.last().locator('.scene-badge')).toHaveText('카드(bottom): 1');
});
