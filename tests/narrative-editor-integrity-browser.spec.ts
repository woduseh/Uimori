import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import type { NarrativeGraph } from '../core/narrative-entities.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { selectEditorSection } from './ui-navigation.js';

async function json<T>(response: Promise<APIResponse>): Promise<T> {
  const result = await response;
  expect(result.ok(), `${result.url()} (${result.status()})`).toBe(true);
  return result.json() as Promise<T>;
}

async function fixture(page: Page, request: APIRequestContext) {
  const title = `서점의 비밀 ${Date.now()}`;
  const { id } = await json<{ id: string }>(
    request.post('/api/content', {
      data: {
        format: NATIVE_WORK_FORMAT,
        title,
        kind: 'bot',
        description: '골목의 서점',
        work: { ...createEmptyNativeWork(), premiseMd: '비 오는 날에만 문을 여는 서점.' },
      },
    })
  );
  const path = `/api/content/${id}`;
  const add = async (slug: string, name: string) => {
    const { entity } = await json<{ entity: { id: string } }>(
      request.post(`${path}/narrative-entities`, { data: { slug, name, kind: 'character' } })
    );
    return entity.id;
  };
  const first = await add('seoha', '서하');
  const second = await add('yujin', '유진');
  const { epistemic } = await json<{ epistemic: { id: string } }>(
    request.post(`${path}/narrative-epistemics`, {
      data: {
        slug: 'key',
        title: '열쇠의 비밀',
        truthMd: '서하가 열쇠를 숨겼다.',
        disclosurePolicy: 'strict',
      },
    })
  );
  const secretPath = `${path}/narrative-epistemics/${epistemic.id}`;
  const holderPath = `${secretPath}/holders/${second}`;
  const read = () => json<NarrativeGraph>(request.get(`${path}/narrative-graph`));
  const open = async () => {
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
    await page.goto('/');
    const library = page.getByTestId('library-panel');
    await library.getByLabel('서재 검색', { exact: true }).fill(title);
    await library.locator('.library-open-content', { hasText: title }).first().click();
    const studio = page.locator('.editor-studio');
    await selectEditorSection(studio, '인물과 세계');
    const graph = studio.getByTestId('entity-graph-editor');
    await expect(graph).toBeVisible();
    return graph;
  };
  return { id, title, path, first, secretPath, secretId: epistemic.id, holderPath, read, open };
}

test('NARREDIT01 voice drafts resist accidental replacement and retain a remote visibility restriction', async ({
  page,
  request,
}) => {
  const { first, path, secretId, read, open } = await fixture(page, request);
  const { voiceSeed } = await json<{ voiceSeed: { id: string } }>(
    request.post(`${path}/narrative-voice-seeds`, {
      data: { entityId: first, textMd: '처음에 적은 대사' },
    })
  );
  const seedPath = `${path}/narrative-voice-seeds/${voiceSeed.id}`;
  const graph = await open();
  await graph.getByRole('button', { name: /^서하/ }).click();
  const add = graph.getByTestId('voice-seed-add-button');
  const editor = graph.getByTestId('voice-seed-editor');
  const body = editor.getByRole('textbox', { name: '예문 원문' });
  const card = graph.getByTestId('voice-seed-card');
  const edit = card.getByRole('button', { name: '편집' });
  const save = editor.getByRole('button', { name: '예문 저장' });
  await add.click();
  await body.fill('새 예문 초안');
  await add.click();
  await expect(body).toHaveValue('새 예문 초안');
  await edit.click();
  const confirm = page.getByRole('alertdialog', { name: '저장하지 않은 예문 변경이 있어요' });
  await confirm.getByRole('button', { name: '취소' }).click();
  await expect(body).toHaveValue('새 예문 초안');
  await edit.click();
  await confirm.getByRole('button', { name: '저장하지 않고 이동' }).click();
  await body.fill('내가 수정한 대사');
  const visibility = { kind: 'requires-secret', secretId };
  await json(request.patch(seedPath, { data: { visibility } }));
  const sent = page.waitForRequest(
    (req) => req.url().endsWith(seedPath) && req.method() === 'PATCH'
  );
  await save.click();
  const patch = (await sent).postDataJSON();
  expect(patch).not.toHaveProperty('visibility');
  expect(patch.baseFields).toEqual({ textMd: '처음에 적은 대사' });
  await expect(card).toContainText('내가 수정한 대사');
  expect((await read()).voiceSeeds[0]).toMatchObject({ visibility, textMd: '내가 수정한 대사' });

  await edit.click();
  await body.fill('같은 칸을 수정한 내 문장');
  await json(request.patch(seedPath, { data: { textMd: '다른 탭의 문장' } }));
  await save.click();
  const conflict = graph.getByTestId('graph-conflict-field-textMd');
  await expect(conflict).toContainText('다른 탭의 문장');
  await expect(body).toHaveValue('같은 칸을 수정한 내 문장');
  await conflict.getByRole('button', { name: '서버 내용 적용' }).click();
  await expect(body).toHaveValue('다른 탭의 문장');
  await graph.getByTestId('graph-conflict-save-merged').click();
  await expect(editor).toBeHidden();
  expect((await read()).voiceSeeds[0]).toMatchObject({ visibility, textMd: '다른 탭의 문장' });
});

