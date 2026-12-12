import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Chat } from '../core/types.js';
import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
} from './fixtures/browser-viewports.js';
import { test, expect, type APIRequestContext, type Page } from './fixtures/browser-test.js';
import { nativeContent } from './fixtures/native-content.js';

async function samplePngBuffer() {
  return sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 220, g: 80, b: 60, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

async function control(
  request: APIRequestContext,
  action: string,
  extra: Record<string, string> = {}
) {
  const response = await request.post('/api/test/control', { data: { action, ...extra } });
  expect(response.ok()).toBeTruthy();
}

async function createNativeBotChat(
  page: Page,
  title: string,
  options: { backgroundHTML: string; firstMes: string; lua?: string }
): Promise<Chat> {
  const botRes = await page.request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      description: 'Synthetic fixed overlay test bot',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: title,
          first_mes: options.firstMes,
          extensions: {
            risuai: {
              backgroundHTML: options.backgroundHTML,
              ...(options.lua
                ? {
                    triggerscript: [
                      {
                        comment: 'Fixed Overlay Test',
                        type: 'start',
                        conditions: [],
                        effect: [{ type: 'triggerlua', code: options.lua }],
                      },
                    ],
                  }
                : {}),
            },
          },
        },
        { id: `risu-fixed-overlay-${randomUUID()}` }
      ),
    },
  });
  expect(botRes.ok(), await botRes.text()).toBeTruthy();
  const createdBot = (await botRes.json()) as {
    id: string;
    revision: number;
    package?: { starts?: { id: string }[] };
  };
  const startId = createdBot.package?.starts?.[0]?.id;
  expect(startId).toBeTruthy();

  const chatRes = await page.request.post('/api/chats', {
    data: { title, botId: createdBot.id },
  });
  expect(chatRes.ok(), await chatRes.text()).toBeTruthy();
  const chat = (await chatRes.json()) as Chat & { settingsRevision: number };
  const profile = (await (await page.request.get(`/api/chats/${chat.id}/profile`)).json()) as {
    revision: number;
  };
  const started = await page.request.post(`/api/chats/${chat.id}/package-start`, {
    data: {
      packageId: createdBot.id,
      packageRevision: createdBot.revision,
      startId,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: `risu-fixed-start-${randomUUID()}`,
    },
  });
  expect(started.ok(), await started.text()).toBeTruthy();
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.locator('.risu-message-surface').first()).toBeVisible();
  return chat;
}

test.afterEach(async ({ request }) => {
  await control(request, 'fixture', {});
  for (const barrier of ['run', 'translation']) await control(request, 'release', { barrier });
});

