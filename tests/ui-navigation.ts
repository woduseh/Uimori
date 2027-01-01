import { MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { expect, type Locator, type Page } from '@playwright/test';

export async function visibleNavigation(page: Page) {
  const nav = page.getByTestId('bot-navigation').filter({ visible: true });
  const opener = page.getByRole('button', { name: '탐색 메뉴', exact: true });
  await expect(nav.or(opener).first()).toBeVisible();
  if (!(await nav.isVisible())) await opener.click();
  await expect(nav).toBeVisible();
  return nav;
}
export async function navigationAction(
  page: Page,
  ...[name, botTitle]: ['설정 후 새 채팅', string] | ['서재' | '봇' | '설정' | '프롬프트']
) {
  const dialog = page.getByRole('dialog').filter({ visible: true });
  if (await dialog.count()) await page.keyboard.press('Escape');
  const nav = await visibleNavigation(page);
  if (name === '설정 후 새 채팅') {
    if (!botTitle)
      throw new Error(
        `navigationAction(page, '${name}') needs the bot title: the first library bot depends on files that ran earlier on the same server.`
      );
    await navigationAction(page, '서재');
    const library = page.getByTestId('library-panel');
    await library.getByRole('tab', { name: '봇', exact: true }).click();
    await library.getByLabel('서재 검색', { exact: true }).fill(botTitle);
    const item = library
      .locator('.library-list-item, .library-card')
      .filter({
        has: page.getByRole('button', { name: `${botTitle} 새 채팅`, exact: true }),
      })
      .first();
    await item.getByLabel(/ 메뉴$/).click();
    await item.getByRole('button', { name: '설정 후 새 채팅', exact: true }).click();
    return;
  }
  const libraryTab = name === '봇';
  await nav.getByRole('button', { name: libraryTab ? '서재' : name, exact: true }).click();
  if (libraryTab)
    await page.getByTestId('library-panel').getByRole('tab', { name, exact: true }).click();
}

async function selectSection(dialog: Locator, name: string, menu: string) {
  const strip = dialog.getByRole('tablist', { name: '설정 영역 선택', exact: true });
  const navigation = dialog.locator(menu).filter({ visible: true });
  await expect(strip.or(navigation).filter({ visible: true }).first()).toBeVisible();
  if (await strip.isVisible()) {
    await strip.getByRole('tab', { name, exact: true }).click();
    return;
  }
  await expect(navigation).toBeVisible();
  const tab = navigation.getByRole('tab', { name, exact: true });
  if (await tab.isVisible()) await tab.click();
  else await navigation.getByRole('button', { name, exact: true }).click();
}
export async function selectSettingsSection(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name: '설정', exact: true });
  await expect(dialog).toBeVisible();
  await selectSection(dialog, name, '.settings-navigation');
}
export async function selectChatSettingsSection(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.chat-settings-panel')).toBeVisible();
  await selectSection(dialog, name, '.section-navigation');
}
function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
function sectionName(name: string) {
  return new RegExp(`^${escapeRegExp(name)}( \\d+개)?$`, 'u');
}
export function editorChanges(scope: Page | Locator) {
  return scope.getByRole('button', { name: /^바뀐 영역 \d+곳$/u });
}

async function openDisclosure(summary: Locator) {
  if (!(await summary.evaluate((node) => (node.parentElement as HTMLDetailsElement).open)))
    await summary.click();
}

export async function selectEditorSection(scope: Page | Locator, name: string) {
  const tab = scope.getByRole('tab', { name: sectionName(name) });
  const picker = scope.getByLabel('편집 영역 선택', { exact: true });
  const more = scope.locator('.editor-studio-rail .editor-studio-more > summary');
  await expect(tab.or(picker).or(more).first()).toBeVisible();
  if (await tab.isVisible()) {
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    return;
  }
  if (!(await picker.isVisible())) {
    await openDisclosure(more);
    await more
      .locator('..')
      .getByRole('button', { name: sectionName(name) })
      .click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    return;
  }
  await picker.click();
  const menu = picker.locator('..');
  await expect(menu.getByRole('navigation').first()).toBeVisible();
  const option = menu.getByRole('button', { name: sectionName(name) });
  if (!(await option.isVisible()))
    await openDisclosure(menu.locator('.editor-studio-more > summary'));
  await option.click();
  await expect(option).toBeHidden();
}

