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

test('Native Work Start Setup wizard, random seed, blank-start summary card, DirectingPanel work tab, TurnFrameBar shortcut, rewind rollback, mobile layout, and Studio editor', async ({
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
  simWork.startSetup = {
    title: '세계 시드 설정',
    description: '비워 두고 바로 첫 문장을 입력해도 출발해요.',
    controlIds: ['genre', 'tone', 'slow_burn', 'motifs', 'weird_rule'],
    allowBlankStart: true,
    presets: [
      {
        id: 'midnight_store',
        title: '심야 골목 편의점',
        summary: '자정 직전 1분, 잊힌 약속이 손님으로 들어오는 심야 편의점',
        openingId: null,
        values: {
          genre: 'urban-fantasy',
          tone: 'black-comic',
          slow_burn: true,
          motifs: ['rain'],
          weird_rule: '밤 11시 59분에서 자정 사이 딱 1분 동안 잊힌 약속들이 손님으로 찾아온다.',
        },
      },
      {
        id: 'fog_harbor',
        title: '안개 등대 항구',
        summary: '오래된 편지가 파도에 실려 오는 항구 마을',
        openingId: null,
        values: {
          genre: 'high-fantasy',
          tone: 'warm',
          slow_burn: false,
          motifs: ['letters', 'coffee'],
          weird_rule: '밀물 때마다 누군가의 미완성 편지가 방파제에 닿는다.',
        },
      },
    ],
  };

  const createdWork = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: simTitle,
    description: '작품 옵션 E2E 검증용 샌드박스',
    work: simWork,
  });

  // 1. Desktop: NewStory shows startSetup wizard (never skipped by quickStart!)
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
  const setupSection = newStoryForm.getByTestId('work-setup-section');
  await expect(setupSection).toBeVisible();
  await expect(setupSection).toContainText('세계 시드 설정');

  // 2. Local random seed picker works without immediate repeats (with 2 presets, two clicks must select different presets!)
  const randomButton = setupSection.getByTestId('work-setup-random-seed');
  await randomButton.click();
  const selected1 = await setupSection
    .locator('.work-setup-preset-card[data-selected="true"]')
    .getAttribute('data-testid');
  expect(selected1).toBeTruthy();
  await randomButton.click();
  const selected2 = await setupSection
    .locator('.work-setup-preset-card[data-selected="true"]')
    .getAttribute('data-testid');
  expect(selected2).toBeTruthy();
  expect(selected2).not.toBe(selected1);

  // 3. Test custom select text ({ customText }) typed character-by-character with spaces (P1-1), multi, text, and atomic submit
  await setupSection.getByTestId('work-field-genre-custom-trigger').click();
  const customGenreInput = setupSection.getByTestId('work-field-genre-custom-input');
  await customGenreInput.pressSequentially('스팀펑크 조선');
  await expect(customGenreInput).toHaveValue('스팀펑크 조선');
  await setupSection.getByTestId('work-field-tone-option-warm').click();
  await setupSection
    .getByTestId('work-field-weird_rule')
    .locator('textarea')
    .fill('자정 종이 13번 울린다.');
  await newStoryForm.getByRole('button', { name: '채팅 만들기' }).click();

  // 4. Blank-start chat shows WorkStartSummaryCard with ZERO fake assistant messages!
  const summaryCard = page.getByTestId('work-start-summary-card');
  await expect(summaryCard).toBeVisible();
  await expect(summaryCard).toContainText('이번 세계의 시작 조건');
  await expect(summaryCard).toContainText('스팀펑크 조선');
  await expect(summaryCard).toContainText('자정 종이 13번 울린다.');
  await expect(page.getByTestId('source')).toHaveCount(0);

  // 5. TurnFrameBar '작품' shortcut opens DirectingPanel directly on the '작품' tab (Trap #6)
  const workTrigger = page.getByTestId('turn-frame-work-trigger');
  await expect(workTrigger).toBeVisible();
  await workTrigger.click();
  const directingPanel = page.getByTestId('directing-panel');
  await expect(directingPanel).toBeVisible();
  const workTab = directingPanel.getByTestId('work-controls-tab');
  await expect(workTab).toBeVisible();

  // P1-2: Unsaved Work Controls draft survives tab switches (작품 -> 작가 노트 -> 현황판 -> 작품)
  // AND new scene inheriting identical values does NOT flash a false conflict banner!
  await workTab.getByTestId('work-field-tone-option-black-comic').click();
  await workTab.getByTestId('work-field-genre-custom-trigger').click();
  const panelCustomInput = workTab.getByTestId('work-field-genre-custom-input');
  await panelCustomInput.clear();
  await panelCustomInput.pressSequentially('안개 낀 조선');
  await expect(panelCustomInput).toHaveValue('안개 낀 조선');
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
  await expect(summaryCard).toContainText('블랙코미디');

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

  // 8. Blank-start button in NewStory creates 0-scene default chat directly + mobile overflow check
  await page.getByRole('button', { name: '서재', exact: true }).click();
  await expect(library).toBeVisible();
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(simTitle);
  const mobileCard = library.locator('.library-card', { hasText: simTitle }).first();
  await expect(mobileCard).toBeVisible();
  await mobileCard.getByRole('button', { name: /새 채팅/ }).click();
  await expect(newStoryForm.getByTestId('work-setup-section')).toBeVisible();
  const mobileOverflow = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[open]') as HTMLElement | null;
    const fields = dialog?.querySelector('.new-story-fields') as HTMLElement | null;
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      fieldsOverflow: fields ? fields.scrollWidth - fields.clientWidth : 0,
    };
  });
  expect(mobileOverflow.docOverflow).toBeLessThanOrEqual(1);
  expect(mobileOverflow.fieldsOverflow).toBeLessThanOrEqual(1);

  await newStoryForm.getByTestId('work-setup-blank-start').click();
  await expect(page.getByTestId('work-start-summary-card')).toBeVisible();
  await expect(page.getByTestId('work-start-summary-card')).toContainText(
    '기본 설정으로 시작했어요'
  );
  await expect(page.getByTestId('source')).toHaveCount(0);

  // 9. Studio '작품 옵션' section: P1-1 space-preserving optional inputs + P1-5 stable option ID typing & preset cascade + save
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

  // P1-1: Studio optional input preserves spaces while typing character-by-character
  const toneCard = controlsEditor.getByTestId('native-control-card-tone');
  const toneDescInput = toneCard.getByLabel('설명 (선택)');
  await toneDescInput.click();
  await toneDescInput.pressSequentially('분위기 선택 안내');
  await expect(toneDescInput).toHaveValue('분위기 선택 안내');

  // P1-5: Typing into option ID input keeps focus (no per-keystroke remount) and cascades into startSetup presets!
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
      const preset2Tone = latest.work.startSetup?.presets?.find(
        (preset) => preset.id === 'fog_harbor'
      )?.values.tone;
      return { count: latest.work.controls?.length ?? 0, preset2Tone };
    })
    .toEqual({ count: 6, preset2Tone: 'warm_v2' });
});