test('mobile fixed bot FAB avoids pending ActivityBar and open bot modal stacks above pending image, spinner, and composer', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  const backgroundHTML = `<style>
    .bot-os {
      display: block !important;
      position: fixed !important;
      top: 68px !important;
      right: 16px !important;
      bottom: auto !important;
      z-index: 30 !important;
      margin: 0 !important;
      pointer-events: none;
    }
    .bot-os input { display: none !important; }
    .bot-os-fab {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 48px;
      height: 48px;
      border-radius: 14px;
      background: #141720;
      color: #d8ff00;
      border: 2px solid #d8ff00;
      pointer-events: auto;
      cursor: pointer;
    }
    .bot-os-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(6, 7, 11, 0.74);
      pointer-events: auto;
      z-index: 1;
    }
    .bot-os-sheet {
      display: none;
      position: fixed;
      left: 8px;
      right: 8px;
      bottom: 16px;
      height: 68dvh;
      border-radius: 20px;
      background: #111318;
      color: #f4f6fa;
      border: 2px solid #d8ff00;
      padding: 16px;
      pointer-events: auto;
      z-index: 2;
    }
    .bot-os:has([data-o="1"]:checked) .bot-os-fab { display: none; }
    .bot-os:has([data-o="1"]:checked) .bot-os-backdrop { display: block; }
    .bot-os:has([data-o="1"]:checked) .bot-os-sheet { display: flex; flex-direction: column; justify-content: space-between; }
    @media (max-width: 760px) {
      .bot-os {
        top: auto !important;
        bottom: 84px !important;
        right: 14px !important;
      }
    }
  </style>`;
  const firstMes = `첫 장면 본문입니다.
<div class="bot-os">
  <label class="bot-os-fab" data-testid="bot-fab"><input type="radio" name="bot_o" data-o="1">TV</label>
  <label class="bot-os-backdrop" data-testid="bot-backdrop"><input type="radio" name="bot_o" data-o="0"></label>
  <div class="bot-os-sheet" data-testid="bot-sheet">
    <div><strong>SIXTH ST. TERMINAL</strong></div>
    <div>주인공 포지션 선택</div>
    <div><label data-testid="bot-close"><input type="radio" name="bot_o" data-o="0">닫기</label></div>
  </div>
</div>`;

  await createNativeBotChat(page, '합성 고정 단말 모바일 테스트', {
    backgroundHTML,
    firstMes,
  });

  const surface = page.locator('.risu-message-surface').first();
  const fab = surface.locator('.bot-os-fab');
  await expect(fab).toBeVisible();

  // Hold the next run so a pending turn with request image, spinners, and bottom ActivityBar stays on screen.
  await control(request, 'hold', { barrier: 'run' });
  await page.locator('input[type="file"][accept*="image"]').setInputFiles({
    name: 'ref.png',
    mimeType: 'image/png',
    buffer: await samplePngBuffer(),
  });
  await expect(page.locator('.draft-request-images .request-image')).toBeVisible();
  await page.getByLabel('다음 장면 요청').fill('첨부 이미지로 다음 장면을 써줘.');
  await page.getByRole('button', { name: '원문 생성', exact: true }).click();

  const detailsBtn = page.getByRole('button', { name: '작업 상세 보기' });
  await expect(detailsBtn).toBeVisible();
  await expect(page.locator('.pending-turn .request-image')).toBeVisible();
  await expect(page.locator('.pending-turn .activity-spinner').first()).toBeVisible();

  // 1. Dynamic chrome inset CSS variables propagate into the Shadow DOM host.
  const insets = await surface.evaluate((host) => {
    const cs = getComputedStyle(host);
    return {
      top: Number.parseFloat(cs.getPropertyValue('--uimori-chrome-top')),
      bottom: Number.parseFloat(cs.getPropertyValue('--uimori-chrome-bottom')),
    };
  });
  expect(insets.top).toBeGreaterThanOrEqual(48);
  expect(insets.bottom).toBeGreaterThanOrEqual(100);

  // 2. Closed FAB is pushed above the expanded composer dock and does not overlap the 상세 button.
  await expect
    .poll(async () => {
      const fabBox = await fab.boundingBox();
      const dockBox = await page.locator('.composer-dock').boundingBox();
      if (!fabBox || !dockBox) return -999;
      return Math.round(dockBox.y - (fabBox.y + fabBox.height));
    })
    .toBeGreaterThanOrEqual(6);

  const detailsBox = (await detailsBtn.boundingBox())!;
  const detailsHit = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el?.closest('button')?.getAttribute('aria-label') ?? el?.className ?? null;
    },
    { x: detailsBox.x + detailsBox.width / 2, y: detailsBox.y + detailsBox.height / 2 }
  );
  expect(detailsHit).toBe('작업 상세 보기');

  // 3. Open the bot modal and verify pending image, spinner, and composer do NOT bleed above the modal.
  await fab.click();
  const sheet = surface.locator('.bot-os-sheet');
  await expect(sheet).toBeVisible();

  const probePoints = await page.evaluate(() => {
    const pickCenter = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        selector,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
      };
    };
    return [
      pickCenter('.pending-turn .request-image'),
      pickCenter('.pending-turn .activity-spinner'),
      pickCenter('.composer-dock .activity-details'),
      pickCenter('.composer-dock .composer'),
    ].filter((item): item is NonNullable<typeof item> => Boolean(item));
  });
  expect(probePoints.length).toBeGreaterThanOrEqual(3);

  for (const point of probePoints) {
    const hitClass = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el ? el.className : null;
    }, point);
    expect(hitClass, `Expected bot overlay to cover ${point.selector}`).toContain(
      'risu-message-surface'
    );
  }

  // 4. Closing the modal restores the FAB cleanly above the composer dock.
  await surface.locator('[data-testid="bot-close"]').click();
  await expect(sheet).toBeHidden();
  await expect(fab).toBeVisible();

  await control(request, 'release', { barrier: 'run' });
});