test('NARREDIT02 holder saves retain concurrent remote fields and subsequent keystrokes', async ({
  page,
  request,
}) => {
  const { holderPath, read, open } = await fixture(page, request);
  await json(request.put(holderPath, { data: { state: 'unaware', perceivedMd: '첫 인식' } }));
  const graph = await open();
  await graph.getByRole('tab', { name: /^비밀과 인식/ }).click();
  const card = graph.getByTestId('epistemic-holder-card');
  await card.locator('.studio-holder-toggle').click();
  const belief = card.getByRole('textbox', { name: '인물이 믿는 내용' });
  const save = card.getByRole('button', { name: '저장', exact: true });
  await belief.fill('먼저 저장할 문장');
  await json(
    request.put(holderPath, { data: { state: 'knows', coverStoryMd: '다른 탭이 쓴 설명' } })
  );
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  await page.route(
    `**${holderPath}`,
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 }
  );
  const sent = page.waitForRequest(
    (req) => req.url().endsWith(holderPath) && req.method() === 'PUT'
  );
  try {
    await save.click();
    const patch = (await sent).postDataJSON();
    expect(patch).not.toHaveProperty('state');
    expect(patch.baseFields).toEqual({ perceivedMd: '첫 인식' });
    await belief.fill('저장 중 이어 쓴 문장');
  } finally {
    release();
  }
  await expect(card.getByRole('combobox')).toHaveValue('knows');
  await expect(save).toBeEnabled();
  await expect(belief).toHaveValue('저장 중 이어 쓴 문장');
  const holder = async () => (await read()).epistemics[0]?.holders[0];
  expect(await holder()).toMatchObject({
    state: 'knows',
    coverStoryMd: '다른 탭이 쓴 설명',
    perceivedMd: '먼저 저장할 문장',
  });
  await save.click();
  await expect.poll(holder).toMatchObject({
    state: 'knows',
    coverStoryMd: '다른 탭이 쓴 설명',
    perceivedMd: '저장 중 이어 쓴 문장',
  });
  await expect(save).toBeDisabled();
  await belief.fill('내가 다시 쓴 문장');
  await json(request.put(holderPath, { data: { state: 'knows', perceivedMd: '동시에 쓴 문장' } }));
  await save.click();
  await expect(card.getByTestId('graph-conflict-field-perceivedMd')).toContainText(
    '동시에 쓴 문장'
  );
  await card.getByTestId('graph-conflict-save-merged').click();
  await expect.poll(holder).toMatchObject({ perceivedMd: '내가 다시 쓴 문장' });
  await expect(card.getByTestId('graph-conflict-banner')).toBeHidden();
  await belief.fill('외부에서 인식을 지워도 남을 문장');
  await json(request.delete(holderPath));
  const discard = card.getByRole('button', { name: '초안 닫기' });
  await expect(discard).toBeVisible({ timeout: 10000 });
  await expect(belief).toHaveValue('외부에서 인식을 지워도 남을 문장');
  await expect(save).toBeDisabled();
  await discard.click();
  await page
    .getByRole('alertdialog', { name: '이 인식의 초안을 닫을까요?' })
    .getByRole('button', { name: '초안 닫기' })
    .click();
  await expect(card).toHaveCount(0);
});

