import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { NarrativeGraph } from '../core/narrative-entities.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content, type Library } from '../core/product.js';
import type { Chat, ChatDetail } from '../core/types.js';
import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  MOBILE_HEIGHT,
  MOBILE_WIDTH,
} from './fixtures/browser-viewports.js';
import {
  editorChanges,
  selectEditorSection,
  navigationAction,
  selectSettingsSection,
} from './ui-navigation.js';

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

async function seedNativeWork(
  request: APIRequestContext,
  title: string,
  options?: { withEntitiesAndSecret?: boolean }
) {
  const work = createEmptyNativeWork();
  work.premiseMd = '비 오는 밤, 오래된 구도심 서점에서 이야기가 시작된다.';
  work.worldMd = '안개가 잦은 항구 도시의 낡은 서점가.';
  const content = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: work.premiseMd,
    work,
  });

  if (!options?.withEntitiesAndSecret) {
    return { content, entities: [], epistemic: null };
  }

  const seoha = await apiJson<{ entity: { id: string; name: string } }>(
    request,
    'POST',
    `/api/content/${content.id}/narrative-entities`,
    {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      aliases: ['한 서하'],
      summaryMd: '구도심 서점을 지키는 차분한 점주.',
      sceneBriefMd: '비가 오면 손님보다 먼저 문을 닫는다.',
      canonDetailMd: '',
      voiceProfile: { baselineMd: '담백하고 절제된 존댓말.' },
      projection: {},
    }
  );
  const yujin = await apiJson<{ entity: { id: string; name: string } }>(
    request,
    'POST',
    `/api/content/${content.id}/narrative-entities`,
    {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      aliases: [],
      summaryMd: '서점에 자주 들르는 대학생.',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {},
    }
  );
  const epistemic = await apiJson<{ epistemic: { id: string; title: string; slug: string } }>(
    request,
    'POST',
    `/api/content/${content.id}/narrative-epistemics`,
    {
      slug: 'hidden-sister',
      subjectEntityId: seoha.entity.id,
      title: '서하의 진짜 정체',
      truthMd: '유진의 친언니는 서하이고 지하실 열쇠를 숨겼다.',
      revealConditionMd: '유진이 서하의 오래된 사진을 발견할 때',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }
  );
  await apiJson(
    request,
    'PUT',
    `/api/content/${content.id}/narrative-epistemics/${epistemic.epistemic.id}/holders/${yujin.entity.id}`,
    {
      state: 'unaware',
      perceivedMd: '서하를 그냥 친절한 서점 점주로 알고 있다.',
      observableBehaviorMd: '서하에게 편하게 책 추천을 부탁한다.',
      coverStoryMd: '우연히 알게 된 단골 서점 주인.',
      permittedCluesMd: '서하의 필체가 가족 앨범 메모와 닮았다.',
    }
  );
  await apiJson(
    request,
    'PUT',
    `/api/content/${content.id}/narrative-epistemics/${epistemic.epistemic.id}/holders/${seoha.entity.id}`,
    {
      state: 'knows',
      perceivedMd: '유진의 친언니임을 숨긴 채 곁을 지키고 있다.',
      observableBehaviorMd: '유진이 우산 없이 오면 늘 여분 우산을 내준다.',
      coverStoryMd: '그저 단골 손님을 챙기는 점주.',
      permittedCluesMd: '유진의 생일을 무심코 기억한다.',
    }
  );

  return {
    content,
    entities: [seoha.entity, yujin.entity],
    epistemic: epistemic.epistemic,
  };
}

async function sendPromptAndWait(page: Page, request: APIRequestContext, prompt: string) {
  const beforeCount = await page.getByTestId('source').count();
  await page.getByLabel('다음 장면 요청').fill(prompt);
  const runPost = page.waitForResponse(
    (r) => /\/api\/chats\/[^/]+\/runs$/.test(r.url()) && r.request().method() === 'POST'
  );
  await page.getByRole('button', { name: '원문 생성', exact: true }).click();
  const response = await runPost;
  expect(response.ok()).toBe(true);
  const run = (await response.json()) as { id: string };
  await expect
    .poll(
      async () => (await apiJson<{ status: string }>(request, 'GET', `/api/runs/${run.id}`)).status,
      {
        timeout: 15000,
      }
    )
    .toBe('completed');
  await expect
    .poll(async () => page.getByTestId('source').count(), { timeout: 15000 })
    .toBeGreaterThan(beforeCount);
}

test('shows the work policy migration notice before importing frozen work and chat archives', async ({
  page,
}) => {
  await page.goto('/');
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '백업과 복원');
  const input = page.getByLabel('백업 파일 선택', { exact: true });
  for (const file of ['native-work-bundle.uimori', 'native-chat-backup.chat.uimori']) {
    await input.setInputFiles('fixtures/compatibility/v1.0.0/' + file);
    const notice = page.getByRole('status', { name: '가져오기 전 확인' });
    await expect(notice).toContainText('집필 방식과 서술권은 선택한 프롬프트를 따라요.');
    await page.getByRole('button', { name: '선택 취소', exact: true }).click();
    await expect(notice).toHaveCount(0);
  }
});

test('NARRUI01 streamlined native work creator builds a zero-entity native-work-v1 studio and starts a clean chat', async ({
  page,
  request,
}) => {
  const title = `안개 낀 서점 ${Date.now()}`;
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');

  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await expect(library.getByRole('button', { name: '새 작품', exact: true })).toBeVisible();
  await expect(library.getByRole('button', { name: '새 봇', exact: true })).toHaveCount(0);
  await expect(library.getByLabel('봇 더보기', { exact: true })).toHaveCount(0);
  await expect(library.getByRole('button', { name: '자료 가져오기', exact: true })).toBeVisible();

  await library.getByRole('button', { name: '새 작품', exact: true }).click();
  const creatorDialog = page.getByRole('dialog', { name: '새 작품', exact: true });
  await expect(creatorDialog).toBeVisible();
  await expect(creatorDialog.getByRole('radiogroup', { name: '집필 방식' })).toHaveCount(0);
  const disclosure = creatorDialog.locator('details.native-creator-disclosure');
  await expect(disclosure).not.toHaveAttribute('open', '');

  await creatorDialog.getByRole('textbox', { name: '제목', exact: true }).fill(title);
  await creatorDialog
    .getByRole('textbox', { name: '작품의 출발점', exact: true })
    .fill('안개 낀 밤에 문을 여는 작은 서점의 이야기.');
  // Closing with unsaved content prompts confirmation and preserves draft if cancelled
  await creatorDialog.getByRole('button', { name: '취소', exact: true }).click();
  const discardConfirm = page.getByRole('alertdialog', {
    name: '작성 중인 새 작품 초안을 버릴까요?',
  });
  await expect(discardConfirm).toBeVisible();
  await discardConfirm.getByRole('button', { name: '취소', exact: true }).click();
  await expect(creatorDialog.getByRole('textbox', { name: '제목', exact: true })).toHaveValue(
    title
  );
  await creatorDialog.getByRole('button', { name: '작품 만들기', exact: true }).click();
  await expect(creatorDialog).toBeHidden();

  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await expect(studio.getByRole('tab')).toHaveText([
    '기본 정보',
    '인물과 세계',
    '참고 문서',
    '첫 장면',
    '작품 옵션',
    '표현과 UI',
    '번역 지침',
    '커스텀 뷰와 미디어',
    '에셋',
  ]);

  const libData = await apiJson<Library>(request, 'GET', '/api/library');
  const listed = libData.contents.find((item) => item.title === title);
  expect(listed).toBeTruthy();
  const created = await apiJson<Content>(request, 'GET', `/api/content/${listed!.id}`);
  expect(created.format).toBe(NATIVE_WORK_FORMAT);
  expect('work' in created).toBe(true);
  expect('package' in created).toBe(false);
  expect(created).not.toHaveProperty('work.policy');
  expect(created).not.toHaveProperty('work.defaultPolicy');
  expect(created).not.toHaveProperty('work.policyInheritance');

  await studio.getByLabel('자료 메뉴', { exact: true }).click();
  const exportNoticeBtn = studio.getByRole('button', {
    name: 'Risu 호환 내보내기 안내',
    exact: true,
  });
  await expect(exportNoticeBtn).toBeVisible();
  await exportNoticeBtn.click();
  const exportDialog = page.getByRole('dialog', { name: 'Risu 호환 내보내기 안내', exact: true });
  await expect(exportDialog).toBeVisible();
  await expect(exportDialog).toContainText('.uimori');
  await page.keyboard.press('Escape');
  await expect(exportDialog).toBeHidden();

  const chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title: `${title} 채팅`,
    botId: created.id,
  });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('turn-frame-bar')).toHaveCount(0);
  await expect(page.getByTestId('composer-flashback-banner')).toHaveCount(0);
});

test('work settings save only explicit choices and can return to prompt defaults', async ({
  page,
  request,
}) => {
  const title = `작품별 시점 ${Date.now()}`;
  const { content, entities } = await seedNativeWork(request, title, {
    withEntitiesAndSecret: true,
  });
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  const settings = studio.getByRole('region', { name: '작품별 집필 설정' });
  const field = (name: string) => settings.getByRole('combobox', { name, exact: true });
  const save = async () => {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
    );
    await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
    expect((await saved).ok()).toBe(true);
    return apiJson<Content>(request, 'GET', `/api/content/${content.id}`);
  };

  await settings.getByText('시점, 형식, 말투').click();
  await expect(studio.getByRole('radiogroup', { name: '집필 방식' })).toHaveCount(0);
  await expect(field('유저 캐릭터 서술권')).toHaveCount(0);
  await expect(field('기본 초점 인물')).toBeVisible();
  const choices = [
    '구도',
    '인식 경계',
    '기본 시점 인칭',
    '기본 초점 인물',
    '신뢰할 수 없는 서술자',
    '관련 인물과 설정 자동 선택',
  ];
  for (const name of choices) await expect(field(name)).toHaveValue('');
  await field('구도').selectOption('ensemble');
  await field('인식 경계').selectOption('strict');
  await field('기본 시점 인칭').selectOption('third');
  await field('기본 초점 인물').selectOption(entities[0]!.id);
  await field('기본 시점 거리').selectOption('objective');
  await expect(field('기본 초점 인물')).toHaveCount(0);
  await field('기본 시점 거리').selectOption('');
  await expect(field('기본 초점 인물')).toHaveValue('');
  await field('기본 초점 인물').selectOption(entities[1]!.id);
  await field('신뢰할 수 없는 서술자').selectOption('off');
  await field('관련 인물과 설정 자동 선택').selectOption('off');
  expect(await save()).toHaveProperty('work.policy', {
    frame: 'ensemble',
    context: { epistemicMode: 'strict', preloadActiveCast: false },
    perspective: { person: 'third', focalEntityId: entities[1]!.id, unreliableNarrator: false },
  });
  for (const name of choices) await field(name).selectOption({ label: '프리셋 따르기' });
  expect(await save()).not.toHaveProperty('work.policy');
});

test('studio opens with one body and graph read, then checks the saved version on a warm reopen', async ({
  page,
  request,
}) => {
  const title = `원고 불러오기 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title);
  const bodyPath = `/api/content/${content.id}`;
  const resourcePath = `/api/resources/content/${content.id}`;
  const graphPath = `${bodyPath}/narrative-graph`;
  const reads: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'GET' && [bodyPath, resourcePath, graphPath].includes(path))
      reads.push(path);
  });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const card = library.locator('.library-open-content', { hasText: title }).first();
  await card.click();
  const studio = page.locator('.editor-studio');
  const premise = studio.getByRole('textbox', { name: '작품의 출발점', exact: true });
  await expect(premise).toBeEditable();
  await selectEditorSection(studio, '인물과 세계');
  await expect(studio.getByTestId('entity-graph-editor')).toBeVisible();
  expect(reads.filter((path) => path !== graphPath)).toEqual([bodyPath]);
  expect(reads.filter((path) => path === graphPath)).toHaveLength(1);
  await studio.getByRole('button', { name: '서재 목록', exact: true }).click();
  await expect(card).toBeVisible();
  reads.length = 0;
  await card.click();
  await expect(studio).toBeVisible();
  await expect.poll(() => reads.filter((path) => path !== graphPath)).toEqual([resourcePath]);
});

for (const viewport of [
  { width: 1280, height: 690 },
  { width: 390, height: 844 },
]) {
  test(`studio returns to the edited passage after checking another section at ${viewport.width}px`, async ({
    page,
    request,
  }) => {
    const title = `등대지기의 수첩 ${Date.now()}`;
    await seedNativeWork(request, title);
    await page.setViewportSize(viewport);
    await page.goto('/');
    const library = page.getByTestId('library-panel');
    await library.getByLabel('서재 검색', { exact: true }).fill(title);
    await library.locator('.library-open-content', { hasText: title }).first().click();
    const studio = page.locator('.editor-studio');
    const canvas = studio.locator('.editor-studio-canvas');
    const scrollTop = () => canvas.evaluate((el) => el.scrollTop);
    await selectEditorSection(studio, '참고 문서');
    await studio.getByTestId('native-document-add-empty').click();
    const documents = studio.getByTestId('native-work-documents-panel');
    const body = documents.getByLabel('본문 (Markdown)', { exact: true });
    const draft = '새벽마다 먼바다에 파란 불빛이 떠올랐다.\n'.repeat(80);
    await body.fill(draft);
    await body.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const before = await scrollTop();
    expect(before).toBeGreaterThan(100);

    await selectEditorSection(studio, '첫 장면');
    expect(await scrollTop()).toBe(0);
    await selectEditorSection(studio, '참고 문서');
    expect(Math.abs((await scrollTop()) - before)).toBeLessThanOrEqual(1);
    await expect(body).toHaveValue(draft);
    await expect(body).toBeInViewport();

    // Jumping to the newly added document from the change review starts at its heading.
    await selectEditorSection(studio, '첫 장면');
    await editorChanges(studio).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /위치로 이동$/u })
      .click();
    await expect(documents.getByRole('textbox', { name: '제목', exact: true })).toBeInViewport();
  });
}

test('NARRUNDO01 review, discard, save and consecutive restore include narrative edits', async ({
  page,
  request,
}) => {
  const title = `저장본 비교 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title);
  await apiJson(request, 'POST', `/api/content/${content.id}/narrative-entities`, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    summaryMd: '처음 요약',
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '인물과 세계');
  const summary = studio.getByRole('textbox', { name: '핵심 요약', exact: true });
  const titleField = studio.getByRole('textbox', { name: '작품 제목', exact: true });
  const menu = studio.getByLabel('자료 메뉴', { exact: true });
  const compare = page.getByRole('button', { name: '이전 저장본과 비교', exact: true });
  const review = page.getByRole('dialog', { name: '변경 검토', exact: true });
  const previous = page.getByRole('dialog', { name: '이전 저장본과 비교', exact: true });
  await studio.getByRole('button', { name: /^서하/ }).click();
  await summary.fill('버릴 요약');
  await expect(editorChanges(studio)).toHaveAccessibleName('바뀐 영역 1곳');
  await editorChanges(studio).click();
  await review.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(review).toBeHidden();
  await expect(editorChanges(studio)).toBeFocused();
  await menu.click();
  await expect(compare).toBeDisabled();
  await page.keyboard.press('Escape');
  await titleField.fill('버릴 제목');
  await expect(editorChanges(studio)).toHaveAccessibleName('바뀐 영역 2곳');
  const discard = page.getByRole('button', { name: '초안 버리고 되돌리기' });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const target = `**/api/resources/content/${content.id}`;
  await page.route(target, async (route) => {
    await hold;
    await route.fulfill({ status: 503, json: {} });
  });
  await editorChanges(studio).click();
  await expect(review.getByRole('button', { name: '인물과 세계에서 확인' })).toBeVisible();
  await review.getByRole('button', { name: '모든 편집 취소' }).click();
  try {
    await discard.click();
    await expect(discard).toBeDisabled();
  } finally {
    release();
  }
  await expect(review).toBeVisible();
  await expect(review.getByRole('alert').filter({ hasText: '503' })).toBeVisible();
  await expect(titleField).toHaveValue('버릴 제목');
  await expect(summary).toHaveValue('버릴 요약');
  await expect(editorChanges(studio)).toHaveAccessibleName('바뀐 영역 2곳');
  await page.unroute(target);
  await review.getByRole('button', { name: '모든 편집 취소' }).click();
  await discard.click();
  await expect(review).toBeHidden();
  await expect(titleField).toHaveValue(title);
  await expect(editorChanges(studio)).toBeHidden();
  await studio.getByRole('button', { name: /^서하/ }).click();
  await expect(summary).toHaveValue('처음 요약');

  await summary.fill('저장한 요약');
  await editorChanges(studio).click();
  await review.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  await expect(review).toBeHidden();
  await expect(summary).toHaveValue('저장한 요약');
  for (const first of [true, false]) {
    await menu.click();
    await compare.click();
    await expect(previous).toContainText('인물과 항목 변경을 이전 저장본으로 되돌려요.');
    if (!first) {
      await expect(previous).toContainText('현재 항목이 모두 지워져요.');
      await expect(previous).toContainText('다음 턴 공개 허용에서도 빠져요.');
    }
    await previous.getByRole('button', { name: '이전 저장본으로 복원' }).click();
    await expect(previous).toBeHidden();
    await expect(page.getByRole('button', { name: '복원 취소', exact: true })).toHaveCount(0);
    if (first) await expect(summary).toHaveValue('처음 요약');
    else await expect(studio.getByRole('button', { name: '첫 항목 추가' })).toBeVisible();
  }
});

