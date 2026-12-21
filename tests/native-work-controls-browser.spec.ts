import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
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

  const simWork = createEmptyNativeWork('roleplay');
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
  await expect(summaryCard).toContainText('기본 설정으로 시작했어요');
  await expect(page.getByTestId('source')).toHaveCount(0);

  // 2. WorkStartSummaryCard '설정 바꾸기' shortcut opens DirectingPanel directly on the '작품' tab
  const workTrigger = summaryCard.getByTestId('work-start-summary-edit');
  await expect(workTrigger).toBeVisible();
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

test('DirectingPanel preserves unsaved drafts across tab switches, chat switches, and browser reload', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '디렉팅 초안 유지 테스트 작품.';
  work.worldMd = '안개 낀 항구 도시.';
  work.defaultOpeningId = null;
  work.openings = [];
  work.controls = [
    {
      id: 'genre',
      type: 'select',
      label: '장르',
      default: 'open',
      options: [
        { id: 'open', label: '기본' },
        { id: 'noir', label: '누아르' },
      ],
    },
  ];

  const createdWork = await apiJson<Content>(request, 'POST', '/api/content', {
    title: `디렉팅 초안 테스트 ${suffix}`,
    format: NATIVE_WORK_FORMAT,
    work,
  });

  const chatA = await apiJson<{ id: string }>(request, 'POST', '/api/chats', {
    botId: createdWork.id,
    title: `초안 채팅 A ${suffix}`,
  });
  const chatB = await apiJson<{ id: string }>(request, 'POST', '/api/chats', {
    botId: createdWork.id,
    title: `초안 채팅 B ${suffix}`,
  });

  await apiJson(request, 'POST', `/api/chats/${chatA.id}/narrative-ledger/events`, {
    sourceId: null,
    kind: 'fact',
    op: 'assert',
    status: 'confirmed',
    payload: {
      kind: 'fact',
      factType: 'event',
      textMd: '항구 창고에서 낡은 열쇠를 발견했다.',
      visibility: { kind: 'public' },
    },
  });

  let navDialogCount = 0;
  let reloadDialogCount = 0;
  let expectingReload = false;
  page.on('dialog', (dialog) => {
    if (expectingReload && dialog.type() === 'beforeunload') {
      reloadDialogCount++;
      void dialog.accept();
      return;
    }
    navDialogCount++;
    void dialog.dismiss();
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chatA.id}`);

  const openDirecting = async () => {
    const button = page.getByTestId('directing-panel-button');
    await expect(button).toBeVisible();
    if ((await button.getAttribute('aria-pressed')) !== 'true') {
      await button.click();
    }
    const panel = page.getByTestId('directing-panel');
    await expect(panel).toBeVisible();
    return panel;
  };

  const panel = await openDirecting();

  // 1. Author Note + Memory Note draft
  await panel.getByRole('tab', { name: /작가 노트/ }).click();
  const authorNoteBox = panel.getByLabel('채팅 작가 노트');
  await expect(authorNoteBox).toBeVisible();
  await authorNoteBox.fill('건조하고 절제된 1인칭 시점으로 전개.');

  const memoryDetails = panel.getByTestId('context-notes');
  await memoryDetails.locator('summary').click();
  await memoryDetails.getByRole('button', { name: '메모 추가' }).click();
  await memoryDetails.locator('textarea').fill('주인공은 오른쪽 손목에 흉터가 있다.');

  // 2. Work controls draft
  await panel.getByRole('tab', { name: /작품/ }).click();
  const workTab = panel.getByTestId('work-controls-tab');
  await expect(workTab).toBeVisible();
  await workTab.getByTestId('work-field-genre-option-noir').click();
  await expect(workTab.getByTestId('work-field-genre-option-noir')).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  // 3. Narrative inline edit draft
  await panel.getByRole('tab', { name: /서사 상태/ }).click();
  const narrativeTab = panel.getByTestId('narrative-state-tab');
  await expect(narrativeTab).toBeVisible();
  const factCard = narrativeTab.getByTestId('ledger-fact-item').first();
  await factCard.getByRole('button', { name: '수정' }).click();
  await factCard.locator('textarea').fill('항구 창고에서 은빛 열쇠를 발견했다.');

  // 4. Switch across all tabs (pinned -> notes -> work -> narrative) and verify zero data loss
  await panel.getByRole('tab', { name: /현황판/ }).click();
  await panel.getByRole('tab', { name: /작가 노트/ }).click();
  await expect(authorNoteBox).toHaveValue('건조하고 절제된 1인칭 시점으로 전개.');
  await expect(memoryDetails.locator('textarea')).toHaveValue(
    '주인공은 오른쪽 손목에 흉터가 있다.'
  );

  await panel.getByRole('tab', { name: /작품/ }).click();
  await expect(workTab.getByTestId('work-field-genre-option-noir')).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  await panel.getByRole('tab', { name: /서사 상태/ }).click();
  await expect(factCard.locator('textarea')).toHaveValue('항구 창고에서 은빛 열쇠를 발견했다.');

  // 5. Switch to chatB without any blocking popup, verify chatB is clean, then return to chatA
  await page.getByRole('button', { name: new RegExp(`초안 채팅 B ${suffix}`) }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('chat')).toBe(chatB.id);
  expect(navDialogCount).toBe(0);

  const panelB = await openDirecting();
  await panelB.getByRole('tab', { name: /작가 노트/ }).click();
  await expect(panelB.getByLabel('채팅 작가 노트')).toHaveValue('');

  await page.getByRole('button', { name: new RegExp(`초안 채팅 A ${suffix}`) }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('chat')).toBe(chatA.id);
  expect(navDialogCount).toBe(0);

  const panelA = await openDirecting();
  await expect(panelA.getByLabel('채팅 작가 노트')).toHaveValue(
    '건조하고 절제된 1인칭 시점으로 전개.'
  );
  await expect(panelA).toContainText('저장하지 않은 작가 노트 초안을 복원했어요.');
  await expect(panelA.getByTestId('context-notes').locator('textarea')).toHaveValue(
    '주인공은 오른쪽 손목에 흉터가 있다.'
  );
  await expect(panelA).toContainText('저장하지 않은 메모 초안을 복원했어요.');

  if (process.env.UIMORI_CAPTURE_DIRECTING_SHOTS === '1') {
    await page.screenshot({ path: '/tmp/directing-restored-notes.png' });
  }

  await panelA.getByRole('tab', { name: /작품/ }).click();
  await expect(panelA.getByTestId('work-field-genre-option-noir')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(panelA).toContainText('적용하지 않은 작품 설정 초안을 복원했어요.');

  if (process.env.UIMORI_CAPTURE_DIRECTING_SHOTS === '1') {
    await page.screenshot({ path: '/tmp/directing-restored-work.png' });
  }

  await panelA.getByRole('tab', { name: /서사 상태/ }).click();
  await expect(panelA.getByTestId('ledger-fact-item').first().locator('textarea')).toHaveValue(
    '항구 창고에서 은빛 열쇠를 발견했다.'
  );
  await expect(panelA).toContainText('저장하지 않은 서사 상태 편집 초안을 복원했어요.');

  if (process.env.UIMORI_CAPTURE_DIRECTING_SHOTS === '1') {
    await page.screenshot({ path: '/tmp/directing-restored-narrative.png' });
  }

  // 6. Browser reload triggers beforeunload guard and restores persisted drafts automatically
  expectingReload = true;
  await page.reload();
  expectingReload = false;
  expect(reloadDialogCount).toBeGreaterThanOrEqual(1);
  const panelReload = await openDirecting();
  await expect(panelReload.getByLabel('채팅 작가 노트')).toHaveValue(
    '건조하고 절제된 1인칭 시점으로 전개.'
  );
  await expect(panelReload).toContainText('저장하지 않은 작가 노트 초안을 복원했어요.');
  await expect(panelReload.getByTestId('context-notes').locator('textarea')).toHaveValue(
    '주인공은 오른쪽 손목에 흉터가 있다.'
  );

  // 7. Save Author Note, discard Memory Note, cancel Work Controls, cancel Narrative edit -> drafts clear
  await panelReload.getByRole('button', { name: '저장', exact: true }).click();
  await expect(panelReload).not.toContainText('저장하지 않은 작가 노트 초안을 복원했어요.');

  await panelReload
    .getByTestId('context-notes')
    .getByRole('button', { name: '초안 버리기' })
    .click();
  await expect(panelReload).not.toContainText('저장하지 않은 메모 초안을 복원했어요.');

  await panelReload.getByRole('tab', { name: /작품/ }).click();
  await panelReload.getByTestId('work-controls-cancel').click();
  await expect(panelReload).not.toContainText('적용하지 않은 작품 설정 초안을 복원했어요.');

  await panelReload.getByRole('tab', { name: /서사 상태/ }).click();
  await panelReload
    .getByTestId('narrative-state-tab')
    .getByRole('button', { name: '초안 버리기' })
    .click();
  await expect(panelReload).not.toContainText('저장하지 않은 서사 상태 편집 초안을 복원했어요.');

  // Reload again to confirm all drafts stay cleared
  await page.reload();
  const panelAfterClear = await openDirecting();
  await panelAfterClear.getByRole('tab', { name: /작가 노트/ }).click();
  await expect(panelAfterClear.getByLabel('채팅 작가 노트')).toHaveValue(
    '건조하고 절제된 1인칭 시점으로 전개.'
  );
  await expect(panelAfterClear).not.toContainText('저장하지 않은 작가 노트 초안을 복원했어요.');
  await expect(panelAfterClear).not.toContainText('저장하지 않은 메모 초안을 복원했어요.');
});
