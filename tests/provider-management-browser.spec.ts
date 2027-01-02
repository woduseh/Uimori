import { openProviderModel, navigationAction } from './ui-navigation.js';
import { MOBILE_WIDTH, DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { preservePromptWorkspace } from './fixtures/prompt-workspace.js';
import { visualReview } from './fixtures/visual-review.js';
import {
  openProviderMenu,
  revealProviderDiagnostics,
  selectSettingsSection,
  startProviderConnection,
} from './ui-navigation.js';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Connection, Library, ModelPreset, ModelWorkspace } from '../core/product.js';
import { generateKeyPairSync } from 'node:crypto';
import type { ProviderTestStatus } from '#contracts';

async function api<T>(
  request: APIRequestContext,
  path: string,
  body?: unknown,
  method = 'POST'
): Promise<T> {
  const response =
    body === undefined
      ? await request.get('/api' + path)
      : await request.fetch('/api' + path, { method, data: body });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}
const library = (request: APIRequestContext) => api<Library>(request, '/library');
const connectionInput = (title: string) => ({
  title,
  protocol: 'openai-responses-v1',
  endpoint: 'http://127.0.0.1:9/v1',
  apiKey: 'PM_SYNTHETIC_KEY',
  enabled: true,
});
const modelInput = (connection: Connection, title: string) => ({
  title,
  connectionId: connection.id,
  modelId: 'synthetic-model',
  maxOutputTokens: 8192,
  temperature: null,
  enabled: true,
});
const connectionBody = (item: Connection, changes: Record<string, unknown> = {}) => ({
  title: item.title,
  protocol: item.protocol,
  endpoint: item.endpoint,
  credentialRef: item.credentialRef,
  enabled: item.enabled,
  expectedRevision: item.revision,
  ...changes,
});
async function settings(page: Page) {
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '프로바이더와 모델');
  await expect(page.getByTestId('connection-editor')).toBeVisible();
}
function observe(page: Page) {
  const errors: string[] = [],
    generations: string[] = [],
    legacyReads: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (/\/api\/revisions\/(?:model|connection)\//.test(new URL(request.url()).pathname))
      legacyReads.push(request.url());
    if (
      request.method() === 'POST' &&
      /\/(?:runs|translation|retranslate)$/.test(new URL(request.url()).pathname)
    )
      generations.push(request.url());
  });
  return { errors, generations, legacyReads };
}

test('PMUI01 mobile template registration selects the connection, reports catalog failure honestly and saves manual options', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  const title = 'PMUI01 ' + Date.now(),
    observed = observe(page);
  await page.route('**/api/health', async (route) => {
    const response = await route.fetch();
    const health = await response.json();
    await route.fulfill({ response, json: { ...health, testMode: false } });
  });
  await settings(page);
  const form = page.getByRole('form', { name: '프로바이더 편집 양식' }),
    modelForm = page.getByRole('form', { name: '모델 편집 양식' });
  await startProviderConnection(page);
  await expect(page.getByText('개발 및 검사용 프로바이더', { exact: true })).toHaveCount(0);
  await page
    .getByRole('region', { name: '프로바이더 선택', exact: true })
    .getByRole('button', { name: /OpenAI Responses/ })
    .click();
  await expect(
    form.getByLabel('프로바이더 프로토콜').locator('option[value="fixture-sse-v1"]')
  ).toHaveCount(0);
  await form.getByLabel('프로바이더 프로토콜').selectOption('openai-responses-v1');
  await expect(form.getByLabel('API 기본 주소')).toHaveValue('https://api.openai.com/v1');
  await form.getByLabel('API 기본 주소').fill('http://127.0.0.1:9/v1');
  await form.getByLabel('프로바이더 이름', { exact: true }).fill(title);
  await form.getByLabel('API 키').fill('PM_SYNTHETIC_KEY');
  await form.getByLabel('이 프로바이더 사용').check();
  const registerConnection = form.getByRole('button', { name: '프로바이더 등록', exact: true });
  await expect(registerConnection).toHaveText('등록');
  await registerConnection.click();
  await expect(
    page.getByRole('status').filter({ hasText: title + ' 프로바이더 등록됨' })
  ).toBeVisible();
  const connection = (await library(request)).connections.find((item) => item.title === title)!;
  expect(connection).toBeTruthy();
  expect(JSON.stringify(connection)).not.toContain('PM_SYNTHETIC_KEY');
  await expect(modelForm.getByLabel('프로바이더', { exact: true })).toHaveValue(`${connection.id}`);
  await page.route(`**/api/connections/${connection.id}/catalog`, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...connection, catalogError: 'CATALOG_UNAVAILABLE' }),
        })
      : route.fallback()
  );
  await modelForm.getByLabel('모델 ID', { exact: true }).fill('synthetic/manual-id');
  await modelForm.getByText('모델 목록에서 선택', { exact: true }).click();
  await modelForm.getByRole('button', { name: '모델 목록 새로고침', exact: true }).click();
  await expect(page.getByTestId('connection-editor').getByRole('alert')).toContainText(
    '모델 목록을 확인하지 못했어요'
  );
  await expect(page.getByRole('status').filter({ hasText: '모델 목록 조회 완료' })).toHaveCount(0);
  await expect(modelForm.getByLabel('모델 ID', { exact: true })).toHaveValue('synthetic/manual-id');
  await modelForm.getByLabel('모델 프리셋 이름').fill(title + ' 수동 모델');
  if (visualReview)
    await modelForm
      .locator('.toggle-row')
      .filter({ hasText: '새 실행에 이 모델 사용' })
      .screenshot({ path: info.outputPath('model-visibility-switch.png') });
  await modelForm.getByRole('button', { name: '고급', exact: true }).click();
  await modelForm.getByText('요금과 추정 비용', { exact: true }).click();
  await modelForm.getByLabel('요금 기준', { exact: true }).selectOption('manual');
  await modelForm.getByLabel('Standard 입력 요금', { exact: true }).fill('2');
  await modelForm.getByLabel('Standard 출력 요금', { exact: true }).fill('8');
  await modelForm.getByLabel('Standard 입력 요금').scrollIntoViewIfNeeded();
  if (visualReview)
    await page.screenshot({ path: info.outputPath('provider-management-mobile-pricing.png') });
  await modelForm.getByRole('button', { name: '기본', exact: true }).click();
  await modelForm.getByLabel('모델 프리셋 이름').scrollIntoViewIfNeeded();
  if (visualReview)
    await page.screenshot({ path: info.outputPath('provider-management-mobile-model.png') });
  const registerModel = modelForm.getByRole('button', { name: '모델 프리셋 등록', exact: true });
  await expect(registerModel).toHaveText('등록');
  await registerModel.click();
  await expect(
    page.getByRole('status').filter({ hasText: title + ' 수동 모델 모델 프리셋 등록됨' })
  ).toBeVisible();
  const saved = (await library(request)).models.find(
    (item) => item.title === title + ' 수동 모델'
  )!;
  expect(saved).toMatchObject({
    connectionId: connection.id,
    modelId: 'synthetic/manual-id',
    source: { kind: 'manual', catalogUpdatedAt: null },
  });
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
  expect(observed.legacyReads).toEqual([]);
});

test('PMUI02 connection clone requires review and a focused draft saves the last edit', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  const title = 'PMUI02 ' + Date.now(),
    observed = observe(page);
  await page.route('**/api/health', async (route) => {
    const response = await route.fetch();
    const health = await response.json();
    await route.fulfill({ response, json: { ...health, testMode: false } });
  });
  const original = await api<Connection>(request, '/connections', connectionInput(title));
  await settings(page);
  const form = page.getByRole('form', { name: '프로바이더 편집 양식' });
  await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await openProviderMenu(page, '프로바이더', title);
  await page.getByRole('button', { name: title + ' 프로바이더 복제', exact: true }).click();
  await expect(form.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(title + ' 사본');
  await expect(form.getByLabel('이 프로바이더 사용')).not.toBeChecked();
  await expect(form.getByLabel('API 키')).toHaveValue('');
  expect(
    (await library(request)).connections.filter((item) => item.title.startsWith(title))
  ).toHaveLength(1);
  await form.getByRole('button', { name: '프로바이더 등록', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: title + ' 사본 프로바이더 등록됨' })
  ).toBeVisible();
  const copied = (await library(request)).connections.find(
    (item) => item.title === title + ' 사본'
  )!;
  expect(copied.id).not.toBe(original.id);
  expect(copied.enabled).toBe(false);
  expect((await library(request)).connections.find((item) => item.id === original.id)).toEqual(
    original
  );
  await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
  await page.getByRole('button', { name: title + ' 프로바이더 수정', exact: true }).click();
  await form.getByLabel('프로바이더 이름', { exact: true }).fill(title + ' 내 초안');
  const rotated = await api<Connection>(
    request,
    `/connections/${original.id}`,
    connectionBody(original, {
      title: title + ' 다른 변경',
      enabled: false,
      apiKey: 'PM_SYNTHETIC_ROTATION',
    }),
    'PUT'
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(form.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(title + ' 내 초안');
  const put = page.waitForRequest(
    (request) => request.method() === 'PUT' && request.url().endsWith(`/connections/${original.id}`)
  );
  await form.getByRole('button', { name: '프로바이더 변경 저장', exact: true }).click();
  expect((await put).postDataJSON()).toEqual({ title: title + ' 내 초안' });
  expect(rotated.credentialRef).not.toBe(original.credentialRef);
  await expect
    .poll(async () => (await library(request)).connections.find((item) => item.id === original.id))
    .toMatchObject({
      title: title + ' 내 초안',
      enabled: false,
      credentialRef: rotated.credentialRef,
      revision: 3,
    });
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
  expect(observed.legacyReads).toEqual([]);
});

test('PMUI15 a model deleted on another screen keeps the draft and says so instead of offering a reload', async ({
  page,
  request,
}) => {
  const title = 'PMUI15 ' + Date.now(),
    observed = observe(page);
  const connection = await api<Connection>(request, '/connections', connectionInput(title));
  const model = await api<ModelPreset>(
    request,
    '/model-presets',
    modelInput(connection, title + ' model')
  );
  await settings(page);
  await openProviderModel(page, model.title);
  const form = page.getByRole('form', { name: '모델 편집 양식' });
  const name = form.getByLabel('모델 프리셋 이름', { exact: true });
  await name.fill(model.title + ' 내 초안');
  const deleted = await request.fetch(`/api/model-presets/${model.id}`, {
    method: 'DELETE',
    data: { expectedRevision: model.revision },
  });
  expect(deleted.ok(), await deleted.text()).toBeTruthy();
  await form.getByRole('button', { name: '모델 변경 저장', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: '저장본 확인' })).toHaveCount(0);
  await expect(form.getByRole('alert')).toContainText('이 모델은 다른 화면에서 삭제됐어요.');
  await expect(name).toHaveValue(model.title + ' 내 초안');
  await expect(
    form.getByRole('button', { name: '최신 모델 설정 불러오기', exact: true })
  ).toHaveCount(0);
  await expect(form.getByRole('button', { name: /삭제/ })).toHaveCount(0);
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
});

