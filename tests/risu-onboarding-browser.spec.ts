import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { Chat } from '../core/types.js';
import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
} from './fixtures/browser-viewports.js';
import { resetControls } from './fixtures/browser-test.js';
import { nativeContent } from './fixtures/native-content.js';

async function startRisuBotChat(
  page: Page,
  title: string,
  cardExtra: Record<string, unknown>
): Promise<Chat> {
  const botRes = await page.request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      description: 'Synthetic onboarding E2E bot',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: title,
          ...cardExtra,
        },
        { id: `risu-onboarding-${randomUUID()}` }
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
  const chat = (await chatRes.json()) as Chat;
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
      idempotencyKey: `risu-onboarding-start-${randomUUID()}`,
    },
  });
  expect(started.ok(), await started.text()).toBeTruthy();
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.locator('.risu-message-surface').first()).toBeVisible();
  return chat;
}

test.afterEach(resetControls);

test('form mode onboarding validates required fields, persists variables, hides banner, and reopens from chat menu', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const chat = await startRisuBotChat(page, '온보딩 폼 테스트', {
    first_mes: '여정: {{getvar::route}} / 특성: {{getvar::traits}} / 이름: {{getvar::hero}}',
    extensions: {
      risuai: {
        defaultVariables: 'route=harbor\nhero=익명',
        onboarding: {
          enabled: true,
          mode: 'form',
          title: '모험 초기 설정',
          description: '시작 경로와 주인공 설정을 골라 주세요.',
          floatingButton: true,
          questions: [
            {
              id: 'q-route',
              title: '시작 경로',
              description: '어디에서 이야기를 시작할까요?',
              type: 'single',
              varName: 'route',
              required: true,
              options: [
                { label: '안개 항구', value: 'harbor' },
                { label: '성채 광장', value: 'citadel' },
              ],
            },
            {
              id: 'q-traits',
              title: '보유 특성',
              type: 'multiple',
              varName: 'traits',
              required: true,
              options: [
                { label: '용감함', value: 'brave' },
                { label: '신중함', value: 'cautious' },
                { label: '직관력', value: 'keen' },
              ],
            },
            {
              id: 'q-hero',
              title: '주인공 호칭',
              type: 'text',
              varName: 'hero',
              placeholder: '예: 에린',
              required: true,
            },
          ],
        },
      },
    },
  });

  // Pending banner and floating button are visible before completion
  const banner = page.getByTestId('risu-onboarding-banner');
  const fab = page.getByTestId('risu-onboarding-fab');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('모험 초기 설정');
  await expect(fab).toBeVisible();

  await banner.click();
  const dialog = page.getByTestId('risu-onboarding-dialog');
  await expect(dialog).toBeVisible();

  // Required validation blocks submission when multiple-choice question has no answer yet
  await dialog.getByTestId('risu-onboarding-done').click();
  await expect(dialog.getByRole('alert')).toContainText('필수 항목을 선택해 주세요.');
  await expect(dialog).toBeVisible();

  // Fill single, multiple, and text fields
  await dialog.getByLabel('성채 광장').check();
  await dialog.getByLabel('용감함').check();
  await dialog.getByLabel('직관력').check();
  await dialog.getByLabel('주인공 호칭').fill('세라');

  await page.screenshot({ path: testInfo.outputPath('onboarding-form-desktop.png') });

  await dialog.getByTestId('risu-onboarding-done').click();
  await expect(dialog).toBeHidden();
  await expect(banner).toBeHidden();
  await expect(fab).toBeVisible();

  // Chat variables and rendered scene reflect saved answers
  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/chats/${chat.id}/variables`);
      const body = (await res.json()) as { values: Record<string, string> };
      return body.values;
    })
    .toEqual({
      route: 'citadel',
      traits: '["brave","keen"]',
      hero: '세라',
    });

  await expect(page.locator('.risu-message-surface').first()).toContainText('여정: citadel');
  await expect(page.locator('.risu-message-surface').first()).toContainText('이름: 세라');

  // Reopen from chat menu in mobile viewport and verify saved answers + skip preserves values
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.locator('.chat-menu > summary').click();
  await page.getByTestId('chat-menu-risu-onboarding').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('성채 광장')).toBeChecked();
  await expect(dialog.getByLabel('용감함')).toBeChecked();
  await expect(dialog.getByLabel('직관력')).toBeChecked();
  await expect(dialog.getByLabel('주인공 호칭')).toHaveValue('세라');

  await page.screenshot({ path: testInfo.outputPath('onboarding-form-mobile.png') });

  // Edit locally, then click skip -> saved variables must stay intact
  await dialog.getByLabel('주인공 호칭').fill('변경취소');
  await dialog.getByTestId('risu-onboarding-skip').click();
  await expect(dialog).toBeHidden();

  const afterSkip = (await (await page.request.get(`/api/chats/${chat.id}/variables`)).json()) as {
    values: Record<string, string>;
  };
  expect(afterSkip.values.hero).toBe('세라');
});

test('HTML fullCustomHTML onboarding renders custom floatingButtonHTML, live CBS updates, toggle arrays, and strips XSS', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const chat = await startRisuBotChat(page, '온보딩 HTML 테스트', {
    first_mes: '직업={{getvar::job}} / 태그={{getvar::tags}}',
    extensions: {
      risuai: {
        defaultVariables: 'job=novice',
        onboarding: {
          enabled: true,
          mode: 'html',
          title: '커스텀 직업 선택',
          fullCustomHTML: true,
          floatingButton: true,
          floatingButtonHTML: `<style>.fab-pill{padding:8px 14px;border-radius:999px;background:#1d2433;color:#f5f7ff;font-weight:700;font-size:13px;border:1px solid #5c7cfa}</style><div class="fab-pill">직업: {{getvar::job}}</div>`,
          html: `<style>
            .panel{padding:24px;background:#141822;color:#eef2ff;display:grid;gap:14px}
            .row{display:flex;gap:8px;flex-wrap:wrap}
            .opt{padding:8px 14px;border-radius:10px;border:1px solid #49536e;background:#1e2536;color:#eef2ff}
            .opt.selected{border-color:#74c0fc;background:#263959}
            .done{padding:10px 16px;border-radius:10px;border:none;background:#4c6ef5;color:#fff;font-weight:700}
          </style>
          <script>window.__onboardingXss = 'script';</script>
          <img src="x" onerror="window.__onboardingXss = 'onerror'">
          <div class="panel">
            <h2>커스텀 직업 선택</h2>
            <p class="live-status">현재 직업: {{getvar::job}}</p>
            {{#when::job::vis::mage}}<p class="mage-badge">마법사 전용 분기 활성</p>{{:else}}<p class="other-badge">기본 분기</p>{{/when}}
            <div class="row">
              <button class="opt" risu-change-var-name="job" risu-change-var-value="mage">마법사</button>
              <button class="opt" risu-change-var-name="job" risu-change-var-value="knight">기사</button>
            </div>
            <div class="row">
              <button class="opt" risu-change-var-name="tags" risu-change-var-value="fire" risu-change-var-mode="toggle">화염</button>
              <button class="opt" risu-change-var-name="tags" risu-change-var-value="ice" risu-change-var-mode="toggle">빙결</button>
            </div>
            <button class="done" risu-onboarding-action="done">설정 마치고 시작</button>
          </div>`,
        },
      },
    },
  });

  // Custom floating button renders initial CBS
  const customFab = page.getByTestId('risu-onboarding-fab-custom');
  await expect(customFab).toBeVisible();
  await expect(customFab.locator('.fab-pill')).toHaveText('직업: novice');

  // Open via custom floating button
  await customFab.click();
  const dialog = page.getByTestId('risu-onboarding-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveClass(/is-full-custom/);
  // fullCustomHTML hides default modal footer
  await expect(dialog.getByTestId('risu-onboarding-done')).toHaveCount(0);

  const host = dialog.getByTestId('risu-onboarding-html-host');
  await expect(host.locator('.live-status')).toHaveText('현재 직업: novice');
  await expect(host.locator('.other-badge')).toBeVisible();

  // Verify XSS payloads did not execute
  const xssValue = await page.evaluate(
    () => (window as unknown as { __onboardingXss?: string }).__onboardingXss ?? null
  );
  expect(xssValue).toBeNull();

  // Click single variable binding -> live CBS updates + .selected & .x-risu-selected classes applied
  const mageBtn = host.locator('[risu-change-var-name="job"][risu-change-var-value="mage"]');
  await mageBtn.click();
  await expect(host.locator('.live-status')).toHaveText('현재 직업: mage');
  await expect(host.locator('.mage-badge')).toBeVisible();
  await expect(mageBtn).toHaveClass(/\bselected\b/);
  await expect(mageBtn).toHaveClass(/\bx-risu-selected\b/);

  // Toggle multi-select tags (add fire & ice, then toggle fire off)
  const fireBtn = host.locator('[risu-change-var-name="tags"][risu-change-var-value="fire"]');
  const iceBtn = host.locator('[risu-change-var-name="tags"][risu-change-var-value="ice"]');
  await fireBtn.click();
  await expect(fireBtn).toHaveClass(/\bselected\b/);
  await iceBtn.click();
  await expect(iceBtn).toHaveClass(/\bselected\b/);

  await page.screenshot({ path: testInfo.outputPath('onboarding-html-fullcustom-desktop.png') });

  await fireBtn.click();
  await expect(fireBtn).not.toHaveClass(/\bselected\b/);
  await expect(iceBtn).toHaveClass(/\bselected\b/);

  // Close & mark done via risu-onboarding-action="done"
  await host.locator('[risu-onboarding-action="done"]').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('risu-onboarding-banner')).toBeHidden();

  // Floating button CBS refreshes to reflect updated variable
  await expect(customFab.locator('.fab-pill')).toHaveText('직업: mage');

  const vars = (await (await page.request.get(`/api/chats/${chat.id}/variables`)).json()) as {
    values: Record<string, string>;
  };
  expect(vars.values).toEqual({
    job: 'mage',
    tags: '["ice"]',
  });
});

