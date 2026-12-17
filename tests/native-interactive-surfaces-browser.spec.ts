import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';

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

async function openLibrary(page: Page) {
  const library = page.getByTestId('library-panel');
  if (!(await library.isVisible().catch(() => false))) {
    const libraryBtn = page.getByRole('button', { name: '서재', exact: true });
    if (await libraryBtn.isVisible().catch(() => false)) {
      await libraryBtn.click();
    } else {
      await page.goto('/');
    }
  }
  await expect(library).toBeVisible();
  return library;
}

async function openWorkNewStory(page: Page, title: string) {
  const library = await openLibrary(page);
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const card = library.locator('.library-card', { hasText: title }).first();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: /새 채팅/ }).click();
  const form = page.locator('form.new-story');
  await expect(form).toBeVisible();
  return form;
}

async function ensureStoryUiSwitchOn(form: ReturnType<Page['locator']>) {
  const storyUiHint = form.getByTestId('new-story-work-story-ui');
  if (await storyUiHint.isVisible().catch(() => false)) {
    const toggle = storyUiHint.getByRole('switch', { name: '이야기 UI' });
    if (!(await toggle.isChecked())) {
      await toggle.click();
      await expect(toggle).toBeChecked();
    }
  }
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
      { timeout: 15_000 }
    )
    .toBe('completed');
  await expect
    .poll(async () => page.getByTestId('source').count(), { timeout: 15_000 })
    .toBeGreaterThan(beforeCount);
}