test('NARRUNDO02 a failed refresh keeps graph drafts and a panel save blocks discard', async ({
  page,
  request,
}) => {
  const title = `재조회 실패 ${Date.now()}`;
  const { content, epistemic } = await seedNativeWork(request, title, {
    withEntitiesAndSecret: true,
  });
  const path = `/api/content/${content.id}/narrative-graph`;
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.library-content-editor');
  await selectEditorSection(studio, '인물과 세계');
  const graph = studio.getByTestId('entity-graph-editor');
  await graph.getByRole('tab', { name: /^비밀과 인식/ }).click();
  const condition = graph.getByRole('textbox', { name: /^공개 조건 \(선택\)/ });
  await condition.fill('재회하는 날');
  await graph.getByRole('tab', { name: /^관계/ }).click();
  await graph.getByTestId('relation-add-button').click();
  const relation = graph.getByTestId('relation-editor');
  await relation.getByRole('textbox', { name: '관계 설명' }).fill('구도심에서 만난 친구');
  await studio.getByRole('textbox', { name: '작품 제목' }).fill(`${title} 수정`);
  await page.route(`**${path}`, (route) => route.fulfill({ status: 503, json: {} }));
  const save = studio.getByRole('button', { name: '변경사항 저장', exact: true });
  await save.click();
  await expect(graph.getByText(/인물과 세계를 갱신하지 못해/)).toBeVisible();
  await expect(relation.getByRole('textbox', { name: '관계 설명' })).toHaveValue(
    '구도심에서 만난 친구'
  );
  // Let all automatic refetches finish against the failing route before restoring it.
  const retry = graph.getByRole('button', { name: '다시 불러오기' });
  await expect(retry).toBeEnabled();
  await page.unroute(`**${path}`);
  await retry.click();
  await expect(graph.getByText(/인물과 세계를 갱신하지 못해/)).toBeHidden();
  await relation.getByRole('textbox', { name: '관계 이름' }).fill('오랜 친구');
  await graph.getByRole('tab', { name: /^비밀과 인식/ }).click();
  await expect(condition).toHaveValue('재회하는 날');

  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    `**/api/content/${content.id}/narrative-epistemics/${epistemic!.id}`,
    async (route) => {
      await hold;
      await route.continue();
    }
  );
  await graph.getByRole('button', { name: '비밀 저장', exact: true }).click();
  const discard = studio.getByRole('button', { name: '편집 취소', exact: true });
  try {
    await expect(discard).toBeDisabled();
    await expect(save).toBeDisabled();
  } finally {
    release();
  }
  await expect(discard).toBeEnabled();
  await save.click();
  await expect(editorChanges(studio)).toBeHidden();
  const saved = await apiJson<NarrativeGraph>(request, 'GET', path);
  expect(saved.epistemics[0]?.revealConditionMd).toBe('재회하는 날');
  expect(saved.relations[0]?.summaryMd).toBe('구도심에서 만난 친구');
});

