import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import type { Chat } from '../core/types.js';
import { DESKTOP_HEIGHT, DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { fixtureTranscript, postFixtureChat } from './fixtures/chat.js';
import { selectEditorSection } from './ui-navigation.js';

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

async function assertNoDanglingAriaReferences(page: Page, contextLabel: string) {
  const issues = await page.evaluate(() => {
    const problems: string[] = [];
    const seenIds = new Map<string, number>();
    for (const el of document.querySelectorAll('[id]')) {
      const id = el.getAttribute('id') ?? '';
      if (!id) continue;
      seenIds.set(id, (seenIds.get(id) ?? 0) + 1);
    }
    for (const [id, count] of seenIds) {
      if (count > 1) problems.push(`duplicate id="${id}" (${count}x)`);
    }

    for (const tab of document.querySelectorAll<HTMLElement>('[role="tab"]')) {
      if (!tab.checkVisibility()) continue;
      const controls = tab.getAttribute('aria-controls');
      if (controls) {
        for (const targetId of controls.trim().split(/\s+/u)) {
          if (!document.getElementById(targetId)) {
            problems.push(
              `tab "${tab.textContent?.trim()}" has dangling aria-controls="${targetId}"`
            );
          }
        }
      }
    }

    for (const panel of document.querySelectorAll<HTMLElement>('[role="tabpanel"]')) {
      if (!panel.checkVisibility()) continue;
      const labelledBy = panel.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const labelId of labelledBy.trim().split(/\s+/u)) {
          if (!document.getElementById(labelId)) {
            problems.push(`tabpanel id="${panel.id}" has dangling aria-labelledby="${labelId}"`);
          }
        }
      }
    }

    for (const el of document.querySelectorAll<HTMLElement>('[aria-describedby]')) {
      if (!el.checkVisibility()) continue;
      const describedBy = el.getAttribute('aria-describedby') ?? '';
      for (const targetId of describedBy.trim().split(/\s+/u)) {
        if (targetId && !document.getElementById(targetId)) {
          problems.push(`element has dangling aria-describedby="${targetId}"`);
        }
      }
    }

    return problems;
  });

  expect(issues, `ARIA reference issues in ${contextLabel}`).toEqual([]);
}

