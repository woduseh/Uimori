import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Connection, ModelPreset, ModelWorkspace } from '../core/product.js';
import { DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { preservePromptWorkspace } from './fixtures/prompt-workspace.js';
import { navigationAction, openProviderMenu, selectSettingsSection } from './ui-navigation.js';

preservePromptWorkspace();

async function openSettings(page: Page, request: APIRequestContext) {
  const title = `설정 초안 검증 ${Date.now()}`;
  const connectionResponse = await request.post('/api/connections', {
    data: {
      title,
      protocol: 'openai-responses-v1',
      endpoint: 'http://127.0.0.1:9/v1',
      apiKey: 'SYNTHETIC_ONLY',
      enabled: true,
    },
  });
  expect(connectionResponse.ok(), await connectionResponse.text()).toBe(true);
  const connection = (await connectionResponse.json()) as Connection;
  const modelResponse = await request.post('/api/model-presets', {
    data: {
      title,
      connectionId: connection.id,
      modelId: 'synthetic-model',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    },
  });
  expect(modelResponse.ok(), await modelResponse.text()).toBe(true);
  const model = (await modelResponse.json()) as ModelPreset;
  const linked = await request.put('/api/model-workspace', {
    data: { routes: { main: { id: model.id }, translation: null } },
  });
  expect(linked.ok(), await linked.text()).toBe(true);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 960 });
  await page.goto('/');
  await navigationAction(page, '설정');
  return model;
}

async function routes(request: APIRequestContext) {
  const response = await request.get('/api/model-workspace');
  expect(response.ok()).toBe(true);
  return ((await response.json()) as ModelWorkspace).routes;
}

test('copying a model starts with its own role assignment choice', async ({ page, request }) => {
  const model = await openSettings(page, request);
  await selectSettingsSection(page, '프로바이더와 모델');
  await page.getByRole('button', { name: '모델 프리셋', exact: true }).click();
  await page.getByRole('button', { name: '새 모델 입력', exact: true }).click();
  const form = page.getByRole('form', { name: '모델 편집 양식' });
  const assign = form.getByRole('checkbox', { name: /등록 후 본문과 번역 모델로 바로 지정/ });
  await expect(assign).not.toBeChecked();
  await assign.check();
  await form.getByRole('button', { name: '모델 편집 끝내기', exact: true }).click();
  await openProviderMenu(page, '모델', model.title);
  await page.getByRole('button', { name: `${model.title} 모델 복제`, exact: true }).click();
  await expect(assign).not.toBeChecked();
  const copyTitle = `${model.title} 사본`;
  await form.getByLabel('모델 프리셋 이름').fill(copyTitle);
  await form.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: `${copyTitle} 모델 프리셋 등록됨` })
  ).toBeVisible();
  expect(await routes(request)).toMatchObject({ main: { id: model.id }, translation: null });
});

test('opening the guide from About waits for a decision on edits from other settings tabs', async ({
  page,
  request,
}) => {
  const model = await openSettings(page, request);
  await selectSettingsSection(page, '역할별 모델');
  const main = page.getByLabel('본문 모델', { exact: true });
  await expect(main).toHaveValue(model.id);
  await main.selectOption('');
  const guide = page.getByTestId('onboarding-guide');
  const guard = page.getByRole('alertdialog', { name: '미저장 설정 확인', exact: true });
  await selectSettingsSection(page, '앱 정보');
  await page.getByTestId('about-open-guide').click();
  await expect(guard).toBeVisible();
  await expect(guide).toBeHidden();
  await guard.getByRole('button', { name: '계속 편집' }).click();
  await page
    .getByRole('tab', { name: '역할별 모델 (저장하지 않은 변경 있음)', exact: true })
    .click();
  await expect(main).toHaveValue('');
  await selectSettingsSection(page, '앱 정보');
  await page.getByTestId('about-open-guide').click();
  await guard.getByRole('button', { name: '초안 버리고 닫기' }).click();
  await expect(guide).toBeVisible();
  await expect(page.getByRole('dialog', { name: '설정', exact: true })).toBeHidden();
  expect((await routes(request)).main?.id).toBe(model.id);
});