test('PMUI18 a provider just created while the library list fails to reload is not reported as deleted', async ({
  page,
  request,
}) => {
  const title = 'PMUI18 ' + Date.now(),
    observed = observe(page);
  const connection = await api<Connection>(request, '/connections', connectionInput(title));
  const model = await api<ModelPreset>(
    request,
    '/model-presets',
    modelInput(connection, title + ' model')
  );
  await settings(page);
  await openProviderModel(page, model.title);
  await page
    .getByRole('form', { name: '모델 편집 양식' })
    .getByLabel('모델 프리셋 이름', { exact: true })
    .fill(model.title + ' 내 초안');
  await startProviderConnection(page);
  await page
    .getByRole('region', { name: '프로바이더 선택', exact: true })
    .getByRole('button', { name: /Codex/ })
    .click();
  const form = page.getByRole('form', { name: '프로바이더 편집 양식' });
  await form.getByLabel('프로바이더 이름', { exact: true }).fill(title + ' 새 Codex');
  await page.route('**/api/library**', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 503, json: { error: 'Synthetic library failure' } })
      : route.continue()
  );
  await form.getByRole('button', { name: '프로바이더 등록', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: '편집 중인 초안 확인' })).toBeVisible();
  await expect
    .poll(async () =>
      (await library(request)).connections.some((item) => item.title === title + ' 새 Codex')
    )
    .toBe(true);
  await expect(form).not.toContainText('이 프로바이더는 다른 화면에서 삭제됐어요.');
  await expect(form).not.toContainText('프로바이더가 변경됐어요.');
  expect(observed.errors).toEqual([]);
});

test('PMUI07 quick setup selects a cached catalog model and keeps drafts across workspace pages', async ({
  page,
  request,
}, info) => {
  const observed = observe(page);
  const catalogSnapshots = new Map<
    string,
    Pick<Connection, 'catalog' | 'catalogError' | 'catalogUpdatedAt'>
  >();
  await page.route(/\/api\/library(?:\?.*)?$/u, async (route) => {
    const response = await route.fetch(),
      body = (await response.json()) as Library;
    body.connections = body.connections.map((connection) => ({
      ...connection,
      ...catalogSnapshots.get(connection.id),
    }));
    await route.fulfill({ response, json: body });
  });
  for (const width of [MOBILE_WIDTH]) {
    await page.setViewportSize({ width, height: 915 });
    await settings(page);
    const title = `PMUI07 ${width} ${Date.now()}`,
      form = page.getByRole('form', { name: '프로바이더 편집 양식' }),
      modelForm = page.getByRole('form', { name: '모델 편집 양식' });
    await startProviderConnection(page);
    await expect(page.getByRole('region', { name: '프로바이더 선택', exact: true })).toBeVisible();
    await page.getByText('개발 및 검사용 프로바이더', { exact: true }).click();
    await page.getByRole('button', { name: '로컬 fixture로 설정', exact: true }).click();
    await form.getByLabel('프로바이더 이름', { exact: true }).fill(title);
    await form.getByLabel('로컬 요청 주소').fill('http://127.0.0.1:9/turn');
    await page.getByRole('button', { name: '모델 프리셋', exact: true }).click();
    await expect(form).not.toBeVisible();
    await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
    await page
      .getByRole('button', { name: '프로바이더 편집 이어 하기: ' + title, exact: true })
      .click();
    await expect(form.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(title);
    await form.getByRole('button', { name: '프로바이더 등록', exact: true }).click();
    await expect(modelForm).toBeVisible();
    const connection = (await library(request)).connections.find((item) => item.title === title)!;
    expect(connection).toBeTruthy();
    const catalog = [
      {
        id: 'synthetic/catalog-alpha',
        name: title + ' Alpha',
        capabilities: {},
        priceRevision: null,
      },
      {
        id: 'synthetic/catalog-beta',
        name: title + ' Beta',
        capabilities: {},
        priceRevision: null,
      },
    ];
    let catalogRequests = 0;
    await page.route(`**/api/connections/${connection.id}/catalog`, (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      catalogRequests++;
      const snapshot = {
        catalog,
        catalogError: null,
        catalogUpdatedAt: '2026-09-07T00:00:00.000Z',
      };
      catalogSnapshots.set(connection.id, snapshot);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...connection, ...snapshot }),
      });
    });
    await modelForm.getByText('모델 목록에서 선택', { exact: true }).click();
    await modelForm.getByRole('button', { name: '모델 목록 새로고침', exact: true }).click();
    await modelForm.getByLabel('모델 목록 검색').fill('catalog-beta');
    const picker = modelForm.getByRole('region', { name: '저장된 모델 목록에서 선택' });
    await expect(picker.locator('.provider-catalog-choice')).toHaveCount(1);
    await picker.getByRole('button', { name: new RegExp(title + ' Beta') }).click();
    await expect(modelForm.getByLabel('모델 프리셋 이름')).toHaveValue(title + ' Beta');
    await expect(modelForm.getByLabel('모델 ID', { exact: true })).toHaveValue(
      'synthetic/catalog-beta'
    );
    await modelForm.getByLabel('최대 출력 토큰').fill('1024');
    await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
    await expect(modelForm).not.toBeVisible();
    await page.getByRole('button', { name: '모델 프리셋', exact: true }).click();
    await page
      .getByRole('button', { name: '모델 편집 이어 하기: ' + title + ' Beta', exact: true })
      .click();
    await expect(modelForm.getByLabel('최대 출력 토큰')).toHaveValue('1024');
    await expect(modelForm.getByLabel('모델 ID', { exact: true })).toHaveValue(
      'synthetic/catalog-beta'
    );
    if (visualReview)
      await page.screenshot({ path: info.outputPath(`provider-management-catalog-${width}.png`) });
    await modelForm.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();
    await expect(page.getByRole('region', { name: '저장한 모델 프리셋' })).toBeVisible();
    await expect(modelForm).not.toBeVisible();
    await expect
      .poll(async () =>
        (await library(request)).models.find((item) => item.title === title + ' Beta')
      )
      .toMatchObject({
        modelId: 'synthetic/catalog-beta',
        connectionId: connection.id,
        maxOutputTokens: 1024,
      });
    expect(catalogRequests).toBe(1);
  }
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
  expect(observed.legacyReads).toEqual([]);
});