test('external high-z-index Risu fixed buttons avoid header and docked side panel while staying below app menus and side panels', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const backgroundHTML = `<style>
    .ext-buttons {
      position: fixed;
      top: 16px;
      right: 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      z-index: 8999;
    }
    .ext-btn {
      width: 52px;
      height: 44px;
      border-radius: 12px;
      background: #1d4ed8;
      color: #fff;
      border: 0;
    }
    .ext-bottom-fab {
      position: fixed;
      left: 24px;
      bottom: 88px;
      width: 120px;
      height: 44px;
      background: #be123c;
      color: #fff;
      z-index: 8999;
    }
  </style>`;
  const firstMes = `<div class="risu-background" style="background: linear-gradient(135deg, rgba(56,189,248,0.08), transparent);"></div>
외부 Risu 봇 본문 텍스트입니다.
<div class="ext-buttons"><button type="button" class="ext-btn">HUD</button></div>
<button type="button" class="ext-bottom-fab">EXT OVERLAY</button>`;

  await createNativeBotChat(page, '합성 외부 Risu 고z-index 테스트', {
    backgroundHTML,
    firstMes,
  });

  const surface = page.locator('.risu-message-surface').first();
  const extButtons = surface.locator('.ext-buttons');
  await expect(extButtons).toBeVisible();

  // 1. top: 16px button bar is pushed below the workspace header so header controls remain unobstructed.
  await expect
    .poll(async () => {
      const btnBox = await extButtons.boundingBox();
      const headerBox = await page.locator('.workspace-header').boundingBox();
      if (!btnBox || !headerBox) return -999;
      return Math.round(btnBox.y - (headerBox.y + headerBox.height));
    })
    .toBeGreaterThanOrEqual(6);

  // 2. ComposerMore popover (Top Layer) renders ABOVE the external bot's z-index: 8999 fixed control.
  await page.locator('button[data-composer-more]').click();
  const composerPanel = page.locator('.composer-more-panel');
  await expect(composerPanel).toBeVisible();
  const panelBox = (await composerPanel.boundingBox())!;
  const moreHit = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return Boolean(el?.closest('.composer-more-panel'));
    },
    { x: panelBox.x + 24, y: panelBox.y + panelBox.height - 20 }
  );
  expect(moreHit).toBe(true);
  await page.keyboard.press('Escape');
  await expect(composerPanel).toBeHidden();

  // 2b. Header ActionMenu popover (Top Layer) renders ABOVE the external bot's z-index: 8999 button.
  await page.locator('.workspace-header .action-menu > summary').last().click();
  const actionMenuBody = page.locator('.workspace-header .action-menu[open] > .action-menu-body');
  await expect(actionMenuBody).toBeVisible();
  const menuBox = (await actionMenuBody.boundingBox())!;
  const menuHit = await page.evaluate(
    ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.action-menu-body')),
    { x: menuBox.x + menuBox.width - 20, y: menuBox.y + 24 }
  );
  expect(menuHit).toBe(true);
  await page.keyboard.press('Escape');
  await expect(actionMenuBody).toBeHidden();

  // 3. Opening a docked side panel shifts the right-fixed external button clear of the panel.
  await page.getByRole('button', { name: '도우미', exact: true }).click();
  const helperPanel = page.locator('#helper-panel');
  await expect(helperPanel).toBeVisible();

  await expect
    .poll(async () => {
      const btnBox = await extButtons.boundingBox();
      const helperBox = await helperPanel.boundingBox();
      if (!btnBox || !helperBox) return -999;
      return Math.round(helperBox.x - (btnBox.x + btnBox.width));
    })
    .toBeGreaterThanOrEqual(6);

  // 4. On narrow mobile overlay mode, the side panel (--z-panel: 32) stays ABOVE the external bot's z-index: 8999.
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await expect(helperPanel).toBeVisible();
  const mobileHelperHit = await page.evaluate(() => {
    const el = document.elementFromPoint(350, 120);
    return Boolean(el?.closest('#helper-panel'));
  });
  expect(mobileHelperHit).toBe(true);
});