test('NARRUI02 entity graph CRUD syncs revisions without 409 conflicts and preserves unsaved prose drafts', async ({
  page,
  request,
}) => {
  const title = `그래프 스튜디오 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  const unsavedPremise = '그래프 편집 중에도 절대 사라지면 안 되는 출발점 초안.';
  await studio.getByRole('textbox', { name: '작품의 출발점', exact: true }).fill(unsavedPremise);

  await selectEditorSection(studio, '인물과 세계');
  const graphEditor = studio.getByTestId('entity-graph-editor');
  await expect(graphEditor).toBeVisible();

  await graphEditor.getByRole('button', { name: '첫 항목 추가', exact: true }).click();
  await graphEditor.getByRole('textbox', { name: '항목 이름', exact: true }).fill('서하');
  await graphEditor
    .getByRole('textbox', { name: '핵심 요약', exact: true })
    .fill('사실 서하는 유진의 친언니다.');
  await graphEditor.getByRole('button', { name: '항목 추가', exact: true }).click();
  await expect(graphEditor.getByRole('button', { name: /서하/ })).toBeVisible();

  const projectionDetails = graphEditor.locator('details.entity-disclosure', {
    hasText: '단일 원본 투영',
  });
  await projectionDetails.locator('> summary').click();
  const translationSub = projectionDetails.locator('details.entity-projection-subdetails', {
    hasText: '번역 투영',
  });
  await translationSub.locator('> summary').click();
  await translationSub.getByRole('textbox', { name: '번역 표기', exact: true }).fill('Seoha');
  await graphEditor.getByRole('button', { name: '항목 저장', exact: true }).click();
  await expect(graphEditor.locator('.entity-list-row-badges').getByText('번역')).toBeVisible();

  const voiceDetails = graphEditor.locator('details.entity-disclosure', {
    hasText: '말투와 문체',
  });
  await voiceDetails.locator('> summary').click();
  await voiceDetails.getByTestId('voice-seed-add-button').click();
  const seedEditor = voiceDetails.getByTestId('voice-seed-editor');
  await seedEditor
    .getByRole('textbox', { name: '예문 제목 (선택)', exact: true })
    .fill('비 오는 날의 인사');
  await seedEditor
    .getByRole('textbox', { name: '예문 원문', exact: true })
    .fill('우산은 문 앞에 두시면 됩니다.');
  // Fail-closed check: requires-secret with no secrets must block save instead of downgrading to public
  await seedEditor
    .getByRole('combobox', { name: '가시성', exact: true })
    .selectOption('requires-secret');
  await expect(seedEditor.getByRole('combobox', { name: '가시성', exact: true })).toHaveValue(
    'requires-secret'
  );
  await seedEditor.getByRole('button', { name: '예문 추가', exact: true }).click();
  await expect(
    voiceDetails.getByText('비밀 연동 가시성을 사용하려면 연동할 비밀을 선택해 주세요.')
  ).toBeVisible();
  await expect(seedEditor).toBeVisible();
  // Switch back to public and save normally
  await seedEditor.getByRole('combobox', { name: '가시성', exact: true }).selectOption('public');
  await seedEditor.getByRole('button', { name: '예문 추가', exact: true }).click();
  await expect(voiceDetails.getByText('비 오는 날의 인사')).toBeVisible();

  await graphEditor.getByTestId('entity-add-button').click();
  await expect(
    graphEditor.getByText(
      '공개 설정은 인물의 인식과 관계없이 모델이 참고할 수 있어요. 숨겨야 할 진실은 ‘비밀과 인식’에 작성해 주세요.'
    )
  ).toBeVisible();
  await graphEditor.getByRole('textbox', { name: '항목 이름', exact: true }).fill('유진');
  await graphEditor
    .getByRole('textbox', { name: '핵심 요약', exact: true })
    .fill('서점 단골 손님.');
  await graphEditor.getByRole('button', { name: '항목 추가', exact: true }).click();
  await expect(graphEditor.getByRole('button', { name: /유진/ })).toBeVisible();

  await graphEditor.getByRole('tab', { name: /^관계/ }).click();
  await graphEditor.getByTestId('relation-add-button').click();
  const relationEditor = graphEditor.getByTestId('relation-editor');
  await relationEditor.getByRole('textbox', { name: '관계 이름', exact: true }).fill('숨겨진 자매');
  await relationEditor
    .getByRole('combobox', { name: '공개 범위', exact: true })
    .selectOption('secret');
  await relationEditor.getByRole('button', { name: '관계 추가', exact: true }).click();
  await expect(graphEditor.getByText('숨겨진 자매')).toBeVisible();

  await graphEditor.getByRole('tab', { name: /^비밀과 인식/ }).click();
  await graphEditor.getByRole('button', { name: '첫 비밀 추가', exact: true }).click();
  await graphEditor.getByRole('textbox', { name: '비밀 제목', exact: true }).fill('친언니 비밀');
  await graphEditor.getByRole('textbox', { name: /진실 원문/ }).fill('서하는 유진의 친언니다.');
  await graphEditor
    .getByTestId('epistemic-detail-form')
    .getByRole('button', { name: '비밀 추가', exact: true })
    .click();

  await expect(graphEditor.getByRole('button', { name: /친언니 비밀/ })).toBeVisible();
  await expect(
    graphEditor.getByText(/공개 항목 설명에 엄격 비공개 비밀과 겹치는 표현이 있어요/)
  ).toHaveCount(0);

  await graphEditor.getByRole('button', { name: '인식 추가할 인물', exact: true }).click();
  const holderPicker = graphEditor.getByRole('dialog', { name: '인식 추가할 인물' });
  await holderPicker.getByRole('button', { name: /^유진/ }).click();
  await expect(holderPicker).toBeHidden();
  await graphEditor.getByTestId('epistemic-holder-add-button').click();
  const holderCard = graphEditor.getByTestId('epistemic-holder-card').first();
  await expect(holderCard).toBeVisible();
  await holderCard
    .getByRole('textbox', { name: '인물이 믿는 내용', exact: true })
    .fill('친절한 서점 점주.');
  await holderCard.getByRole('button', { name: '저장', exact: true }).click();

  await selectEditorSection(studio, '기본 정보');
  await expect(studio.getByRole('textbox', { name: '작품의 출발점', exact: true })).toHaveValue(
    unsavedPremise
  );

  const saveResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  const saveRes = await saveResPromise;
  expect(saveRes.status()).toBe(200);

  const savedContent = await apiJson<Content>(request, 'GET', `/api/content/${content.id}`);
  expect(savedContent.format).toBe(NATIVE_WORK_FORMAT);
  if (savedContent.format === NATIVE_WORK_FORMAT) {
    expect(savedContent.work.premiseMd).toBe(unsavedPremise);
  }
});

test('NARRUI03 turn frame API, semantic request preview, one-shot reveal consumption, and scene visibility override', async ({
  page,
  request,
}) => {
  const title = `연출과 미리보기 ${Date.now()}`;
  const { content, entities, epistemic } = await seedNativeWork(request, title, {
    withEntitiesAndSecret: true,
  });
  const [, yujin] = entities;
  const latest = await apiJson<Content>(request, 'GET', `/api/content/${content.id}`);
  if (latest.format !== NATIVE_WORK_FORMAT) throw new Error('Expected a native work');
  await apiJson(request, 'POST', '/api/resources/save', {
    kind: 'content',
    id: content.id,
    expectedRevision: latest.revision,
    model: {
      format: latest.format,
      kind: latest.kind,
      title: latest.title,
      description: latest.description,
      work: {
        ...latest.work,
        policy: { perspective: { person: 'third', distance: 'limited', focalEntityId: yujin!.id } },
      },
    },
  });
  const archiveName = '안개가걷히는날에만문을여는북쪽항만등대관리소부설고문서보관실'.repeat(2);
  await apiJson(request, 'POST', `/api/content/${content.id}/narrative-entities`, {
    slug: 'archive',
    kind: 'location',
    name: archiveName,
    aliases: ['보관실'],
    summaryMd: '등대의 오래된 기록을 보존한다.',
  });
  const prompt = '유진이 서하에게 전화를 걸어 보관실 이야기를 꺼낸다.';
  const chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title: `${title} 채팅`,
    botId: content.id,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('turn-frame-bar')).toHaveCount(0);
  await expect(page.getByTestId('composer-flashback-banner')).toHaveCount(0);

  // Wire a synthetic Anthropic preset on THIS chat's profile so previewPrompt computes full Semantic IR zones + cache anchors without touching global workspace
  const previewConn = await apiJson<{ id: string }>(request, 'POST', '/api/connections', {
    title: `Preview Anthropic ${Date.now()}`,
    protocol: 'anthropic-messages-v1',
    endpoint: 'http://127.0.0.1:9/v1',
    apiKey: 'SYNTHETIC_PREVIEW_KEY',
    enabled: true,
  });
  const previewModel = await apiJson<{ id: string }>(request, 'POST', '/api/model-presets', {
    title: 'Preview Claude',
    connectionId: previewConn.id,
    modelId: 'claude-sonnet-4-6',
    maxOutputTokens: 4096,
    temperature: null,
    cacheMode: 'explicit',
    enabled: true,
  });
  const phemeTpl = await apiJson<{
    title: string;
    role: 'main';
    program: unknown;
    values: Record<string, unknown>;
  }>(request, 'GET', '/api/prompt-templates/pheme');
  const previewPreset = await apiJson<{ id: string }>(request, 'POST', '/api/prompt-presets', {
    title: `Preview Semantic Preset ${Date.now()}`,
    role: 'main',
    program: phemeTpl.program,
    values: phemeTpl.values,
  });
  const setChatMainRoute = async (modelId: string | null) => {
    const profile = await apiJson<{ revision: number }>(
      request,
      'GET',
      `/api/chats/${chat.id}/profile`
    );
    await apiJson(request, 'PUT', `/api/chats/${chat.id}/profile`, {
      expectedRevision: profile.revision,
      pinned: modelId ? { mainModel: { id: modelId }, mainPromptPresetId: previewPreset.id } : {},
    });
  };

  try {
    await setChatMainRoute(previewModel.id);
    await page.reload();

    await page.getByLabel('다음 장면 요청').fill(prompt);
    await page.getByLabel('입력창 더보기', { exact: true }).click();
    await page.getByRole('button', { name: '다음 요청 미리보기', exact: true }).click();
    const previewDialog = page.getByRole('dialog', { name: '다음 요청 미리보기', exact: true });
    await expect(previewDialog).toBeVisible();
    const semanticCard = previewDialog.getByTestId('request-preview-semantic');
    await expect(semanticCard).toBeVisible();
    await expect(semanticCard).toContainText('이번 장면 설정');
    await expect(semanticCard).not.toContainText('Semantic IR');
    await expect(semanticCard).not.toContainText('캐시 앵커');
    await expect(semanticCard).toContainText('3인칭 제한');
    await expect(semanticCard).toContainText('참고한 인물과 설정');
    await expect(semanticCard.getByText('서하', { exact: true })).toBeVisible();
    await expect(semanticCard).not.toContainText('서하 (원격)');
    const archive = semanticCard.getByText(archiveName, { exact: true });
    await expect(archive).toBeVisible();
    expect(await archive.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(semanticCard).toContainText('비공개 비밀 1건 차단');
    const receiptFold = semanticCard.getByTestId('request-preview-delivery-receipt');
    await expect(receiptFold).toContainText('설정 반영 확인');
    await expect(previewDialog).not.toContainText('지하실 열쇠를 숨겼다');
    await page.keyboard.press('Escape');
    await expect(previewDialog).toBeHidden();

    await apiJson(request, 'PUT', `/api/chats/${chat.id}/narrative-frame`, {
      direction: {
        revealAuthorizations: [{ secretId: epistemic!.id, scope: 'next-generation' }],
      },
    });
    await page.reload();
    await page.getByLabel('다음 장면 요청').fill(prompt);

    await page.getByLabel('입력창 더보기', { exact: true }).click();
    await page.getByRole('button', { name: '다음 요청 미리보기', exact: true }).click();
    await expect(previewDialog.getByTestId('request-preview-semantic')).toContainText(
      '이번 장면 공개 허용 1건'
    );
    await page.keyboard.press('Escape');
  } finally {
    await setChatMainRoute(null);
  }
  await page.reload();

  await sendPromptAndWait(page, request, prompt);
  const afterSendFrame = await apiJson<{ directionActiveForHead: boolean }>(
    request,
    'GET',
    `/api/chats/${chat.id}/narrative-frame`
  );
  expect(afterSendFrame.directionActiveForHead).toBe(false);

  const openSceneInspector = async () => {
    const src = page.getByTestId('source').first();
    const trigger = src.getByTestId('turn-activity').locator('.turn-activity-trigger');
    await expect(trigger).toBeVisible();
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
      await trigger.click();
    }
    return src.getByTestId('scene-inspector');
  };

  const inspector = await openSceneInspector();
  await expect(inspector).toBeVisible();
  const sceneNarrative = inspector.getByTestId('scene-narrative-changes');
  await expect(sceneNarrative).toBeVisible();
  await expect(sceneNarrative).toContainText('서사 기록');
  await expect(sceneNarrative).not.toContainText('Semantic IR');
  await expect(sceneNarrative.getByTestId('scene-visibility-control')).toHaveCount(0);
  await expect(sceneNarrative.getByTestId('scene-flashback-anchor-button')).toHaveCount(0);
  await expect(sceneNarrative).toContainText('3인칭 제한, 유진');
  await expect(sceneNarrative).toContainText('참고한 인물과 설정');
  await expect(sceneNarrative.getByText('서하', { exact: true })).toBeVisible();
  await expect(sceneNarrative).not.toContainText('서하 (원격)');
  const savedArchive = sceneNarrative.getByText(archiveName, { exact: true });
  await expect(savedArchive).toBeVisible();
  expect(await savedArchive.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
    1
  );
  await expect(sceneNarrative).toContainText('이번 장면 공개 허용 1건');

  // Auto-omitted or excluded scenes show an inline excluded status with 1-click restore in the inspector
  const detailAfterScene = await apiJson<ChatDetail>(request, 'GET', `/api/chats/${chat.id}`);
  const firstScene = detailAfterScene.sources[0]!;
  await apiJson(request, 'PUT', `/api/chats/${chat.id}/narrative-frame`, {
    defaults: {
      sceneOverrides: {
        [firstScene.id]: { kind: 'omitted' },
      },
    },
  });

  await page.reload();
  const reloadedInspector = await openSceneInspector();
  await expect(reloadedInspector.getByTestId('scene-visibility-omitted')).toContainText(
    '컨텍스트에서 제외됨'
  );

  // Retired `restricted` override kind is rejected by the API; restoring clears exclusion cleanly
  const retiredRes = await request.put(`/api/chats/${chat.id}/narrative-frame`, {
    data: {
      defaults: {
        sceneOverrides: {
          [firstScene.id]: {
            kind: 'restricted',
            visibleText: '서하가 차분히 우산을 건넸다.',
            sourceHash: firstScene.hash,
          },
        },
      },
    },
  });
  expect(retiredRes.status()).toBe(400);

  await reloadedInspector.getByTestId('scene-visibility-restore').click();
  await expect(reloadedInspector.getByTestId('scene-visibility-omitted')).toHaveCount(0);

  // Manual scene exclusion lives in the scene action menu (`더 보기`)
  const firstSceneCard = page.getByTestId('source').first();
  await firstSceneCard.getByLabel('장면 작업 메뉴', { exact: true }).click();
  await firstSceneCard.getByRole('button', { name: '더 보기', exact: true }).click();
  await firstSceneCard
    .getByRole('button', { name: '장면을 컨텍스트에서 제외', exact: true })
    .click();
  await expect(
    firstSceneCard.locator('.scene-badge').filter({ hasText: '컨텍스트에서 제외됨' })
  ).toBeVisible();
  await expect(reloadedInspector.getByTestId('scene-visibility-omitted')).toContainText(
    '컨텍스트에서 제외됨'
  );
  await firstSceneCard.getByLabel('장면 작업 메뉴', { exact: true }).click();
  await firstSceneCard.getByRole('button', { name: '더 보기', exact: true }).click();
  await firstSceneCard.getByRole('button', { name: '장면을 컨텍스트에 포함', exact: true }).click();
  await expect(firstSceneCard.getByText('컨텍스트에서 제외됨', { exact: true })).toHaveCount(0);
  await expect(reloadedInspector.getByTestId('scene-visibility-omitted')).toHaveCount(0);
});

test('NARRUI04 directing panel narrative state CRUD, edit-stale detection, and branch isolation', async ({
  page,
  request,
}) => {
  const title = `서사 상태 장부 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title, { withEntitiesAndSecret: true });
  const chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title: `${title} 채팅`,
    botId: content.id,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await sendPromptAndWait(page, request, '서하가 서점 카운터에서 오래된 열쇠를 꺼낸다.');

  await page.getByTestId('directing-panel-button').click();
  const directing = page.locator('#directing-panel');
  await expect(directing).toBeVisible();
  await expect(directing.getByRole('tab', { name: /^현황판/ })).toBeVisible();
  await expect(directing.getByRole('tab', { name: '작가 노트', exact: true })).toBeVisible();
  await directing.getByRole('tab', { name: '작가 노트', exact: true }).click();
  await expect(
    directing.getByRole('textbox', { name: '채팅 작가 노트', exact: true })
  ).toBeVisible();
  await expect(
    directing.getByRole('region', { name: '이야기 기억과 컨텍스트', exact: true })
  ).toHaveCount(0);

  await directing.getByRole('tab', { name: /^서사 상태/ }).click();
  const stateTab = directing.getByTestId('narrative-state-tab');
  await expect(stateTab).toBeVisible();

  await stateTab.getByTestId('narrative-add-trigger').click();
  const addForm = stateTab.getByTestId('narrative-add-form');
  await addForm
    .getByRole('combobox', { name: '기록 공개 범위', exact: true })
    .selectOption('author-only');
  await addForm
    .getByRole('textbox', { name: '내용', exact: true })
    .fill('서하가 유진에게 지하실 열쇠를 건넸다.');
  await addForm.getByRole('button', { name: '기록 저장', exact: true }).click();
  await expect(stateTab.getByTestId('ledger-fact-item')).toContainText(
    '서하가 유진에게 지하실 열쇠를 건넸다.'
  );
  await expect(stateTab.getByTestId('ledger-fact-item')).toContainText('작가 전용');

  await stateTab.getByTestId('narrative-add-trigger').click();
  await addForm.getByRole('radio', { name: '열린 떡밥', exact: true }).click();
  await addForm.getByRole('textbox', { name: '떡밥 제목', exact: true }).fill('잠긴 지하실 문');
  await addForm
    .getByRole('textbox', { name: '내용', exact: true })
    .fill('지하실 문 너머에 오래된 상자가 있다.');
  await addForm.getByRole('button', { name: '기록 저장', exact: true }).click();
  await expect(stateTab.getByTestId('ledger-thread-item')).toContainText('잠긴 지하실 문');
  await expect(stateTab.getByTestId('narrative-recap-card')).toContainText('잠긴 지하실 문');
  await expect(stateTab.getByTestId('narrative-recap-card')).toContainText(
    '서하가 유진에게 지하실 열쇠를 건넸다.'
  );

  const threadCard = stateTab.getByTestId('ledger-thread-item').first();
  await threadCard.getByRole('button', { name: '해결', exact: true }).click();
  await threadCard.getByRole('button', { name: '확인', exact: true }).click();
  await expect(stateTab.getByText(/해결된 떡밥/)).toBeVisible();

  // Epistemic change: record with perceivedMd, then verify state transition (knows -> unaware) detaches prior perceivedMd
  await stateTab.getByTestId('narrative-add-trigger').click();
  await addForm.getByRole('radio', { name: '인식 변화', exact: true }).click();
  await addForm.getByRole('combobox', { name: '인식 상태', exact: true }).selectOption('knows');
  await addForm
    .getByRole('textbox', { name: '인식 내용 (선택)', exact: true })
    .fill('서하의 필체가 낯익어 의심하기 시작했다.');
  await addForm.getByRole('button', { name: '기록 저장', exact: true }).click();
  const epistemicCard = stateTab
    .locator('section[aria-label="인식과 비밀"] .narrative-ledger-card')
    .first();
  await expect(epistemicCard).toContainText('서하의 필체가 낯익어 의심하기 시작했다.');
  await epistemicCard.getByRole('button', { name: '변경', exact: true }).click();
  await epistemicCard.locator('select').selectOption('unaware');
  await expect(epistemicCard.locator('textarea')).toHaveValue('');
  await epistemicCard.getByRole('button', { name: '저장', exact: true }).click();
  await expect(epistemicCard).not.toContainText('서하의 필체가 낯익어 의심하기 시작했다.');

  const openDirectingNarrative = async () => {
    await expect(page.getByTestId('source').first()).toBeVisible();
    const btn = page.getByTestId('directing-panel-button');
    await expect(btn).toBeVisible();
    const panel = page.locator('#directing-panel');
    if ((await btn.getAttribute('aria-pressed')) !== 'true') {
      await btn.click();
    }
    await expect(panel).toBeVisible();
    await panel.getByRole('tab', { name: /^서사 상태/ }).click();
  };

  const detailBefore = await apiJson<ChatDetail>(request, 'GET', `/api/chats/${chat.id}`);
  const firstSource = detailBefore.sources[0]!;
  await apiJson(request, 'PUT', `/api/sources/${firstSource.id}/text`, {
    text: `${firstSource.text}\n\n서하는 열쇠를 주머니에 도로 넣었다.`,
    expectedRevision: firstSource.editRevision ?? 0,
  });
  await page.reload();
  await openDirectingNarrative();
  await expect(stateTab.getByTestId('ledger-fact-item')).toContainText('원문 수정 확인 필요');

  await stateTab
    .getByTestId('ledger-fact-item')
    .getByRole('button', { name: '철회', exact: true })
    .click();
  await expect(stateTab.getByTestId('ledger-fact-item')).toHaveCount(0);

  await sendPromptAndWait(page, request, '두 번째 장면에서 비가 그친다.');
  const detailTwo = await apiJson<ChatDetail>(request, 'GET', `/api/chats/${chat.id}`);
  const secondSource = detailTwo.sources[detailTwo.sources.length - 1]!;
  await apiJson(request, 'POST', `/api/chats/${chat.id}/narrative-ledger/events`, {
    sourceId: secondSource.id,
    kind: 'fact',
    op: 'assert',
    status: 'confirmed',
    payload: { kind: 'fact', factType: 'event', textMd: '두 번째 장면 전용 사건' },
  });
  await page.reload();
  await openDirectingNarrative();
  await expect(stateTab.getByTestId('ledger-fact-item')).toContainText('두 번째 장면 전용 사건');
  await expect(stateTab.getByTestId('narrative-recap-card')).toContainText(
    '두 번째 장면 전용 사건'
  );

  await apiJson(request, 'POST', `/api/chats/${chat.id}/branch/rewind`, {
    toSourceId: firstSource.id,
  });
  await page.reload();
  await openDirectingNarrative();
  await expect(stateTab.getByText('두 번째 장면 전용 사건')).toHaveCount(0);
});