test('PMUI08 Vertex JSON draft is validated and saved with the connection', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await settings(page);
  const title = 'PMUI08 ' + Date.now(),
    observed = observe(page);
  await startProviderConnection(page);
  await page
    .getByRole('region', { name: '프로바이더 선택', exact: true })
    .getByRole('button', { name: /Google Agent Platform/ })
    .click();
  const form = page.getByRole('form', { name: '프로바이더 편집 양식' }),
    upload = form.getByRole('region', { name: 'Google 서비스 계정 JSON' }),
    file = upload.getByLabel('Google 키 JSON 파일');
  const originalEndpoint =
    'https://aiplatform.googleapis.com/v1/projects/synthetic-original/locations/global/publishers/google/models';
  await form.getByLabel('프로바이더 이름', { exact: true }).fill(title);
  await form.getByLabel('Google Agent Platform 요청 주소').fill(originalEndpoint);
  const projectId = 'synthetic-project',
    clientEmail = 'test@synthetic-project.iam.gserviceaccount.com';
  let uploads = 0;
  let uploadBody: unknown;
  page.on('request', (r) => {
    if (
      r.method() === 'POST' &&
      r.url().endsWith('/api/provider-management/vertex-credentials/validate')
    ) {
      uploads++;
      uploadBody = r.postDataJSON();
    }
  });
  for (const [body, message] of [
    ['{broken', '파일 형식을 확인해 주세요'],
    [JSON.stringify({ project_id: projectId }), 'type이 service_account'],
    [' '.repeat(64 * 1024 + 1), '64 KB 이하'],
  ]) {
    await file.setInputFiles({
      name: 'synthetic-invalid.json',
      mimeType: 'application/json',
      buffer: Buffer.from(body),
    });
    await expect(upload.getByRole('alert')).toContainText(message);
    await expect(form.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(title);
    await expect(form.getByLabel('Google Agent Platform 요청 주소')).toHaveValue(originalEndpoint);
    await expect(form.getByLabel('API 키', { exact: true })).toHaveCount(0);
    await expect(form.getByLabel('모델 목록 API 키', { exact: true })).toHaveCount(0);
    expect(uploads).toBe(0);
  }
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const serviceAccount = {
    type: 'service_account',
    project_id: projectId,
    client_email: clientEmail,
    private_key: privateKey,
    private_key_id: 'a'.repeat(40),
    token_uri: 'https://oauth2.googleapis.com/token',
  };
  const uploaded = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/provider-management/vertex-credentials/validate') &&
      r.request().method() === 'POST'
  );
  await file.setInputFiles({
    name: 'synthetic-service-account.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(serviceAccount)),
  });
  await expect(upload.getByRole('status')).toContainText(`프로젝트: ${projectId}`);
  const uploadResponse = await uploaded;
  expect(uploadResponse.ok()).toBeTruthy();
  expect(await uploadResponse.json()).toEqual({ projectId, clientEmail });
  expect(uploads).toBe(1);
  expect(uploadBody).toEqual({ serviceAccount });
  await expect(form.getByLabel('API 키', { exact: true })).toHaveCount(0);
  await expect(form.getByLabel('모델 목록 API 키', { exact: true })).toHaveCount(0);
  await expect(upload.getByRole('status')).toContainText(projectId);
  const endpoint = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/publishers/google/models`;
  await expect(form.getByLabel('Google Agent Platform 요청 주소')).toHaveValue(endpoint);
  expect(
    await page.getByRole('dialog', { name: '설정', exact: true }).evaluate((node) => node.outerHTML)
  ).not.toContain(serviceAccount.private_key);
  await expect(file).toHaveValue('');
  await upload.scrollIntoViewIfNeeded();
  if (visualReview)
    await page.screenshot({
      path: info.outputPath('provider-management-vertex-upload-mobile.png'),
    });
  const replacement = {
    ...serviceAccount,
    client_email: `replacement@${projectId}.iam.gserviceaccount.com`,
  };
  await file.setInputFiles({
    name: 'synthetic-replacement.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(replacement)),
  });
  await expect(upload.getByRole('status')).toContainText(replacement.client_email);
  expect(uploads).toBe(2);
  expect(uploadBody).toEqual({ serviceAccount: replacement });
  let rejectOnce = true;
  await page.route('**/api/connections', async (route) => {
    if (route.request().method() === 'POST' && rejectOnce) {
      rejectOnce = false;
      await route.fulfill({ status: 400, json: { error: 'Synthetic save rejection' } });
    } else await route.continue();
  });
  const rejected = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/connections')
  );
  await form.getByRole('button', { name: '프로바이더 등록', exact: true }).click();
  expect((await rejected).status()).toBe(400);
  await expect(form.getByRole('button', { name: '프로바이더 등록', exact: true })).toBeEnabled();
  await expect(upload.getByRole('status')).toContainText(replacement.client_email);
  await expect(form.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(title);
  expect((await library(request)).connections.some((item) => item.title === title)).toBe(false);
  const posted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/connections')
  );
  await form.getByRole('button', { name: '프로바이더 등록', exact: true }).click();
  const saved = await posted;
  expect(saved.ok()).toBeTruthy();
  expect(saved.request().postDataJSON()).toMatchObject({
    serviceAccount: replacement,
    endpoint,
    title,
    protocol: 'vertex-gemini-v1',
  });
  const { credentialRef } = (await saved.json()) as { credentialRef: string };
  expect(credentialRef).toMatch(/^UIMORI_PROVIDER_VERTEX_FILE_[A-F0-9]{32}$/);
  await expect
    .poll(async () => (await library(request)).connections.find((item) => item.title === title))
    .toMatchObject({ credentialRef, endpoint });
  expect(JSON.stringify(await library(request))).not.toContain('BEGIN PRIVATE KEY');
  await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await page.getByRole('button', { name: title + ' 프로바이더 수정', exact: true }).click();
  await expect(form.getByRole('region', { name: 'Google 서비스 계정 JSON' })).toBeVisible();
  expect(
    (await library(request)).connections.find((item) => item.title === title)?.credentialRef
  ).toBe(credentialRef);
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
  expect(observed.legacyReads).toEqual([]);
});

const providerOptionCases = [
  {
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://api.anthropic.com/v1',
    modelId: 'claude-opus-5-5',
    choices: {
      '추론 강도': 'high',
      '실행 방식': 'batch',
      '사고 모드': 'disabled',
      '캐시 방식': 'explicit',
      '캐시 유지 시간': '5m',
    },
    saved: {
      outputEffort: 'high',
      executionMode: 'batch',
      thinkingMode: 'disabled',
      cacheMode: 'explicit',
      cacheTtl: '5m',
    },
    badge: 'Batch' as string | null,
    absent: ['reasoningEffort'],
    hidden: ['응답 상세도'],
  },
  {
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    modelId: 'gpt-6.2-astra',
    choices: {
      '추론 강도': 'high',
      '응답 상세도': 'low',
      '서비스 등급': 'flex',
      '실행 방식': 'batch',
    },
    saved: {
      reasoningEffort: 'high',
      verbosity: 'low',
      serviceTier: 'flex',
      executionMode: 'batch',
    },
    badge: 'Batch' as string | null,
    absent: ['thinkingLevel'],
    hidden: ['사고 모드'],
  },
  {
    protocol: 'openai-chat-v1',
    endpoint: 'https://compatible.invalid/v1',
    modelId: 'openai-chat-test',
    choices: {},
    saved: {},
    badge: null as string | null,
    absent: ['executionMode', 'thinkingLevel'],
    hidden: ['실행 방식'],
  },
  {
    protocol: 'openai-responses-v1',
    endpoint: 'https://compatible.invalid/v1',
    modelId: 'gpt-6.2-astra-custom',
    choices: { '서비스 등급': 'flex' },
    saved: { serviceTier: 'flex' },
    badge: null as string | null,
    absent: ['executionMode'],
    hidden: ['실행 방식'],
  },
  {
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/synthetic-pmui11/locations/global/publishers/google/models',
    modelId: 'gemini-4-carbon',
    choices: {
      '추론 강도': 'MEDIUM',
      '실행 방식': 'batch',
    },
    saved: {
      thinkingLevel: 'MEDIUM',
      executionMode: 'batch',
    },
    badge: 'Deferred' as string | null,
    absent: ['serviceTier'],
    hidden: ['서비스 등급'],
  },
  {
    protocol: 'google-gemini-v1',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    modelId: 'gemini-4-carbon',
    choices: {
      '서비스 등급': 'flex',
    },
    saved: {
      serviceTier: 'flex',
    },
    badge: null as string | null,
    absent: ['executionMode'],
    hidden: ['실행 방식'],
  },
];
for (const [index, item] of providerOptionCases.entries()) {
  test(`PMUI11 ${item.protocol}/${item.modelId} documented provider options lead each select and round-trip without generation`, async ({
    page,
    request,
  }, info) => {
    await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
    const observed = observe(page),
      prefix = 'PMUI11 ' + Date.now();
    const tabFor = (label: string) =>
      ['추론 강도', '응답 상세도', '서비스 등급', '실행 방식'].includes(label) ? '기본' : '고급';
    const title = prefix + ' ' + item.modelId,
      connection = await api<Connection>(request, '/connections', {
        title,
        protocol: item.protocol,
        endpoint: item.endpoint,
        apiKey: 'PM_SYNTHETIC_KEY',
        enabled: false,
      });
    await settings(page);
    await page.getByRole('button', { name: '새 모델 입력', exact: true }).click();
    const form = page.getByRole('form', { name: '모델 편집 양식' });
    await form.getByLabel('프로바이더', { exact: true }).selectOption(`${connection.id}`);
    await form.getByLabel('모델 프리셋 이름').fill(title);
    await form.getByLabel('모델 ID', { exact: true }).fill(item.modelId);
    await expect(form.getByLabel('모델 ID', { exact: true })).toBeEditable();
    if (item.protocol.startsWith('openai-') && item.badge)
      await expect(form.getByLabel('실행 방식', { exact: true })).toHaveValue('realtime');
    for (const [label, value] of Object.entries(item.choices)) {
      await form.getByRole('button', { name: tabFor(label), exact: true }).click();
      await form.getByLabel(label, { exact: true }).selectOption(value!);
    }
    for (const label of item.hidden)
      await expect(form.getByLabel(label, { exact: true })).toHaveCount(0);
    if (item.protocol.startsWith('openai-') && item.badge)
      await expect(form.getByText(/본문과 번역만 비동기/)).toBeVisible();
    if (item.protocol === 'openai-responses-v1') {
      await form.getByRole('button', { name: '기본', exact: true }).click();
      const verbositySelect = form.getByLabel('응답 상세도', { exact: true });
      await expect(verbositySelect.locator('option[value="low"]')).toHaveText('낮음');
      await expect(verbositySelect.locator('option[value="medium"]')).toHaveText('보통');
      await expect(verbositySelect.locator('option[value="high"]')).toHaveText('높음');
      const verbosityLabel = verbositySelect.locator('xpath=ancestor::label[1]');
      await expect(verbosityLabel).not.toHaveAttribute('title');
      await expect(verbosityLabel.locator('.provider-field-label')).toHaveAttribute(
        'title',
        'API: text.verbosity'
      );
      await expect(
        form
          .getByLabel('추론 강도', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: reasoning.effort');
      await expect(
        form
          .getByLabel('최대 출력 토큰', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: max_output_tokens');
      await expect(
        form
          .getByLabel('서비스 등급', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: service_tier');
    }
    if (item.modelId === 'claude-opus-5-5') {
      await form.getByRole('button', { name: '기본', exact: true }).click();
      await expect(
        form
          .getByLabel('최대 출력 토큰', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: max_tokens');
      await form.getByRole('button', { name: '고급', exact: true }).click();
      const mode = form.getByLabel('사고 모드', { exact: true });
      await expect(mode.locator('optgroup[label="권장"] option')).toHaveText(['적응형']);
      await expect(mode.locator('optgroup[label="권장"] option')).toHaveAttribute(
        'value',
        'adaptive'
      );
      await expect(mode.locator('optgroup[label="기타"] option[value="disabled"]')).toHaveCount(1);
      await expect(
        form.locator('summary .provider-field-label').filter({ hasText: '생성 중단 문자열' })
      ).toHaveAttribute('title', 'API: stop_sequences');
      await expect(
        form
          .getByLabel('캐시 방식', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: cache_control');
      await expect(
        form
          .getByLabel('캐시 유지 시간', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: cache_control.ttl');
    }
    if (item.protocol === 'google-gemini-v1') {
      await form.getByRole('button', { name: '기본', exact: true }).click();
      await expect(
        form
          .getByLabel('최대 출력 토큰', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: generation_config.max_output_tokens');
      await form.getByRole('button', { name: '고급', exact: true }).click();
      const safetySummary = form
        .locator('summary .provider-field-label')
        .filter({ hasText: 'Gemini 안전 필터' });
      await expect(safetySummary).toHaveAttribute('title', 'API: safety_settings');
      await safetySummary.click();
      await expect(
        form
          .getByLabel('괴롭힘 안전 필터', { exact: true })
          .locator('xpath=ancestor::label[1]')
          .locator('.provider-field-label')
      ).toHaveAttribute('title', 'API: HARM_CATEGORY_HARASSMENT');
    }
    await form.getByRole('button', { name: '기본', exact: true }).click();
    expect(
      await page
        .getByRole('dialog', { name: '설정', exact: true })
        .evaluate((node) => node.scrollWidth <= node.clientWidth + 1)
    ).toBe(true);
    if (visualReview) {
      await form
        .getByLabel('최대 출력 토큰', { exact: true })
        .evaluate((element) => element.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: info.outputPath(`provider-parameters-${index}-mobile.png`) });
    }
    if (item.choices['캐시 방식']) {
      await form.getByRole('button', { name: '고급', exact: true }).click();
      await form.getByLabel('캐시 방식', { exact: true }).scrollIntoViewIfNeeded();
      if (visualReview)
        await page.screenshot({ path: info.outputPath(`provider-cache-${index}-mobile.png`) });
    }
    await form.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();
    await expect
      .poll(async () => (await library(request)).models.find((model) => model.title === title))
      .toMatchObject({ modelId: item.modelId, ...item.saved });
    const saved = (await library(request)).models.find((model) => model.title === title)!;
    for (const key of item.absent) expect(saved).not.toHaveProperty(key);
    expect(connection).not.toHaveProperty('requestTier');
    await page.getByLabel('프로바이더와 모델 검색').fill(title);
    if (item.badge) {
      await expect(
        page.getByRole('article', { name: `${title} 모델` }).getByText(item.badge, { exact: true })
      ).toBeVisible();
    } else {
      await expect(
        page.getByRole('article', { name: `${title} 모델` }).getByText(/^(Batch|Deferred)$/)
      ).toHaveCount(0);
    }
    if (visualReview)
      await page.screenshot({
        path: info.outputPath(`provider-model-batch-card-${index}-mobile.png`),
      });
    await openProviderModel(page, title);
    for (const [label, value] of Object.entries(item.choices)) {
      if (item.hidden.includes(label)) continue;
      await form.getByRole('button', { name: tabFor(label), exact: true }).click();
      await expect(form.getByLabel(label, { exact: true })).toHaveValue(value!);
    }
    if (item.protocol.startsWith('openai-') && !item.badge) {
      await expect(form.getByLabel('실행 방식', { exact: true })).toHaveCount(0);
      await form.getByRole('button', { name: '고급', exact: true }).click();
      const pricing = form.getByTestId('model-pricing-editor');
      await pricing.locator('summary').first().click();
      await pricing.getByLabel('요금 기준', { exact: true }).selectOption('manual');
      await expect(pricing.getByLabel('Batch 요금 직접 입력', { exact: true })).toHaveCount(0);
    }
    if (item.saved.executionMode === 'batch' && item.badge) {
      await form.getByRole('button', { name: '기본', exact: true }).click();
      const missingNotice = form.getByTestId('batch-pricing-missing');
      await expect(missingNotice).toBeVisible();
      if (visualReview) {
        await missingNotice.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: info.outputPath(`provider-batch-pricing-missing-${index}-mobile.png`),
        });
      }
      await missingNotice
        .getByRole('button', { name: '고급 요금 설정으로 이동', exact: true })
        .click();
      const pricing = form.getByTestId('model-pricing-editor');
      await expect(pricing).toHaveAttribute('open', '');
      await pricing.getByLabel('요금 기준', { exact: true }).selectOption('manual');
      await pricing.getByLabel('Standard 입력 요금', { exact: true }).fill('4');
      await pricing.getByLabel('Standard 출력 요금', { exact: true }).fill('20');
      const rateToggle = pricing.getByLabel(item.badge + ' 요금 직접 입력', { exact: true });
      await expect(rateToggle).toBeVisible();
      await rateToggle.check();
      await pricing.getByRole('button', { name: 'Standard의 50%로 채우기', exact: true }).click();
      await expect(pricing.getByLabel(item.badge + ' 입력 요금', { exact: true })).toHaveValue('2');
      await expect(pricing.getByLabel(item.badge + ' 출력 요금', { exact: true })).toHaveValue(
        '10'
      );
      await expect(pricing.getByText('Standard 대비 50% 낮음').first()).toBeVisible();
      if (visualReview) {
        await pricing.getByText('Standard 대비 50% 낮음').first().scrollIntoViewIfNeeded();
        await page.screenshot({
          path: info.outputPath(`provider-batch-pricing-${index}-mobile.png`),
        });
      }
      await form.getByRole('button', { name: '기본', exact: true }).click();
      await expect(form.getByTestId('batch-pricing-missing')).toHaveCount(0);
    }
    expect(observed.errors).toEqual([]);
    expect(observed.generations).toEqual([]);
    expect(observed.legacyReads).toEqual([]);
  });
}

test('an external Responses endpoint keeps a saved batch inactive until the user explicitly saves realtime', async ({
  page,
  request,
}) => {
  const title = 'OpenAI 전환 ' + Date.now();
  const observed = observe(page);
  const connection = await api<Connection>(request, '/connections', {
    ...connectionInput(title),
    endpoint: 'https://api.openai.com/v1/',
    enabled: false,
  });
  const batch = { ...modelInput(connection, title), executionMode: 'batch' };
  const saved = await api<ModelPreset>(request, '/model-presets', batch);
  await settings(page);
  await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await page.getByRole('button', { name: title + ' 프로바이더 수정', exact: true }).click();
  const provider = page.getByRole('form', { name: '프로바이더 편집 양식' });
  await provider.getByLabel('API 기본 주소').fill('https://compatible.invalid/v1');
  await expect(provider.getByText(/Batch 모델 1개를 실행할 수 없어요/)).toBeVisible();
  await provider.getByRole('button', { name: '프로바이더 변경 저장', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await library(request)).connections.find((item) => item.id === connection.id)?.endpoint
    )
    .toBe('https://compatible.invalid/v1');
  expect((await request.put('/api/model-presets/' + saved.id, { data: batch })).status()).toBe(400);
  const read = async () => (await library(request)).models.find((item) => item.id === saved.id);
  expect((await read())?.executionMode).toBe('batch');
  await settings(page);
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await expect(
    page.getByRole('article', { name: title + ' 모델' }).getByText('실행 방식 확인 필요')
  ).toBeVisible();
  await openProviderModel(page, title);
  const model = page.getByRole('form', { name: '모델 편집 양식' });
  await expect(model.getByLabel('실행 방식', { exact: true })).toHaveCount(0);
  await expect(model.getByText(/이대로 저장하면 실시간 실행/)).toBeVisible();
  await model.getByRole('button', { name: '모델 변경 저장', exact: true }).click();
  await expect.poll(read).not.toHaveProperty('executionMode');
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
});

test('PMUI14 a response test runs once per click, reports uncertain errors and can be cancelled', async ({
  page,
  request,
}) => {
  const title = 'PMUI14 ' + Date.now(),
    connection = await api<Connection>(request, '/connections', connectionInput(title)),
    model = await api<ModelPreset>(request, '/model-presets', modelInput(connection, title));
  const requests: unknown[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const complete: ProviderTestStatus = {
    modelId: model.id,
    modelRevision: model.revision,
    providerModelId: model.modelId,
    connectionId: connection.id,
    status: 'completed',
    text: 'OK',
    truncated: false,
    latencyMs: 10,
    error: null,
    usage: { inputTokens: 5, outputTokens: 1, costUsd: null },
  };
  await page.route(`**/api/provider-management/models/${model.id}/test`, (route) => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) return route.abort('failed');
    if (requests.length === 2) return route.fulfill({ json: complete });
    return pending.then(() => route.fulfill({ json: complete }));
  });
  await settings(page);
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await revealProviderDiagnostics(page, title);
  const button = page.getByRole('button', { name: title + ' 응답 테스트', exact: true }),
    result = page.getByRole('region', { name: title + ' 응답 테스트 결과', exact: true });
  await button.click();
  await expect(result.getByRole('alert')).toContainText('실행 결과를 확인하지 못했어요.');
  await result.getByText('오류 상세', { exact: true }).click();
  await expect(result.locator('details p')).not.toBeEmpty();
  await revealProviderDiagnostics(page, title);
  await button.click();
  await expect(result).toContainText('응답에 성공했어요.');
  expect(requests).toEqual([
    { expectedRevision: model.revision },
    { expectedRevision: model.revision },
  ]);
  await revealProviderDiagnostics(page, title);
  await button.click();
  try {
    await expect(result.getByRole('status')).toContainText('응답 확인 중');
    await expect.poll(() => requests.length).toBe(3);
    const aborted = page.waitForEvent('requestfailed', (request) =>
      request.url().endsWith('/' + model.id + '/test')
    );
    await result.getByRole('button', { name: title + ' 응답 테스트 취소' }).click();
    await aborted;
    await expect(result).toContainText('테스트가 취소됐어요.');
    await revealProviderDiagnostics(page, title);
    await button.click();
    await expect.poll(() => requests.length).toBe(4);
    await openProviderMenu(page, '모델', title);
    await page.getByRole('button', { name: title + ' 모델 비활성화' }).click();
    const card = page.getByRole('article', { name: title + ' 모델', exact: true });
    await expect(card.getByText('비활성', { exact: true })).toBeVisible();
    await expect(result.getByRole('status')).toContainText('응답 확인 중');
    await openProviderMenu(page, '모델', title);
    await page.getByRole('button', { name: title + ' 모델 활성화' }).click();
    await expect(card.getByText('비활성', { exact: true })).toHaveCount(0);
    await revealProviderDiagnostics(page, title);
    await expect(button).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(button).toBeHidden();
    const cancelled = page.waitForEvent('requestfailed', (request) =>
      request.url().endsWith('/' + model.id + '/test')
    );
    await result.getByRole('button', { name: title + ' 응답 테스트 취소' }).click();
    await cancelled;
    await expect(result).toHaveCount(0);
    expect(requests).toHaveLength(4);
  } finally {
    release();
  }
});

test('PMUI17 a response test refused before admission says why and allows a new request', async ({
  page,
  request,
}) => {
  const title = 'PMUI17 ' + Date.now(),
    connection = await api<Connection>(request, '/connections', connectionInput(title)),
    model = await api<ModelPreset>(request, '/model-presets', modelInput(connection, title));
  const requests: unknown[] = [];
  await page.route(`**/api/provider-management/models/${model.id}/test`, (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { code: 'CONNECTION_TEST_RUNNING' } });
  });
  await settings(page);
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await revealProviderDiagnostics(page, title);
  const button = page.getByRole('button', { name: title + ' 응답 테스트', exact: true }),
    result = page.getByRole('region', { name: title + ' 응답 테스트 결과', exact: true });
  await button.click();
  await expect(result.getByRole('alert')).toContainText(
    '이 연결의 응답 테스트가 이미 진행 중이에요.'
  );
  await expect(result).not.toContainText('실행 결과를 확인하지 못했어요.');
  await revealProviderDiagnostics(page, title);
  await expect(button).toHaveText('응답 테스트');
  await button.click();
  await expect.poll(() => requests.length).toBe(2);
});

test('PMUI16 a busy Codex sign-in names why it was refused instead of a generic failure', async ({
  page,
}) => {
  await page.route('**/api/agent-runtimes/codex**', async (route) => {
    if (route.request().method() === 'POST')
      await route.fulfill({ status: 409, json: { code: 'CODEX_AUTH_BUSY' } });
    else
      await route.fulfill({
        json: {
          available: true,
          authenticated: false,
          authMode: null,
          error: null,
          login: null,
          planType: null,
          limits: [],
        },
      });
  });
  const observed = observe(page);
  await settings(page);
  await selectSettingsSection(page, '에이전트와 구독');
  const panel = page.getByRole('region', { name: 'Codex 에이전트 연결' });
  await panel.getByRole('button', { name: 'ChatGPT로 로그인', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('다른 Codex 로그인 작업이 진행 중이에요.');
  await expect(panel).not.toContainText('Codex 인증 작업을 완료하지 못했어요.');
  expect(observed.errors).toEqual([]);
});

test('PMUI10 Codex subscription login preserves drafts and saves a connection and model without generation', async ({
  page,
  request,
}, info) => {
  let authenticated = false,
    pending = false,
    available = true;
  const mutations: string[] = [];
  await page.route('**/api/agent-runtimes/codex**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') mutations.push(`${request.method()} ${path}`);
    if (path.endsWith('/login/cancel')) pending = false;
    else if (path.endsWith('/login')) pending = true;
    else if (request.method() === 'DELETE') {
      authenticated = false;
      pending = false;
    }
    await route.fulfill({
      json: {
        available,
        authenticated,
        authMode: authenticated ? 'chatgpt' : null,
        error: available ? null : 'CODEX_DISABLED',
        login: pending
          ? {
              id: 'synthetic-login',
              verificationUrl: 'https://auth.openai.com/codex/device',
              userCode: 'ABCD-1234',
            }
          : null,
        planType: authenticated ? 'plus' : null,
        credits: authenticated ? { balance: 61842.4, hasCredits: true, unlimited: false } : null,
        limits: authenticated
          ? [
              {
                name: 'codex · primary',
                usedPercent: 25,
                resetsAt: 1800000000,
                windowDurationMins: 300,
              },
            ]
          : [],
      },
    });
  });
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  const observed = observe(page);
  await settings(page);
  await startProviderConnection(page);
  await page
    .getByRole('region', { name: '프로바이더 선택', exact: true })
    .getByRole('button', { name: /Codex/ })
    .click();
  const form = page.getByRole('form', { name: '프로바이더 편집 양식' });
  await form.getByLabel('프로바이더 이름', { exact: true }).fill('보존할 Codex 초안');
  await expect(form.getByLabel('Codex 실행 위치')).toHaveValue('codex://local');
  await expect(form.getByLabel('Codex 실행 위치')).toHaveAttribute('readonly', '');
  await expect(form.getByLabel('API 키')).toBeHidden();
  await selectSettingsSection(page, '에이전트와 구독');
  const panel = page.getByRole('region', { name: 'Codex 에이전트 연결' });
  await expect(panel).toContainText('로그인 필요');
  await expect(panel).toContainText('도우미 대화는 Antigravity를 사용해요.');
  await expect(panel.getByRole('button', { name: 'Codex 상태 다시 확인' })).toBeVisible();
  expect(mutations).toEqual([]);
  await panel.getByRole('button', { name: 'ChatGPT로 로그인', exact: true }).click();
  await expect(panel.getByRole('link', { name: '로그인 페이지 열기' })).toHaveAttribute(
    'href',
    'https://auth.openai.com/codex/device'
  );
  await expect(panel).toContainText('ABCD-1234');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await panel.getByRole('button', { name: '로그인 코드 복사', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: '로그인 코드를 복사했어요.' })
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('ABCD-1234');
  await panel.getByRole('button', { name: '로그인 취소', exact: true }).click();
  await expect(panel.getByRole('region', { name: 'Codex 로그인 코드' })).toBeHidden();
  await panel.getByRole('button', { name: 'ChatGPT로 로그인', exact: true }).click();
  authenticated = true;
  pending = false;
  await selectSettingsSection(page, '앱 정보');
  await selectSettingsSection(page, '에이전트와 구독');
  await expect(panel).toContainText('연결됨');
  const subscription = panel.getByRole('region', { name: 'Codex 구독 상태' });
  await expect(subscription).toContainText('ChatGPT Plus');
  await expect(subscription).toContainText('5시간 사용량');
  await expect(subscription).toContainText('75% 남음');
  await expect(subscription).toContainText('초기화');
  await expect(subscription).toContainText('61,842 크레딧');
  await expect(panel.getByRole('list', { name: 'Codex 연결 단계' })).toHaveCount(0);
  if (visualReview)
    await page.screenshot({ path: info.outputPath('codex-subscription-settings-mobile.png') });
  await panel.getByRole('button', { name: '프로바이더와 모델', exact: true }).click();
  await expect(form.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(
    '보존할 Codex 초안'
  );
  await form.getByRole('button', { name: '프로바이더 등록', exact: true }).click();
  const modelForm = page.getByRole('form', { name: '모델 편집 양식' });
  await expect(modelForm).toBeVisible();
  const savedConnection = (await library(request)).connections.find(
    (item) => item.title === '보존할 Codex 초안'
  )!;
  expect(savedConnection).toMatchObject({
    protocol: 'codex-app-server-v1',
    endpoint: 'codex://local',
    enabled: true,
  });
  expect(savedConnection.credentialRef).toBeUndefined();
  expect(savedConnection).not.toHaveProperty('requestTier');
  await modelForm.getByLabel('모델 프리셋 이름', { exact: true }).fill('PMUI10 Codex 모델');
  await modelForm.getByLabel('모델 ID', { exact: true }).fill('synthetic-codex-model');
  await modelForm.getByLabel('출력 토큰 예산', { exact: true }).fill('2048');
  const codexVerbosity = modelForm.getByLabel('응답 상세도', { exact: true });
  await expect(codexVerbosity).toBeVisible();
  const codexVerbosityLabel = codexVerbosity.locator('xpath=ancestor::label[1]');
  await expect(codexVerbosityLabel).not.toHaveAttribute('title');
  await expect(codexVerbosityLabel.locator('.provider-field-label')).toHaveAttribute(
    'title',
    'API: config.model_verbosity'
  );
  await expect(
    modelForm
      .getByLabel('출력 토큰 예산', { exact: true })
      .locator('xpath=ancestor::label[1]')
      .locator('.provider-field-label')
  ).toHaveCount(0);
  await codexVerbosity.selectOption('low');
  await expect(modelForm.getByLabel('Temperature', { exact: true })).toBeHidden();
  await modelForm.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'PMUI10 Codex 모델 모델 프리셋 등록됨' })
  ).toBeVisible();
  const savedModel = (await library(request)).models.find(
    (item) => item.title === 'PMUI10 Codex 모델'
  )!;
  expect(savedModel).toMatchObject({
    connectionId: savedConnection.id,
    modelId: 'synthetic-codex-model',
    maxOutputTokens: 2048,
    verbosity: 'low',
    temperature: null,
  });
  await selectSettingsSection(page, '에이전트와 구독');
  await panel.getByRole('button', { name: '연결 해제', exact: true }).click();
  await page
    .getByRole('alertdialog', { name: 'Codex 연결을 해제할까요?', exact: true })
    .getByRole('button', { name: '연결 해제', exact: true })
    .click();
  await expect(panel).toContainText('로그인 필요');
  available = false;
  await selectSettingsSection(page, '앱 정보');
  await selectSettingsSection(page, '에이전트와 구독');
  await expect(panel).toContainText('서버 설정 필요');
  await expect(panel.getByText('서버에서 Codex 연결 기능을 활성화해 주세요.')).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(mutations).toEqual([
    'POST /api/agent-runtimes/codex/login',
    'POST /api/agent-runtimes/codex/login/cancel',
    'POST /api/agent-runtimes/codex/login',
    'DELETE /api/agent-runtimes/codex/session',
  ]);
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
  expect(observed.legacyReads).toEqual([]);
});

preservePromptWorkspace();

test('PMUI19 role drafts save partial edits alongside concurrent policy and other-role changes', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const title = 'PMUI19 ' + Date.now();
  const connection = await api<Connection>(request, '/connections', connectionInput(title));
  const model = await api<ModelPreset>(request, '/model-presets', modelInput(connection, title));
  const other = await api<ModelPreset>(request, '/model-presets', {
    ...modelInput(connection, title + ' other'),
    modelId: 'synthetic-other',
  });
  const original = await api<ModelWorkspace>(request, '/model-workspace');
  const observed = observe(page);
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '역할별 모델');
  const editor = page.getByRole('region', { name: '역할별 모델 설정', exact: true });
  const main = editor.getByLabel('본문 모델', { exact: true });
  const save = editor.getByRole('button', { name: '역할별 모델 설정 저장' });
  await main.selectOption(model.id);
  await editor.getByRole('button', { name: '생성 기본값' }).click();
  const policySaved = () =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/generation-policy') &&
        response.request().method() === 'PUT' &&
        response.ok()
    );
  const refusalSaved = policySaved();
  await page.getByLabel('본문 거절 감지 사용', { exact: true }).click();
  await refusalSaved;
  const mode = original.translationPolicy.contextMode === 'source-only' ? 'full' : 'source-only';
  const translationSaved = policySaved();
  await page.getByLabel('번역 참고 범위', { exact: true }).selectOption(mode);
  await translationSaved;
  await page.getByRole('tab', { name: /^역할별 모델/ }).click();
  await expect(main).toHaveValue(model.id);
  await save.click();
  await expect(page.getByText('역할별 모델 설정을 저장했어요.', { exact: true })).toBeVisible();
  const saved = await api<ModelWorkspace>(request, '/model-workspace');
  expect(saved).toMatchObject({
    routes: { main: { id: model.id } },
    mainJudgmentEnabled: !original.mainJudgmentEnabled,
    translationPolicy: { contextMode: mode },
  });

  // Another client updates translation while this editor clears main -> both survive without conflict.
  await main.selectOption('');
  await api(
    request,
    '/model-workspace',
    {
      routes: { translation: { id: other.id } },
    },
    'PUT'
  );
  await save.click();
  await expect(page.getByText('역할별 모델 설정을 저장했어요.', { exact: true })).toBeVisible();
  const after = await api<ModelWorkspace>(request, '/model-workspace');
  expect(after.routes.main).toBeNull();
  expect(after.routes.translation?.id).toBe(other.id);
  expect(observed.generations).toEqual([]);
  expect(observed.errors).toEqual([]);
});

test('SAVEACK saving both provider drafts stops on a failed write but continues after failed summary reads', async ({
  page,
  request,
}) => {
  const title = 'SAVEACK provider ' + Date.now();
  const connection = await api<Connection>(request, '/connections', connectionInput(title));
  const model = await api<ModelPreset>(
    request,
    '/model-presets',
    modelInput(connection, title + ' model')
  );
  const observed = observe(page);
  await settings(page);
  await openProviderModel(page, model.title);
  const modelForm = page.getByRole('form', { name: '모델 편집 양식', includeHidden: true });
  await modelForm.getByLabel('모델 프리셋 이름', { exact: true }).fill(model.title + ' saved');
  await page.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
  await page
    .getByRole('button', { name: connection.title + ' 프로바이더 수정', exact: true })
    .click();
  const connectionForm = page.getByRole('form', {
    name: '프로바이더 편집 양식',
    includeHidden: true,
  });
  await connectionForm
    .getByLabel('프로바이더 이름', { exact: true })
    .fill(connection.title + ' saved');

  let failSave = true;
  const writes: string[] = [];
  const connectionPath = '/api/connections/' + connection.id;
  const modelPath = '/api/model-presets/' + model.id;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'PUT' && [connectionPath, modelPath].includes(path)) writes.push(path);
  });
  await page.route('**' + connectionPath, async (route) => {
    if (route.request().method() === 'PUT' && failSave)
      await route.fulfill({ status: 503, json: { error: 'Synthetic connection save failure' } });
    else await route.continue();
  });
  await page.route('**/api/library?view=summary', (route) =>
    route.fulfill({ status: 503, json: { error: 'Synthetic summary failure' } })
  );

  await page.keyboard.press('Escape');
  await expect(connectionForm).toBeHidden();
  await page.keyboard.press('Escape');
  const guard = page.getByRole('alertdialog', { name: '미저장 설정 확인', exact: true });
  await guard.getByRole('button', { name: '저장하고 닫기', exact: true }).click();
  await expect(guard.getByRole('alert')).toContainText('저장하지 못했어요');
  await expect(connectionForm.getByLabel('프로바이더 이름', { exact: true })).toHaveValue(
    connection.title + ' saved'
  );
  await expect(modelForm.getByLabel('모델 프리셋 이름', { exact: true })).toHaveValue(
    model.title + ' saved'
  );
  const before = await library(request);
  expect(before.connections.find((item) => item.id === connection.id)).toEqual(connection);
  expect(before.models.find((item) => item.id === model.id)).toEqual(model);
  expect(writes).toEqual([connectionPath]);

  failSave = false;
  await guard.getByRole('button', { name: '저장하고 닫기', exact: true }).click();
  await expect(guard).toBeHidden();
  await expect(page.getByRole('dialog', { name: '설정', exact: true })).toBeHidden();
  await expect(
    page.getByRole('alert').filter({ hasText: '작업은 완료됐어요. 목록을 다시 불러오지 못했어요.' })
  ).toBeVisible();
  const saved = await library(request);
  expect(saved.connections.find((item) => item.id === connection.id)).toMatchObject({
    title: connection.title + ' saved',
    revision: connection.revision + 1,
  });
  expect(saved.models.find((item) => item.id === model.id)).toMatchObject({
    title: model.title + ' saved',
    revision: model.revision + 1,
  });
  expect(writes).toEqual([connectionPath, connectionPath, modelPath]);
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
});

test('PMUI Vertex model menu exposes single response test without location comparison and preserves connection guards', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  const title = 'PMUI location ' + Date.now(),
    observed = observe(page),
    endpoint = (location: string) => {
      const host =
        location === 'global'
          ? 'aiplatform.googleapis.com'
          : location === 'us' || location === 'eu'
            ? `aiplatform.${location}.rep.googleapis.com`
            : `${location}-aiplatform.googleapis.com`;
      return `https://${host}/v1/projects/synthetic-compare/locations/${location}/publishers/google/models`;
    };
  const connection = await api<Connection>(request, '/connections', {
    title,
    protocol: 'vertex-gemini-v1',
    endpoint: endpoint('us'),
    apiKey: 'PM_SYNTHETIC_KEY',
    enabled: true,
  });
  const model = await api<ModelPreset>(request, '/model-presets', {
    ...modelInput(connection, title),
    modelId: 'gemini-4-carbon',
  });
  const otherProject = await request.put('/api/connections/' + connection.id, {
    data: { endpoint: endpoint('global').replace('synthetic-compare', 'another-project') },
  });
  expect(otherProject.status()).toBe(400);
  await settings(page);
  await page.getByLabel('프로바이더와 모델 검색').fill(title);
  await openProviderMenu(page, '모델', title);
  const card = page.getByRole('article', { name: `${title} 모델`, exact: true });
  await expect(
    card.getByRole('button', { name: `${title} 응답 테스트`, exact: true })
  ).toBeVisible();
  await expect(card.getByRole('button', { name: '위치별 응답 비교' })).toHaveCount(0);
  const disabled = await api<ModelPreset>(
    request,
    '/model-presets/' + model.id,
    { enabled: false },
    'PUT'
  );
  expect(disabled).toMatchObject({
    enabled: false,
    modelId: model.modelId,
    connectionId: connection.id,
    title,
  });
  expect(observed.errors).toEqual([]);
  expect(observed.generations).toEqual([]);
});

