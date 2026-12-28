import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { ReplayedNarrativeState } from '../core/narrative-ledger.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';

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
      { timeout: 15_000 }
    )
    .toBe('completed');
  await expect
    .poll(async () => page.getByTestId('source').count(), { timeout: 15_000 })
    .toBeGreaterThan(beforeCount);
}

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

test('Native Work blank-start summary card, DirectingPanel work tab, WorkStartSummaryCard shortcut, rewind rollback, and Studio controls editor', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const simTitle = `월드 시뮬레이터 ${suffix}`;

  const simWork = createEmptyNativeWork();
  simWork.premiseMd = '독자가 고른 규칙과 분위기에서 곧바로 출발하는 샌드박스 세계.';
  simWork.worldMd = '열린 무대.';
  simWork.defaultOpeningId = null;
  simWork.openings = [];
  simWork.controls = [
    {
      id: 'genre',
      type: 'select',
      label: '장르 · 시대',
      group: '세계 설정',
      allowCustomText: true,
      customPlaceholder: '직접 장르 입력',
      default: 'open',
      options: [
        { id: 'open', label: '완전 백지' },
        {
          id: 'urban-fantasy',
          label: '어반 판타지',
          intent: '도시 판타지와 현대 오컬트가 일상의 이면에 스며든 세계.',
        },
        {
          id: 'high-fantasy',
          label: '하이 판타지',
          intent: '검과 마법, 고유한 질서를 가진 판타지 세계.',
        },
      ],
    },
    {
      id: 'tone',
      type: 'select',
      label: '분위기 · 온도',
      group: '세계 설정',
      default: 'auto',
      options: [
        { id: 'auto', label: '자연스럽게' },
        {
          id: 'warm',
          label: '느긋 · 일상',
          intent: '여유롭고 생활감 있는 호흡으로 장면을 펼친다.',
        },
        {
          id: 'black-comic',
          label: '블랙코미디',
          intent: '기묘한 상황을 재치와 건조한 유머로 풀어낸다.',
        },
      ],
    },
    {
      id: 'slow_burn',
      type: 'boolean',
      label: '느린 호흡 강조',
      group: '연출',
      default: false,
      intent: '감정의 여백과 침묵을 아끼며 천천히 호흡을 쌓는다.',
    },
    {
      id: 'motifs',
      type: 'multi',
      label: '강조 소재',
      group: '연출',
      maxSelected: 2,
      options: [
        { id: 'rain', label: '비 오는 밤', intent: '비 냄새와 젖은 불빛이 장면을 감싼다.' },
        { id: 'letters', label: '오래된 편지', intent: '손글씨 메모가 단서로 남는다.' },
        { id: 'coffee', label: '심야 카페', intent: '늦은 밤 카페의 온기가 대화 리듬을 만든다.' },
      ],
    },
    {
      id: 'weird_rule',
      type: 'text',
      label: '단 하나의 이상한 규칙',
      group: '세계 설정',
      multiline: true,
      placeholder: '예: 자정 직전 1분 동안 잊힌 약속이 찾아온다',
    },
  ];

  const createdWork = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: simTitle,
    description: '작품 옵션 E2E 검증용 샌드박스',
    work: simWork,
  });

  // 1. Desktop: NewStory has no startSetup wizard; creating chat lands on blank-start WorkStartSummaryCard with ZERO fake assistant messages
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(simTitle);
  const workCard = library.locator('.library-card', { hasText: simTitle }).first();
  await expect(workCard).toBeVisible();
  await workCard.getByRole('button', { name: /새 채팅/ }).click();

  const newStoryForm = page.locator('form.new-story');
  await expect(newStoryForm).toBeVisible();
  await expect(newStoryForm.getByTestId('work-setup-section')).toHaveCount(0);
  await newStoryForm.getByRole('button', { name: '채팅 만들기', exact: true }).click();

  const summaryCard = page.getByTestId('work-start-summary-card');
  await expect(summaryCard).toBeVisible();
  await expect(summaryCard).toContainText('이번 세계의 시작 조건');
  await expect(summaryCard.getByRole('definition')).toHaveCount(0);
  await expect(page.getByTestId('source')).toHaveCount(0);

  // 2. WorkStartSummaryCard '설정 바꾸기' shortcut opens DirectingPanel directly on the '작품' tab
  const workTrigger = summaryCard.getByTestId('work-start-summary-edit');
  await expect(workTrigger).toHaveText('설정 바꾸기');
  expect((await workTrigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await workTrigger.click();
  const directingPanel = page.getByTestId('directing-panel');
  await expect(directingPanel).toBeVisible();
  const workTab = directingPanel.getByTestId('work-controls-tab');
  await expect(workTab).toBeVisible();

  // P1-2: Unsaved Work Controls draft survives tab switches (작품 -> 작가 노트 -> 현황판 -> 작품)
  await workTab.getByTestId('work-field-tone-option-black-comic').click();
  await workTab.getByTestId('work-field-genre-custom-trigger').click();
  const panelCustomInput = workTab.getByTestId('work-field-genre-custom-input');
  await panelCustomInput.clear();
  await panelCustomInput.pressSequentially('안개 낀 조선');
  await expect(panelCustomInput).toHaveValue('안개 낀 조선');
  await workTab
    .getByTestId('work-field-weird_rule')
    .locator('textarea')
    .fill('자정 종이 13번 울린다.');
  await expect(workTab.getByTestId('work-controls-apply')).toBeEnabled();

  await directingPanel.getByRole('tab', { name: '작가 노트' }).click();
  await expect(workTab).toBeHidden();
  await directingPanel.getByRole('tab', { name: /현황판/ }).click();
  await directingPanel.getByRole('tab', { name: '작품' }).click();
  await expect(workTab).toBeVisible();
  await expect(workTab.getByTestId('work-field-tone-option-black-comic')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(panelCustomInput).toHaveValue('안개 낀 조선');
  await expect(workTab.getByTestId('work-controls-apply')).toBeEnabled();

  // Reset custom input back to '스팀펑크 조선' and apply root controls -> summary card updates live!
  await panelCustomInput.clear();
  await panelCustomInput.pressSequentially('스팀펑크 조선');
  await expect(panelCustomInput).toHaveValue('스팀펑크 조선');
  await workTab.getByTestId('work-controls-apply').click();
  await expect(page.locator('.transient-notices')).toContainText('작품 설정을 적용했어요');
  await expect(summaryCard).toContainText('스팀펑크 조선');
  await expect(summaryCard).toContainText('블랙코미디');
  await expect(summaryCard).toContainText('자정 종이 13번 울린다.');

  // Make an unsaved draft right before generating Scene 1 -> Scene 1 inherits identical values -> NO false conflict banner!
  await workTab.getByTestId('work-field-tone-option-warm').click();
  await expect(workTab.getByTestId('work-controls-apply')).toBeEnabled();

  // 6. Generate Scene 1 -> summary card disappears, SceneInspector surfaces frozen workDirection
  await sendPromptAndWait(page, request, '안개 낀 골목에서 첫걸음을 내딛는다.');
  await expect(page.getByTestId('source')).toHaveCount(1);
  await expect(page.getByTestId('work-start-summary-card')).toHaveCount(0);
  await expect(workTab.getByText('작품 설정 외부 변경')).toHaveCount(0);
  await expect(workTab.getByTestId('work-field-tone-option-warm')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await workTab.getByTestId('work-controls-cancel').click();

  // Open SceneInspector for scene 1 and verify frozen workDirection badge
  const scene1 = page.getByTestId('source').first();
  const inspectorTrigger = scene1.getByTestId('turn-activity').locator('.turn-activity-trigger');
  await expect(inspectorTrigger).toBeVisible();
  if ((await inspectorTrigger.getAttribute('aria-expanded')) !== 'true') {
    await inspectorTrigger.click();
  }
  const inspector = scene1.getByTestId('scene-inspector');
  await expect(inspector.getByTestId('scene-work-direction')).toBeVisible();
  await expect(inspector.getByTestId('scene-work-direction')).toContainText('스팀펑크 조선');

  // 7. Edit controls at Scene 1 -> Generate Scene 2 -> Rewind to Scene 1 -> controls roll back!
  await workTab.getByTestId('work-field-tone-option-warm').click();
  await workTab.getByTestId('work-controls-apply').click();
  await expect(workTab.getByTestId('work-field-tone-option-warm')).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  await sendPromptAndWait(page, request, '두 번째 장면으로 나아간다.');
  await expect(page.getByTestId('source')).toHaveCount(2);

  // Edit at Scene 2 to `high-fantasy`
  await workTab.getByTestId('work-field-genre-option-high-fantasy').click();
  await workTab.getByTestId('work-controls-apply').click();
  await expect(workTab.getByTestId('work-field-genre-option-high-fantasy')).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  // Rewind to Scene 1 via API -> DirectingPanel '작품' tab automatically rolls back to Scene 1 ('스팀펑크 조선')!
  const chatId = new URL(page.url()).searchParams.get('chat')!;
  expect(chatId).toBeTruthy();
  const readerDetail = await apiJson<{ chat: { headRevision: string }; sources: { id: string }[] }>(
    request,
    'GET',
    `/api/chats/${chatId}`
  );
  await apiJson(request, 'POST', `/api/chats/${chatId}/branch/rewind`, {
    toSourceId: readerDetail.sources[0]!.id,
    expectedHeadRevision: readerDetail.chat.headRevision,
  });
  await expect(workTab.getByTestId('work-field-genre-custom-input')).toHaveValue('스팀펑크 조선');

  // 8. Mobile viewport: DirectingPanel work tab has zero horizontal overflow
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  const mobileOverflow = await page.evaluate(() => ({
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  expect(mobileOverflow.docOverflow).toBeLessThanOrEqual(1);

  // 9. Studio '작품 옵션' section: space-preserving optional inputs + stable option ID typing + live preview + save
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.getByRole('button', { name: '서재', exact: true }).click();
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(simTitle);
  await library.locator('.library-open-content', { hasText: simTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: /작품 옵션/ }).click();
  const controlsEditor = studio.getByTestId('native-work-controls-editor');
  await expect(controlsEditor).toBeVisible();
  await expect(studio.getByTestId('controls-live-preview')).toBeVisible();

  // Studio optional input preserves spaces while typing character-by-character
  const toneCard = controlsEditor.getByTestId('native-control-card-tone');
  const toneDescInput = toneCard.getByLabel('설명 (선택)');
  await toneDescInput.click();
  await toneDescInput.pressSequentially('분위기 선택 안내');
  await expect(toneDescInput).toHaveValue('분위기 선택 안내');

  // Typing into option ID input keeps focus (no per-keystroke remount)
  const warmOptionIdInput = toneCard.locator('input[aria-label="선택지 ID"]').nth(1);
  await warmOptionIdInput.click();
  await warmOptionIdInput.pressSequentially('_v2');
  await expect(warmOptionIdInput).toBeFocused();
  await expect(warmOptionIdInput).toHaveValue('warm_v2');

  await controlsEditor.getByTestId('native-controls-add-boolean').click();
  const saveResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  expect((await saveResPromise).status()).toBe(200);

  await expect
    .poll(async () => {
      const latest = await apiJson<Content>(request, 'GET', `/api/content/${createdWork.id}`);
      if (latest.format !== NATIVE_WORK_FORMAT) return null;
      const toneField = latest.work.controls?.find((f) => f.id === 'tone');
      const secondOptId =
        toneField && toneField.type === 'select' ? toneField.options[1]?.id : undefined;
      return { count: latest.work.controls?.length ?? 0, secondOptId };
    })
    .toEqual({ count: 6, secondOptId: 'warm_v2' });
});

test('Directing protects unsaved drafts on chat changes and browser back without false prompts', async ({
  page,
  request,
}) => {
  const work = createEmptyNativeWork();
  work.premiseMd = '골목 끝의 편지 가게';
  const suffix = Date.now();
  const bot = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: `편지 가게 ${suffix}`,
    description: work.premiseMd,
    work,
  });
  const create = (title: string) =>
    apiJson<{ id: string; title: string }>(request, 'POST', '/api/chats', {
      botId: bot.id,
      title: `${title} ${suffix}`,
    });
  const first = await create('첫 번째 편지');
  const second = await create('두 번째 편지');
  await page.setViewportSize({ width: 1980, height: 930 });
  await page.goto('/?chat=' + first.id);
  const searchText = `서랍 속 편지 ${suffix}`;
  await sendPromptAndWait(page, request, searchText);
  const nav = page.getByTestId('bot-navigation').filter({ visible: true });
  const choose = (title: string) => nav.getByRole('button', { name: title, exact: true }).click();

  // Opening the add form without typing must not trigger any leave prompt.
  const direct = page.getByTestId('directing-panel-button');
  const panel = page.getByTestId('directing-panel');
  await direct.click();
  const narrative = panel.getByRole('tab', { name: /^서사 상태/ });
  await narrative.click();
  await panel.getByTestId('narrative-add-trigger').click();
  await choose(second.title);
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  const confirm = page.getByRole('alertdialog', { name: '디렉팅 보드 초안을 버리고 이동할까요?' });
  await expect(confirm).toHaveCount(0);

  // Typed narrative draft is guarded even on a hidden tab, while library back keeps it intact.
  if (!(await panel.isVisible())) await direct.click();
  await narrative.click();
  await panel.getByTestId('narrative-add-trigger').click();
  const form = panel.getByTestId('narrative-add-form');
  const field = form.getByRole('textbox', { name: '내용', exact: true });
  const text = '보내지 못한 편지를 서랍에 넣었다.';
  await field.fill(text);
  await panel.getByRole('tab', { name: '작가 노트' }).click();
  await page.goBack();
  await confirm.getByRole('button', { name: '취소', exact: true }).click();
  await expect(page).toHaveURL('/?chat=' + second.id);
  await narrative.click();
  await expect(field).toHaveValue(text);
  await choose(first.title);
  await expect(confirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(field).toHaveValue(text);

  // Cancelling a search-triggered chat switch keeps the search dialog intact.
  await nav.getByRole('button', { name: '전체 채팅 검색', exact: true }).click();
  const search = page.getByRole('dialog', { name: '전체 채팅 검색', exact: true });
  await search.getByRole('searchbox').fill(searchText);
  await search.getByRole('button', { name: '요청 장면 열기' }).click();
  await confirm.getByRole('button', { name: '취소', exact: true }).click();
  await expect(search).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).toBeHidden();
  await expect(page).toHaveURL('/?chat=' + second.id);
  await expect(field).toHaveValue(text);

  // Switching to library via sidebar or browser back keeps the active chat draft without a false prompt.
  await page.getByRole('button', { name: '서재', exact: true }).click();
  await expect(page.getByTestId('library-panel')).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await choose(second.title);
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('library-panel')).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await choose(second.title);
  if (!(await panel.isVisible())) await direct.click();
  await narrative.click();
  await expect(field).toHaveValue(text);

  await choose(first.title);
  await confirm.getByRole('button', { name: '초안 버리고 이동' }).click();
  await expect(page.getByRole('heading', { name: first.title, exact: true })).toBeVisible();

  // Unsaved author notes in the same panel are also guarded on chat switch.
  if (!(await panel.isVisible())) await direct.click();
  await panel.getByRole('tab', { name: '작가 노트' }).click();
  await panel.getByRole('textbox', { name: /작가 노트/ }).fill('비 오는 날에는 창문을 닫아 둔다.');
  await choose(second.title);
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '초안 버리고 이동' }).click();
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  if (!(await panel.isVisible())) await direct.click();
  await narrative.click();
  await expect(form).toHaveCount(0);
});