test('NARRUI05 legacy Risu bot stays uncluttered with entity graph tucked under more and turn frame bar hidden by default', async ({
  page,
  request,
}) => {
  const title = `기존 Risu 봇 ${Date.now()}`;
  const legacyBot = await apiJson<Content>(request, 'POST', '/api/content', {
    kind: 'bot',
    title,
    description: '기존 Risu 호환 봇',
    text: 'Legacy Risu character description.',
    loading: 'pinned',
    relatedIds: [],
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');

  const library = page.getByTestId('library-panel');
  await expect(library.getByRole('button', { name: '새 Risu 봇', exact: true })).toHaveCount(0);
  await expect(library.getByRole('button', { name: '새 작품', exact: true })).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await expect(studio.getByRole('tab', { name: '인물과 세계', exact: true })).toHaveCount(0);
  await selectEditorSection(studio, '인물과 세계');
  await expect(studio.getByTestId('entity-graph-editor')).toBeVisible();

  const chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title: `${title} 채팅`,
    botId: legacyBot.id,
  });
  await page.goto(`/?chat=${chat.id}`);

  await expect(page.getByTestId('turn-frame-bar')).toHaveCount(0);
  await page.getByLabel('입력창 더보기', { exact: true }).click();
  await expect(page.getByTestId('composer-toggle-turn-frame')).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('NARRUI06 canonical native creative and translation preset Studio editors and built-in Phēmē/Hermēneía templates', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');

  // Navigate to Library -> Prompts tab
  await page.getByRole('tab', { name: '프롬프트', exact: true }).click();
  const promptLibrary = page.getByTestId('prompt-library');
  await expect(promptLibrary).toBeVisible();

  // 1. Create a fresh Native Creative Preset directly via '새 프롬프트'
  await promptLibrary.getByRole('button', { name: '새 프롬프트', exact: true }).first().click();

  const editor = page.getByTestId('prompt-editor');
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId('native-creative-preset-editor')).toBeVisible();
  for (const tabName of [
    '집필 철학',
    '인물과 세계',
    '문체와 연출',
    '독자 취향',
    '창작 옵션',
    '집필 방식',
  ]) {
    await expect(editor.getByRole('tab', { name: tabName, exact: true })).toBeVisible();
  }

  // Switching role on an unsaved new preset switches cleanly to Native Translation Preset editor and back
  await editor.getByLabel('프롬프트 역할', { exact: true }).selectOption('translation');
  await expect(editor.getByTestId('native-translation-preset-editor')).toBeVisible();
  for (const tabName of ['번역 원칙', '문체와 출력 규칙', '번역 옵션']) {
    await expect(editor.getByRole('tab', { name: tabName, exact: true })).toBeVisible();
  }
  await editor.getByLabel('프롬프트 역할', { exact: true }).selectOption('main');
  await expect(editor.getByTestId('native-creative-preset-editor')).toBeVisible();

  const customTitle = `내 네이티브 프리셋 ${Date.now()}`;
  await editor.getByLabel('프롬프트 이름', { exact: true }).fill(customTitle);
  await editor.getByRole('tab', { name: '집필 방식', exact: true }).click();
  const policy = editor.getByRole('region', { name: '프리셋 기본 집필 방식' });
  await policy.getByText('시점과 서술권 세부 설정').click();
  const authorship = policy.getByLabel('유저 캐릭터 서술권');
  const unit = policy.getByLabel('응답 단위');
  await policy.getByLabel('기본 시점 인칭').selectOption('first');
  await policy.getByRole('radio', { name: '역할극' }).click();
  await expect(authorship).toHaveValue('reserved');
  await expect(unit).toHaveValue('exchange');
  await policy.getByRole('radio', { name: '소설' }).click();
  await expect(authorship).toHaveValue('shared');
  await expect(unit).toHaveValue('manuscript');
  await expect(policy.getByLabel('기본 시점 인칭')).toHaveValue('first');
  await expect(policy.getByRole('option', { name: '프리셋 따르기' })).toHaveCount(0);
  await editor.getByRole('tab', { name: '문체와 연출', exact: true }).click();
  await editor
    .getByRole('textbox', { name: '문체와 리듬', exact: true })
    .fill('여백과 리듬을 살린 차분한 산문으로 이어 간다.');
  await editor.getByRole('button', { name: '프롬프트 저장', exact: true }).click();
  await expect(editor.getByRole('button', { name: '프롬프트 저장', exact: true })).toBeDisabled();

  // Return to prompt list and verify '네이티브' badge
  await editor.getByRole('button', { name: '프롬프트 목록', exact: true }).click();
  await expect(promptLibrary).toBeVisible();
  const customCard = promptLibrary.locator('.library-list-item', { hasText: customTitle });
  await expect(customCard).toBeVisible();
  await expect(customCard).toContainText('네이티브');

  // 2. Seed built-in Phēmē Novel & Hermēneía templates via template API — both open directly as canonical Native presets!
  const phemeTpl = await apiJson<{
    title: string;
    role: 'main';
    program: unknown;
    values: Record<string, unknown>;
  }>(request, 'GET', '/api/prompt-templates/pheme-novel');
  const phemeTitle = `내장 페메 테스트 ${Date.now()}`;
  const createdPheme = await apiJson<{ id: string }>(request, 'POST', '/api/prompt-presets', {
    title: phemeTitle,
    role: phemeTpl.role,
    program: phemeTpl.program,
    values: phemeTpl.values,
  });

  const hermTpl = await apiJson<{
    title: string;
    role: 'translation';
    program: unknown;
    values: Record<string, unknown>;
  }>(request, 'GET', '/api/prompt-templates/hermeneia');
  const hermTitle = `내장 헤르메네이아 테스트 ${Date.now()}`;
  const createdHerm = await apiJson<{ id: string }>(request, 'POST', '/api/prompt-presets', {
    title: hermTitle,
    role: hermTpl.role,
    program: hermTpl.program,
    values: hermTpl.values,
  });

  await page.reload();
  await page.getByRole('tab', { name: '프롬프트', exact: true }).click();
  await expect(promptLibrary).toBeVisible();
  await promptLibrary.locator('.library-open-content', { hasText: phemeTitle }).first().click();
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId('native-creative-preset-editor')).toBeVisible();
  await expect(editor.getByTestId('native-preset-origin')).toContainText('Phēmē v6.1.1 기반');
  expect(createdPheme.id).toBeTruthy();

  await editor.getByRole('button', { name: '프롬프트 목록', exact: true }).click();
  await promptLibrary.locator('.library-open-content', { hasText: hermTitle }).first().click();
  await expect(editor.getByTestId('native-translation-preset-editor')).toBeVisible();
  await expect(editor.getByTestId('native-preset-origin')).toContainText('Hermēneía v2.1.0 기반');
  expect(createdHerm.id).toBeTruthy();
});

test('NARRUI07 flashback anchor, zero-LLM character eyes inspector, and manuscript selection to narrative event', async ({
  page,
  request,
}) => {
  const title = `회상과 시선 ${Date.now()}`;
  const { content, entities, epistemic } = await seedNativeWork(request, title, {
    withEntitiesAndSecret: true,
  });
  const [seoha, yujin] = entities;
  const chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title: `${title} 채팅`,
    botId: content.id,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);

  // Generate 2 scenes so Scene 1 can be anchored for a flashback.
  await sendPromptAndWait(page, request, '첫 장면: 비 오는 오후, 서점에서 차를 마신다.');
  await sendPromptAndWait(page, request, '둘째 장면: 유진이 지하실 열쇠와 사진을 발견한다.');

  const detail = await apiJson<ChatDetail>(request, 'GET', `/api/chats/${chat.id}`);
  const scene1 = detail.sources[0]!;
  const scene2 = detail.sources[1]!;

  // Mark 유진 as learning the secret in Scene 2.
  await apiJson(request, 'POST', `/api/chats/${chat.id}/narrative-ledger/events`, {
    sourceId: scene2.id,
    kind: 'epistemic',
    op: 'assert',
    status: 'confirmed',
    payload: {
      kind: 'epistemic',
      epistemicId: epistemic!.id,
      holderEntityId: yujin!.id,
      state: 'knows',
      perceivedMd: '서하가 친언니였음을 알게 되었다.',
    },
  });

  await page.reload();
  await expect(page.getByTestId('composer-flashback-banner')).toHaveCount(0);

  // 1. Latest scene omits flashback action; anchor flashback from past Scene 1's action menu
  const scene2Card = page.getByTestId('source').last();
  await scene2Card.getByLabel('장면 작업 메뉴', { exact: true }).click();
  await expect(scene2Card.getByTestId('scene-flashback-anchor-button')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const scene1Card = page.getByTestId('source').first();
  await scene1Card.getByLabel('장면 작업 메뉴', { exact: true }).click();
  await expect(scene1Card.getByTestId('scene-flashback-anchor-button')).toBeVisible();
  await scene1Card.getByTestId('scene-flashback-anchor-button').click();

  const flashbackBanner = page.getByTestId('composer-flashback-banner');
  await expect(flashbackBanner).toBeVisible();
  await expect(flashbackBanner).toContainText('회상 시점 적용 중: 1장 직후 기준');

  const scene1Trigger = scene1Card.getByTestId('turn-activity').locator('.turn-activity-trigger');
  await expect(scene1Trigger).toBeVisible();
  if ((await scene1Trigger.getAttribute('aria-expanded')) !== 'true') {
    await scene1Trigger.click();
  }
  const scene1Inspector = scene1Card.getByTestId('scene-inspector');
  await expect(scene1Inspector.getByTestId('scene-flashback-active-status')).toContainText(
    '회상 기준점'
  );

  // Toggle via slim composer banner back to present and re-arm on Scene 1
  await flashbackBanner.getByTestId('composer-clear-flashback').click();
  await expect(flashbackBanner).toHaveCount(0);
  await expect(scene1Inspector.getByTestId('scene-flashback-active-status')).toHaveCount(0);

  await scene1Card.getByLabel('장면 작업 메뉴', { exact: true }).click();
  await scene1Card.getByTestId('scene-flashback-anchor-button').click();
  await expect(flashbackBanner).toContainText('회상 시점 적용 중: 1장 직후 기준');

  // 2. "인물의 눈으로 보기" in DirectingPanel (follows active flashback anchor!)
  await page.getByTestId('directing-panel-button').click();
  const directing = page.locator('#directing-panel');
  await directing.getByRole('tab', { name: /^서사 상태/ }).click();
  const eyesDisclosure = directing.getByTestId('directing-narrative-eyes');
  await expect(eyesDisclosure).toBeVisible();
  await eyesDisclosure.locator('> summary').click();

  const eyesPanel = eyesDisclosure.getByTestId('narrative-eyes-panel');
  await expect(eyesPanel).toBeVisible();
  const charSelect = eyesPanel.getByTestId('narrative-eyes-character-select');
  await charSelect.selectOption(seoha!.id);
  await expect(eyesPanel.getByTestId('narrative-eyes-hidden-count')).toContainText('0개');
  await expect(eyesPanel.getByTestId('narrative-eyes-known-facts')).toContainText(
    '지하실 열쇠를 숨겼다'
  );

  // Switch to 유진 while anchored to Scene 1 -> secret MUST be hidden (1개) and ZERO leak!
  await charSelect.selectOption(yujin!.id);
  await expect(eyesPanel.getByTestId('narrative-eyes-hidden-count')).toContainText('1개');
  await expect(eyesPanel).not.toContainText('지하실 열쇠를 숨겼다');
  await page.keyboard.press('Escape');

  // 3. "인물의 눈으로 보기" inside RequestPreviewDialog too!
  await page.getByLabel('다음 장면 요청').fill('회상 장면 미리보기 테스트');
  await page.getByLabel('입력창 더보기', { exact: true }).click();
  await page.getByRole('button', { name: '다음 요청 미리보기', exact: true }).click();
  const previewDialog = page.getByRole('dialog', { name: '다음 요청 미리보기' });
  await expect(previewDialog.getByTestId('request-preview-flashback-badge')).toContainText(
    '회상: 1장 직후'
  );
  const previewEyesFold = previewDialog.getByTestId('request-preview-eyes-fold');
  await expect(previewEyesFold).toBeVisible();
  await previewEyesFold.locator('> summary').click();
  const previewEyes = previewDialog.getByTestId('narrative-eyes-panel');
  await expect(previewEyes).toBeVisible();
  await previewEyes.getByTestId('narrative-eyes-character-select').selectOption(yujin!.id);
  await expect(previewEyes.getByTestId('narrative-eyes-hidden-count')).toContainText('1개');
  await expect(previewEyes).not.toContainText('지하실 열쇠를 숨겼다');
  await page.keyboard.press('Escape');

  // 4. Manuscript selection -> "서사 기록" popover -> instant narrative event confirmation!
  const proseContainer = scene1Card.getByTestId('source-text');
  await expect(proseContainer).toBeVisible();
  const selectedSnippet = await proseContainer.evaluate((el) => {
    const root = el.querySelector('.risu-message-surface')?.shadowRoot ?? el;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && !(node.textContent ?? '').trim()) node = walker.nextNode();
    if (!node || !node.textContent) return '';
    const text = node.textContent;
    const start = text.search(/\S/u);
    const end = Math.min(text.length, start + 14);
    node.parentElement?.scrollIntoView({ block: 'center' });
    const sel = window.getSelection();
    sel?.setBaseAndExtent(node, Math.max(0, start), node, end);
    document.dispatchEvent(new Event('selectionchange'));
    return text.slice(Math.max(0, start), end).trim();
  });
  expect(selectedSnippet.length).toBeGreaterThan(2);

  const recordBtn = page.getByTestId('selection-narrative-record');
  await expect(recordBtn).toBeVisible();
  await recordBtn.click();

  const popover = page.getByTestId('selection-narrative-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('selection-narrative-quote')).toContainText(selectedSnippet);
  await popover
    .getByLabel('확정 내용', { exact: true })
    .fill('원고 선택으로 바로 확정한 서사 사실');
  const presentationRefresh = page.waitForResponse(
    (res) =>
      (res.url().includes(`/sources/${scene1.id}/presentation`) &&
        res.request().method() === 'GET') ||
      (res.url().includes('/presentations/batch') && res.request().method() === 'POST')
  );
  await popover.getByTestId('selection-narrative-save').click();
  await expect(popover).toBeHidden();
  await presentationRefresh;
  await expect(proseContainer).toBeVisible();

  // Verify the instantly recorded event appears on Scene 1's inspector!
  await expect(scene1Inspector.getByTestId('scene-narrative-changes')).toContainText(
    '원고 선택으로 바로 확정한 서사 사실'
  );

  // 5. Fail-closed visibility check: if selected known-by entity disappears on graph refresh,
  // SelectionNarrativePopover must block submit rather than auto-substituting another character!
  await proseContainer.evaluate((el) => {
    const root = el.querySelector('.risu-message-surface')?.shadowRoot ?? el;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && !(node.textContent ?? '').trim()) node = walker.nextNode();
    if (!node || !node.textContent) return;
    const text = node.textContent;
    const start = Math.max(0, text.search(/\S/u));
    const end = Math.min(text.length, start + 12);
    node.parentElement?.scrollIntoView({ block: 'center' });
    const sel = window.getSelection();
    sel?.setBaseAndExtent(node, start, node, end);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await expect(recordBtn).toBeVisible();
  await recordBtn.click();
  await expect(popover).toBeVisible();
  await popover.getByLabel('공개 범위', { exact: true }).selectOption('known-by');
  await popover.getByLabel('인지 인물', { exact: true }).selectOption(yujin!.id);
  // Delete 유진 behind the scenes and trigger graph refresh via resource-saved event
  await apiJson(request, 'DELETE', `/api/content/${content.id}/narrative-entities/${yujin!.id}`);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('uimori-resource-saved'));
  });
  await expect(popover.getByLabel('인지 인물', { exact: true })).toHaveValue('');
  await popover.getByLabel('확정 내용', { exact: true }).fill('사라진 인물 대상 저장 차단 확인');
  await popover.getByTestId('selection-narrative-save').click();
  await expect(popover).toContainText('선택했던 인물이 목록에서 사라졌어요');
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
});