test('desktop provider model action menu escapes overflow-hidden group cards in the top layer', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const suffix = String(Date.now());
  const connectionTitle = `PM_CLIP_CONN_${suffix}`;
  const modelTitles = ['FIRST', 'SECOND', 'THIRD', 'LAST'].map((tag) => `PM_CLIP_${tag}_${suffix}`);
  const lastTitle = modelTitles.at(-1)!;
  const connection = await api<Connection>(
    request,
    '/connections',
    connectionInput(connectionTitle)
  );
  for (const modelTitle of modelTitles) {
    await api<ModelPreset>(request, '/model-presets', modelInput(connection, modelTitle));
  }

  await settings(page);
  await page.getByLabel('프로바이더와 모델 검색').fill(suffix);
  await openProviderMenu(page, '모델', lastTitle);

  const card = page.getByRole('article', { name: `${lastTitle} 모델`, exact: true });
  const menu = card.locator('details.action-menu');
  const menuBody = menu.locator(':scope > .action-menu-body');
  await expect(menuBody).toBeVisible();
  expect(await menuBody.evaluate((element) => element.matches(':popover-open'))).toBe(true);

  const menuBox = await menuBody.boundingBox();
  expect(menuBox).not.toBeNull();
  expect(menuBox!.x).toBeGreaterThanOrEqual(0);
  expect(menuBox!.y).toBeGreaterThanOrEqual(0);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(DESKTOP_WIDTH);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(900);

  const deleteButton = menuBody.getByRole('button', { name: '모델 삭제' });
  await expect(deleteButton).toBeVisible();
  const hitSelf = await deleteButton.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!hit && (hit === button || button.contains(hit));
  });
  expect(hitSelf).toBe(true);

  await page.mouse.click(20, 20);
  await expect(menu).not.toHaveAttribute('open', '');
  await expect(page.getByTestId('connection-editor')).toBeVisible();

  await openProviderMenu(page, '모델', lastTitle);
  await expect(menuBody).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).not.toHaveAttribute('open', '');
  await expect(page.getByTestId('connection-editor')).toBeVisible();
});