test('workspace navigation tabs, side panels, directing sub-tabs, and tooltips satisfy WCAG tab and hover-popup semantics', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });

  const emptyRes = await postFixtureChat(request, { data: { title: '접근성 점검 채팅' } });
  const emptyChat = (await emptyRes.json()) as Chat;
  const transcript = await fixtureTranscript(request, emptyChat);
  const paragraphs = Array.from(
    { length: 120 },
    (_, i) => `관측 기록 ${i + 1}: 안개 낀 부두 너머로 등대 불빛이 천천히 회전했다.`
  );
  transcript.entries.push(
    { request: '첫 장면 시작', text: paragraphs.join('\n\n'), translation: null },
    {
      request: '두 번째 장면으로 이동',
      text: '두 번째 장면: 비가 그치고 새벽빛이 창문에 스며들었다.',
      translation: null,
    }
  );
  const { chat } = await apiJson<{ chat: Chat }>(request, 'POST', '/api/chats/import-transcript', {
    transcript,
    idempotencyKey: randomUUID(),
  });

  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('bot-navigation')).toBeVisible();

  // 1. NavigationModeTabs: verify valid aria-controls + role="tabpanel" in normal and helperExpanded states
  await assertNoDanglingAriaReferences(page, 'workspace initial');
  const navTablist = page.getByRole('tablist', { name: '사이드바 보기 방식' });
  const botsTab = navTablist.getByRole('tab', { name: '봇' });
  const helperTab = navTablist.getByRole('tab', { name: '도우미' });
  await expect(botsTab).toHaveAttribute('aria-selected', 'true');
  await expect(botsTab).toHaveAttribute('tabindex', '0');

  const modePanelId = await botsTab.getAttribute('aria-controls');
  expect(modePanelId).toBeTruthy();
  const modePanel = page.locator(`[id="${modePanelId!}"]`);
  await expect(modePanel).toHaveAttribute('role', 'tabpanel');
  await expect(modePanel).toHaveAttribute('aria-labelledby', (await botsTab.getAttribute('id'))!);

  // Switch to helperExpanded via helper tab and verify modePanelId stays mounted as role="tabpanel"
  await helperTab.click();
  await expect(helperTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#helper-panel')).toHaveAttribute('role', 'main');
  await expect(modePanel).toHaveAttribute('role', 'tabpanel');
  await expect(modePanel).toHaveAttribute('aria-labelledby', (await helperTab.getAttribute('id'))!);
  await assertNoDanglingAriaReferences(page, 'helperExpanded workspace');

  // Return to bots mode
  await botsTab.click();
  await expect(botsTab).toHaveAttribute('aria-selected', 'true');

  // 2. Directing panel & SidePanelTabs: verify role="tabpanel", aria-labelledby, arrow keys, and internal SegmentedTabs
  const directingBtn = page.getByTestId('directing-panel-button');
  await expect(directingBtn).toHaveAttribute('aria-describedby', /.+/u);

  // Hover directing button -> tooltip opens -> move pointer onto tooltip -> stays open -> Escape dismisses without moving focus
  const directingTooltipId = await directingBtn.getAttribute('aria-describedby');
  const directingTooltip = page.locator(`[id="${directingTooltipId!}"]`);
  await directingBtn.hover();
  await expect(directingTooltip).toBeVisible();
  const tooltipBox = (await directingTooltip.boundingBox())!;
  expect(tooltipBox).toBeTruthy();
  await page.mouse.move(tooltipBox.x + tooltipBox.width / 2, tooltipBox.y + tooltipBox.height / 2);
  await page.waitForTimeout(200);
  await expect(directingTooltip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(directingTooltip).toBeHidden();

  // Open directing side panel
  await directingBtn.click();
  const directingPanel = page.getByTestId('directing-panel');
  await expect(directingPanel).toBeVisible();
  await expect(directingPanel).toHaveAttribute('role', 'tabpanel');
  const directingSideTab = directingPanel.getByRole('tab', { name: '디렉팅' });
  const directingSideTabId = await directingSideTab.getAttribute('id');
  expect(directingSideTabId).toBeTruthy();
  await expect(directingPanel).toHaveAttribute('aria-labelledby', directingSideTabId!);
  await expect(directingSideTab).toHaveAttribute('aria-controls', 'directing-panel');

  // Check DirectingPanel internal SegmentedTabs linkage + keyboard navigation
  const directingSubTabs = directingPanel.getByRole('tablist', { name: '디렉팅 항목' });
  const pinnedTab = directingSubTabs.getByRole('tab', { name: /현황판/ });
  const narrativeTab = directingSubTabs.getByRole('tab', { name: /서사 상태/ });
  const notesTab = directingSubTabs.getByRole('tab', { name: '작가 노트' });
  await assertNoDanglingAriaReferences(page, 'directing panel initial tab');
  await pinnedTab.click();
  await expect(pinnedTab).toHaveAttribute('aria-selected', 'true');
  await expect(pinnedTab).toHaveAttribute('tabindex', '0');
  await expect(notesTab).toHaveAttribute('tabindex', '-1');
  await assertNoDanglingAriaReferences(page, 'directing panel pinned tab');

  await pinnedTab.focus();
  await page.keyboard.press('End');
  await expect(notesTab).toBeFocused();
  await expect(notesTab).toHaveAttribute('aria-selected', 'true');
  const notesPanelId = await notesTab.getAttribute('aria-controls');
  expect(notesPanelId).toBeTruthy();
  await expect(page.locator(`[id="${notesPanelId!}"]`)).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator(`[id="${notesPanelId!}"]`)).toHaveAttribute(
    'aria-labelledby',
    (await notesTab.getAttribute('id'))!
  );
  await page.keyboard.press('ArrowLeft');
  await expect(narrativeTab).toBeFocused();
  await expect(narrativeTab).toHaveAttribute('aria-selected', 'true');
  await assertNoDanglingAriaReferences(page, 'directing panel narrative tab');

  // 3. IconButton tooltip inside SidePanelHost: Escape dismisses tooltip WITHOUT closing the side panel,
  // and a second Escape closes the side panel!
  const closeDirectingBtn = directingPanel.getByRole('button', { name: '디렉팅 보드 닫기' });
  // When title === label on IconButton, aria-describedby should NOT duplicate the label
  await expect(closeDirectingBtn).not.toHaveAttribute('aria-describedby', /.+/u);
  const closeTooltip = closeDirectingBtn.locator('.ui-tooltip');
  await closeDirectingBtn.hover();
  await expect(closeTooltip).toBeVisible();
  const closeTooltipBox = (await closeTooltip.boundingBox())!;
  await page.mouse.move(
    closeTooltipBox.x + closeTooltipBox.width / 2,
    closeTooltipBox.y + closeTooltipBox.height / 2
  );
  await page.waitForTimeout(200);
  await expect(closeTooltip).toBeVisible();

  // First Escape closes only the tooltip, leaving directingPanel open
  await page.keyboard.press('Escape');
  await expect(closeTooltip).toBeHidden();
  await expect(directingPanel).toBeVisible();

  // Second Escape closes directingPanel
  await page.keyboard.press('Escape');
  await expect(directingPanel).toBeHidden();

  // 4. Reader SceneNavigator .scene-preview and SceneProgress .scene-progress-preview hover persistence & Escape dismissal
  // Navigate to the long first scene so the vertical progress rail is mounted
  const firstSceneMark = page.locator('.scene-mark').first();
  await expect(firstSceneMark).toBeVisible();
  const scenePreview = firstSceneMark.locator('.scene-preview');
  await firstSceneMark.hover();
  await expect(scenePreview).toBeVisible();
  const previewBox = (await scenePreview.boundingBox())!;
  await page.mouse.move(previewBox.x + previewBox.width / 2, previewBox.y + previewBox.height / 2);
  await page.waitForTimeout(200);
  await expect(scenePreview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(scenePreview).toBeHidden();

  // Click the first scene mark so the vertical progress rail renders for the 120-paragraph scene
  await firstSceneMark.click();
  await expect(firstSceneMark).toHaveAttribute('aria-current', 'location');
  const progressSlider = page.getByRole('slider', { name: '장면 안에서 이동' });
  await expect(progressSlider).toBeVisible();
  const sliderBox = (await progressSlider.boundingBox())!;
  expect(sliderBox).toBeTruthy();
  await page.mouse.move(sliderBox.x + sliderBox.width / 2, sliderBox.y + sliderBox.height / 2);
  const progressPreview = page.locator('.scene-progress-preview');
  await expect(progressPreview).toBeVisible();
  await expect(progressPreview).toContainText('관측 기록');
  const progressPreviewBox = (await progressPreview.boundingBox())!;
  await page.mouse.move(
    progressPreviewBox.x + progressPreviewBox.width / 2,
    progressPreviewBox.y + progressPreviewBox.height / 2
  );
  await page.waitForTimeout(200);
  await expect(progressPreview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(progressPreview).toBeHidden();
});

test('library studio EntityGraphEditor, NativeWorkViewsMediaPanel, and NativeWorkScriptsSubpanel expose linked accessible tabs', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });

  const work = createEmptyNativeWork('novel');
  work.premiseMd = '스튜디오 탭 접근성 점검용 작품.';
  work.views = [
    {
      tag: 'status-card',
      title: '상태 카드',
      placement: 'block',
      props: [{ name: 'title', type: 'string', default: '상태', translatable: true }],
      css: '.card { padding: 8px; }',
      includeInPrompt: true,
    },
    {
      tag: 'inventory-box',
      title: '소지품 상자',
      placement: 'block',
      props: [{ name: 'title', type: 'string', default: '소지품', translatable: true }],
      css: '.box { padding: 8px; }',
      includeInPrompt: true,
    },
  ];
  work.scripts = {
    entry: 'main.ts',
    modules: [
      { id: 'main.ts', language: 'ts', source: 'export function onAction() {}\n' },
      { id: 'utils.ts', language: 'ts', source: 'export const version = 1;\n' },
    ],
  };

  const title = `스튜디오 접근성 ${randomUUID().slice(0, 6)}`;
  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: work.premiseMd,
    work,
  });

  await page.goto('/?view=library');
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const card = library.locator('.library-card', { hasText: title }).first();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '편집' }).click();

  const editor = page.getByRole('region', { name: '자료 상세', exact: true });
  await expect(editor).toBeVisible();

  // 1. EntityGraphEditor tabs
  await selectEditorSection(editor, '인물과 세계');
  const graphEditor = editor.getByTestId('entity-graph-editor');
  await expect(graphEditor).toBeVisible();
  const graphTablist = graphEditor.getByRole('tablist', { name: '인물과 세계 분류' });
  const entitiesTab = graphTablist.getByRole('tab', { name: /인물과 항목/ });
  const relationsTab = graphTablist.getByRole('tab', { name: /관계/ });
  const epistemicsTab = graphTablist.getByRole('tab', { name: /비밀과 인식/ });

  await expect(entitiesTab).toHaveAttribute('aria-selected', 'true');
  await expect(entitiesTab).toHaveAttribute('tabindex', '0');
  await expect(relationsTab).toHaveAttribute('tabindex', '-1');
  await assertNoDanglingAriaReferences(page, 'EntityGraphEditor');

  await entitiesTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(relationsTab).toBeFocused();
  await expect(relationsTab).toHaveAttribute('aria-selected', 'true');
  const relationsPanelId = await relationsTab.getAttribute('aria-controls');
  expect(relationsPanelId).toBeTruthy();
  await expect(page.locator(`[id="${relationsPanelId!}"]`)).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator(`[id="${relationsPanelId!}"]`)).toHaveAttribute(
    'aria-labelledby',
    (await relationsTab.getAttribute('id'))!
  );
  await page.keyboard.press('End');
  await expect(epistemicsTab).toBeFocused();
  await expect(epistemicsTab).toHaveAttribute('aria-selected', 'true');

  // 2. NativeWorkViewsMediaPanel custom views SegmentedTabs
  await selectEditorSection(editor, '커스텀 뷰와 미디어');
  const viewTablist = editor.getByRole('tablist', { name: '커스텀 뷰 목록' });
  const statusViewTab = viewTablist.getByRole('tab', { name: '<ui:status-card>' });
  const inventoryViewTab = viewTablist.getByRole('tab', { name: '<ui:inventory-box>' });
  await expect(statusViewTab).toHaveAttribute('aria-selected', 'true');
  await expect(statusViewTab).toHaveAttribute('tabindex', '0');
  await expect(inventoryViewTab).toHaveAttribute('tabindex', '-1');
  await assertNoDanglingAriaReferences(page, 'NativeWorkViewsMediaPanel');

  await statusViewTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(inventoryViewTab).toBeFocused();
  await expect(inventoryViewTab).toHaveAttribute('aria-selected', 'true');
  const viewPanelId = await inventoryViewTab.getAttribute('aria-controls');
  expect(viewPanelId).toBeTruthy();
  await expect(page.locator(`[id="${viewPanelId!}"]`)).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator(`[id="${viewPanelId!}"]`)).toHaveAttribute(
    'aria-labelledby',
    (await inventoryViewTab.getAttribute('id'))!
  );

  // 3. NativeWorkScriptsSubpanel script modules SegmentedTabs
  await editor.getByRole('radio', { name: /스크립트/ }).click();
  const scriptTablist = editor.getByRole('tablist', { name: '스크립트 모듈 목록' });
  const mainScriptTab = scriptTablist.getByRole('tab', { name: 'main.ts (진입)' });
  const utilsScriptTab = scriptTablist.getByRole('tab', { name: 'utils.ts' });
  await expect(mainScriptTab).toHaveAttribute('aria-selected', 'true');
  await expect(mainScriptTab).toHaveAttribute('tabindex', '0');
  await expect(utilsScriptTab).toHaveAttribute('tabindex', '-1');
  await assertNoDanglingAriaReferences(page, 'NativeWorkScriptsSubpanel');

  await mainScriptTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(utilsScriptTab).toBeFocused();
  await expect(utilsScriptTab).toHaveAttribute('aria-selected', 'true');
  const scriptPanelId = await utilsScriptTab.getAttribute('aria-controls');
  expect(scriptPanelId).toBeTruthy();
  await expect(page.locator(`[id="${scriptPanelId!}"]`)).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator(`[id="${scriptPanelId!}"]`)).toHaveAttribute(
    'aria-labelledby',
    (await utilsScriptTab.getAttribute('id'))!
  );
});
