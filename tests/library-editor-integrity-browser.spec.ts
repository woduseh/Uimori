import { expect, test, type APIRequestContext } from '@playwright/test';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import { MOBILE_HEIGHT, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { selectEditorSection } from './ui-navigation.js';

async function createContent(request: APIRequestContext, data: object) {
  const response = await request.post('/api/content', { data });
  expect(response.ok()).toBe(true);
  return response.json() as Promise<{ id: string; revision: number }>;
}

for (const kind of ['persona', 'module'] as const) {
  test(`LIBEDIT01 ${kind} conflict shows the actual saved body and keeps the local input`, async ({
    page,
    request,
  }) => {
    const persona = kind === 'persona';
    const title = `저장본 확인 ${kind} ${Date.now()}`;
    const original = persona
      ? {
          kind,
          title,
          description: '원래 소개',
          format: 'native-persona-v1',
          persona: createEmptyNativePersona(),
        }
      : {
          kind,
          title,
          description: '원래 소개',
          format: 'native-module-v1',
          module: createEmptyNativeModule(),
        };
    const item = await createContent(request, original);
    await page.goto('/');
    const panel = page.getByTestId('library-panel');
    await panel.getByRole('tab', { name: persona ? '페르소나' : '모듈', exact: true }).click();
    await panel.locator(`[data-library-item-id="${item.id}"] .library-open-content`).click();
    const studio = panel.locator('.editor-studio');
    await selectEditorSection(studio, '기본 정보');
    const input = studio.getByLabel(persona ? '페르소나 프로필' : '모듈 소개', { exact: true });
    await input.fill('내가 작성 중인 긴 문장');
    const documents = [
      { id: 'book', mode: 'always', title: '첫 번째 문서', textMd: '골목 끝에 서점이 있었다.' },
      {
        id: 'letter',
        mode: 'on-demand',
        title: '두 번째 문서',
        textMd: '책 사이에 편지가 꽂혀 있다.',
      },
      { id: 'empty', mode: 'on-demand', title: '빈 문서', textMd: '' },
    ];
    const model = {
      ...original,
      title: '다른 탭에서 저장한 이름',
      description: '바뀐 소개',
      ...(persona
        ? { persona: { ...createEmptyNativePersona(), profileMd: '변경된 프로필', documents } }
        : { module: { ...createEmptyNativeModule(), documents } }),
    };
    const update = await request.post('/api/resources/save', {
      data: { kind: 'content', id: item.id, expectedRevision: item.revision, model },
    });
    expect(update.ok()).toBe(true);
    await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
    const conflict = page.getByRole('alertdialog', { name: '변경된 저장본 확인' });
    const preview = conflict.getByRole('region', { name: '제목과 본문 미리보기' });
    await expect(preview).toContainText('다른 탭에서 저장한 이름');
    await expect(preview).toContainText('바뀐 소개');
    if (persona) await expect(preview).toContainText('변경된 프로필');
    for (const document of documents) {
      await expect(preview).toContainText(document.title);
      await expect(preview).toContainText(document.textMd || '저장된 본문이 없어요.');
    }
    await conflict.getByRole('button', { name: '현재 입력 유지' }).click();
    await expect(input).toHaveValue('내가 작성 중인 긴 문장');
  });
}

test('LIBEDIT02 returning to the catalog restores item focus and position on desktop and mobile', async ({
  page,
  request,
}) => {
  const prefix = `복귀 위치 ${Date.now()}`;
  const items: string[] = [];
  for (let index = 0; index < 18; index++) {
    const { id } = await createContent(request, {
      kind: 'module',
      format: 'native-module-v1',
      title: `${prefix} ${String(index).padStart(2, '0')}`,
      description: '여러 자료를 연달아 검토한다.',
      module: createEmptyNativeModule(),
    });
    items.push(id);
  }
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.goto('/');
  const panel = page.getByTestId('library-panel');
  await panel.getByRole('tab', { name: '모듈', exact: true }).click();
  const search = panel.getByLabel('서재 검색', { exact: true });
  await search.fill(prefix);
  const button = panel.locator(`[data-library-item-id="${items[14]}"] .library-open-content`);
  const close = panel.getByRole('button', { name: '서재 목록', exact: true });
  for (const mobile of [false, true]) {
    await panel
      .getByRole('radiogroup', { name: '자료 보기' })
      .getByRole('radio', { name: mobile ? '카드' : '목록', exact: true })
      .click();
    if (mobile) await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
    await button.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    const before = await button.evaluate((node) => node.getBoundingClientRect().top);
    await button.click();
    await close.click();
    await expect(button).toBeFocused();
    await expect(button).toBeInViewport();
    await expect(search).toHaveValue(prefix);
    await expect
      .poll(async () =>
        Math.abs((await button.evaluate((node) => node.getBoundingClientRect().top)) - before)
      )
      .toBeLessThan(8);
  }
  await button.click();
  await panel
    .getByRole('textbox', { name: '모듈 이름', exact: true })
    .fill('검색 결과에서 빠질 이름');
  const save = panel.getByRole('button', { name: '변경사항 저장', exact: true });
  await save.click();
  await expect(save).toBeDisabled();
  await close.click();
  await expect(button).toHaveCount(0);
  await expect(search).toBeFocused();
});