test('NARRUI08 native work studio editorial redesign: mobile switchers, live previews, and color swatch pickers', async ({
  page,
  request,
}) => {
  const title = `원고 데스크 검증 ${Date.now()}`;
  const work = createEmptyNativeWork();
  work.premiseMd = '안개 항구에서 펼쳐지는 조용한 기록.';
  work.worldMd = '비 내리는 항구 도시의 서점.';
  work.openings = [
    {
      id: 'op-1',
      title: '비 오는 밤',
      textMd: '**황동 종**이 짧게 울렸다.',
      card: { language: 'ko', group: '서점', summary: '첫 손님이 들어오는 밤.', recommended: true },
    },
    {
      id: 'op-2',
      title: '지하실 열쇠',
      textMd: '오래된 열쇠를 발견했다.',
      card: { language: 'ko', group: '비밀', summary: '서가 뒤편의 단서.' },
    },
  ];
  work.controls = [
    {
      id: 'tone',
      type: 'select',
      label: '분위기',
      options: [
        { id: 'calm', label: '차분함' },
        { id: 'tense', label: '긴장감' },
      ],
      default: 'calm',
    },
  ];
  const content = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: work.premiseMd,
    work,
  });
  const seoha = await apiJson<{ entity: { id: string; name: string } }>(
    request,
    'POST',
    `/api/content/${content.id}/narrative-entities`,
    {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      aliases: [],
      summaryMd: '점주',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {},
    }
  );
  await apiJson(request, 'POST', `/api/content/${content.id}/narrative-entities`, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    aliases: [],
    summaryMd: '단골',
    sceneBriefMd: '',
    canonDetailMd: '',
    voiceProfile: {},
    projection: {},
  });
  await apiJson(request, 'POST', `/api/content/${content.id}/narrative-epistemics`, {
    slug: 'secret-1',
    subjectEntityId: seoha.entity.id,
    title: '숨겨진 관계',
    truthMd: '친자매다.',
    revealConditionMd: '',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  });

  // 1. Desktop live previews & color swatch picker
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();

  // Tab 3: Openings live gallery preview + live prose preview
  await selectEditorSection(studio, '첫 장면');
  await studio.getByTestId('opening-gallery-preview-toggle').click();
  await expect(studio.getByTestId('studio-opening-gallery-preview')).toBeVisible();
  await studio.getByTestId('opening-gallery-preview-toggle').click();
  await expect(studio.getByTestId('studio-opening-gallery-preview')).toHaveCount(0);

  await studio
    .getByRole('radiogroup', { name: '첫 장면 본문 보기 방식' })
    .getByRole('radio', { name: '미리보기' })
    .click();
  await expect(studio.getByTestId('opening-prose-preview')).toContainText('황동 종이 짧게 울렸다.');

  // Tab 4: Controls sticky live WYSIWYG preview
  await selectEditorSection(studio, '작품 옵션');
  const controlsPreview = studio.getByTestId('controls-live-preview');
  await expect(controlsPreview).toBeVisible();
  await expect(controlsPreview).toContainText('분위기');

  // Tab 5: Color swatch picker + live visual theme preview
  await selectEditorSection(studio, '표현과 UI');
  const presPreview = studio.getByTestId('presentation-live-preview');
  await expect(presPreview).toBeVisible();
  const readerColorsDetails = studio.locator('details', {
    hasText: '리더 색상 토큰 덮어쓰기',
  });
  await readerColorsDetails.locator('> summary').click();
  await readerColorsDetails.getByLabel('추가할 라이트 색상 키').selectOption('accent');
  await readerColorsDetails.getByRole('button', { name: '추가', exact: true }).click();
  const accentPicker = readerColorsDetails.locator(
    'input[type="color"][aria-label="강조 색상 선택"]'
  );
  await expect(accentPicker).toBeVisible();
  await accentPicker.fill('#7a3b2e');
  await expect(readerColorsDetails.getByLabel('강조', { exact: true })).toHaveValue('#7a3b2e');
  await presPreview.getByRole('radio', { name: '다크' }).click();
  await expect(presPreview.locator('.studio-theme-stage')).toHaveAttribute(
    'data-preview-theme',
    'dark'
  );

  // 2. Mobile switchers on Entities, Epistemics, and Openings (zero horizontal overflow)
  await page.setViewportSize({ width: 390, height: 844 });
  await selectEditorSection(studio, '인물과 세계');
  const graphEditor = studio.getByTestId('entity-graph-editor');
  const entitySwitcher = graphEditor.getByRole('button', { name: '편집할 항목 선택', exact: true });
  await expect(entitySwitcher).toBeVisible();
  await expect(graphEditor.getByTestId('entity-mobile-add-button')).toBeVisible();
  await entitySwitcher.click();
  const picker = graphEditor.getByRole('dialog', { name: '편집할 항목 선택' });
  await picker.getByRole('searchbox', { name: '인물과 항목 검색' }).fill('유진');
  await picker.getByRole('button', { name: /^유진/ }).click();
  await expect(picker).toBeHidden();
  await expect(graphEditor.getByRole('textbox', { name: '항목 이름', exact: true })).toHaveValue(
    '유진'
  );

  await graphEditor.getByRole('tab', { name: /^비밀과 인식/ }).click();
  const epistemicSwitcher = graphEditor.getByRole('button', {
    name: '편집할 비밀 선택',
    exact: true,
  });
  await expect(epistemicSwitcher).toBeVisible();
  await expect(graphEditor.getByTestId('epistemic-mobile-add-button')).toBeVisible();
  await epistemicSwitcher.click();
  const epistemicPicker = graphEditor.getByRole('dialog', { name: '편집할 비밀 선택' });
  await expect(epistemicPicker).toBeVisible();
  await epistemicPicker.getByRole('button', { name: '편집할 비밀 선택 닫기', exact: true }).click();
  await expect(epistemicPicker).toBeHidden();

  await selectEditorSection(studio, '첫 장면');
  const openingSwitcher = studio.getByLabel('편집할 첫 장면 선택', { exact: true });
  await expect(openingSwitcher).toBeVisible();
  await expect(studio.getByTestId('opening-mobile-add-button')).toBeVisible();
  await openingSwitcher.selectOption('op-2');
  await expect(studio.getByRole('textbox', { name: '제목', exact: true })).toHaveValue(
    '지하실 열쇠'
  );

  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
  );
  expect(mobileOverflow).toBe(false);
});

async function uploadStudioTestPng(
  request: APIRequestContext,
  svg: string
): Promise<{ hash: string; mime: 'image/png' }> {
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return apiJson<{ hash: string; mime: 'image/png' }>(request, 'POST', '/api/package-image-blobs', {
    base64: png.toString('base64'),
  });
}

test('NARRUI09 studio native visuals editor: prose/stage/figure live preview, asset role & meta, opening visual preset save and reload round-trip', async ({
  page,
  request,
}) => {
  const title = `비주얼 스튜디오 검증 ${Date.now()}`;
  const bgBlob = await uploadStudioTestPng(
    request,
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#2d3b55"/><rect x="48" y="48" width="160" height="140" fill="#e9d8b4" opacity="0.35"/></svg>'
  );
  const actorBlob = await uploadStudioTestPng(
    request,
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="460"><circle cx="150" cy="110" r="46" fill="#f7e2d0"/><path d="M84 210 Q150 170 216 210 L236 460 L64 460 Z" fill="#3a4c6e"/></svg>'
  );
  const cgBlob = await uploadStudioTestPng(
    request,
    '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#4f3b47"/><circle cx="300" cy="190" r="88" fill="#f4d7a4"/></svg>'
  );

  const work = createEmptyNativeWork();
  work.premiseMd = '비 오는 밤, 오래된 서점에서 펼쳐지는 비주얼 연출 검증.';
  work.worldMd = '항구 도시의 작은 헌책방.';
  work.images = [
    {
      id: 'bg_bookshop',
      title: '비 오는 서점 배경',
      description: '창밖으로 빗줄기가 흐르는 서점 실내',
      blobHash: bgBlob.hash,
      mime: bgBlob.mime,
      allowedUse: 'both',
    },
    {
      id: 'seoha_smile',
      title: '서하 기본 표정',
      description: '온화하게 웃는 점주',
      blobHash: actorBlob.hash,
      mime: actorBlob.mime,
      allowedUse: 'both',
    },
    {
      id: 'cg_rain_letter',
      title: '비 오는 날의 편지',
      description: '빗방울이 번진 편지 이벤트 CG',
      blobHash: cgBlob.hash,
      mime: cgBlob.mime,
      allowedUse: 'both',
    },
  ];
  work.openings = [
    {
      id: 'op-1',
      title: '비 오는 저녁의 손님',
      textMd: '유리문에 매달린 황동 종이 잔잔히 울렸다.',
    },
    {
      id: 'op-2',
      title: '서가 뒤의 메모',
      textMd: '오래된 시집 사이에서 접힌 쪽지가 떨어졌다.',
    },
  ];
  const created = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: work.premiseMd,
    work,
  });

  const seoha = await apiJson<{ entity: { id: string; name: string } }>(
    request,
    'POST',
    `/api/content/${created.id}/narrative-entities`,
    {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      aliases: [],
      summaryMd: '서점 점주',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {},
    }
  );
  const epistemic = await apiJson<{ epistemic: { id: string; title: string } }>(
    request,
    'POST',
    `/api/content/${created.id}/narrative-epistemics`,
    {
      slug: 'secret-letter',
      subjectEntityId: seoha.entity.id,
      title: '봉인된 편지의 주인',
      truthMd: '편지는 십 년 전 서하가 직접 쓴 것이다.',
      revealConditionMd: '봉인을 뜯을 때',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }
  );

  // Add a visual preset referencing the seeded images and entity
  const freshContent = await apiJson<Content>(request, 'GET', `/api/content/${created.id}`);
  expect(freshContent.format).toBe(NATIVE_WORK_FORMAT);
  if (freshContent.format !== NATIVE_WORK_FORMAT) return;
  const workWithPreset = {
    ...freshContent.work,
    visuals: {
      presets: {
        'opening-rain-stage': {
          mode: 'stage' as const,
          backdropImageId: 'bg_bookshop',
          actors: [{ entityId: seoha.entity.id, imageId: 'seoha_smile' }],
          focusEntityId: seoha.entity.id,
          atmosphere: 'rain' as const,
        },
      },
    },
  };
  await apiJson(request, 'POST', '/api/resources/save', {
    kind: 'content',
    id: freshContent.id,
    expectedRevision: freshContent.revision,
    model: {
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: freshContent.title,
      description: freshContent.description,
      work: workWithPreset,
    },
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();

  // 1. Tab 5 (표현과 UI): visual density, prose design, figure & stage defaults, visual guide + live preview sync
  await selectEditorSection(studio, '표현과 UI');
  const presPreview = studio.getByTestId('presentation-live-preview');
  const themeStage = presPreview.locator('.studio-theme-stage');
  await expect(presPreview).toBeVisible();

  await studio
    .getByTestId('studio-default-visual-density')
    .getByRole('radio', { name: 'VN 무대', exact: true })
    .click();
  await expect(themeStage).toHaveAttribute('data-preview-density', 'vn');
  const previewStage = presPreview.getByTestId('presentation-preview-stage');
  await expect(previewStage).toBeVisible();

  await studio.getByLabel('표면 질감', { exact: true }).selectOption('stationery');
  await studio.getByLabel('서체', { exact: true }).selectOption('editorial');
  await studio.getByLabel('프레임', { exact: true }).selectOption('letter');
  await studio.getByLabel('대사 강조', { exact: true }).selectOption('accent');
  await studio.getByLabel('장면 구분선', { exact: true }).selectOption('camellia');
  await studio.getByRole('switch', { name: '첫 글자 장식', exact: true }).click();

  await expect(themeStage).toHaveAttribute('data-work-surface', 'stationery');
  await expect(themeStage).toHaveAttribute('data-work-typeface', 'editorial');
  await expect(themeStage).toHaveAttribute('data-work-frame', 'letter');
  await expect(themeStage).toHaveAttribute('data-work-dialogue', 'accent');
  await expect(themeStage).toHaveAttribute('data-work-divider', 'camellia');
  await expect(themeStage).toHaveAttribute('data-work-dropcap', 'true');

  await studio.getByLabel('삽화 액자', { exact: true }).selectOption('polaroid');
  await studio.getByLabel('삽화 기본 크기', { exact: true }).selectOption('lg');
  await studio.getByLabel('무대 비율', { exact: true }).selectOption('wide');
  await studio.getByLabel('스탠딩 구도', { exact: true }).selectOption('bust');
  await studio.getByLabel('무대 분위기', { exact: true }).selectOption('dusk');

  const previewFigure = presPreview.getByTestId('presentation-preview-figure');
  await expect(previewFigure).toHaveAttribute('data-frame', 'polaroid');
  await expect(previewFigure).toHaveAttribute('data-scale', 'lg');
  await expect(previewStage).toHaveAttribute('data-aspect', 'wide');
  await expect(previewStage).toHaveAttribute('data-framing', 'bust');
  await expect(previewStage).toHaveAttribute('data-atmosphere', 'dusk');

  // Verify dark/light preview theme switch
  await presPreview.getByRole('radio', { name: '다크', exact: true }).click();
  await expect(themeStage).toHaveAttribute('data-preview-theme', 'dark');
  await presPreview.getByRole('radio', { name: '라이트', exact: true }).click();
  await expect(themeStage).toHaveAttribute('data-preview-theme', 'light');

  const visualGuideDetails = studio.getByTestId('visual-guide-disclosure');
  await visualGuideDetails.locator('> summary').click();
  await visualGuideDetails
    .getByLabel('비주얼 연출 지침', { exact: true })
    .fill('표정이 크게 바뀔 때만 {{img::...}} 한 줄을 사용하세요.');

  // 2. Tab 6 (에셋): role filter chips, role badge, inspector visual meta & visibility
  await selectEditorSection(studio, '에셋');
  const roleFilterBar = studio.getByTestId('asset-role-filter');
  await expect(roleFilterBar).toBeVisible();
  await expect(roleFilterBar).toContainText('배경');
  await expect(roleFilterBar).toContainText('CG');

  const seohaTile = studio.locator('.studio-asset-tile[data-asset-id="seoha_smile"]');
  await seohaTile.click();
  const inspector = studio.getByTestId('native-asset-inspector');
  await expect(inspector.getByLabel('에셋 역할', { exact: true })).toHaveValue('');
  await inspector.getByLabel('에셋 역할', { exact: true }).selectOption('cutout');
  await inspector.getByLabel('에셋 사용 방식', { exact: true }).selectOption('cue');
  await expect(seohaTile.locator('.studio-asset-role-tag')).toHaveText('스탠딩');
  await expect(seohaTile.locator('.studio-asset-role-tag')).toHaveAttribute(
    'data-explicit-role',
    'true'
  );

  const assetAdvanced = inspector.getByTestId('asset-visual-advanced');
  await assetAdvanced.locator('> summary').click();
  await assetAdvanced.getByLabel('인물 연결', { exact: true }).selectOption(seoha.entity.id);
  await assetAdvanced.getByLabel('의상 ID', { exact: true }).fill('apron');
  await assetAdvanced.getByLabel('표정', { exact: true }).fill('smile');
  await assetAdvanced.getByLabel('대체 텍스트', { exact: true }).fill('앞치마를 두른 서하');
  await assetAdvanced.getByLabel('에셋 공개 조건', { exact: true }).selectOption('requires-secret');
  await expect(assetAdvanced.getByLabel('에셋 연동 비밀', { exact: true })).toHaveValue(
    epistemic.epistemic.id
  );

  // Filter by 스탠딩 chip -> only seoha_smile shown, then restore 전체
  await roleFilterBar.getByRole('button', { name: /^스탠딩/ }).click();
  await expect(studio.locator('.studio-asset-tile')).toHaveCount(1);
  await roleFilterBar.getByRole('button', { name: /^전체/ }).click();
  await expect(studio.locator('.studio-asset-tile')).toHaveCount(3);

  // 3. Tab 3 (첫 장면): select visualPresetId and verify preset summary + mini stage preview
  await selectEditorSection(studio, '첫 장면');
  const presetSection = studio.getByTestId('opening-visual-preset-section');
  await expect(presetSection).toBeVisible();
  await presetSection.getByLabel('시각 프리셋', { exact: true }).selectOption('opening-rain-stage');
  const presetPreview = presetSection.getByTestId('opening-visual-preset-preview');
  await expect(presetPreview).toBeVisible();
  await expect(presetPreview.getByTestId('story-ui-stage')).toBeVisible();
  await expect(presetPreview).toContainText('VN 무대, 비');
  await expect(presetPreview).toContainText('비 오는 서점 배경');
  await expect(presetPreview).toContainText('서하 (초점)');

  // 4. Save and verify persisted payload + reload round-trip
  const saveResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  const saveRes = await saveResPromise;
  expect(saveRes.status()).toBe(200);

  const savedAfter = await apiJson<Content>(request, 'GET', `/api/content/${created.id}`);
  expect(savedAfter.format).toBe(NATIVE_WORK_FORMAT);
  if (savedAfter.format === NATIVE_WORK_FORMAT) {
    expect(savedAfter.work.visuals?.defaultDensity).toBe('vn');
    expect(savedAfter.work.visuals?.guideMd).toBe(
      '표정이 크게 바뀔 때만 {{img::...}} 한 줄을 사용하세요.'
    );
    expect(savedAfter.work.presentation?.reader?.prose).toEqual({
      surface: 'stationery',
      typeface: 'editorial',
      frame: 'letter',
      dialogue: 'accent',
      divider: 'camellia',
      dropCap: true,
    });
    expect(savedAfter.work.presentation?.reader?.figure).toEqual({
      style: 'polaroid',
      defaultScale: 'lg',
    });
    expect(savedAfter.work.presentation?.reader?.stage).toEqual({
      aspect: 'wide',
      framing: 'bust',
      atmosphere: 'dusk',
    });
    expect(savedAfter.work.visuals?.assets?.seoha_smile).toEqual({
      role: 'cutout',
      use: 'cue',
      entityId: seoha.entity.id,
      outfitId: 'apron',
      expression: 'smile',
      alt: '앞치마를 두른 서하',
      visibility: { kind: 'requires-secret', secretId: epistemic.epistemic.id },
    });
    expect(savedAfter.work.openings[0]?.visualPresetId).toBe('opening-rain-stage');
  }

  // Reload page, reopen work, and verify all controls rehydrate cleanly
  await page.reload();
  const libraryAfter = page.getByTestId('library-panel');
  await libraryAfter.getByLabel('서재 검색', { exact: true }).fill(title);
  await libraryAfter.locator('.library-open-content', { hasText: title }).first().click();
  await expect(studio).toBeVisible();

  await selectEditorSection(studio, '표현과 UI');
  await expect(studio.getByLabel('표면 질감', { exact: true })).toHaveValue('stationery');
  await expect(studio.getByLabel('삽화 액자', { exact: true })).toHaveValue('polaroid');
  await expect(studio.getByLabel('무대 분위기', { exact: true })).toHaveValue('dusk');
  await expect(
    studio.getByTestId('presentation-live-preview').locator('.studio-theme-stage')
  ).toHaveAttribute('data-work-surface', 'stationery');

  await selectEditorSection(studio, '에셋');
  await studio.locator('.studio-asset-tile[data-asset-id="seoha_smile"]').click();
  await expect(
    studio.getByTestId('native-asset-inspector').getByLabel('에셋 역할', { exact: true })
  ).toHaveValue('cutout');

  await selectEditorSection(studio, '첫 장면');
  await expect(
    studio.getByTestId('opening-visual-preset-section').getByLabel('시각 프리셋', { exact: true })
  ).toHaveValue('opening-rain-stage');
  await expect(studio.getByTestId('opening-visual-preset-preview')).toBeVisible();
});