test('ACP quota, AI credits, NovelAI subscription, and CLI auto-update controls work in 에이전트와 구독 settings', async ({
  page,
}) => {
  let quotaRefreshes = 0;
  let novelaiRefreshes = 0;
  let autoUpdateEnabled = true;
  let agyUpdated = false;
  const acpStatus = () => ({
    state: 'running',
    executable: '/data/cli-tools/agy/versions/1.5.26/agy',
    version: agyUpdated ? '1.5.27' : '1.5.26',
    accountTier: 'Google AI Ultra',
    idleShutdownMs: 900_000,
    activeSessions: 1,
    configOptions: [],
    loginCommand: 'agy acp --login',
    customInstructions: '',

    error: null,
  });
  await page.route('**/api/acp/status*', async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('quota')).toBe('1');
    await route.fulfill({
      json: {
        ...acpStatus(),
        quota: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.93,
                  resetTime: '2026-12-08T23:34:58.000Z',
                },
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.55,
                  resetTime: '2026-12-12T23:00:32.000Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Opus 5.5',
              buckets: [
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 1,
                  resetTime: '2026-12-08T22:56:06.000Z',
                },
              ],
            },
          ],
          credits: { remaining: 120 },
          checkedAt: '2026-12-08T21:00:00.000Z',
        },
      },
    });
  });
  await page.route('**/api/acp/quota/refresh', async (route) => {
    quotaRefreshes += 1;
    await route.fulfill({
      json: {
        ...acpStatus(),
        quota: {
          groups: [
            {
              name: 'Gemini Models',
              description: null,
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.88,
                  resetTime: '2026-12-08T23:34:58.000Z',
                },
              ],
            },
          ],
          credits: { remaining: 95 },
          checkedAt: '2026-12-08T21:01:00.000Z',
        },
      },
    });
  });
  await page.route('**/api/agent-runtimes/codex', async (route) => {
    await route.fulfill({
      json: {
        available: true,
        authenticated: true,
        authMode: 'chatgpt',
        version: '0.174.0',
        error: null,
        login: null,
        planType: 'plus',
        credits: null,
        limits: [],
      },
    });
  });
  const cliPayload = () => ({
    autoUpdateEnabled,
    envDisabled: false,
    checkIntervalHours: 12,
    running: false,
    lastCheckedAt: '2026-12-08T21:00:00.000Z',
    tools: {
      agy: {
        enabled: true,
        canAutoUpdate: true,
        reason: null,
        source: agyUpdated ? 'managed' : 'system',
        currentVersion: agyUpdated ? '1.5.27' : '1.5.26',
        latestVersion: '1.5.27',
        state: agyUpdated ? 'updated' : 'update-available',
        lastCheckedAt: '2026-12-08T21:00:00.000Z',
        lastUpdatedAt: agyUpdated ? '2026-12-08T21:02:00.000Z' : null,
        error: null,
      },
      codex: {
        enabled: true,
        canAutoUpdate: true,
        reason: null,
        source: 'system',
        currentVersion: '0.174.0',
        latestVersion: '0.174.0',
        state: 'up-to-date',
        lastCheckedAt: '2026-12-08T21:00:00.000Z',
        lastUpdatedAt: null,
        error: null,
      },
    },
  });
  await page.route('**/api/agent-runtimes/cli-updates**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'PUT' && path.endsWith('/settings')) {
      const body = req.postDataJSON() as { autoUpdateEnabled: boolean };
      autoUpdateEnabled = body.autoUpdateEnabled;
    } else if (req.method() === 'POST' && path.endsWith('/check')) {
      const { tool, apply } = req.postDataJSON();
      if (apply && tool === 'agy') agyUpdated = true;
    }
    await route.fulfill({ json: cliPayload() });
  });

  await page.route('**/api/illustration-settings', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, novelaiTokenConfigured: true } });
  });
  await page.route('**/api/illustration-settings/novelai/test', async (route) => {
    novelaiRefreshes += 1;
    await route.fulfill({
      json: {
        ok: true,
        tier: 'Opus',
        active: true,
        anlas: { subscription: 9200, purchased: 745 },
        usage: {
          percent: novelaiRefreshes > 1 ? 78 : 84,
          secondsUntilNextPercent: 220,
        },
      },
    });
  });

  const observed = observe(page);
  await settings(page);
  await selectSettingsSection(page, '에이전트와 구독');

  const acpSection = page.getByRole('region', { name: 'Antigravity 도우미 연결' });
  await expect(acpSection).toContainText('Gemini 모델');
  await expect(acpSection).toContainText('93% 남음');
  await expect(acpSection).toContainText('55% 남음');
  await expect(acpSection).toContainText('Claude와 GPT 모델');
  await expect(acpSection).toContainText('남은 AI 크레딧');
  await expect(acpSection).toContainText('120 크레딧');

  await acpSection.getByRole('button', { name: '새로고침', exact: true }).click();
  await expect.poll(() => quotaRefreshes).toBe(1);
  await expect(acpSection).toContainText('88% 남음');
  await expect(acpSection).toContainText('95 크레딧');

  const codexSection = page.getByRole('region', { name: 'Codex 에이전트 연결' });
  await expect(codexSection).toContainText('0.174.0');

  const cliSection = page.getByRole('region', { name: 'CLI 자동 업데이트' });
  const toggle = cliSection.getByRole('switch', {
    name: 'Antigravity, Codex 자동 업데이트',
  });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();

  expect(agyUpdated).toBe(false);
  await acpSection.getByRole('button', { name: '1.5.27 업데이트', exact: true }).click();
  await expect(acpSection).toContainText('1.5.27');
  await expect(acpSection).toContainText('업데이트 완료');

  const novelaiSection = page.getByRole('region', { name: 'NovelAI 구독 및 잔여량' });
  await expect(novelaiSection).toContainText('연결됨');
  await expect(novelaiSection).toContainText('Opus 구독');
  await expect(novelaiSection).toContainText('84% 남음');
  await expect(novelaiSection).toContainText('1% 회복까지 약 4분');
  await expect(novelaiSection).toContainText('9,945 Anlas');
  await expect(novelaiSection).toContainText('구독 9,200');
  await expect(novelaiSection).toContainText('구매 745');
  await expect(
    novelaiSection.getByRole('meter', { name: 'V5 사용량 게이지', exact: true })
  ).toHaveAttribute('aria-valuenow', '84');
  await novelaiSection.getByRole('button', { name: '새로고침', exact: true }).click();
  await expect(novelaiSection).toContainText('78% 남음');
  expect(observed.errors).toEqual([]);
});