test('Lua alertInput(id, prompt, defaultValue) prefills RisuInteractionDialog and persists user reply', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  const chat = await startRisuBotChat(page, 'Lua alertInput 기본값 테스트', {
    first_mes: '<button risu-btn="ask-name">이름 설정</button> 현재={{getvar::hero_name}}',
    extensions: {
      risuai: {
        triggerscript: [
          {
            comment: 'alertInput defaultValue test',
            type: 'start',
            conditions: [],
            effect: [
              {
                type: 'triggerlua',
                code: `onButtonClick = async(function(id, name)
  if name == 'ask-name' then
    local answer = alertInput(id, '주인공 이름을 적어주세요', '아리아'):await()
    setChatVar(id, 'hero_name', answer)
  end
end)`,
              },
            ],
          },
        ],
      },
    },
  });

  const surface = page.locator('.risu-message-surface').first();
  await surface.locator('button[risu-btn="ask-name"]').click();

  const input = page.getByLabel('입력 내용', { exact: true });
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('아리아');

  await input.fill('에린');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await expect(input).toBeHidden();

  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/chats/${chat.id}/variables`);
      const body = (await res.json()) as { values: Record<string, string> };
      return body.values.hero_name;
    })
    .toBe('에린');
  await expect(surface).toContainText('현재=에린');
});

test('fullCustomHTML without custom close action exposes fallback Done/Skip/Close bar and flushes dirty inputs on Done', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });

  // 1. fullCustomHTML card that omits risu-onboarding-action -> fallback bar appears and flushes dirty input on Done
  const fallbackChat = await startRisuBotChat(page, '온보딩 폴백 바 테스트', {
    first_mes: '영웅={{getvar::hero}}',
    extensions: {
      risuai: {
        onboarding: {
          enabled: true,
          mode: 'html',
          title: '폴백 커스텀 설정',
          fullCustomHTML: true,
          html: `<div class="panel">
            <label>영웅 이름 <input type="text" risu-change-var-name="hero" placeholder="이름 입력" /></label>
          </div>`,
        },
      },
    },
  });

  const banner = page.getByTestId('risu-onboarding-banner');
  await expect(banner).toBeVisible();
  await banner.click();

  const dialog = page.getByTestId('risu-onboarding-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveClass(/is-full-custom/);
  await expect(dialog.getByTestId('risu-onboarding-fallback-actions')).toBeVisible();

  const heroInput = dialog
    .getByTestId('risu-onboarding-html-host')
    .locator('input[risu-change-var-name="hero"]');
  await heroInput.click();
  await heroInput.fill('카엘');

  // Click fallback Done directly without manually blurring input first
  await dialog.getByTestId('risu-onboarding-fallback-done').click();
  await expect(dialog).toBeHidden();
  await expect(banner).toBeHidden();

  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/chats/${fallbackChat.id}/variables`);
      const body = (await res.json()) as { values: Record<string, string> };
      return body.values;
    })
    .toEqual({ hero: '카엘' });
  await expect(page.locator('.risu-message-surface').first()).toContainText('영웅=카엘');

  // 2. Non-focusable <div risu-onboarding-action="done"> clicked while input is focused (no blur/change fired)
  const divDoneChat = await startRisuBotChat(page, '온보딩 입력 직후 완료 테스트', {
    first_mes: '좌우명={{getvar::motto}}',
    extensions: {
      risuai: {
        onboarding: {
          enabled: true,
          mode: 'html',
          title: '즉시 완료 설정',
          fullCustomHTML: true,
          html: `<div class="panel">
            <input type="text" risu-change-var-name="motto" placeholder="좌우명" />
            <div class="done-div" risu-onboarding-action="done">바로 시작</div>
          </div>`,
        },
      },
    },
  });

  await page.getByTestId('risu-onboarding-banner').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('risu-onboarding-fallback-actions')).toHaveCount(0);

  const host = dialog.getByTestId('risu-onboarding-html-host');
  const mottoInput = host.locator('input[risu-change-var-name="motto"]');
  await mottoInput.click();
  await mottoInput.fill('안개를 뚫고');
  await host.locator('.done-div').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('risu-onboarding-banner')).toBeHidden();

  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/chats/${divDoneChat.id}/variables`);
      const body = (await res.json()) as { values: Record<string, string> };
      return body.values;
    })
    .toEqual({ motto: '안개를 뚫고' });
  await expect(page.locator('.risu-message-surface').first()).toContainText('좌우명=안개를 뚫고');
});