test('NARRUI10 creating and editing native persona and native module in Studio saves Risu-free formats', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: '서재', exact: true }).click();
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();

  // 1. Create a Native Persona in Studio
  const personaTitle = `네이티브 페르소나 테스트 ${Date.now()}`;
  await library.getByRole('tab', { name: '페르소나', exact: true }).click();
  await library.getByRole('button', { name: '새 페르소나', exact: true }).click();

  const studio = page.locator('.library-content-editor');
  await expect(studio.getByTestId('native-persona-editor')).toBeVisible();
  await studio.getByLabel('페르소나 이름', { exact: true }).fill(personaTitle);
  await studio.getByLabel('한 줄 소개', { exact: true }).fill('스튜디오 네이티브 페르소나 소개');
  const profile = '도쿄에 거주하는 차분한 공학도 페르소나.';
  const memo = studio.getByRole('textbox', { name: '구분 메모', exact: true });
  await studio.getByLabel('페르소나 프로필', { exact: true }).fill(profile);
  await expect(memo).toHaveAttribute('maxlength', '4000');
  await expect(memo).toHaveAccessibleDescription(/집필 모델에는 보내지 않아요/);
  await memo.fill('여름 학기\n교환 학생');
  await studio.getByRole('button', { name: '자료 등록', exact: true }).click();
  await expect(studio.getByRole('button', { name: '변경사항 저장', exact: true })).toBeDisabled();

  await studio.getByRole('button', { name: '서재 목록', exact: true }).click();
  await library.getByRole('tab', { name: '페르소나', exact: true }).click();
  await library.getByRole('button', { name: `${personaTitle} 편집`, exact: true }).click();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await expect(memo).toHaveValue('여름 학기\n교환 학생');
  await memo.scrollIntoViewIfNeeded();
  await memo.clear();
  await expect(memo).toBeInViewport();
  await editorChanges(studio).click();
  const review = page.getByRole('dialog', { name: '변경 검토', exact: true });
  await expect(review.getByRole('heading', { name: '구분 메모', exact: true })).toBeVisible();
  await review.getByRole('button', { name: '닫기', exact: true }).click();
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  await expect(studio.getByRole('button', { name: '변경사항 저장', exact: true })).toBeDisabled();
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });

  // 2. Create a Native Module in Studio
  await studio.getByRole('button', { name: '서재 목록', exact: true }).click();
  const moduleTitle = `네이티브 모듈 테스트 ${Date.now()}`;
  await library.getByRole('tab', { name: '모듈', exact: true }).click();
  await library.getByRole('button', { name: '새 모듈', exact: true }).click();

  await expect(studio.getByTestId('native-module-editor')).toBeVisible();
  await studio.getByLabel('모듈 이름', { exact: true }).fill(moduleTitle);
  await studio.getByLabel('모듈 소개', { exact: true }).fill('스튜디오 네이티브 모듈 소개');
  await selectEditorSection(studio, '문서');
  await studio.getByTestId('native-content-document-add-empty').click();
  await studio.getByLabel('문서 제목', { exact: true }).fill('공통 세계관 규칙');
  await studio
    .getByLabel('문서 본문', { exact: true })
    .fill('모든 장면은 3인칭 과거형으로 서술한다.');
  await studio.getByRole('button', { name: '자료 등록', exact: true }).click();
  await expect(studio.getByRole('button', { name: '변경사항 저장', exact: true })).toBeDisabled();

  // Verify stored JSON formats directly via API
  const snapshot = await apiJson<{
    contents: { id: string; title: string; kind: string; format?: string }[];
  }>(request, 'GET', '/api/library');
  const savedPersona = snapshot.contents.find((item) => item.title === personaTitle);
  const savedModule = snapshot.contents.find((item) => item.title === moduleTitle);
  expect(savedPersona?.format).toBe('native-persona-v1');
  const stored = await apiJson<Content>(request, 'GET', `/api/content/${savedPersona!.id}`);
  expect(stored).toHaveProperty('persona.profileMd', profile);
  expect(stored).not.toHaveProperty('persona.note');
  expect(savedModule?.format).toBe('native-module-v1');
});

test('NARRUI11 author visual presets, expression aliases and conditional designs without overwriting the base design', async ({
  page,
  request,
}) => {
  const title = `첫 장면 구도 ${Date.now()}`;
  const blob = await uploadStudioTestPng(
    request,
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#88aacc"/></svg>'
  );
  const work = createEmptyNativeWork();
  work.premiseMd = '비가 내리는 저녁, 서점 문이 열렸다.';
  work.worldMd = '항구 도시';
  work.images = [
    {
      id: 'smile',
      title: '서하',
      description: '웃는 얼굴',
      blobHash: blob.hash,
      mime: blob.mime,
      allowedUse: 'both',
    },
  ];
  work.controls = [{ id: 'chapter', label: '막', type: 'number', default: 1 }];
  work.openings = [{ id: 'start', title: '비 오는 밤', textMd: '문이 열렸다.' }];
  work.presentation = { reader: { prose: { surface: 'paper', dropCap: true } } };
  const { id } = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: '',
    work,
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 860 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '표현과 UI');
  const settings = studio.locator('[data-studio-section="presentation"]');
  const field = (name: string) => settings.getByLabel(name, { exact: true });
  await settings.getByRole('button', { name: '조건 추가' }).click();
  await field('조건값').fill('2');
  await field('표면 질감').selectOption('night');
  await settings.getByRole('combobox', { name: '첫 글자 장식', exact: true }).selectOption('false');
  const stage = settings.getByTestId('presentation-live-preview').locator('.studio-theme-stage');
  await expect(stage).toHaveAttribute('data-work-surface', 'night');
  await settings.getByRole('button', { name: '기본 디자인 편집' }).click();
  await expect(stage).toHaveAttribute('data-work-surface', 'paper');
  await settings.getByText('표정 동의어', { exact: true }).click();
  await field('기준 표정').fill('smile');
  await field('동의어').fill('미소');
  await settings.getByRole('button', { name: '동의어 추가' }).click();
  await settings.getByText('첫 장면 시각 프리셋', { exact: true }).click();
  await field('새 프리셋 ID').fill('rain');
  await settings.getByRole('button', { name: '프리셋 추가' }).click();
  const select = (name: string) => settings.getByRole('combobox', { name, exact: true });
  await select('프리셋 분위기').selectOption('rain');
  await select('배우 추가').selectOption('smile');
  await select('배우 추가').selectOption('smile');
  await select('기본 초점 위치').selectOption('1');
  await settings.getByRole('button', { name: '배우 1 삭제' }).click();
  await expect(select('기본 초점 위치')).toHaveValue('0');
  await selectEditorSection(studio, '첫 장면');
  await studio.getByLabel('시각 프리셋', { exact: true }).selectOption('rain');
  await expect(studio.getByTestId('opening-visual-preset-preview')).toContainText('서하 (초점)');
  await studio.getByText('첫 장면 연출 설정 (선택)', { exact: true }).click();
  await studio.getByPlaceholder('예: lost-key, last-letter').fill('lost-key');
  await selectEditorSection(studio, '표현과 UI');
  await expect(settings.getByRole('button', { name: '프리셋 삭제' })).toBeDisabled();
  const save = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  expect((await save).status()).toBe(200);
  const saved = await apiJson<Content>(request, 'GET', `/api/content/${id}`);
  expect(saved).toMatchObject({
    work: {
      presentation: work.presentation,
      openings: [{ visualPresetId: 'rain', staging: { activeThreadIds: ['lost-key'] } }],
      visuals: {
        presets: {
          rain: {
            mode: 'stage',
            atmosphere: 'rain',
            actors: [{ imageId: 'smile' }],
            focusIndex: 0,
          },
        },
        expressionAliases: { smile: ['미소'] },
        variants: [
          {
            when: { field: 'chapter', equals: '2' },
            reader: { prose: { surface: 'night', dropCap: false } },
          },
        ],
      },
    },
  });
});