test.describe('PMUI20 quick primary role assignment on new model registration', () => {
  preservePromptWorkspace();

  test('PMUI20 pre-checks primary role assignment only when main model is unassigned and saves routes atomically', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 960 });
    const title = `PMUI20 ${Date.now()}`;
    const observed = observe(page);
    const connection = await api<Connection>(request, '/connections', connectionInput(title));

    await api<ModelWorkspace>(
      request,
      '/model-workspace',
      { routes: { main: null, translation: null } },
      'PUT'
    );

    await settings(page);
    await page.getByRole('button', { name: '모델 프리셋', exact: true }).click();
    await page.getByRole('button', { name: '새 모델 입력', exact: true }).click();

    const modelForm = page.getByRole('form', { name: '모델 편집 양식' });
    const assignCheckbox = modelForm.getByRole('checkbox', {
      name: /등록 후 본문과 번역 모델로 바로 지정/,
    });
    await expect(assignCheckbox).toBeChecked();

    await modelForm.getByLabel('프로바이더', { exact: true }).selectOption(connection.id);
    await modelForm.getByLabel('모델 ID', { exact: true }).fill('synthetic/first-model');
    await modelForm.getByLabel('모델 프리셋 이름').fill(`${title} 첫 모델`);
    await modelForm.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();

    await expect(
      page.getByRole('status').filter({
        hasText: `${title} 첫 모델 모델 프리셋 등록됨 (본문과 번역 모델로 지정됨)`,
      })
    ).toBeVisible();

    const firstSaved = (await library(request)).models.find(
      (item) => item.title === `${title} 첫 모델`
    )!;
    const afterFirst = await api<ModelWorkspace>(request, '/model-workspace');
    expect(afterFirst.routes.main).toEqual({ id: firstSaved.id });
    expect(afterFirst.routes.translation).toEqual({ id: firstSaved.id });

    // Second model when main is already assigned defaults to unchecked so existing roles stay intact.
    await page.getByRole('button', { name: '새 모델 입력', exact: true }).click();
    await expect(assignCheckbox).not.toBeChecked();
    await modelForm.getByLabel('프로바이더', { exact: true }).selectOption(connection.id);
    await modelForm.getByLabel('모델 ID', { exact: true }).fill('synthetic/second-model');
    await modelForm.getByLabel('모델 프리셋 이름').fill(`${title} 보조 모델`);
    await modelForm.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();

    await expect(
      page.getByRole('status').filter({ hasText: `${title} 보조 모델 모델 프리셋 등록됨` })
    ).toBeVisible();
    const afterSecond = await api<ModelWorkspace>(request, '/model-workspace');
    expect(afterSecond.routes.main).toEqual({ id: firstSaved.id });
    expect(afterSecond.routes.translation).toEqual({ id: firstSaved.id });
    expect(observed.errors).toEqual([]);
  });
});