test('NARREDIT03 new rows stay selected and externally deleted entity and secret drafts remain available', async ({
  page,
  request,
}) => {
  const { id, path, secretPath, read, open } = await fixture(page, request);
  const graph = await open();
  const add = graph.getByTestId('entity-add-button');
  await add.click();
  const name = graph.getByRole('textbox', { name: '항목 이름', exact: true });
  const summary = graph.getByRole('textbox', { name: '핵심 요약', exact: true });
  await name.fill('새로운 인물');
  await summary.fill('새 인물의 목소리');
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  await page.route(`**/api/resources/content/${id}`, async (route) => {
    await hold;
    await route.continue();
  });
  try {
    await graph.getByRole('button', { name: '항목 추가', exact: true }).click();
    await expect(graph.getByRole('button', { name: /^새로운 인물/ })).toBeVisible();
    await expect(name).toHaveValue('새로운 인물');
  } finally {
    release();
  }
  await expect(add).toBeEnabled();
  await expect(summary).toHaveValue('새 인물의 목소리');
  await summary.fill('삭제 직전 작성한 긴 요약');
  const created = (await read()).entities.find((row) => row.name === '새로운 인물')!;
  await json(request.delete(`${path}/narrative-entities/${created.id}`));
  const recover = graph.getByRole('button', { name: '새 항목으로 작성' });
  await expect(recover).toBeVisible({ timeout: 10000 });
  await expect(summary).toHaveValue('삭제 직전 작성한 긴 요약');
  await recover.click();
  await expect(name).toHaveValue('새로운 인물');
  await expect(graph.getByRole('button', { name: '항목 추가', exact: true })).toBeEnabled();
  await graph.getByRole('tab', { name: /^비밀과 인식/ }).click();
  const truth = graph.getByRole('textbox', { name: /진실 원문/ });
  await truth.fill('새로 쓴 진실 원문');
  await json(request.delete(secretPath));
  const recoverSecret = graph.getByRole('button', { name: '새 비밀로 작성' });
  await expect(recoverSecret).toBeVisible({ timeout: 10000 });
  await recoverSecret.click();
  await expect(truth).toHaveValue('새로 쓴 진실 원문');
  await expect(
    graph
      .getByTestId('epistemic-detail-form')
      .getByRole('button', { name: '비밀 추가', exact: true })
  ).toBeEnabled();
});

test('NARREDIT04 a deleted secret remains explicit until the author changes the relation link', async ({
  page,
  request,
}) => {
  const { secretId, read, open } = await fixture(page, request);
  const graph = await open();
  const relations = graph.getByRole('tab', { name: /^관계/ });
  await relations.click();
  await graph.getByTestId('relation-add-button').click();
  const editor = graph.getByTestId('relation-editor');
  await editor.getByRole('textbox', { name: '관계 이름' }).fill('옛 친구');
  await editor.getByRole('combobox', { name: '공개 범위' }).selectOption('secret');
  const link = editor.getByRole('combobox', { name: /연동 비밀/ });
  await link.selectOption(secretId);
  await graph.getByRole('tab', { name: /^비밀과 인식/ }).click();
  await graph.getByRole('button', { name: '삭제', exact: true }).click();
  await page
    .getByRole('alertdialog', { name: '비밀 삭제' })
    .getByRole('button', { name: '삭제', exact: true })
    .click();
  await relations.click();
  await expect(link.locator('option:checked')).toContainText('삭제된 비밀');
  const submit = editor.getByRole('button', { name: '관계 추가' });
  await expect(submit).toBeDisabled();
  await link.selectOption('');
  await submit.click();
  await expect(editor).toBeHidden();
  expect((await read()).relations[0]).toMatchObject({ visibility: 'secret', epistemicId: null });
});

test('NARREDIT05 a manuscript draft remains saveable after a graph save and reload', async ({
  page,
  request,
}) => {
  const { id, title, open } = await fixture(page, request);
  const graph = await open();
  const studio = page.locator('.editor-studio');
  const titleInput = studio.getByRole('textbox', { name: '작품 제목', exact: true });
  const draftTitle = `${title} 미완성 초안`;
  const recoveryRevision = () =>
    page.evaluate(
      (key) =>
        new Promise<number | undefined>((resolve, reject) => {
          const db = indexedDB.open('uimori-editor-recovery');
          db.onerror = () => reject(db.error);
          db.onsuccess = () => {
            const read = db.result.transaction('buffers').objectStore('buffers').get(key);
            read.onsuccess = () => resolve(read.result?.revision);
            read.onerror = () => reject(read.error);
            db.result.close();
          };
        }),
      `content:${id}`
    );
  const current = () =>
    json<{ revision: number; title: string }>(request.get(`/api/resources/content/${id}`));
  const initialRevision = (await current()).revision;
  await titleInput.fill(draftTitle);
  await expect.poll(recoveryRevision).toBe(initialRevision);
  await graph.getByRole('textbox', { name: '핵심 요약', exact: true }).fill('골목의 단골손님');
  await graph.getByRole('button', { name: '항목 저장', exact: true }).click();
  await expect.poll(recoveryRevision).toBeGreaterThan(initialRevision);
  expect((await current()).title).toBe(title);
  page.on('dialog', (dialog) => void dialog.accept());
  await page.reload();
  const panel = page.getByTestId('library-panel');
  await expect(titleInput.or(panel.getByLabel('서재 검색', { exact: true })).first()).toBeVisible();
  if (!(await studio.isVisible())) {
    await panel.getByLabel('서재 검색', { exact: true }).fill(title);
    await panel.locator(`[data-library-item-id="${id}"] .library-open-content`).click();
  }
  await expect(titleInput).toHaveValue(draftTitle);
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  await expect.poll(async () => (await current()).title).toBe(draftTitle);
});