test('Directing keeps narrative drafts across tabs, saves new records onto new scenes, and guards stale edits', async ({
  page,
  request,
}) => {
  const work = createEmptyNativeWork();
  work.premiseMd = '항구의 서점에 편지 한 통이 도착한다.';
  const content = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: `관계와 사건 ${Date.now()}`,
    description: work.premiseMd,
    work,
  });
  const createCharacter = async (slug: string, name: string) => {
    const result = await apiJson<{ entity: { id: string } }>(
      request,
      'POST',
      `/api/content/${content.id}/narrative-entities`,
      { slug, name, kind: 'character', summaryMd: '서점의 손님' }
    );
    return result.entity.id;
  };
  const fromEntityId = await createCharacter('seoha', '서하');
  const toEntityId = await createCharacter('yujin', '유진');
  const { relation } = await apiJson<{ relation: { id: string } }>(
    request,
    'POST',
    `/api/content/${content.id}/narrative-relations`,
    {
      fromEntityId,
      toEntityId,
      relationKind: '친구',
      direction: 'directed',
      summaryMd: '오랜 친구',
    }
  );
  const chat = await apiJson<{ id: string }>(request, 'POST', '/api/chats', {
    title: '서점의 편지',
    botId: content.id,
  });
  const ledger = `/api/chats/${chat.id}/narrative-ledger`;
  const metadata = {
    factType: 'relationship',
    relationship: {
      relationId: relation.id,
      state: 'inactive',
      summaryMd: '두 사람은 연락을 끊었다.',
      voiceHintMd: '이름 대신 성으로 부른다.',
    },
    evidenceQuote: '다시는 오지 않을게.',
    visibility: { kind: 'author-only' },
  };
  await apiJson(request, 'POST', `${ledger}/events`, {
    sourceId: null,
    kind: 'fact',
    op: 'assert',
    status: 'confirmed',
    payload: { kind: 'fact', ...metadata, textMd: '둘은 절교햇다.' },
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);
  await page.getByTestId('directing-panel-button').click();
  const panel = page.getByTestId('directing-panel');
  const narrative = panel.getByRole('tab', { name: /^서사 상태/ });
  const notes = panel.getByRole('tab', { name: '작가 노트' });
  await narrative.click();
  const fact = panel.getByTestId('ledger-fact-item');
  await fact.getByRole('button', { name: '수정' }).click();
  const textMd = '둘은 절교했다.';
  await fact.locator('textarea').fill(textMd);
  await notes.click();
  await expect(fact).toBeHidden();
  await narrative.click();
  await expect(fact.locator('textarea')).toHaveValue(textMd);
  await fact.getByRole('button', { name: '저장' }).click();
  await expect(fact.locator('.narrative-ledger-card-text')).toHaveText(textMd);
  const { state } = await apiJson<{ state: ReplayedNarrativeState }>(request, 'GET', ledger);
  expect(state.facts).toMatchObject([{ ...metadata, textMd }]);

  // A new-record draft follows a newly generated scene smoothly and saves without copy-paste friction.
  await panel.getByTestId('narrative-add-trigger').click();
  const form = panel.getByTestId('narrative-add-form');
  const draft = form.getByRole('textbox', { name: '내용', exact: true });
  await draft.fill('편지를 우체통에 넣었다.');
  await notes.click();
  await sendPromptAndWait(page, request, '서점에 들어간다.');
  await narrative.click();
  await expect(draft).toHaveValue('편지를 우체통에 넣었다.');
  await expect(form.getByRole('button', { name: '기록 저장' })).toBeEnabled();
  await form.getByRole('button', { name: '기록 저장' }).click();
  await expect(form).toHaveCount(0);
  await expect(panel.getByTestId('ledger-fact-item')).toContainText(['편지를 우체통에 넣었다.']);

  // Editing an existing fact across a new scene holds the prior snapshot, keeps inline cancel enabled, and lets the user return.
  const firstFact = panel.getByTestId('ledger-fact-item').first();
  await firstFact.getByRole('button', { name: '수정' }).click();
  await firstFact.locator('textarea').fill('이전 장면에서 수정하던 내용');
  await sendPromptAndWait(page, request, '편지를 꺼내 읽는다.');
  await expect(firstFact.getByRole('button', { name: '저장' })).toBeDisabled();
  await expect(firstFact.getByRole('button', { name: '취소' })).toBeEnabled();
  await firstFact.getByRole('button', { name: '취소' }).click();
  await expect(panel.getByRole('button', { name: '초안 버리고 현재 장면 보기' })).toHaveCount(0);
});