test('PMUI21 helper missing-CLI one-click auto-install and in-app Google OAuth code login flow', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 960 });
  const observed = observe(page);
  let acpState: 'missing' | 'login_required' | 'idle' = 'missing';
  let submittedCode = '';

  await page.addInitScript(() => {
    window.open = () => null;
  });

  await page.route('**/api/acp/status**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        state: acpState,
        executable: 'agy',
        version: acpState === 'missing' ? null : '1.6.4',
        accountTier: acpState === 'idle' ? 'Google AI Pro' : null,
        idleShutdownMs: 900_000,
        activeSessions: 0,
        configOptions: [],
        loginCommand: 'agy acp --login',
        customInstructions: '',
        quota: null,
        error: null,
      }),
    });
  });

  await page.route('**/api/agent-runtimes/cli-updates', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        autoUpdateEnabled: true,
        envDisabled: false,
        checkIntervalHours: 12,
        running: false,
        lastCheckedAt: new Date().toISOString(),
        tools: {
          agy: {
            enabled: true,
            canAutoUpdate: true,
            reason: null,
            source: acpState === 'missing' ? 'missing' : 'managed',
            currentVersion: acpState === 'missing' ? null : '1.6.4',
            latestVersion: '1.6.4',
            state: acpState === 'missing' ? 'idle' : 'up-to-date',
            lastCheckedAt: new Date().toISOString(),
            lastUpdatedAt: null,
            pendingRestart: false,
            error: null,
          },
          codex: {
            enabled: false,
            canAutoUpdate: false,
            reason: 'disabled',
            source: 'missing',
            currentVersion: null,
            latestVersion: null,
            state: 'idle',
            lastCheckedAt: null,
            lastUpdatedAt: null,
            pendingRestart: false,
            error: null,
          },
        },
      }),
    });
  });

  await page.route('**/api/agent-runtimes/cli-updates/check', async (route) => {
    acpState = 'login_required';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        autoUpdateEnabled: true,
        envDisabled: false,
        checkIntervalHours: 12,
        running: false,
        lastCheckedAt: new Date().toISOString(),
        tools: {
          agy: {
            enabled: true,
            canAutoUpdate: true,
            reason: null,
            source: 'managed',
            currentVersion: '1.6.4',
            latestVersion: '1.6.4',
            state: 'up-to-date',
            lastCheckedAt: new Date().toISOString(),
            lastUpdatedAt: new Date().toISOString(),
            pendingRestart: false,
            error: null,
          },
          codex: {
            enabled: false,
            canAutoUpdate: false,
            reason: 'disabled',
            source: 'missing',
            currentVersion: null,
            latestVersion: null,
            state: 'idle',
            lastCheckedAt: null,
            lastUpdatedAt: null,
            pendingRestart: false,
            error: null,
          },
        },
      }),
    });
  });

  await page.route('**/api/acp/reconnect', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        state: acpState,
        executable: 'agy',
        version: '1.6.4',
        accountTier: null,
        idleShutdownMs: 900_000,
        activeSessions: 0,
        configOptions: [],
        loginCommand: 'agy acp --login',
        customInstructions: '',
        quota: null,
        error: null,
      }),
    });
  });

  await page.route('**/api/acp/login/start', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        authUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=pmui21',
      }),
    });
  });

  await page.route('**/api/acp/login/complete', async (route) => {
    const body = route.request().postDataJSON() as { code: string };
    submittedCode = body.code;
    acpState = 'idle';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        error: null,
        status: {
          state: 'idle',
          executable: 'agy',
          version: '1.6.4',
          accountTier: 'Google AI Pro',
          idleShutdownMs: 900_000,
          activeSessions: 0,
          configOptions: [],
          loginCommand: 'agy acp --login',
          customInstructions: '',
          quota: null,
          error: null,
        },
      }),
    });
  });

  await settings(page);
  await selectSettingsSection(page, '에이전트와 구독');
  const acpCard = page.getByRole('region', { name: 'Antigravity 도우미 연결' });
  await expect(acpCard).toContainText('미설치');

  await acpCard.getByRole('button', { name: '도우미 실행기 자동 설치', exact: true }).click();
  await expect(acpCard).toContainText('로그인 필요');

  await acpCard.getByRole('button', { name: 'Google 계정으로 로그인', exact: true }).click();
  await acpCard
    .getByLabel('인증 코드 또는 완료 페이지 주소', { exact: true })
    .fill('4/0SYNTHETIC_OAUTH_CODE');
  await acpCard.getByRole('button', { name: '로그인 완료', exact: true }).click();

  await expect(acpCard).toContainText('연결됨');
  expect(submittedCode).toBe('4/0SYNTHETIC_OAUTH_CODE');
  expect(observed.errors).toEqual([]);
});