test('z-index:auto fixed modal covers composer with theme background, top-right --uimori-chrome-* FAB avoids double shift, and mobile ComposerMore backdrop blocks click-through', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });

  const backgroundHTML = `<style>
    .tr-os {
      position: fixed;
      top: calc(var(--uimori-chrome-top, 56px) + 12px);
      right: calc(var(--uimori-chrome-right, 0px) + 16px);
      pointer-events: none;
    }
    .tr-os input { display: none !important; }
    .tr-os-fab {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: #141720;
      color: #d8ff00;
      border: 2px solid #d8ff00;
      pointer-events: auto;
      cursor: pointer;
    }
    .tr-os-modal {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(8, 10, 16, 0.82);
      color: #f4f6fa;
      padding: 24px;
      pointer-events: auto;
    }
    .tr-os:has([data-tr="1"]:checked) .tr-os-fab { display: none; }
    .tr-os:has([data-tr="1"]:checked) .tr-os-modal { display: flex; flex-direction: column; justify-content: flex-end; }
  </style>`;
  const firstMes = `우상단 변수 기반 FAB와 z-index:auto 모달 테스트입니다.
<div class="tr-os">
  <label class="tr-os-fab"><input type="radio" name="tr_o" data-tr="1">TOP</label>
  <div class="tr-os-modal">
    <label class="tr-os-close"><input type="radio" name="tr_o" data-tr="0">모달 닫기</label>
  </div>
</div>`;

  const chat = await createNativeBotChat(page, '합성 테마배경 및 백드롭 테스트', {
    backgroundHTML,
    firstMes,
  });

  // Enable a real chat theme background so .reader-stage:has(> .theme-background) is active.
  const bgUpload = await request.post('/api/package-image-blobs', {
    data: { base64: (await samplePngBuffer()).toString('base64') },
  });
  expect(bgUpload.ok(), await bgUpload.text()).toBeTruthy();
  const { hash } = (await bgUpload.json()) as { hash: string };
  const setBg = await request.post('/api/themes/background', {
    data: {
      scope: 'chat',
      targetId: chat.id,
      background: { imageHash: hash, blur: 6, lightOverlay: 45, darkOverlay: 45 },
    },
  });
  expect(setBg.ok(), await setBg.text()).toBeTruthy();
  await page.reload();

  const themeBg = page.locator('.reader-stage > .theme-background');
  await expect(themeBg).toBeVisible();
  const surface = page.locator('.risu-message-surface').first();
  const fab = surface.locator('.tr-os-fab');
  await expect(fab).toBeVisible();

  // 1. Top-right FAB authored with --uimori-chrome-top stays exactly ~12px below header with no double shift.
  await expect
    .poll(async () => {
      const fabBox = await fab.boundingBox();
      const headerBox = await page.locator('.workspace-header').boundingBox();
      if (!fabBox || !headerBox) return -999;
      return Math.round(fabBox.y - (headerBox.y + headerBox.height));
    })
    .toBeGreaterThanOrEqual(10);
  const initialGap = await (async () => {
    const fabBox = (await fab.boundingBox())!;
    const headerBox = (await page.locator('.workspace-header').boundingBox())!;
    return Math.round(fabBox.y - (headerBox.y + headerBox.height));
  })();
  expect(initialGap).toBeLessThanOrEqual(16);

  // 2. Mobile ComposerMore backdrop click closes the menu WITHOUT clicking through to the FAB behind it.
  const fabBoxBefore = (await fab.boundingBox())!;
  await page.locator('button[data-composer-more]').click();
  const composerPanel = page.locator('.composer-more-panel');
  await expect(composerPanel).toBeVisible();
  await page.mouse.click(
    fabBoxBefore.x + fabBoxBefore.width / 2,
    fabBoxBefore.y + fabBoxBefore.height / 2
  );
  await expect(composerPanel).toBeHidden();
  await expect(surface.locator('.tr-os-modal')).toBeHidden();
  await expect(fab).toBeVisible();

  // 3. Even with a theme background active AND no z-index on the fixed modal (z-index: auto),
  //    opening the modal still covers .composer-dock cleanly.
  await fab.click();
  const modal = surface.locator('.tr-os-modal');
  await expect(modal).toBeVisible();
  const composerBox = (await page.locator('.composer-dock .composer').boundingBox())!;
  const modalHit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.className ?? '',
    { x: composerBox.x + composerBox.width / 2, y: composerBox.y + composerBox.height / 2 }
  );
  expect(modalHit).toContain('risu-message-surface');

  await surface.locator('.tr-os-close').click();
  await expect(modal).toBeHidden();

  // 4. Switching to desktop and docking Helper keeps the --uimori-chrome-right FAB ~16px left of Helper with no double shift.
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.getByRole('button', { name: '도우미', exact: true }).click();
  const helperPanel = page.locator('#helper-panel');
  await expect(helperPanel).toBeVisible();
  await expect
    .poll(async () => {
      const fabBox = await fab.boundingBox();
      const helperBox = await helperPanel.boundingBox();
      if (!fabBox || !helperBox) return -999;
      return Math.round(helperBox.x - (fabBox.x + fabBox.width));
    })
    .toBeGreaterThanOrEqual(12);
  const desktopRightGap = await (async () => {
    const fabBox = (await fab.boundingBox())!;
    const helperBox = (await helperPanel.boundingBox())!;
    return Math.round(helperBox.x - (fabBox.x + fabBox.width));
  })();
  expect(desktopRightGap).toBeLessThanOrEqual(20);
});