test('Native Work Turn-0 authored opening shows dismissible work controls banner, hides on Turn 1, and skips frameless launchers', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const proseWork = createEmptyNativeWork();
  proseWork.premiseMd = '안개 낀 항구에서 시작되는 추리 소설.';
  proseWork.worldMd = '1890년대 항구 도시.';
  proseWork.openings = [
    {
      id: 'opening-harbor',
      title: '안개 낀 부두의 전보',
      textMd: '가스등 불빛 아래로 짙은 안개가 밀려들었다. 부두 끝에서 급한 발걸음 소리가 들려왔다.',
    },
  ];
  proseWork.defaultOpeningId = 'opening-harbor';
  proseWork.controls = [
    {
      id: 'pace',
      type: 'select',
      label: '수사 전개 분위기',
      default: 'classic',
      options: [
        { id: 'classic', label: '고전 회고록', intent: '차분한 관찰 위주로 전개한다.' },
        { id: 'urgent', label: '긴박한 추적', intent: '속도감 있게 단서를 쫓는다.' },
      ],
    },
    {
      id: 'fog',
      type: 'boolean',
      label: '런던 해무 강조',
      default: true,
      intent: '짙은 안개와 가스등 묘사를 강조한다.',
    },
  ];

  const createdProse = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: `경량 오프닝 배너 테스트 ${suffix}`,
    description: '0턴 작품 설정 배너 E2E 검증용',
    work: proseWork,
  });

  // 1. Authored opening chat at Turn 0 shows banner and opens DirectingPanel work tab
  const chatA = await apiJson<{ id: string }>(request, 'POST', '/api/chats', {
    title: `배너 채팅 A ${suffix}`,
    botId: createdProse.id,
    nativeStart: {
      packageRevision: createdProse.revision,
      startId: 'opening-harbor',
      idempotencyKey: `banner-chat-a-${suffix}`,
    },
  });

  let controlReads = 0;
  page.on('request', (req) => {
    if (req.method() === 'GET' && req.url().endsWith(`/chats/${chatA.id}/work-controls`))
      controlReads++;
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chatA.id}`);

  const banner = page.getByTestId('work-controls-turn0-banner');
  await expect(banner).toBeVisible();
  const openSettings = banner.getByRole('button', { name: '작품 설정 열기' });
  await expect(openSettings).toHaveAccessibleDescription('수사 전개 분위기 외 1개');
  await expect(openSettings.getByTitle('수사 전개 분위기, 런던 해무 강조')).toBeVisible();

  // Mobile layout check while Turn-0 banner is visible
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(banner).toBeVisible();
  expect((await banner.boundingBox())!.height).toBeLessThan(72);
  for (const button of [openSettings, banner.getByTestId('work-controls-banner-dismiss')]) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(mobileOverflow).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 320, height: 844 });
  await openSettings.click();
  const workTab = page.getByTestId('directing-panel').getByTestId('work-controls-tab');
  await expect(workTab).toBeVisible();
  const tabs = page.getByRole('tablist', { name: '디렉팅 항목' }).getByRole('tab');
  await expect(tabs).toHaveCount(4);
  expect(
    await tabs.evaluateAll((buttons) =>
      buttons.every((button) => button.scrollWidth <= button.clientWidth + 1)
    )
  ).toBe(true);
  expect(controlReads).toBe(1);

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await workTab.getByTestId('work-field-pace-option-urgent').click();
  await workTab.getByTestId('work-controls-apply').click();
  await expect(openSettings).toHaveAccessibleDescription('수사 전개 분위기: 긴박한 추적');

  // Dismissing hides banner and persists across reload
  await banner.getByTestId('work-controls-banner-dismiss').click();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('source')).toHaveCount(1);
  await expect(page.getByTestId('work-controls-turn0-banner')).toHaveCount(0);

  // 2. Fresh chat hides banner automatically once Turn 1 is generated
  const chatB = await apiJson<{ id: string }>(request, 'POST', '/api/chats', {
    title: `배너 채팅 B ${suffix}`,
    botId: createdProse.id,
    nativeStart: {
      packageRevision: createdProse.revision,
      startId: 'opening-harbor',
      idempotencyKey: `banner-chat-b-${suffix}`,
    },
  });
  await page.goto(`/?chat=${chatB.id}`);
  await expect(page.getByTestId('work-controls-turn0-banner')).toBeVisible();
  await sendPromptAndWait(page, request, '부두 끝으로 걸어가 전보의 발신인을 확인한다.');
  await expect(page.getByTestId('source')).toHaveCount(2);
  await expect(page.getByTestId('work-controls-turn0-banner')).toHaveCount(0);

  // 3. Frameless Turn-0 launcher work does NOT show redundant Turn-0 controls banner
  const launcherWork = createEmptyNativeWork();
  launcherWork.premiseMd = '전용 0턴 런처 작품.';
  launcherWork.worldMd = '런처 테스트.';
  launcherWork.views = [
    {
      tag: 'boot-launcher',
      title: '시작 런처',
      placement: 'block',
      frameless: true,
      includeInPrompt: false,
    },
  ];
  launcherWork.scripts = {
    entry: 'main.js',
    modules: [
      {
        id: 'main.js',
        language: 'js',
        source:
          'export function renderView() { return { html: "<div class=\\"launcher\\">전용 런처</div>" }; }',
      },
    ],
  };
  launcherWork.openings = [
    {
      id: 'opening-launcher',
      title: '전용 런처',
      textMd: '<ui:boot-launcher />',
    },
  ];
  launcherWork.defaultOpeningId = 'opening-launcher';
  launcherWork.controls = proseWork.controls;

  const createdLauncher = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: `프레임리스 런처 배너 제외 테스트 ${suffix}`,
    description: '전용 런처 0턴 배너 제외 검증용',
    work: launcherWork,
  });
  const chatC = await apiJson<{ id: string }>(request, 'POST', '/api/chats', {
    title: `런처 채팅 ${suffix}`,
    botId: createdLauncher.id,
    nativeStart: {
      packageRevision: createdLauncher.revision,
      startId: 'opening-launcher',
      idempotencyKey: `banner-chat-c-${suffix}`,
    },
  });
  await page.goto(`/?chat=${chatC.id}`);
  await expect(page.getByTestId('source')).toHaveCount(1);
  await expect(page.getByTestId('work-controls-turn0-banner')).toHaveCount(0);
});