test('NARRUI12 top-bar save and savedVersionBusy respond to narrative graphDirty alone', async ({
  page,
  request,
}) => {
  const title = `서사 통합 저장 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title, { withEntitiesAndSecret: true });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.library-content-editor');
  const saveButton = studio.getByRole('button', { name: '변경사항 저장', exact: true });
  const startChatButton = studio.getByRole('button', { name: '채팅 시작', exact: true });

  await selectEditorSection(studio, '인물과 세계');
  await expect(studio.getByTestId('entity-graph-editor')).toBeVisible();
  await expect(saveButton).toBeDisabled();
  await expect(startChatButton).toBeEnabled();

  // Select 서하 and edit only a narrative entity field (main content remains clean)
  await studio.getByRole('button', { name: /^서하/ }).click();
  const updatedSummary = '비 오는 밤마다 오래된 서점의 문을 닫고 손님을 기다리는 점주.';
  await studio.getByRole('textbox', { name: '핵심 요약', exact: true }).fill(updatedSummary);

  await expect(saveButton).toBeEnabled();
  await expect(startChatButton).toBeDisabled();

  // Verify library item menu actions are also disabled via savedVersionBusy
  await studio.locator('summary[aria-label="자료 메뉴"]').click();
  await expect(page.getByRole('button', { name: '설정 후 새 채팅', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '봇 테마', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '자료 백업', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');

  // Click top-bar save -> persists narrative entity and clears graphDirty
  await saveButton.click();
  await expect(saveButton).toBeDisabled();
  await expect(startChatButton).toBeEnabled();

  const graph = await apiJson<{ entities: { name: string; summaryMd: string }[] }>(
    request,
    'GET',
    `/api/content/${content.id}/narrative-graph`
  );
  expect(graph.entities.find((e) => e.name === '서하')?.summaryMd).toBe(updatedSummary);
});

test('NARRUI13 save-and-leave persists all dirty narrative sub-panels and aborts with failing tab reveal on validation error', async ({
  page,
  request,
}) => {
  const title = `저장하고 이동 서사 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title, { withEntitiesAndSecret: true });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.library-content-editor');
  await selectEditorSection(studio, '인물과 세계');
  const graphEditor = studio.getByTestId('entity-graph-editor');
  await expect(graphEditor).toBeVisible();

  // 1. Open an invalid relation draft (empty relation name), switch away from relations & narrative tab
  await graphEditor.getByRole('tab', { name: /^관계/ }).click();
  await graphEditor.getByTestId('relation-add-button').click();
  await expect(graphEditor.getByTestId('relation-editor')).toBeVisible();
  await graphEditor.getByRole('tab', { name: /^인물과 항목/ }).click();
  await selectEditorSection(studio, '기본 정보');

  // Attempt to leave via LibraryPanel -> click 저장하고 이동 -> validation fails, navigation aborts, failing sub-tab revealed
  await studio.getByRole('button', { name: '서재 목록', exact: true }).click();
  const libraryLeaveDialog = page.getByRole('alertdialog', {
    name: '미저장 자료 확인',
    exact: true,
  });
  await expect(libraryLeaveDialog).toBeVisible();
  await libraryLeaveDialog.getByRole('button', { name: '저장하고 이동', exact: true }).click();

  // Still on editor, dialog stayed open; close dialog with 계속 편집 to inspect revealed failing tab
  await expect(libraryLeaveDialog).toBeVisible();
  await libraryLeaveDialog.getByRole('button', { name: '계속 편집', exact: true }).click();
  await expect(libraryLeaveDialog).toBeHidden();
  await expect(graphEditor.getByTestId('relation-editor')).toBeVisible();
  await expect(graphEditor.getByTestId('entity-graph-relations')).toContainText(
    '관계 이름을 입력해 주세요.'
  );

  // 2. Fix relation draft AND dirty entity, voice seed, epistemic, and holder simultaneously
  const relationEditor = graphEditor.getByTestId('relation-editor');
  await relationEditor.getByRole('textbox', { name: '관계 이름', exact: true }).fill('단골과 점주');
  await relationEditor
    .getByRole('textbox', { name: '관계 설명', exact: true })
    .fill('서점에서 자주 마주치며 조용히 안부를 묻는 사이.');

  await graphEditor.getByRole('tab', { name: /^인물과 항목/ }).click();
  await graphEditor.getByRole('button', { name: /^서하/ }).click();
  const updatedEntitySummary = '우산을 빌려주며 동생을 지켜보는 서점 점주.';
  await graphEditor
    .getByRole('textbox', { name: '핵심 요약', exact: true })
    .fill(updatedEntitySummary);
  await graphEditor.getByTestId('voice-seed-add-button').click();
  const voiceSeedEditor = graphEditor.getByTestId('voice-seed-editor');
  const voiceSeedText = '비가 많이 오네요. 우산 두고 가셔도 괜찮아요.';
  await voiceSeedEditor
    .getByRole('textbox', { name: '예문 원문', exact: true })
    .fill(voiceSeedText);

  await graphEditor.getByRole('tab', { name: /^비밀과 인식/ }).click();
  const updatedRevealCondition = '오래된 사진 뒷면의 날짜를 확인했을 때';
  await graphEditor
    .getByRole('textbox', { name: /^공개 조건 \(선택\)/ })
    .fill(updatedRevealCondition);
  const yujinHolderCard = graphEditor
    .getByTestId('epistemic-holder-card')
    .filter({ hasText: '유진' })
    .first();
  await yujinHolderCard.locator('.studio-holder-toggle').click();
  const updatedPerceived = '서하가 그저 친절한 동네 서점 주인이라고 철석같이 믿는다.';
  await yujinHolderCard
    .getByRole('textbox', { name: '인물이 믿는 내용', exact: true })
    .fill(updatedPerceived);

  // Leave via LibraryPanel -> click 저장하고 이동 -> all 5 drafts persist and navigation completes
  await studio.getByRole('button', { name: '서재 목록', exact: true }).click();
  await expect(libraryLeaveDialog).toBeVisible();
  await libraryLeaveDialog.getByRole('button', { name: '저장하고 이동', exact: true }).click();
  await expect(libraryLeaveDialog).toBeHidden();
  await expect(studio).toBeHidden();

  const savedGraph = await apiJson<{
    entities: { name: string; summaryMd: string }[];
    voiceSeeds: { textMd: string }[];
    relations: { relationKind: string; summaryMd: string }[];
    epistemics: {
      title: string;
      revealConditionMd: string;
      holders: { holderEntityId: string; perceivedMd: string }[];
    }[];
  }>(request, 'GET', `/api/content/${content.id}/narrative-graph`);
  expect(savedGraph.entities.find((e) => e.name === '서하')?.summaryMd).toBe(updatedEntitySummary);
  expect(savedGraph.voiceSeeds.some((s) => s.textMd === voiceSeedText)).toBe(true);
  expect(savedGraph.relations.some((r) => r.relationKind === '단골과 점주')).toBe(true);
  expect(savedGraph.epistemics[0]?.revealConditionMd).toBe(updatedRevealCondition);
  expect(savedGraph.epistemics[0]?.holders.some((h) => h.perceivedMd === updatedPerceived)).toBe(
    true
  );

  // 3. Re-open work, edit narrative entity, and leave via WorkspaceDialogs (편집 중인 자료)
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  await selectEditorSection(studio, '인물과 세계');
  await studio.getByRole('button', { name: /^서하/ }).click();
  const secondEntitySummary = '워크스페이스 이동 직전 저장된 서하의 요약.';
  await studio.getByRole('textbox', { name: '핵심 요약', exact: true }).fill(secondEntitySummary);

  await page.getByRole('button', { name: '프롬프트', exact: true }).click();
  const workspaceLeaveDialog = page.getByRole('dialog', { name: '편집 중인 자료', exact: true });
  await expect(workspaceLeaveDialog).toBeVisible();
  await workspaceLeaveDialog.getByRole('button', { name: '저장하고 이동', exact: true }).click();
  await expect(workspaceLeaveDialog).toBeHidden();

  const savedGraphAfterWorkspaceLeave = await apiJson<{
    entities: { name: string; summaryMd: string }[];
  }>(request, 'GET', `/api/content/${content.id}/narrative-graph`);
  expect(savedGraphAfterWorkspaceLeave.entities.find((e) => e.name === '서하')?.summaryMd).toBe(
    secondEntitySummary
  );
});

test('NARRUI14 EntityRelationsPanel prompts confirmation before replacing an active relation draft', async ({
  page,
  request,
}) => {
  const title = `관계 전환 보호 ${Date.now()}`;
  const { content, entities } = await seedNativeWork(request, title, {
    withEntitiesAndSecret: true,
  });
  const [seoha, yujin] = entities;
  await apiJson(request, 'POST', `/api/content/${content.id}/narrative-relations`, {
    fromEntityId: seoha!.id,
    toEntityId: yujin!.id,
    relationKind: '친언니',
    direction: 'directed',
    summaryMd: '초기 관계 설명 1',
    voiceHintMd: '',
    visibility: 'public',
    epistemicId: null,
  });
  await apiJson(request, 'POST', `/api/content/${content.id}/narrative-relations`, {
    fromEntityId: yujin!.id,
    toEntityId: seoha!.id,
    relationKind: '단골손님',
    direction: 'directed',
    summaryMd: '초기 관계 설명 2',
    voiceHintMd: '',
    visibility: 'public',
    epistemicId: null,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.library-content-editor');
  await selectEditorSection(studio, '인물과 세계');
  const graphEditor = studio.getByTestId('entity-graph-editor');
  await graphEditor.getByRole('tab', { name: /^관계/ }).click();

  // Open edit on the first relation and modify it
  const firstCard = graphEditor.getByTestId('relation-card').filter({ hasText: '친언니' }).first();
  await firstCard.getByRole('button', { name: '편집', exact: true }).click();
  const relationEditor = graphEditor.getByTestId('relation-editor');
  await relationEditor
    .getByRole('textbox', { name: '관계 설명', exact: true })
    .fill('수정 중인 친언니 설명');

  // Click 관계 추가 -> ConfirmDialog appears -> cancel preserves draft
  await graphEditor.getByTestId('relation-add-button').click();
  const confirmDialog = page.getByRole('alertdialog', {
    name: '저장하지 않은 관계 변경이 있어요',
    exact: true,
  });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '취소', exact: true }).click();
  await expect(confirmDialog).toBeHidden();
  await expect(relationEditor.getByRole('textbox', { name: '관계 이름', exact: true })).toHaveValue(
    '친언니'
  );
  await expect(relationEditor.getByRole('textbox', { name: '관계 설명', exact: true })).toHaveValue(
    '수정 중인 친언니 설명'
  );

  // Click 편집 on the second relation -> ConfirmDialog appears -> confirm switches to second relation
  const secondCard = graphEditor
    .getByTestId('relation-card')
    .filter({ hasText: '단골손님' })
    .first();
  await secondCard.getByRole('button', { name: '편집', exact: true }).click();
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '저장하지 않고 이동', exact: true }).click();
  await expect(confirmDialog).toBeHidden();
  await expect(relationEditor.getByRole('textbox', { name: '관계 이름', exact: true })).toHaveValue(
    '단골손님'
  );
  await expect(relationEditor.getByRole('textbox', { name: '관계 설명', exact: true })).toHaveValue(
    '초기 관계 설명 2'
  );
});

