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
import { openChatSettings, selectChatSettingsSection } from './ui-navigation.js';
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

for (const mode of ['form', 'html'] as const) {
  test(`legacy ${mode} onboarding stays inactive and starting variables remain editable`, async ({
    page,
  }) => {
    await page.setViewportSize(
      mode === 'form'
        ? { width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT }
        : { width: MOBILE_WIDTH, height: MOBILE_HEIGHT }
    );
    const calls: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/risu-onboarding/')) calls.push(request.url());
    });
    const chat = await startRisuBotChat(page, '시작 변수 테스트', {
      first_mes: '시작 지점={{getvar::route}}',
      extensions: {
        risuai: {
          defaultVariables: 'route=harbor',
          onboarding: {
            enabled: true,
            mode,
            title: '모험 초기 설정',
            floatingButton: true,
            floatingButtonHTML: '<b>시작 경로 선택</b>',
            html: '<input risu-change-var-name="route">',
            questions: [{ id: 'route', title: '시작 지점', type: 'text', varName: 'route' }],
          },
        },
      },
    });
    await expect(page.locator('.risu-message-surface').first()).toContainText('시작 지점=harbor');
    await page.locator('.chat-menu > summary').click();
    await expect(page.getByTestId('chat-menu-risu-onboarding')).toHaveCount(0);
    await expect(page.locator('[data-testid^="risu-onboarding-"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await openChatSettings(page);
    await selectChatSettingsSection(page, '채팅 변수');
    const route = page.getByLabel('route 문자열 값', { exact: true });
    await expect(route).toHaveValue('harbor');
    await route.fill('citadel');
    await page.getByRole('button', { name: '채팅 변수 저장' }).click();
    await expect(page.getByText('채팅 변수를 저장했어요. 다음 생성부터 적용해요.')).toBeVisible();
    const response = await page.request.get(`/api/chats/${chat.id}`);
    expect((await response.json()).chat.settings.risuOnboardingDone).toBeUndefined();
    expect(calls).toEqual([]);
  });
}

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