test.describe('PMUI22 unified TypeSafe AI / JEV provider registration and judgment assignment', () => {
  preservePromptWorkspace();

  test('PMUI22 registers TypeSafe AI through standard providers, pre-fills JEV with longContext, assigns judgment provider, and displays judgment test score', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 960 });
    const title = `PMUI22 TypeSafe ${Date.now()}`;
    const observed = observe(page);

    await settings(page);
    await startProviderConnection(page);
    await page
      .getByRole('region', { name: '프로바이더 선택', exact: true })
      .getByRole('button', { name: /TypeSafe AI/ })
      .click();

    const connectionForm = page.getByRole('form', { name: '프로바이더 편집 양식' });
    await expect(connectionForm.getByLabel('API 기본 주소')).toHaveValue(
      'https://api.typesafe.ai/v1'
    );
    await connectionForm.getByLabel('프로바이더 이름', { exact: true }).fill(title);
    await connectionForm.getByLabel('API 키').fill('PMUI22_TYPESAFE_SYNTHETIC_KEY');
    await connectionForm.getByRole('button', { name: '프로바이더 등록', exact: true }).click();

    await expect(
      page.getByRole('status').filter({ hasText: `${title} 프로바이더 등록됨` })
    ).toBeVisible();

    const connection = (await library(request)).connections.find((item) => item.title === title)!;
    expect(connection).toMatchObject({
      protocol: 'typesafe-systemone-v1',
      endpoint: 'https://api.typesafe.ai/v1',
      enabled: true,
    });

    const modelForm = page.getByRole('form', { name: '모델 편집 양식' });
    await expect(modelForm.getByLabel('모델 프리셋 이름', { exact: true })).toHaveValue('JEV');
    await expect(modelForm.getByLabel('모델 ID', { exact: true })).toHaveValue('jev-latest');
    await expect(modelForm.getByLabel('Temperature', { exact: true })).toHaveCount(0);

    const modelTitle = `${title} JEV`;
    await modelForm.getByLabel('모델 프리셋 이름', { exact: true }).fill(modelTitle);
    const longContextSwitch = modelForm.getByLabel('긴 컨텍스트 (262K)', { exact: true });
    await expect(longContextSwitch).not.toBeChecked();
    await longContextSwitch.check();

    const assignJudgment = modelForm.getByRole('checkbox', {
      name: /등록 후 판단 프로바이더로 바로 지정/,
    });
    await expect(assignJudgment).toBeVisible();
    await assignJudgment.check();

    await modelForm.getByRole('button', { name: '모델 프리셋 등록', exact: true }).click();
    await expect(
      page.getByRole('status').filter({
        hasText: `${modelTitle} 모델 프리셋 등록됨 (판단 프로바이더로 지정됨)`,
      })
    ).toBeVisible();

    const savedModel = (await library(request)).models.find((item) => item.title === modelTitle)!;
    expect(savedModel).toMatchObject({
      connectionId: connection.id,
      modelId: 'jev-latest',
      longContext: true,
      enabled: true,
    });

    const workspaceAfter = await api<ModelWorkspace>(request, '/model-workspace');
    expect(workspaceAfter.judgment).toEqual({
      provider: 'typesafe-compatible',
      connectionId: connection.id,
      modelId: 'jev-latest',
      images: false,
      longContext: true,
    });

    // Standard model test shows judgment-specific confirmation and score
    await page.route(`**/api/provider-management/models/${savedModel.id}/test`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          modelId: savedModel.id,
          modelRevision: savedModel.revision,
          providerModelId: savedModel.modelId,
          connectionId: connection.id,
          status: 'completed',
          text: JSON.stringify({ scores: { relevant: 0.875 } }),
          truncated: false,
          latencyMs: 20,
          error: null,
          usage: { inputTokens: 120, outputTokens: 4, costUsd: null },
        } satisfies ProviderTestStatus),
      })
    );
    await page.getByLabel('프로바이더와 모델 검색').fill(modelTitle);
    await expect(
      page.getByRole('article', { name: `${modelTitle} 모델`, exact: true })
    ).toContainText('긴 컨텍스트 (262K)');
    await revealProviderDiagnostics(page, modelTitle);
    await page.getByRole('button', { name: `${modelTitle} 응답 테스트`, exact: true }).click();
    const testRegion = page.getByRole('region', {
      name: `${modelTitle} 응답 테스트 결과`,
      exact: true,
    });
    await expect(testRegion).toContainText('판단 응답을 확인했어요.');
    await expect(testRegion).toContainText('예제 관련성: 87.5%');

    // Verify 역할별 모델: excluded from 본문 모델, selected under 판단 프로바이더 with 긴 컨텍스트 checked
    await selectSettingsSection(page, '역할별 모델');
    const roleEditor = page.getByRole('region', { name: '역할별 모델 설정', exact: true });
    await expect(
      roleEditor
        .getByLabel('본문 모델', { exact: true })
        .locator(`option[value="${savedModel.id}"]`)
    ).toHaveCount(0);
    await roleEditor.locator('summary').filter({ hasText: '판단 프로바이더' }).click();
    await expect(roleEditor.getByLabel('판단 프로바이더', { exact: true })).toHaveValue(
      'typesafe-compatible'
    );
    await expect(roleEditor.getByLabel('연결', { exact: true })).toHaveValue(connection.id);
    await expect(roleEditor.getByLabel('모델 ID', { exact: true })).toHaveValue('jev-latest');
    await expect(roleEditor.getByLabel('긴 컨텍스트 (262K)', { exact: true })).toBeChecked();

    expect(observed.errors).toEqual([]);
    expect(observed.generations).toEqual([]);
  });

  test('PMUI22b keeps connection guidance visible when toggling switches before picking a connection and blocks orphan legacy typesafe pricing', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 960 });
    const title = `PMUI22b TypeSafe ${Date.now()}`;
    const observed = observe(page);

    const conn = await api<Connection>(request, '/connections', {
      title,
      protocol: 'typesafe-systemone-v1',
      endpoint: 'https://api.typesafe.ai/v1',
      apiKey: 'PMUI22B_KEY',
      enabled: true,
    });
    await api<ModelPreset>(request, '/model-presets', {
      title: `${title} JEV`,
      connectionId: conn.id,
      modelId: 'jev-latest',
      maxOutputTokens: 256,
      temperature: null,
      enabled: true,
    });
    await api<ModelWorkspace>(
      request,
      '/model-workspace',
      { judgment: { provider: 'typesafe' }, judgmentPricing: [] },
      'PUT'
    );

    await page.goto('/');
    await navigationAction(page, '설정');
    await selectSettingsSection(page, '역할별 모델');
    const roleEditor = page.getByRole('region', { name: '역할별 모델 설정', exact: true });
    await roleEditor.locator('summary').filter({ hasText: '판단 프로바이더' }).click();

    await expect(roleEditor).toContainText('사용할 TypeSafe AI 또는 호환 연결을 선택해 주세요.');
    const pricingEditor = roleEditor.getByTestId('judgment-pricing-editor');
    await pricingEditor.locator('summary').click();
    await expect(pricingEditor).toContainText(
      '사용할 판단 연결과 모델 ID를 선택한 뒤 요금과 추정 비용을 설정할 수 있어요.'
    );
    await expect(pricingEditor.locator('input[type="number"]')).toHaveCount(0);

    // Toggling long context before choosing a connection keeps guidance visible and save disabled.
    await roleEditor.getByLabel('긴 컨텍스트 (262K)', { exact: true }).check();
    await expect(roleEditor.getByLabel('후보 이미지 전송', { exact: true })).toHaveCount(0);
    await expect(roleEditor).toContainText('사용할 TypeSafe AI 또는 호환 연결을 선택해 주세요.');
    await expect(
      roleEditor.getByRole('button', { name: '역할별 모델 설정 저장', exact: true })
    ).toBeDisabled();
    await expect(pricingEditor.locator('input[type="number"]')).toHaveCount(0);

    // Once a connection is chosen, guidance clears, pricing inputs appear, and saving succeeds cleanly.
    await roleEditor.getByLabel('연결', { exact: true }).selectOption(conn.id);
    await expect(roleEditor).not.toContainText(
      '사용할 TypeSafe AI 또는 호환 연결을 선택해 주세요.'
    );
    await expect(pricingEditor.locator('input[type="number"]')).toHaveCount(2);
    await expect(
      roleEditor.getByRole('button', { name: '역할별 모델 설정 저장', exact: true })
    ).toBeEnabled();

    expect(observed.errors).toEqual([]);
    expect(observed.generations).toEqual([]);
  });
});