test('PR 4: uimori.prefillComposer draft protection, uimori.openPanel, unsupported/dynamic rejection, past-scene read-only guard, and collapsed top pin dock (desktop & mobile)', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const workTitle = `안전 인터랙티브 테스트 ${suffix}`;
  const noControlsTitle = `컨트롤 없음 테스트 ${suffix}`;

  const starterPin = `<a2ui>
$/_uimori/pin = "starter"
root = Frame(Column([
  Text("시작 보드 안내", variant="title"),
  Button(Text("시작 초안 버튼"), action=Event("uimori.prefillComposer", {text: "시작 보드에서는 실행되지 않아야 함"}))
]), "시작 현황", subtitle="읽기 전용", kind="system")
</a2ui>`;

  const openingText = `별관 2층 창가 너머로 저녁 노을이 번지고 있었다.

<a2ui>
$/_uimori/pin = "status"
$/meta = {loc: "별관 2층 · 저녁"}
root = Frame(Column([
  Stat("단서", "3건", tone="accent"),
  Button(Text("패널에서 노트 열기"), action=Event("uimori.openPanel", {panel: "notes"}))
]), "탐사 현황", subtitle=$/meta/loc, kind="system")
</a2ui>

<a2ui>
$/_uimori/pin = "clues"
root = Frame(Column([
  Text("낡은 열쇠와 쪽지", variant="body")
]), "단서 수첩", subtitle="열쇠 확보", kind="note")
</a2ui>

<a2ui>
$/bad = "동적 값"
root = Frame(Column([
  Text("행동 제안", variant="title"),
  Row([
    Button(Text("창문 밖 살피기"), action=Event("uimori.prefillComposer", {text: "창문 커튼을 살짝 젖혀 골목 아래를 내려다본다."})),
    Button(Text("작품 설정 열기"), action=Event("uimori.openPanel", {panel: "work"})),
    Button(Text("작가 노트 열기"), action=Event("uimori.openPanel", {panel: "notes"})),
    Button(Text("현황판 열기"), action=Event("uimori.openPanel", {panel: "pinned"})),
    Button(Text("미지원 호스트 동작"), action=Event("uimori.setControl", {id: "tone", value: "warm"})),
    Button(Text("동적 바인딩 차단"), action=Event("uimori.prefillComposer", {text: $/bad}))
  ])
]), "현장 선택", kind="panel")
</a2ui>`;

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '별관 동아리실의 조용한 미스터리.';
  work.worldMd = '학교 뒤편 별관.';
  work.controls = [
    {
      id: 'tone',
      type: 'select',
      label: '분위기',
      default: 'auto',
      options: [
        { id: 'auto', label: '자연스럽게' },
        { id: 'warm', label: '차분하게', intent: '차분하고 여유로운 호흡으로 전개한다.' },
      ],
    },
  ];
  work.openings = [{ id: 'ep-1', title: '별관의 저녁', textMd: openingText }];
  work.presentation = {
    storyUi: {
      guideMd: '필요한 경우에만 정적 호스트 액션을 제안한다.',
      starterPins: [starterPin],
    },
  };

  const createdWork = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: workTitle,
    description: 'PR 4 브라우저 회귀 테스트 작품',
    work,
  });

  // Also create a Native Work WITHOUT controls to verify graceful openPanel("work") notice
  const noControlsWork = createEmptyNativeWork('roleplay');
  noControlsWork.premiseMd = '컨트롤 없는 작품.';
  noControlsWork.openings = [
    {
      id: 'ep-nc',
      title: '단순 시작',
      textMd: `조용한 복도였다.\n\n<a2ui>\nroot = Frame(Column([\n  Button(Text("없는 작품 탭 요청"), action=Event("uimori.openPanel", {panel: "work"}))\n]), "안내", kind="panel")\n</a2ui>`,
    },
  ];
  noControlsWork.presentation = {
    storyUi: { guideMd: '간단 가이드' },
  };
  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: noControlsTitle,
    description: '컨트롤 없음 테스트',
    work: noControlsWork,
  });

  // Track all paid action / run network requests
  const paidRequests: string[] = [];
  let allowRunRequests = false;
  page.on('request', (req) => {
    if (req.method() !== 'POST') return;
    if (/\/api\/chats\/[^/]+\/story-ui\/actions$/.test(req.url())) {
      paidRequests.push(`ACTION ${req.url()}`);
    }
    if (!allowRunRequests && /\/api\/chats\/[^/]+\/runs$/.test(req.url())) {
      paidRequests.push(`RUN ${req.url()}`);
    }
  });

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');

  // Create chat with Story UI enabled
  const form = await openWorkNewStory(page, workTitle);
  await ensureStoryUiSwitchOn(form);
  const createChatRes = page.waitForResponse(
    (r) => /\/api\/chats$/.test(r.url()) && r.request().method() === 'POST'
  );
  await form.getByRole('button', { name: '채팅 만들기' }).click();
  const chatCreated = (await (await createChatRes).json()) as { id: string };
  expect(chatCreated.id).toBeTruthy();

  const firstScene = page.getByTestId('source').first();
  await expect(firstScene).toBeVisible();
  const composer = page.getByLabel('다음 장면 요청');
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue('');

  // 1. uimori.prefillComposer on EMPTY composer -> fills & focuses immediately, ZERO auto-send, ZERO paid calls!
  await firstScene.getByRole('button', { name: '창문 밖 살피기' }).click();
  await expect(composer).toHaveValue('창문 커튼을 살짝 젖혀 골목 아래를 내려다본다.');
  await expect(composer).toBeFocused();
  await expect(firstScene.getByTestId('story-ui-host-notice')).toContainText(
    '입력창에 초안을 채웠어요'
  );
  await expect(firstScene.getByRole('button', { name: '보내기', exact: true })).toHaveCount(0);
  expect(paidRequests).toEqual([]);

  // 2. uimori.prefillComposer on NON-EMPTY composer -> draft protection (NEVER silent overwrite!)
  await composer.fill('기존 초안 문장.');
  await firstScene.getByRole('button', { name: '창문 밖 살피기' }).click();
  const prefillPrompt = firstScene.getByTestId('story-ui-prefill-prompt');
  await expect(prefillPrompt).toBeVisible();
  await expect(composer).toHaveValue('기존 초안 문장.');

  // 2a. Cancel preserves draft untouched
  await prefillPrompt.getByTestId('story-ui-prefill-cancel').click();
  await expect(prefillPrompt).toBeHidden();
  await expect(composer).toHaveValue('기존 초안 문장.');

  // 2b. Insert appends after existing draft with blank line separator
  await firstScene.getByRole('button', { name: '창문 밖 살피기' }).click();
  await expect(prefillPrompt).toBeVisible();
  await prefillPrompt.getByTestId('story-ui-prefill-insert').click();
  await expect(prefillPrompt).toBeHidden();
  await expect(composer).toHaveValue(
    '기존 초안 문장.\n\n창문 커튼을 살짝 젖혀 골목 아래를 내려다본다.'
  );

  // 2c. Replace overwrites draft only after explicit confirmation
  await firstScene.getByRole('button', { name: '창문 밖 살피기' }).click();
  await expect(prefillPrompt).toBeVisible();
  await prefillPrompt.getByTestId('story-ui-prefill-replace').click();
  await expect(prefillPrompt).toBeHidden();
  await expect(composer).toHaveValue('창문 커튼을 살짝 젖혀 골목 아래를 내려다본다.');
  await composer.fill('');

  // 3. uimori.openPanel opens DirectingPanel directly on requested tab (work / notes / pinned)
  const panel = page.getByTestId('directing-panel');
  await firstScene.getByRole('button', { name: '작품 설정 열기' }).click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('tab', { name: '작품', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  await firstScene.getByRole('button', { name: '작가 노트 열기' }).click();
  await expect(panel.getByRole('tab', { name: '작가 노트', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  await firstScene.getByRole('button', { name: '현황판 열기' }).click();
  await expect(panel.getByRole('tab', { name: /현황판/ })).toHaveAttribute('aria-selected', 'true');

  // 4. Unsupported uimori.* & dynamic binding rejected cleanly with ZERO paid action bar or network call
  await firstScene.getByRole('button', { name: '미지원 호스트 동작' }).click();
  await expect(firstScene.getByTestId('story-ui-host-notice')).toContainText(
    '지원하지 않는 화면 동작이에요.'
  );
  await expect(firstScene.getByRole('button', { name: '보내기', exact: true })).toHaveCount(0);

  await firstScene.getByRole('button', { name: '동적 바인딩 차단' }).click();
  await expect(firstScene.getByTestId('story-ui-host-notice')).toContainText(
    '지원하지 않는 화면 동작이에요.'
  );
  expect(paidRequests).toEqual([]);

  // 5. Starter pin inside DirectingPanel remains strictly read-only for uimori.prefillComposer too
  await panel.getByRole('tab', { name: '시작 현황' }).click();
  await panel.getByRole('button', { name: '시작 초안 버튼' }).click();
  await expect(panel.getByTestId('story-ui-host-notice')).toContainText(
    '시작 현황판은 읽기 전용이에요.'
  );
  await expect(composer).toHaveValue('');

  // 6. Collapsed Top Pin Dock: dock "탐사 현황" (dynamic @path subtitle "별관 2층 · 저녁"), reload persistence, click-to-open slot, mobile responsiveness & Story UI OFF hiding
  await panel.getByRole('tab', { name: '탐사 현황' }).click();
  const dockToggle = panel.getByTestId('pin-dock-toggle');
  await expect(dockToggle).toContainText('상단에 축약 고정');
  await dockToggle.click();
  await expect(dockToggle).toContainText('상단 고정 해제');

  // Switch panel to another slot & close panel so we can prove dock click jumps straight back to "status"!
  await panel.getByRole('tab', { name: '단서 수첩' }).click();
  await panel.getByRole('button', { name: '디렉팅 보드 닫기' }).click();
  await expect(panel).toBeHidden();

  const dock = page.getByTestId('pinned-board-dock');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('탐사 현황');
  await expect(dock).toContainText('별관 2층 · 저녁');

  // Persist across full page reload (localStorage per chat)
  await page.reload();
  await expect(page.getByTestId('pinned-board-dock')).toBeVisible();
  await expect(page.getByTestId('pinned-board-dock')).toContainText('탐사 현황');
  await expect(page.getByTestId('pinned-board-dock')).toContainText('별관 2층 · 저녁');

  // Clicking the top dock opens DirectingPanel('pinned', 'status')
  await page.getByTestId('pinned-board-dock-trigger').click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('tab', { name: /현황판/ })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByRole('tab', { name: '탐사 현황' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await panel.getByRole('button', { name: '디렉팅 보드 닫기' }).click();

  // Mobile viewport layout check (375x844) — dock visible, crisp 1-line, zero horizontal overflow
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(page.getByTestId('pinned-board-dock')).toBeVisible();
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
  );
  expect(mobileOverflow).toBe(false);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });

  // Verify dock preference NEVER leaks into prompt preview
  const preview = await apiJson<Record<string, unknown>>(
    request,
    'POST',
    `/api/chats/${chatCreated.id}/request-preview`,
    { request: '창밖을 바라본다.' }
  );
  expect(JSON.stringify(preview)).not.toContain('pinned-board-dock');
  expect(JSON.stringify(preview)).not.toContain('dockedPinSlot');

  // Turn Story UI OFF -> dock hides AND host action buttons become strictly read-only
  const chatBeforeOff = await apiJson<{
    chat: { id: string; settingsRevision: number; settings: Record<string, unknown> };
  }>(request, 'GET', `/api/chats/${chatCreated.id}`);
  await apiJson(request, 'PATCH', `/api/chats/${chatCreated.id}/settings`, {
    ...chatBeforeOff.chat.settings,
    expectedSettingsRevision: chatBeforeOff.chat.settingsRevision,
    storyUi: false,
  });
  await expect(page.getByTestId('pinned-board-dock')).toBeHidden();
  await page.getByTestId('source').first().getByRole('button', { name: '창문 밖 살피기' }).click();
  await expect(
    page.getByTestId('source').first().getByTestId('story-ui-host-notice')
  ).toContainText('이 채팅에서 이야기 UI가 꺼져 있어요.');
  await expect(composer).toHaveValue('');

  // Turn Story UI back ON -> dock returns, then close button undocks cleanly
  const chatBeforeOn = await apiJson<{
    chat: { id: string; settingsRevision: number; settings: Record<string, unknown> };
  }>(request, 'GET', `/api/chats/${chatCreated.id}`);
  await apiJson(request, 'PATCH', `/api/chats/${chatCreated.id}/settings`, {
    ...chatBeforeOn.chat.settings,
    expectedSettingsRevision: chatBeforeOn.chat.settingsRevision,
    storyUi: true,
  });
  await expect(page.getByTestId('pinned-board-dock')).toBeVisible();
  await page.getByTestId('pinned-board-dock-close').click();
  await expect(page.getByTestId('pinned-board-dock')).toBeHidden();

  // 7. Generate Scene 2 (using local fixture provider) -> Scene 1 becomes past scene & strictly read-only!
  expect(paidRequests).toEqual([]);
  allowRunRequests = true;
  await sendPromptAndWait(page, request, '다음 장면으로 진행한다.');
  allowRunRequests = false;
  expect(await page.getByTestId('source').count()).toBeGreaterThanOrEqual(2);
  await expect(composer).toHaveValue('');

  const pastScene = page.getByTestId('source').first();
  await pastScene.getByRole('button', { name: '창문 밖 살피기' }).click();
  await expect(pastScene.getByTestId('story-ui-host-notice')).toContainText(
    '이 장면에서 분기한 뒤 선택할 수 있어요.'
  );
  await expect(composer).toHaveValue('');
  expect(paidRequests).toEqual([]);

  // 8. Work without controls: Event("uimori.openPanel", { panel: "work" }) shows clean notice without crashing
  const ncForm = await openWorkNewStory(page, noControlsTitle);
  await ensureStoryUiSwitchOn(ncForm);
  const ncCreate = page.waitForResponse(
    (r) => /\/api\/chats$/.test(r.url()) && r.request().method() === 'POST'
  );
  await ncForm.getByRole('button', { name: '채팅 만들기' }).click();
  await ncCreate;
  const ncScene = page.getByTestId('source').first();
  await expect(ncScene).toBeVisible();
  await ncScene.getByRole('button', { name: '없는 작품 탭 요청' }).click();
  await expect(ncScene.getByTestId('story-ui-host-notice')).toContainText(
    '이 작품에는 조절할 작품 설정이 없어요.'
  );
  expect(paidRequests).toEqual([]);
  expect(createdWork.id).toBeTruthy();
});