async function openChatMenu(page: Page) {
  const menu = page.locator('.chat-menu');
  if ((await menu.getAttribute('open')) === null) await menu.getByLabel('채팅 메뉴').click();
  return menu.locator('.action-menu-body');
}
export async function openSourceActions(source: Locator) {
  const menu = source.getByLabel('장면 작업 메뉴', { exact: true });
  await expect(menu).toBeVisible();
  await openDisclosure(menu);
  return menu;
}
async function openMoreSourceActions(source: Locator) {
  const menu = await openSourceActions(source);
  const more = menu
    .locator('..')
    .locator(':scope > .action-menu-body')
    .getByRole('button', { name: '더 보기', exact: true });
  if (await more.isVisible()) await more.click();
  await expect(
    menu
      .locator('..')
      .locator(':scope > .action-menu-body')
      .getByRole('button', { name: '접기', exact: true })
  ).toHaveAttribute('aria-expanded', 'true');
  return menu;
}
export async function sourceAction(source: Locator, name: string) {
  const button = source.getByRole('button', { name, exact: true });
  if (!(await button.isVisible())) await openSourceActions(source);
  if (!(await button.isVisible())) await openMoreSourceActions(source);
  await button.click();
}
export async function startProviderConnection(page: Page) {
  const editor = page.getByTestId('connection-editor');
  await expect(editor).toBeVisible();
  const start = editor.getByRole('button', { name: '프로바이더 추가', exact: true });
  if (await start.isVisible()) await start.click();
  else {
    await editor.getByRole('button', { name: '프로바이더 관리', exact: true }).click();
    await editor.getByRole('button', { name: '새 프로바이더 입력', exact: true }).click();
  }
  await expect(editor.getByRole('region', { name: '프로바이더 선택', exact: true })).toBeVisible();
}
async function revealProviderModel(page: Page, title: string) {
  const card = page.getByRole('article', {
    name: `${title} 모델`,
    exact: true,
    includeHidden: true,
  });
  const group = page.locator('.provider-model-group').filter({ has: card });
  await expect(group).toHaveCount(1);
  if (!(await group.evaluate((node) => (node as HTMLDetailsElement).open)))
    await group.locator(':scope > summary').click();
  await expect(card).toBeVisible();
}
export async function openProviderModel(page: Page, title: string) {
  await revealProviderModel(page, title);
  await page.getByRole('button', { name: title + ' 모델 수정', exact: true }).click();
}
export async function openProviderMenu(page: Page, kind: '모델' | '프로바이더', title: string) {
  if (kind === '모델') await revealProviderModel(page, title);
  const menu = page
    .getByTestId('connection-editor')
    .getByLabel(`${title} ${kind} 메뉴`, { exact: true });
  await expect(menu).toBeVisible();
  await openDisclosure(menu);
}
export async function revealProviderDiagnostics(page: Page, title: string) {
  await openProviderMenu(page, '모델', title);
  const card = page.getByRole('article', { name: `${title} 모델`, exact: true });
  await expect(card.getByText('진단과 상세', { exact: true })).toHaveCount(0);
  await expect(
    card.getByRole('button', { name: `${title} 응답 테스트`, exact: true })
  ).toBeVisible();
}
export async function createLibraryContent(page: Page) {
  const panel = page.getByTestId('library-panel');
  const direct = panel.getByRole('button', { name: /^(새 페르소나|새 모듈)$/ });
  if ((await direct.count()) > 0) {
    await direct.click();
    return;
  }
  const menu = panel.getByLabel('봇 더보기', { exact: true });
  await expect(menu).toBeVisible();
  await openDisclosure(menu);
  await panel.getByRole('button', { name: '새 Risu 봇', exact: true }).click();
}
export async function openNewStoryOptions(page: Page) {
  const options = page
    .getByRole('dialog', { name: '새 채팅', exact: true })
    .locator('.new-story-options');
  if (!(await options.evaluate((node) => (node as HTMLDetailsElement).open)))
    await options.locator('summary').click();
}

export async function openChatSettings(page: Page) {
  if (compactLayout(page)) {
    const menu = await openChatMenu(page);
    await menu.getByRole('button', { name: '채팅 설정', exact: true }).click();
  } else {
    await page
      .locator('.workspace-header')
      .getByRole('button', { name: '채팅 설정', exact: true })
      .click();
  }
  await expect(
    page
      .getByRole('dialog', { name: '채팅 설정', exact: true })
      .getByRole('region', { name: '채팅 설정 내용', exact: true })
  ).toBeVisible();
}
function compactLayout(page: Page) {
  return (page.viewportSize()?.width ?? MOBILE_WIDTH) <= 760;
}