test('NARRUI15 long entity lists keep the editor visible and protect drafts across searchable switches', async ({
  page,
  request,
}) => {
  const title = `긴 인물 목록 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title, { withEntitiesAndSecret: true });
  const path = `/api/content/${content.id}/narrative-graph`;
  const graph = await apiJson<NarrativeGraph>(request, 'GET', path);
  // Exercise the layout at library scale without hundreds of independent writes.
  for (let i = 3; i <= 233; i++) {
    graph.entities.push({
      ...graph.entities[0]!,
      id: `person-${i}`,
      slug: `traveler-${i}`,
      name: `여행자 ${i}`,
      aliases: [`별칭 ${i}`],
      sortOrder: i,
    });
  }
  await page.route(`**${path}`, (route) => route.fulfill({ json: graph }));
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '인물과 세계');
  const editor = studio.getByTestId('entity-graph-entities');
  await expect(studio.getByRole('textbox', { name: '작품 제목', exact: true })).toHaveValue(title);
  const name = editor.getByRole('textbox', { name: '항목 이름', exact: true });
  const save = editor.getByRole('button', { name: '항목 저장', exact: true });
  const search = editor.getByRole('searchbox', { name: '인물과 항목 검색' });
  const last = editor.getByRole('button', { name: /^여행자 233/ });
  await editor.getByRole('button', { name: /^여행자 175/ }).click();
  await expect(name).toHaveValue('여행자 175');
  await expect(name).toBeInViewport({ ratio: 1 });
  await expect(search).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('End');
  await expect(last).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(name).toHaveValue('여행자 233');
  await page.getByRole('button', { name: '도우미 열기', exact: true }).first().click();
  await expect(page.locator('#helper-panel')).toBeVisible();
  await expect(last).toBeInViewport();
  await expect(name).toBeInViewport({ ratio: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '도우미 닫기', exact: true }).first().click();

  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  const swap = editor.getByRole('button', { name: '편집할 항목 선택', exact: true });
  await name.fill('수정 중인 여행자');
  await swap.click();
  await search.fill('별칭 175');
  await search.press('ArrowDown');
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('alertdialog', { name: '저장하지 않은 항목 변경이 있어요' });
  await confirm.getByRole('button', { name: '취소' }).click();
  await expect(name).toHaveValue('수정 중인 여행자');
  await swap.click();
  await search.fill('별칭 175');
  await editor.getByRole('button', { name: /^여행자 175/ }).click();
  await confirm.getByRole('button', { name: '저장하지 않고 이동' }).click();
  await expect(name).toHaveValue('여행자 175');
  await expect(name).toBeInViewport({ ratio: 1 });
});

test('NARRUI16 epistemics directory and relation pickers stay usable with helper panel open at 1152px', async ({
  page,
  request,
}) => {
  const title = `비밀과 관계 스케일 ${Date.now()}`;
  const { content } = await seedNativeWork(request, title, { withEntitiesAndSecret: true });

  await page.setViewportSize({ width: 1152, height: 800 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '인물과 세계');
  const graphEditor = studio.getByTestId('entity-graph-editor');

  await graphEditor.getByRole('tab', { name: /^비밀과 인식/ }).click();
  await page.getByRole('button', { name: '도우미 열기', exact: true }).first().click();
  await expect(page.locator('#helper-panel')).toBeVisible();

  const formBox = (await graphEditor.getByTestId('epistemic-detail-form').boundingBox())!;
  expect(formBox.width).toBeGreaterThan(340);

  await graphEditor.getByRole('tab', { name: /^관계/ }).click();
  await graphEditor.getByTestId('relation-add-button').click();
  const relEditor = graphEditor.getByTestId('relation-editor');
  await relEditor.getByRole('button', { name: '주체 항목', exact: true }).click();
  const fromDialog = relEditor.getByRole('dialog', { name: '주체 항목' });
  await fromDialog.getByRole('searchbox', { name: '주체 항목 검색' }).fill('유진');
  await fromDialog.getByRole('button', { name: /^유진/ }).click();
  await expect(fromDialog).toBeHidden();
  await expect(relEditor.getByRole('button', { name: '주체 항목', exact: true })).toContainText(
    '유진'
  );
  await page.getByRole('button', { name: '도우미 닫기', exact: true }).first().click();
  expect(content.id).toBeTruthy();
});

test('NARRUI17 clearing illustration selections survives save and reopening the studio', async ({
  page,
  request,
}) => {
  const title = `삽화 연결 해제 ${Date.now()}`;
  const blob = await uploadStudioTestPng(
    request,
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="blue"/></svg>'
  );
  const work = createEmptyNativeWork();
  work.images = [
    {
      id: 'portrait',
      title: '서하',
      description: '',
      blobHash: blob.hash,
      mime: blob.mime,
      allowedUse: 'both',
    },
  ];
  const bot = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: '',
    work,
  });
  await apiJson(request, 'POST', `/api/content/${bot.id}/narrative-entities`, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    projection: {
      illustration: {
        appearanceMd: '검은 머리',
        referenceImageId: 'portrait',
        activeOutfitId: 'coat',
        outfits: [{ id: 'coat', name: '외투', promptMd: 'coat', referenceImageId: 'portrait' }],
      },
    },
  });
  const studio = page.locator('.library-content-editor');
  const graph = studio.getByTestId('entity-graph-editor');
  const reference = graph.getByRole('combobox', { name: '참고 이미지', exact: true });
  const save = async () => {
    const response = page.waitForResponse(
      (res) =>
        res.request().method() === 'PATCH' &&
        res.url().includes(`/api/content/${bot.id}/narrative-entities/`)
    );
    await graph.getByRole('button', { name: '항목 저장', exact: true }).click();
    expect((await response).status()).toBe(200);
  };
  const open = async () => {
    await page.goto('/');
    const library = page.getByTestId('library-panel');
    await library.getByLabel('서재 검색', { exact: true }).fill(title);
    await library.locator('.library-open-content', { hasText: title }).first().click();
    await selectEditorSection(studio, '인물과 세계');
    await expect(graph.getByRole('textbox', { name: '항목 이름', exact: true })).toHaveValue(
      '서하'
    );
    await expect(reference).toBeVisible();
  };
  await open();
  await expect(reference).toHaveValue('portrait');
  await reference.selectOption('');
  await graph.getByRole('button', { name: '기본 의상', exact: true }).click();
  await save();
  await open();
  await expect(reference).toHaveValue('');
  await expect(graph.getByRole('combobox', { name: '의상 참고 이미지' })).toHaveValue('portrait');
  await graph.getByRole('button', { name: '기본으로 지정' }).click();
  await graph
    .locator('.entity-subcard', { hasText: '기본 의상' })
    .getByRole('button', { name: '제거' })
    .click();
  await save();
  await open();
  await expect(graph.getByPlaceholder('의상 묘사')).toHaveCount(0);
  await expect(reference.getByRole('option', { name: '서하' })).toHaveCount(1);
});

test('NARRSECRET01 voice drafts require explicit reselection after their secret is deleted', async ({
  page,
  request,
}) => {
  const title = `말투 예문의 비밀 ${Date.now()}`;
  const { content, epistemic } = await seedNativeWork(request, title, {
    withEntitiesAndSecret: true,
  });
  const path = `/api/content/${content.id}`;
  const { epistemic: other } = await apiJson<{ epistemic: { id: string } }>(
    request,
    'POST',
    `${path}/narrative-epistemics`,
    {
      slug: 'letter',
      title: '편지의 비밀',
      truthMd: '편지는 서하가 남겼다.',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }
  );

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '인물과 세계');
  const graph = studio.getByTestId('entity-graph-editor');
  await graph.getByRole('button', { name: /^서하/ }).click();
  await graph.getByTestId('voice-seed-add-button').click();
  const seed = graph.getByTestId('voice-seed-editor');
  const text = seed.getByRole('textbox', { name: '예문 원문', exact: true });
  const visibility = seed.getByRole('combobox', { name: '가시성', exact: true });
  const secret = seed.getByRole('combobox', { name: '연동 비밀', exact: true });
  const save = seed.getByRole('button', { name: '예문 추가', exact: true });
  const line = '그날 밤, 여기서 기다렸어요.';
  await text.fill(line);
  await visibility.selectOption('requires-secret');
  await secret.selectOption(epistemic!.id);

  await graph.getByRole('tab', { name: /^비밀과 인식/ }).click();
  await graph.getByTitle(epistemic!.title, { exact: true }).click();
  await expect(graph.getByLabel('비밀 제목', { exact: true })).toHaveValue(epistemic!.title);
  await graph.getByRole('button', { name: '삭제', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: '비밀 삭제' });
  await confirm.getByRole('button', { name: '삭제', exact: true }).click();
  await expect(confirm).toBeHidden();
  await graph.getByRole('tab', { name: /^인물과 항목/ }).click();
  await expect(visibility).toHaveValue('requires-secret');
  await expect(secret).toHaveValue('');
  await expect(secret.locator('option:checked')).toContainText('다시 선택해 주세요.');
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith(`${path}/narrative-voice-seeds`))
      writes.push(req.postDataJSON().visibility.secretId);
  });
  await save.click();
  await expect(
    graph.getByText('비밀 연동 가시성을 사용하려면 연동할 비밀을 선택해 주세요.')
  ).toBeVisible();
  await expect(text).toHaveValue(line);
  expect(writes).toEqual([]);
  await secret.selectOption(other.id);
  await save.click();
  await expect(seed).toBeHidden();
  expect(writes).toEqual([other.id]);
  const saved = await apiJson<NarrativeGraph>(request, 'GET', `${path}/narrative-graph`);
  expect(saved.voiceSeeds).toMatchObject([
    { textMd: line, visibility: { kind: 'requires-secret', secretId: other.id } },
  ]);
});

test('NARRUI17 native work asset viewer supports folder tree rail, variant filter, compression summary, aliases/tags, and in-place file replacement', async ({
  page,
  request,
}) => {
  const title = `네이티브 에셋 트리 뷰어 ${Date.now()}`;
  const blobA = await uploadStudioTestPng(
    request,
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#3a6b8c"/></svg>'
  );
  const replacementPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );

  const work = createEmptyNativeWork();
  work.premiseMd = '트리 에셋 뷰어 검증용 네이티브 작품.';
  const chars = ['hana', 'mina', 'sora', 'yuna'];
  const exprs = ['default', 'smile', 'angry', 'blush'];
  work.images = [
    ...chars.flatMap((c) =>
      exprs.map((e) => ({
        id: `${c}_casual_${e}`,
        title: `${c}_casual_${e}`,
        description: '',
        blobHash: blobA.hash,
        mime: blobA.mime,
        allowedUse: 'inline' as const,
      }))
    ),
    {
      id: 'bg_club_day',
      title: 'bg_club_day',
      description: '',
      blobHash: blobA.hash,
      mime: blobA.mime,
      allowedUse: 'inline',
    },
    {
      id: 'bg_club_night',
      title: 'bg_club_night',
      description: '',
      blobHash: blobA.hash,
      mime: blobA.mime,
      allowedUse: 'inline',
    },
    {
      id: 'cg_festival',
      title: 'cg_festival',
      description: '',
      blobHash: blobA.hash,
      mime: blobA.mime,
      allowedUse: 'both',
    },
  ];

  const created = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: work.premiseMd,
    work,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.editor-studio');
  await selectEditorSection(studio, '에셋');

  // 1) Tree rail + compression badge + folder selection
  const treeRail = studio.getByRole('tree', { name: '에셋 폴더 트리' });
  await expect(treeRail).toBeVisible();
  await expect(studio.getByText('프롬프트 압축')).toBeVisible();

  await treeRail.getByRole('treeitem', { name: /^hana/ }).click();
  await expect(studio.locator('.studio-asset-tile')).toHaveCount(4);

  // Return to all assets and test cross-axis variant filter ("casual_smile" across 4 characters)
  await treeRail.getByRole('treeitem', { name: /^전체 에셋/ }).click();
  await expect(studio.locator('.studio-asset-tile')).toHaveCount(19);
  await studio.getByLabel('교차 변형 필터', { exact: true }).selectOption('casual_smile');
  await expect(studio.locator('.studio-asset-tile')).toHaveCount(4);
  await studio.getByLabel('교차 변형 필터', { exact: true }).selectOption('');

  // Toggle to flat "전체 보기" and back to "트리 보기"
  await studio.getByRole('radio', { name: '전체 보기', exact: true }).click();
  await expect(treeRail).toBeHidden();
  await studio.getByRole('radio', { name: '트리 보기', exact: true }).click();
  await expect(treeRail).toBeVisible();

  // 2) Edit aliases/tags and replace image file in place while preserving asset ID
  await studio.locator('.studio-asset-tile[data-asset-id="hana_casual_smile"]').click();
  const inspector = studio.getByTestId('native-asset-inspector');
  const advanced = inspector.getByTestId('asset-visual-advanced');
  await advanced.locator('> summary').click();
  await advanced.getByLabel('에셋 별칭', { exact: true }).fill('하나_미소, hana_happy');
  await advanced.getByLabel('에셋 검색 태그', { exact: true }).fill('웃음, 방과후');

  await inspector
    .getByLabel('선택한 작품 이미지 파일 교체', { exact: true })
    .setInputFiles({ name: 'replaced.png', mimeType: 'image/png', buffer: replacementPng });
  await expect(studio.getByText(/이미지 파일을 교체했어요/)).toBeVisible();

  const saveResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  expect((await saveResPromise).status()).toBe(200);

  const savedAfter = await apiJson<Content>(request, 'GET', `/api/content/${created.id}`);
  expect(savedAfter.format).toBe(NATIVE_WORK_FORMAT);
  if (savedAfter.format === NATIVE_WORK_FORMAT) {
    const replaced = savedAfter.work.images.find((img) => img.id === 'hana_casual_smile');
    expect(replaced).toBeDefined();
    expect(replaced!.blobHash).not.toBe(blobA.hash);
    expect(savedAfter.work.visuals?.assets?.hana_casual_smile?.aliases).toEqual([
      '하나_미소',
      'hana_happy',
    ]);
    expect(savedAfter.work.visuals?.assets?.hana_casual_smile?.tags).toEqual(['웃음', '방과후']);
  }
});

test('NARRUI18 native work studio supports read-only JSON source under More, document/opening reorder-duplicate-delete confirm, and change review jump', async ({
  page,
  request,
}) => {
  const title = `묶음 D 스튜디오 ${Date.now()}`;
  const work = createEmptyNativeWork();
  work.premiseMd = '묶음 D 스튜디오 검증 작품.';
  work.documents = [
    { id: 'doc-a', title: '문서 A', mode: 'on-demand', textMd: '문서 A 본문' },
    { id: 'doc-b', title: '문서 B', mode: 'on-demand', textMd: '문서 B 본문' },
  ];
  work.openings = [
    { id: 'op-a', title: '장면 A', textMd: '첫 번째 장면 본문.' },
    { id: 'op-b', title: '장면 B', textMd: '두 번째 장면 본문.' },
  ];
  const created = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: '묶음 D 설명',
    work,
  });
  await apiJson(request, 'POST', `/api/content/${created.id}/narrative-entities`, {
    kind: 'character',
    slug: 'seoha',
    name: '서하',
    summaryMd: '등대지기',
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();

  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();

  // 1) Promoted 번역 지침 tab renders cleanly
  await selectEditorSection(studio, '번역 지침');
  await expect(studio.getByTestId('native-work-translation-panel')).toBeVisible();

  // 2) Read-only JSON 소스 tab tucked under 더 보기 (1)
  await expect(studio.getByText('더 보기 (1)', { exact: true })).toBeVisible();
  await selectEditorSection(studio, 'JSON 소스');
  const sourcePanel = studio.getByTestId('native-work-source-panel');
  await expect(sourcePanel).toBeVisible();
  await expect(sourcePanel).toContainText('"doc-a"');
  await sourcePanel.getByRole('radio', { name: '인물과 비밀 포함', exact: true }).click();
  await expect(sourcePanel).toContainText('"entities"');

  // 3) 참고 문서 duplicate, reorder, and delete confirmation
  await selectEditorSection(studio, '참고 문서');
  const docsPanel = studio.getByTestId('native-work-documents-panel');
  await docsPanel.getByRole('button', { name: '복제', exact: true }).click();
  await expect(docsPanel.locator('.studio-opening-row-title')).toHaveText([
    '문서 A',
    '문서 A 사본',
    '문서 B',
  ]);
  await docsPanel.getByRole('button', { name: '참고 문서 위로 이동', exact: true }).click();
  await expect(docsPanel.locator('.studio-opening-row-title')).toHaveText([
    '문서 A 사본',
    '문서 A',
    '문서 B',
  ]);
  await docsPanel.getByRole('button', { name: '삭제', exact: true }).click();
  const docDeleteDialog = page.getByRole('alertdialog', { name: '참고 문서 삭제' });
  await expect(docDeleteDialog).toBeVisible();
  await docDeleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await expect(docsPanel.locator('.studio-opening-row-title')).toHaveText(['문서 A', '문서 B']);

  // 4) 첫 장면 duplicate, edit, and Change Review jump back to 첫 장면
  await selectEditorSection(studio, '첫 장면');
  const openingsPanel = studio.getByRole('tabpanel', { name: /첫 장면/ });
  await openingsPanel.getByRole('button', { name: '복제', exact: true }).click();
  await expect(openingsPanel.locator('.studio-opening-row-title')).toHaveText([
    '장면 A',
    '장면 A 사본',
    '장면 B',
  ]);
  await selectEditorSection(studio, '기본 정보');
  await expect(
    studio.getByRole('button', { name: '작품의 출발점 도우미에게 묻기', exact: true })
  ).toBeVisible();
  await editorChanges(studio).click();
  const reviewDialog = page.getByRole('dialog', { name: '변경 검토', exact: true });
  await expect(reviewDialog).toBeVisible();
  await expect(reviewDialog).toContainText('첫 번째 장면 본문.');
  await reviewDialog.getByRole('button', { name: '장면 A 사본 위치로 이동', exact: true }).click();
  await expect(reviewDialog).toBeHidden();
  await expect(studio.getByRole('tab', { name: /첫 장면/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(
    openingsPanel.getByRole('heading', { name: '장면 A 사본', exact: true })
  ).toBeVisible();
});