test('CSS-closed side panel with unixtime TTL stays closed after reload and chat switch', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const backgroundHTML = `<style>
    .ttl-bf { position: fixed; right: 20px; bottom: 88px; z-index: 40; }
    .ttl-bf input[type="radio"] { position: absolute; opacity: 0; pointer-events: none; }
    .ttl-fab { display: inline-flex; padding: 8px 14px; background: #1e2430; color: #fff; border-radius: 999px; cursor: pointer; }
    .ttl-sheet { display: none; padding: 14px; background: #121620; color: #fff; border: 1px solid #445; border-radius: 10px; min-width: 220px; }
    .ttl-bf:has([data-o="1"]:checked) .ttl-fab { display: none; }
    .ttl-bf:has([data-o="1"]:checked) .ttl-sheet { display: block; }
  </style>`;
  const lua = `
local function now_sec()
  return tonumber(cbs("{{unixtime}}")) or 0
end
local function is_open(id)
  if getChatVar(id, "p_open") ~= "1" then return false end
  local saved = tonumber(getChatVar(id, "p_t")) or 0
  local cur = now_sec()
  if saved == 0 or cur == 0 then return true end
  return (cur - saved) >= 0 and (cur - saved) <= 2
end
onButtonClick = async(function(id, data)
  if data == "tab:details" then
    setChatVar(id, "p_open", "1")
    setChatVar(id, "p_t", tostring(now_sec()))
    setChatVar(id, "p_tab", "details")
    local seq = (tonumber(getChatVar(id, "p_seq")) or 0) + 1
    setChatVar(id, "p_seq", tostring(seq))
    reloadDisplay(id)
  end
end)
listenEdit("editDisplay", function(id, data)
  local open = is_open(id)
  local tab = getChatVar(id, "p_tab")
  if tab == "null" or tab == "" then tab = "overview" end
  local seq = tonumber(getChatVar(id, "p_seq")) or 0
  local rO = (seq % 2 == 1) and "<i>" or "<span>"
  local rC = (seq % 2 == 1) and "</i>" or "</span>"
  local chk = open and " checked" or ""
  return data .. '\\n<div class="ttl-bf">'
    .. '<label class="ttl-fab">' .. rO .. '<input type="radio" name="ttl_o" data-o="1"' .. chk .. '>' .. rC .. 'Open Panel</label>'
    .. '<aside class="ttl-sheet" data-tab="' .. tab .. '">'
    .. '<label class="ttl-close">' .. rO .. '<input type="radio" name="ttl_o" data-o="0">' .. rC .. 'Close</label>'
    .. '<button type="button" class="ttl-tab-btn" risu-btn="tab:details">Details</button>'
    .. '<span class="ttl-tab-label">' .. tab .. '</span>'
    .. '</aside></div>'
end)
`;
  const panelChat = await createNativeBotChat(page, 'TTL Side Panel Bot', {
    backgroundHTML,
    firstMes: 'Opening message for side panel TTL verification.',
    lua,
  });
  const otherBotRes = await page.request.post('/api/content', {
    data: {
      kind: 'bot',
      title: 'Other Plain Bot',
      description: 'Plain companion bot',
      text: 'Plain bot body.',
      loading: 'pinned',
      relatedIds: [],
    },
  });
  expect(otherBotRes.ok(), await otherBotRes.text()).toBeTruthy();
  const otherBot = (await otherBotRes.json()) as { id: string };
  const otherChatRes = await page.request.post('/api/chats', {
    data: { title: 'Other Plain Chat', botId: otherBot.id },
  });
  expect(otherChatRes.ok(), await otherChatRes.text()).toBeTruthy();
  const otherChat = (await otherChatRes.json()) as Chat;

  const surface = page.locator('.risu-message-surface').first();
  const fab = surface.locator('.ttl-fab');
  const sheet = surface.locator('.ttl-sheet');
  const closeBtn = surface.locator('.ttl-close');
  const tabBtn = surface.locator('.ttl-tab-btn');

  // 1. Open via CSS radio, click a Lua tab button (sets p_open=1, p_t=now), panel stays open on details tab.
  await expect(fab).toBeVisible();
  await expect(sheet).toBeHidden();
  await fab.click();
  await expect(sheet).toBeVisible();
  await tabBtn.click();
  await expect(sheet).toHaveAttribute('data-tab', 'details');
  await expect(sheet).toBeVisible();

  // 2. Close via pure CSS radio (server p_open remains "1"), wait past 2s TTL, reload page -> stays closed.
  await closeBtn.click();
  await expect(sheet).toBeHidden();
  await page.waitForTimeout(3_100);
  await page.reload();
  await expect(page.locator('.risu-message-surface').first().locator('.ttl-fab')).toBeVisible();
  await expect(page.locator('.risu-message-surface').first().locator('.ttl-sheet')).toBeHidden();

  // 3. Repeat inside SPA navigation (switch to another chat and return past TTL) -> no stale React Query reopen.
  await fab.click();
  await expect(sheet).toBeVisible();
  await tabBtn.click();
  await expect(sheet).toBeVisible();
  await closeBtn.click();
  await expect(sheet).toBeHidden();

  await page.getByRole('button', { name: 'Other Plain Bot 채팅 목록' }).click();
  await page.getByRole('button', { name: 'Other Plain Chat', exact: true }).click();
  await expect(page.locator('.risu-message-surface')).toHaveCount(0);
  await page.waitForTimeout(3_100);

  await page.getByRole('button', { name: 'TTL Side Panel Bot', exact: true }).click();
  await expect(page.locator('.risu-message-surface').first().locator('.ttl-fab')).toBeVisible();
  await expect(page.locator('.risu-message-surface').first().locator('.ttl-sheet')).toBeHidden();
  expect(panelChat.id).not.toBe(otherChat.id);
});
