import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { captureThemes, visualReview } from './fixtures/visual-review.js';
import { test, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import type { ChatOptionState } from '../core/chat-options.js';
import { acpScopeFromWire, acpScopeKey, type AcpSession, type AcpStatus } from '../core/acp.js';
import type { Content, Library, PromptPreset } from '../core/product.js';
import { createEmptyNativeCreativeProgram } from '../core/native-creative-program.js';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { type LibraryOrganization, type LibraryFolder } from '../core/library-organization.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { createReadingChat } from './fixtures/personal-workspace.js';
import {
  createLibraryContent,
  editorChanges,
  navigationAction,
  selectEditorSection,
  selectSettingsSection,
} from './ui-navigation.js';

async function createContent(request: APIRequestContext, title: string) {
  const response = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      description: '함께 이야기할 합성 캐릭터와 세계',
      text: 'Synthetic common body',
      loading: 'pinned',
      relatedIds: [],
    },
  });
  expect(response.ok()).toBe(true);
  return response.json() as Promise<Content>;
}
async function organization(request: APIRequestContext) {
  const response = await request.get('/api/library/organization');
  expect(response.ok()).toBe(true);
  return response.json() as Promise<LibraryOrganization>;
}
async function createFolder(page: Page, panel: Locator, title: string) {
  await expect(panel.locator('.library-folder-bar')).toBeVisible();
  await panel.getByRole('button', { name: '새 폴더', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '새 폴더', exact: true });
  await dialog.getByLabel('폴더 이름', { exact: true }).fill(title);
  const create = dialog.getByRole('button', { name: '폴더 만들기', exact: true });
  await expect(create).toHaveClass(/primary/);
  expect((await create.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await create.click();
  await expect(dialog).toBeHidden();
  return (await organization(page.request)).folders.find((folder) => folder.title === title)!;
}
async function revealListOptions(panel: Locator) {
  const summary = panel.locator('.library-list-options > summary');
  if (!(await summary.evaluate((node) => (node.parentElement as HTMLDetailsElement).open)))
    await summary.click();
}
function folderChip(panel: Locator, title: string) {
  return title === '전체'
    ? panel.locator('.library-folder-bar').getByRole('button', { name: /^전체 \d+$/ })
    : panel.locator('.library-folder-chip-slot').filter({ hasText: title }).getByRole('button');
}
async function chooseFolder(panel: Locator, title: string) {
  const chip = folderChip(panel, title);
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
}
async function moveItems(
  page: Page,
  panel: Locator,
  titles: string[],
  category: string,
  folder: LibraryFolder | null
) {
  await panel.getByRole('radio', { name: '목록', exact: true }).click();
  await revealListOptions(panel);
  await panel.getByRole('button', { name: '선택', exact: true }).click();
  for (const title of titles)
    await panel.getByRole('checkbox', { name: `${title} 선택`, exact: true }).check();
  await panel.getByRole('button', { name: '선택한 자료 이동', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 이동', exact: true });
  await dialog.getByLabel('이동할 분류', { exact: true }).selectOption(category);
  await dialog.getByLabel('이동할 폴더', { exact: true }).selectOption(folder?.id ?? '');
  await dialog.getByRole('button', { name: '이동', exact: true }).click();
  await expect(dialog).toBeHidden();
}

test('composer reads options once before a slow reader and refreshes on a profile change', async ({
  page,
  request,
}) => {
  const bot = await createContent(request, `Options on entry ${Date.now()}`);
  const chat = await (
    await request.post('/api/chats', {
      data: { title: '늦게 도착한 원고', botId: bot.id },
    })
  ).json();
  const chatPath = `/api/chats/${chat.id}`;
  const profile = await (await request.get(`${chatPath}/profile`)).json();
  let reads = 0;
  page.on('request', (req) => {
    if (req.method() === 'GET' && new URL(req.url()).pathname === `${chatPath}/options`) reads++;
  });
  const firstOptions = page.waitForResponse(`**${chatPath}/options`);
  await page.route(
    `**${chatPath}/reader*`,
    async (route) => {
      const response = await route.fetch();
      await (await firstOptions).finished();
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  const attachments = page.waitForResponse('**/api/packages/resolve');
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByText('첫 장면을 들려주세요.', { exact: true })).toBeVisible();
  await (await attachments).finished();
  expect(reads).toBe(1);

  const nextOptions = page.waitForResponse(`**${chatPath}/options`);
  const saved = await request.put(`${chatPath}/profile`, {
    data: { expectedRevision: profile.revision, authorNote: '달빛 아래서 시작한다.' },
  });
  expect(saved.ok()).toBe(true);
  expect((await nextOptions).ok()).toBe(true);
  expect(reads).toBe(2);
});

for (const view of ['cards', 'list'] as const) {
  test(`library ${view} resume the latest chat without opening the editor or starting a new chat`, async ({
    page,
    request,
  }) => {
    const prefix = `이어가기 ${view} ${Date.now()}`;
    const bot = await createContent(request, `${prefix} 항구`);
    const other = await createContent(request, `${prefix} 산책`);
    const add = async (title: string) => {
      const response = await request.post('/api/chats', { data: { title, botId: bot.id } });
      expect(response.ok()).toBe(true);
      return response.json() as Promise<{ id: string; title: string }>;
    };
    await add('봄의 기록');
    const latest = await add('다시 돌아온 여름과 바다를 건너는 마지막 배의 이야기');
    await page.setViewportSize({ width: view === 'cards' ? 360 : DESKTOP_WIDTH, height: 870 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.pathname === '/api/chats',
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 }
    );
    await page.goto('/');
    const panel = page.getByTestId('library-panel');
    await panel.getByLabel('서재 검색', { exact: true }).fill(prefix);
    if (view === 'list') await panel.getByRole('radio', { name: '목록', exact: true }).click();
    const card = panel.locator(`[data-library-item-id="${bot.id}"]`);
    const resume = card.getByRole('button', {
      name: `${bot.title} 최근 채팅 이어가기, ${latest.title}`,
      exact: true,
    });
    const start = card.getByRole('button', { name: `${bot.title} 새 채팅`, exact: true });
    await expect(start).toBeVisible();
    const before = await start.boundingBox();
    release();
    await expect(resume).toBeVisible();
    expect(await start.boundingBox()).toEqual(before);
    await expect(
      panel.locator(`[data-library-item-id="${other.id}"] .library-resume-chat`)
    ).toHaveCount(0);
    if (view === 'cards') {
      await revealListOptions(panel);
      await panel.getByRole('button', { name: '선택', exact: true }).click();
      await expect(card.locator('.library-chat-actions')).toHaveCount(0);
      await panel.getByRole('button', { name: '완료', exact: true }).click();
    }
    const unexpected: string[] = [];
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname;
      if (
        (path === '/api/chats' && req.method() === 'POST') ||
        path === `/api/content/${bot.id}` ||
        path === `/api/resources/content/${bot.id}`
      )
        unexpected.push(path);
    });
    await resume.click();
    await page.waitForURL((url) => url.searchParams.get('chat') === latest.id);
    await expect(page.getByText('첫 장면을 들려주세요.', { exact: true })).toBeVisible();
    expect(unexpected).toEqual([]);
  });
}

test('LIBUI01 library folders move and classify without changing revisions or owned chats', async ({
  page,
  request,
}, info) => {
  const prefix = `LIBUI01 ${Date.now()}`;
  const a = await createContent(request, `${prefix} Alpha`),
    b = await createContent(request, `${prefix} Beta`);
  const chat = await (
    await request.post('/api/chats', { data: { title: `${prefix} saved chat`, botId: a.id } })
  ).json();
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  await page.goto('/');
  const panel = page.getByTestId('library-panel');
  await expect(panel.getByRole('tab')).toHaveText(['봇', '페르소나', '모듈', '프롬프트', '삽화']);
  const folder = await createFolder(page, panel, `${prefix} Adventure`);
  const otherFolder = await createFolder(page, panel, `${prefix} Draft`);
  await chooseFolder(panel, '전체');
  await panel
    .locator(`[data-folder-id="${otherFolder.id}"]`)
    .dragTo(panel.locator(`[data-folder-id="${folder.id}"]`), { targetPosition: { x: 4, y: 4 } });
  await expect
    .poll(async () => {
      const order = (await organization(request)).folders
        .filter((item) => item.category === 'bot')
        .sort((a, b) => a.sortPosition - b.sortPosition)
        .map((item) => item.id);
      return order.indexOf(otherFolder.id) < order.indexOf(folder.id);
    })
    .toBe(true);
  const ordered = (await organization(request)).folders
    .filter((item) => item.category === 'bot')
    .sort((a, b) => a.sortPosition - b.sortPosition);
  expect(ordered.findIndex((item) => item.id === otherFolder.id)).toBeLessThan(
    ordered.findIndex((item) => item.id === folder.id)
  );
  await panel.getByRole('radio', { name: '목록', exact: true }).click();
  const targetFolder = panel.locator(`[data-folder-id="${folder.id}"]`);
  const targetBox = (await targetFolder.boundingBox())!;
  await panel.locator(`[data-folder-id="${otherFolder.id}"]`).dragTo(targetFolder, {
    targetPosition: { x: targetBox.width - 4, y: 4 },
  });
  await expect
    .poll(async () => {
      const order = (await organization(request)).folders
        .filter((item) => item.category === 'bot')
        .sort((a, b) => a.sortPosition - b.sortPosition)
        .map((item) => item.id);
      return order.indexOf(folder.id) < order.indexOf(otherFolder.id);
    })
    .toBe(true);
  await page.reload();
  await expect
    .poll(() =>
      panel
        .locator('.library-folder-chip-slot')
        .evaluateAll(
          (nodes, expected) =>
            nodes
              .map((node) => node.getAttribute('data-folder-id'))
              .filter((id) => expected.includes(id ?? '')),
          [folder.id, otherFolder.id]
        )
    )
    .toEqual([folder.id, otherFolder.id]);
  await panel.getByLabel(`${otherFolder.title} 폴더 메뉴`, { exact: true }).click();
  await expect(panel.getByRole('button', { name: '위로', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '아래로', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await chooseFolder(panel, '전체');
  await panel.getByLabel('서재 검색', { exact: true }).fill(prefix);
  await moveItems(page, panel, [a.title, b.title], 'bot', folder);
  await chooseFolder(panel, folder.title);
  await expect(panel.locator('.library-open-content')).toHaveCount(2);
  if (visualReview)
    await page.screenshot({ path: info.outputPath('library-bot-cards-desktop.png') });
  await panel.getByRole('tab', { name: '페르소나', exact: true }).click();
  const personas = await createFolder(page, panel, `${prefix} People`);
  await panel.getByRole('tab', { name: '봇', exact: true }).click();
  await chooseFolder(panel, folder.title);
  await moveItems(page, panel, [a.title], 'persona', personas);
  const revision = await (await request.get(`/api/revisions/content/${a.id}/${a.revision}`)).json();
  expect(revision).toEqual(a);
  const currentChat = await (await request.get(`/api/chats/${chat.id}`)).json();
  expect(currentChat.chat.botId).toBe(a.id);
  await panel.getByRole('tab', { name: '페르소나', exact: true }).click();
  await chooseFolder(panel, personas.title);
  await expect(panel.getByRole('button', { name: `${a.title} 편집`, exact: true })).toBeVisible();
  await expect(panel.getByRole('radio', { name: '카드', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await panel.getByRole('radio', { name: '목록', exact: true }).click();
  await expect(panel.locator('.library-list-item')).toHaveCount(1);
  await panel.getByRole('radio', { name: '카드', exact: true }).click();
  await page.reload();
  await page
    .getByTestId('library-panel')
    .getByRole('tab', { name: '페르소나', exact: true })
    .click();
  await expect(panel.getByRole('radio', { name: '카드', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await chooseFolder(panel, personas.title);
  await expect(panel.getByRole('button', { name: `${a.title} 편집`, exact: true })).toBeVisible();
});

test('PROMPTBLOCK phone keeps the body in view while editing and reordering a prompt', async ({
  page,
  request,
}) => {
  const title = `PROMPTBLOCK ${Date.now()}`;
  const created = await request.post('/api/prompt-presets', {
    data: { title, role: 'main', program: createDefaultRisuPrompt('A first paragraph.', 'main') },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const preset = (await created.json()) as PromptPreset;
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/');
  await navigationAction(page, '프롬프트');
  const panel = page.getByTestId('prompt-library');
  await panel.getByRole('button', { name: title + ' 프롬프트 편집', exact: true }).click();
  const body = panel.locator('.native-main-text').first();
  await expect(body).toBeVisible();
  expect(await body.evaluate((node) => node.getBoundingClientRect().top)).toBeLessThan(740 / 2);
  const toggle = panel.getByRole('button', { name: /블록 설정/ });
  const name = panel.getByLabel('1번 블록 이름', { exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(name).toBeHidden();
  await toggle.click();
  await name.fill('장면 구성');
  await panel.getByLabel('1번 블록 역할', { exact: true }).selectOption('user');
  await toggle.click();
  await expect(toggle).toContainText('user');
  await expect(name).toBeHidden();
  await panel.getByLabel('블록 메뉴', { exact: true }).click();
  await panel.getByRole('button', { name: '블록 아래로', exact: true }).click();
  await expect(panel.getByLabel('현재 프롬프트 블록', { exact: true })).toHaveValue('1');
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(panel.getByLabel('2번 블록 이름', { exact: true })).toHaveValue('장면 구성');
  await expect(panel.getByLabel('2번 블록 역할', { exact: true })).toHaveValue('user');
  await panel.getByRole('button', { name: '프롬프트 저장', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/prompt-presets/${preset.id}`)).json()).program
          .nativeRisuPreset.preset.promptTemplate[1]
    )
    .toMatchObject({ name: '장면 구성', role: 'user', text: 'A first paragraph.' });
});

test('LIBUI03 prompts have independent folders and unsaved edits survive a cancelled navigation', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1000 });
  const prefix = `LIBUI03 ${Date.now()}`;
  const prompt = await (
    await request.post('/api/prompt-presets', {
      data: {
        title: prefix,
        role: 'main',
        program: createDefaultRisuPrompt('Synthetic instructions', 'main'),
      },
    })
  ).json();
  await page.goto('/');
  await navigationAction(page, '프롬프트');
  const panel = page.getByTestId('prompt-library');
  await expect(panel.getByRole('tabpanel', { name: '프롬프트', exact: true })).toBeVisible();
  await expect(page.getByTestId('library-panel')).toHaveCount(0);
  const folder = await createFolder(page, panel, `${prefix} Presets`);
  await chooseFolder(panel, '전체');
  await panel.getByLabel('프롬프트 검색', { exact: true }).fill(prefix);
  await panel.getByLabel(`${prefix} 메뉴`, { exact: true }).click();
  await panel.getByRole('button', { name: '폴더 이동', exact: true }).click();
  const move = page.getByRole('dialog', { name: '자료 이동', exact: true });
  await expect(move.getByLabel('이동할 분류')).toBeDisabled();
  await move.getByLabel('이동할 폴더').selectOption(folder.id);
  await move.getByRole('button', { name: '이동', exact: true }).click();
  await expect(move).toBeHidden();
  await panel.getByLabel('프롬프트 검색', { exact: true }).fill('');
  await chooseFolder(panel, folder.title);
  await panel.getByLabel(`${prefix} 메뉴`, { exact: true }).click();
  const cloned = page.waitForResponse('**/api/resources/clone');
  await panel.getByRole('button', { name: '복제', exact: true }).click();
  const copy = await (await cloned).json();
  expect(copy).not.toHaveProperty('creationOrganizationRevision');
  await expect
    .poll(
      async () =>
        (await organization(request)).items.find((item) => item.id === copy.saved.id)?.folderId
    )
    .toBe(folder.id);
  await panel.getByRole('button', { name: `${prefix} 프롬프트 편집`, exact: true }).click();
  await selectEditorSection(panel, '기본 옵션');
  await panel.getByLabel('프롬프트 이름', { exact: true }).fill(`${prefix} Unsaved`);
  await navigationAction(page, '서재');
  const guard = page.getByRole('dialog', { name: '편집 중인 자료', exact: true });
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: '계속 편집', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '탐색', exact: true })).toBeHidden();
  await expect(panel.getByLabel('프롬프트 이름', { exact: true })).toHaveValue(`${prefix} Unsaved`);
  await panel.getByRole('button', { name: '프롬프트 저장', exact: true }).click();
  await expect
    .poll(
      async () =>
        ((await (await request.get('/api/library')).json()) as Library).promptPresets?.find(
          (item) => item.id === prompt.id
        )?.revision
    )
    .toBe(2);
  if (visualReview)
    await page.screenshot({ path: info.outputPath('prompt-management-mobile.png') });
  expect((await organization(request)).items.find((item) => item.id === prompt.id)?.folderId).toBe(
    folder.id
  );
  await selectEditorSection(panel, '기본 옵션');
  await panel.getByLabel('프롬프트 이름', { exact: true }).fill(`${prefix} Discard this draft`);
  await navigationAction(page, '서재');
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: '초안 버리고 이동', exact: true }).click();
  await expect(page.getByTestId('library-panel')).toBeVisible();
  expect((await (await request.get(`/api/prompt-presets/${prompt.id}`)).json()).title).toBe(
    `${prefix} Unsaved`
  );
  await navigationAction(page, '프롬프트');
  await panel.getByRole('button', { name: `${prefix} Unsaved 프롬프트 편집`, exact: true }).click();
  await expect(panel.getByLabel('프롬프트 이름', { exact: true })).toHaveValue(`${prefix} Unsaved`);
});

{
  const destination = 'new-draft';
  test(`PROMPTOPEN late preset read preserves ${destination} navigation`, async ({
    page,
    request,
  }) => {
    const title = `PROMPTOPEN ${destination} ${Date.now()}`;
    const response = await request.post('/api/prompt-presets', {
      data: {
        title,
        role: 'main',
        program: createDefaultRisuPrompt('Synthetic delayed preset', 'main'),
      },
    });
    expect(response.ok()).toBe(true);
    const preset = (await response.json()) as PromptPreset;
    await page.goto('/');
    await navigationAction(page, '프롬프트');
    const panel = page.getByTestId('prompt-library');
    await panel.getByLabel('프롬프트 검색', { exact: true }).fill(title);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested!: () => void;
    const reading = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const path = `**/api/prompt-presets/${preset.id}`;
    await page.route(path, async (route) => {
      const saved = await route.fetch();
      requested();
      await held;
      await route.fulfill({ response: saved });
    });
    try {
      await panel.getByRole('button', { name: `${title} 프롬프트 편집`, exact: true }).click();
      await reading;
      await panel.getByRole('button', { name: '새 프롬프트', exact: true }).first().click();
      await selectEditorSection(panel, '문체와 연출');
      await panel.getByLabel('프롬프트 이름', { exact: true }).fill(`${title} 새 초안`);
      release();
      await page.waitForLoadState('networkidle');
      await expect(panel.getByLabel('프롬프트 이름', { exact: true })).toHaveValue(
        `${title} 새 초안`
      );
      await expect(page.getByRole('alertdialog', { name: '미저장 프롬프트 확인' })).toHaveCount(0);
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('LIBCLONE03 accepted content clone opens its saved copy when placement and refresh fail without repeating the write', async ({
  page,
  request,
}) => {
  const title = `LIBCLONE03 ${Date.now()}`;
  const source = await createContent(request, title);
  await page.goto('/');
  const panel = page.getByTestId('library-panel');
  const folder = await createFolder(page, panel, `${title} folder`);
  const placed = await request.post('/api/library/organization/move', {
    data: {
      items: [{ kind: 'content', id: source.id }],
      category: 'bot',
      folderId: folder.id,
    },
  });
  expect(placed.ok(), await placed.text()).toBe(true);
  await page.reload();
  await chooseFolder(panel, folder.title);
  let clones = 0;
  let placements = 0;
  await page.route('**/api/resources/clone', async (route) => {
    clones++;
    await route.continue();
  });
  await page.route('**/api/library/organization/move', async (route) => {
    placements++;
    await route.fulfill({ status: 503, json: { error: 'Synthetic clone placement failure' } });
  });
  await page.route('**/api/library?view=summary', (route) =>
    route.fulfill({ status: 503, json: { error: 'Synthetic clone refresh failure' } })
  );
  await panel.getByLabel(`${title} 메뉴`, { exact: true }).click();
  const cloned = page.waitForResponse('**/api/resources/clone');
  await panel.getByRole('button', { name: '복제', exact: true }).click();
  const response = await cloned;
  expect(response.ok(), await response.text()).toBe(true);
  const copy = (await response.json()).saved as Content;
  const editor = page.getByRole('region', { name: '자료 상세', exact: true });
  await expect(editor.getByLabel(/^(봇|페르소나|모듈) 이름$/u)).toHaveValue(`${title} 사본`);
  const warning = page.getByRole('alert').filter({ hasText: '자료는 복제됐지만' });
  await expect(warning).toContainText('폴더에 배치하지 못했어요.');
  await expect(warning).toContainText('목록을 다시 불러오지 못했어요.');
  const library = (await (await request.get('/api/library')).json()) as Library;
  expect(library.contents.filter((item) => item.title === `${title} 사본`)).toHaveLength(1);
  expect(
    (await organization(request)).items.find((item) => item.id === copy.id)?.folderId
  ).toBeNull();
  expect(await (await request.get(`/api/content/${source.id}`)).json()).toEqual(source);
  expect(await (await request.get(`/api/content/${copy.id}`)).json()).toEqual(copy);
  expect(clones).toBe(1);
  expect(placements).toBe(1);
});

{
  const width = MOBILE_WIDTH;
  test(`LIBUI06 deleting a folder keeps its resources unclassified at ${width}px`, async ({
    page,
    request,
  }) => {
    const prefix = `LIBUI06 ${width} ${Date.now()}`;
    const loose = await createContent(request, `${prefix} Loose`);
    const filed = await createContent(request, `${prefix} Filed`);
    const created = await request.post('/api/library/folders', {
      data: { category: 'bot', title: `${prefix} Folder` },
    });
    expect(created.ok()).toBe(true);
    const folders = (await created.json()) as LibraryOrganization;
    const folder = folders.folders.find((entry) => entry.title === `${prefix} Folder`)!;
    const moved = await request.post('/api/library/organization/move', {
      data: {
        items: [{ kind: 'content', id: filed.id }],
        category: 'bot',
        folderId: folder.id,
      },
    });
    expect(moved.ok()).toBe(true);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const panel = page.getByTestId('library-panel');
    await revealListOptions(panel);
    await panel.getByRole('radio', { name: '목록', exact: true }).click();
    await expect(
      panel
        .locator(`[data-folder-section="${folder.id}"]`)
        .getByRole('button', { name: `${filed.title} 편집`, exact: true })
    ).toBeVisible();
    await expect(
      panel
        .locator('[data-folder-section=""]')
        .getByRole('button', { name: `${loose.title} 편집`, exact: true })
    ).toBeVisible();
    await panel.getByLabel(`${folder.title} 폴더 메뉴`, { exact: true }).click();
    await panel.getByRole('button', { name: `${folder.title} 폴더 삭제`, exact: true }).click();
    const confirm = page.getByRole('alertdialog', { name: '삭제 확인', exact: true });
    await confirm.getByRole('button', { name: '폴더 삭제', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(
      panel.getByRole('button', { name: `${filed.title} 편집`, exact: true })
    ).toBeVisible();
    expect(
      (await organization(request)).items.find((entry) => entry.id === filed.id)?.folderId
    ).toBeNull();
  });
}

test('LIBUI08 manual order persists and a bot card can be dropped into a folder', async ({
  page,
  request,
}, info) => {
  const prefix = `LIBUI08 ${Date.now()}`;
  const alpha = await createContent(request, `${prefix} Alpha`);
  const beta = await createContent(request, `${prefix} Beta`);
  let state: LibraryOrganization;
  const response = await request.post('/api/library/folders', {
    data: {
      category: 'bot',
      title: `${prefix} Folder`,
    },
  });
  expect(response.ok()).toBe(true);
  state = await response.json();
  const folder = state.folders.find((entry) => entry.title === `${prefix} Folder`)!;
  await page.route(/\/api\/library(?:\?|$)/, async (route) => {
    const upstream = await route.fetch().catch(() => undefined);
    const current = (await upstream?.json().catch(() => undefined)) as Library | undefined;
    if (!upstream || !current) return;
    if (!current.organization) throw new Error('Library organization missing');
    await route.fulfill({
      response: upstream,
      json: {
        ...current,
        contents: current.contents.filter((item) => [alpha.id, beta.id].includes(item.id)),
        organization: {
          ...current.organization,
          folders: current.organization.folders.filter((entry) => entry.id === folder.id),
          items: current.organization.items.filter((entry) =>
            [alpha.id, beta.id].includes(entry.id)
          ),
        },
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  let panel = page.getByTestId('library-panel');
  await panel.getByLabel('자료 정렬', { exact: true }).selectOption('manual');

  const item = (id: string) => panel.locator(`[data-library-item-id="${id}"]`);
  await item(beta.id).dragTo(item(alpha.id));
  await expect
    .poll(async () => {
      const order = await panel
        .locator('[data-library-item-id]')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-library-item-id')));
      return order.indexOf(beta.id) < order.indexOf(alpha.id);
    })
    .toBe(true);

  await page.reload();
  panel = page.getByTestId('library-panel');
  await expect(panel.getByLabel('자료 정렬', { exact: true })).toHaveValue('manual');
  const afterReload = await panel
    .locator('[data-library-item-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-library-item-id')));
  expect(afterReload.indexOf(beta.id)).toBeLessThan(afterReload.indexOf(alpha.id));
  if (visualReview)
    await page.screenshot({ path: info.outputPath('library-manual-order-desktop.png') });

  await panel
    .locator(`[data-library-item-id="${beta.id}"]`)
    .dragTo(panel.locator(`[data-folder-id="${folder.id}"]`));
  await expect
    .poll(
      async () =>
        (await organization(request)).items.find((entry) => entry.id === beta.id)?.folderId
    )
    .toBe(folder.id);
  const section = panel.locator(`[data-folder-section="${folder.id}"]`);
  await expect(section.locator(`[data-library-item-id="${beta.id}"]`)).toBeVisible();
  if (visualReview)
    await page.screenshot({ path: info.outputPath('library-folder-drop-desktop.png') });
  await panel.getByLabel('자료 정렬', { exact: true }).selectOption('name');
  await panel.getByRole('radio', { name: '목록', exact: true }).click();
  const folderOf = async (id: string) =>
    (await organization(request)).items.find((entry) => entry.id === id)?.folderId;
  await item(beta.id).dragTo(panel.locator('[data-folder-section=""] .library-section-heading'));
  await expect.poll(() => folderOf(beta.id)).toBeNull();
  for (const id of [alpha.id, beta.id]) {
    await item(id).dragTo(section.locator('.library-section-heading'));
    await expect.poll(() => folderOf(id)).toBe(folder.id);
  }
  await expect(section.locator('[data-library-item-id]')).toHaveCount(2);
  await expect(panel.locator('[data-folder-section=""]')).toHaveCount(0);
  await expect(panel.locator('.library-empty')).toHaveCount(0);
  await page.reload();
  await expect(section.locator('[data-library-item-id]')).toHaveCount(2);
  await expect(panel.locator('.library-empty')).toHaveCount(0);
});

test('EDITORRECOVERY2 uncertain registration keeps the draft and points to the library without resending', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 800 });
  await page.goto('/');
  await navigationAction(page, '서재');
  const panel = page.getByTestId('library-panel');
  await panel.getByRole('tab', { name: '페르소나' }).click();
  await createLibraryContent(page);
  const name = panel.getByLabel(/^(봇|페르소나|모듈) 이름$/u);
  const title = `EDITORRECOVERY2 ${crypto.randomUUID()}`;
  await name.fill(title);
  const submissions: Record<string, unknown>[] = [];
  let createdId = '';
  await page.route('**/api/resources/save', async (route) => {
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) {
      const accepted = await route.fetch();
      expect(accepted.ok(), await accepted.text()).toBe(true);
      createdId = (await accepted.json()).saved.id;
      await route.abort('failed');
    } else await route.continue();
  });
  await panel.getByRole('button', { name: '자료 등록', exact: true }).click();
  await expect(panel.getByText(/다시 저장하기 전에 서재 목록/).first()).toBeVisible();
  await expect(name).toHaveValue(title);
  await name.fill('');
  await expect(panel.getByRole('button', { name: '자료 등록', exact: true })).toBeDisabled();
  expect(submissions[0]).not.toHaveProperty('idempotencyKey');
  await expect(name).toHaveValue('');
  await name.fill(title + ' 편집 중');
  await expect(editorChanges(panel)).toBeVisible();
  await expect(name).toHaveValue(title + ' 편집 중');
  expect(submissions).toHaveLength(1);
  const saved = await request.get(`/api/content/${createdId}`);
  expect(saved.ok(), await saved.text()).toBe(true);
  expect((await saved.json()).title).toBe(title);
});

test('LIBLOAD a chat list failure stays visible beside a library failure with the same text and after the library retry', async ({
  page,
}) => {
  let failLibrary = true;
  await page.route('**/api/chats', (route) => route.abort('failed'));
  await page.route('**/api/library?view=summary', (route) =>
    failLibrary ? route.abort('failed') : route.continue()
  );
  await page.goto('/');
  await navigationAction(page, '서재');
  const retry = page
    .getByRole('region', { name: '서재', exact: true })
    .getByRole('button', { name: '다시 불러오기', exact: true });
  await expect(retry).toBeVisible();
  const banner = page
    .getByRole('alert')
    .filter({ has: page.getByRole('button', { name: '오류 메시지 닫기', exact: true }) });
  await expect(banner).toBeVisible();
  failLibrary = false;
  await retry.click();
  await expect(page.getByTestId('library-panel')).toBeVisible();
  await expect(banner).toBeVisible();
});

async function seedToneOptions(
  request: APIRequestContext,
  prompt: string,
  presetTitle: string,
  options: [string, string][]
) {
  const program = nativePrompt(prompt, {
    customPromptTemplateToggle: 'tone=분위기=select=부드럽게,긴장감,잔혹하게',
  });
  const presetResponse = await request.post('/api/prompt-presets', {
    data: {
      title: presetTitle,
      role: 'main',
      program,
      values: { tone: '0' },
    },
  });
  expect(presetResponse.ok(), await presetResponse.text()).toBe(true);
  const preset = (await presetResponse.json()) as PromptPreset;
  const workspace = await (await request.get('/api/prompt-workspace')).json();
  const applyResponse = await request.post('/api/prompt-workspace/apply', {
    data: {
      expectedRevision: workspace.revision,
      role: 'main',
      presetId: preset.id,
    },
  });
  expect(applyResponse.ok(), await applyResponse.text()).toBe(true);

  for (const [title, tone] of options) {
    const comboResponse = await request.post('/api/prompt-combinations', {
      data: {
        title,
        role: 'main',
        values: { tone },
        owner: { kind: 'preset', id: preset.id },
        expectedRevision: preset.revision,
      },
    });
    expect(comboResponse.ok(), await comboResponse.text()).toBe(true);
  }
}

test('PROMPTCOMBO option preset menu icon, drag reorder, and Directing Board header spacing', async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await seedToneOptions(request, 'SYNTHETIC_OPTION_PROMPT', `옵션 테스트 프롬프트 ${Date.now()}`, [
    ['거인녀 (잔혹)', '2'],
    ['일본어 출력', '1'],
    ['거인녀 (젠틀)', '0'],
  ]);

  const bot = await createContent(request, `헤더 테스트 봇 ${Date.now()}`);
  const chatResponse = await request.post('/api/chats', {
    data: { title: '헤더 간격 확인 채팅', botId: bot.id },
  });
  expect(chatResponse.ok(), await chatResponse.text()).toBe(true);
  const chat = (await chatResponse.json()) as { id: string };

  await page.goto(`/?chat=${chat.id}`);
  const directingButton = page.getByTestId('directing-panel-button');
  const modelChip = page.locator('.workspace-header .model-chip');
  await expect(directingButton).toBeVisible();
  await expect(modelChip).toBeVisible();
  const directingBox = (await directingButton.boundingBox())!;
  const modelBox = (await modelChip.boundingBox())!;
  expect(modelBox.x - (directingBox.x + directingBox.width)).toBeGreaterThanOrEqual(6);

  if (visualReview) await captureThemes(page, info, 'header-desktop');

  await navigationAction(page, '설정');
  const settingsDialog = page.getByRole('dialog', { name: '설정' });
  await settingsDialog.getByRole('tab', { name: '기본 프롬프트' }).click();
  const optionsFold = settingsDialog.locator('details.pc-composer-fold');
  await expect(optionsFold).toHaveAttribute('open', '');

  const saveButton = optionsFold.getByRole('button', {
    name: '현재 선택을 새 옵션 프리셋으로 저장',
    exact: true,
  });
  const manageButton = optionsFold.getByRole('button', { name: '옵션 프리셋 관리', exact: true });
  await expect(saveButton).toBeVisible();
  await expect(manageButton).toBeVisible();
  await expect(manageButton.locator('svg')).toHaveCount(1);

  if (visualReview) await captureThemes(settingsDialog, info, 'option-preset-menu-desktop');

  await manageButton.click();
  const rows = settingsDialog.locator('.prompt-combination-row');
  await expect(rows).toHaveCount(3);
  const titles = () => rows.locator('.prompt-combination-title').allTextContents();
  const initialOrder = await titles();
  expect(initialOrder).toHaveLength(3);

  const firstEditBox = (await rows.nth(0).getByRole('button', { name: '수정' }).boundingBox())!;
  const secondEditBox = (await rows.nth(1).getByRole('button', { name: '수정' }).boundingBox())!;
  expect(secondEditBox.y - (firstEditBox.y + firstEditBox.height)).toBeGreaterThanOrEqual(12);

  if (visualReview) {
    await captureThemes(settingsDialog, info, 'option-preset-manager-desktop');
    await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
    await captureThemes(page, info, 'option-preset-manager-mobile');
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  }

  const expectedAfterMove = [initialOrder[2]!, initialOrder[0]!, initialOrder[1]!];
  await rows.nth(2).dragTo(rows.nth(0), { targetPosition: { x: 40, y: 8 } });
  await expect.poll(titles).toEqual(expectedAfterMove);

  await page.reload();
  await navigationAction(page, '설정');
  const reloadedDialog = page.getByRole('dialog', { name: '설정' });
  await reloadedDialog.getByRole('tab', { name: '기본 프롬프트' }).click();
  const reloadedFold = reloadedDialog.locator('details.pc-composer-fold');
  await expect(reloadedFold).toHaveAttribute('open', '');
  const optionLabels = await reloadedFold
    .getByLabel('옵션 프리셋', { exact: true })
    .locator('option')
    .allTextContents();
  expect(optionLabels.slice(2)).toEqual(expectedAfterMove);

  await reloadedDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
  await expect(reloadedDialog).toBeHidden();

  await page.locator('button[data-composer-more]').click();
  const quickPresetSelect = page.getByLabel('빠른 옵션 프리셋', { exact: true });
  await expect(quickPresetSelect).toBeVisible();
  await quickPresetSelect.selectOption({ label: '거인녀 (잔혹)' });
  await expect(page.getByTestId('active-option-preset')).toHaveText('거인녀 (잔혹)');
  await page.keyboard.press('Escape');
  await expect(quickPresetSelect).toBeHidden();

  if (visualReview) await captureThemes(page, info, 'composer-active-context-desktop');
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await page.locator('button[data-composer-more]').click();
  await expect(page.locator('.composer-menu-summary')).toContainText('거인녀 (잔혹)');
  if (visualReview) await captureThemes(page, info, 'composer-more-mobile');
});

test('PROMPTCOMBO_BOT_TOGGLES native Risu bot with customModuleToggle opens cleanly and keeps fixed bot toggles when applying an option preset', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const suffix = Date.now();
  await seedToneOptions(
    request,
    'SYNTHETIC_BOT_TOGGLE_PROMPT',
    `봇 토글 옵션 테스트 프롬프트 ${suffix}`,
    [
      ['부드럽게', '0'],
      ['잔혹하게', '2'],
    ]
  );

  const botTitle = `커스텀 토글 봇 ${suffix}`;
  const botResponse = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title: botTitle,
      description: '커스텀 모듈 토글 테스트 봇',
      text: 'Synthetic bot body',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: `bot-toggle-${suffix}`,
        revision: 1,
        title: botTitle,
        description: '커스텀 모듈 토글 테스트 봇',
        body: 'Synthetic bot body',
        lore: [],
        nativeRisu: {
          version: 1,
          sourceHash: 'a'.repeat(64),
          card: {
            name: botTitle,
            description: 'Synthetic bot body',
            creator_notes: '커스텀 모듈 토글 테스트 봇',
            first_mes: '만화경의 막이 올라갑니다.',
            alternate_greetings: [],
            extensions: { risuai: { customScripts: [] } },
          },
          module: {
            name: 'Toggle Module',
            customModuleToggle:
              'mk_stage_ui=무대 합성 스틸=select=켜기 (기본),접기 (텍스트 집중)\nmk_hud_ui=하단 상태창=select=켜기 (기본),숨김',
            regex: [],
          },
          assets: [],
        },
      },
    },
  });
  expect(botResponse.ok(), await botResponse.text()).toBe(true);
  const bot = (await botResponse.json()) as Content;

  const chatResponse = await request.post('/api/chats', {
    data: { title: `토글 채팅 ${suffix}`, botId: bot.id },
  });
  expect(chatResponse.ok(), await chatResponse.text()).toBe(true);
  const chat = (await chatResponse.json()) as { id: string };

  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('active-option-preset')).toHaveText('부드럽게');
  await expect(page.getByText('화면을 표시하는 중 문제가 생겼어요.')).toHaveCount(0);

  const optionsBefore = (await (
    await request.get(`/api/chats/${chat.id}/options`)
  ).json()) as ChatOptionState;
  const fixBotToggleResponse = await request.post(`/api/chats/${chat.id}/options/fixed`, {
    data: {
      expectedRevision: optionsBefore.revision,
      operationId: `fix-bot-toggle-${suffix}`,
      binding: optionsBefore.binding,
      values: { mk_stage_ui: '1' },
    },
  });
  expect(fixBotToggleResponse.ok(), await fixBotToggleResponse.text()).toBe(true);

  await page.reload();
  await expect(page.getByTestId('active-option-preset')).toHaveText('부드럽게');

  await page.locator('button[data-composer-more]').click();
  const quickPresetSelect = page.getByLabel('빠른 옵션 프리셋', { exact: true });
  await expect(quickPresetSelect).toBeVisible();
  await quickPresetSelect.selectOption({ label: '잔혹하게' });
  await expect(page.getByTestId('active-option-preset')).toHaveText('잔혹하게');

  const optionsAfter = (await (
    await request.get(`/api/chats/${chat.id}/options`)
  ).json()) as ChatOptionState;
  expect(optionsAfter.fixedValues).toEqual({ tone: '2', mk_stage_ui: '1' });
});

async function mockHelperSession(page: Page, scope: AcpSession['scope'], accept?: Promise<void>) {
  const sentPayloads: Record<string, unknown>[] = [];
  const fakeSessionId = 'acp-browser-test-session';

  await page.route('**/api/acp/status', (route) =>
    route.fulfill({
      json: {
        state: 'idle',
        executable: 'agy',
        version: '1.5.26',
        accountTier: 'AI Ultra',
        idleShutdownMs: 900_000,
        activeSessions: 0,
        configOptions: [],
        loginCommand: 'agy acp --login',
        customInstructions: '',
        error: null,
      },
    })
  );
  const session = () => ({
    id: fakeSessionId,
    scopeKey: acpScopeKey(acpScopeFromWire(scope)),
    chatId: scope.kind === 'chat' ? scope.chatId : null,
    scope,
    title: '서재 테스트 대화',
    modelId: null,
    thoughtLevel: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const sessionDetail = () => ({
    session: session(),
    messages: [],
    running: false,
    pendingPermissions: [],
    configOptions: [],
    usage: null,
    loadedFromAcp: true,
  });
  await page.route('**/api/acp/sessions**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname === '/api/acp/sessions') {
      return route.fulfill({ json: [{ ...session(), running: false, pendingPermissions: 0 }] });
    }
    if (req.method() === 'GET' && url.pathname === `/api/acp/sessions/${fakeSessionId}`) {
      return route.fulfill({ json: sessionDetail() });
    }
    if (req.method() === 'POST' && url.pathname === `/api/acp/sessions/${fakeSessionId}/messages`) {
      const payload = req.postDataJSON() as Record<string, unknown>;
      sentPayloads.push(payload);
      await accept;
      await route.fulfill({
        json: {
          accepted: true,
          message: {
            id: `msg-${sentPayloads.length}`,
            role: 'user',
            text: String(payload.text ?? ''),
            createdAt: new Date().toISOString(),
          },
        },
      });
      return;
    }
    if (req.method() !== 'GET') return route.abort();
    await route.continue();
  });
  return sentPayloads;
}

test('Helper panel drops the prompt card target when another editor opens', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent = await mockHelperSession(page, { kind: 'library', workId: 'prompts' }, held);
  const prefix = `도우미 대상 ${Date.now()}`;
  const create = async (title: string) => {
    const response = await request.post('/api/prompt-presets', {
      data: { title, role: 'main', program: createDefaultRisuPrompt(title) },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as PromptPreset;
  };
  const a = await create(`${prefix} 항구`);
  const b = await create(`${prefix} 도서관`);
  await page.goto('/');
  await navigationAction(page, '프롬프트');
  const panel = page.getByTestId('prompt-library');
  await panel.getByLabel('프롬프트 검색', { exact: true }).fill(prefix);
  const attach = async (item: PromptPreset) => {
    const card = panel.locator(`[data-library-item-id="${item.id}"]`);
    await card.getByLabel(`${item.title} 메뉴`, { exact: true }).click();
    await card.getByRole('button', { name: '도우미에게 묻기', exact: true }).click();
  };
  const helper = page.locator('#helper-panel');
  const chip = helper.locator('.acp-handoff-chip');
  const input = helper.getByLabel('도우미 요청 입력', { exact: true });
  const send = helper.getByRole('button', { name: '요청 보내기', exact: true });
  await attach(b);
  await input.fill('먼저 이 카드를 확인해 줘');
  await send.click();
  try {
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ editor: { targetId: b.id } });
    await attach(a);
    await expect(chip).toContainText(`편집 자료: ${a.title}`);
    await input.fill('지금 열린 자료를 검토해 줘');
    await expect(send).toBeDisabled();
  } finally {
    release();
  }
  await expect(send).toBeEnabled();
  await expect(chip).toContainText(`편집 자료: ${a.title}`);
  await panel.getByRole('button', { name: `${b.title} 프롬프트 편집`, exact: true }).click();
  await expect(panel.getByLabel('프롬프트 이름', { exact: true })).toHaveValue(b.title);
  await expect(chip).toContainText(`열린 프롬프트: ${b.title}`);
  await input.press('Control+Enter');
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ editor: { targetId: b.id, title: b.title } });
});

test('Helper panel protects an unsent request and its attachments before replacing it with lore', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const { chat } = await createReadingChat(request, `도우미 로어 ${Date.now()}`, 1);
  const sent = await mockHelperSession(page, { kind: 'chat', chatId: chat.id });
  await page.goto(`/?chat=${chat.id}`);
  await page.getByRole('button', { name: '원문 보기', exact: true }).click();
  const prose = page.getByTestId('source-text').first();
  await expect(prose).toBeVisible();
  const registerLore = async (offset: number) => {
    const snippet = await prose.evaluate((body, start) => {
      const root = body.querySelector('.risu-message-surface')?.shadowRoot ?? body;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = node.textContent ?? '';
        if (text.trim().length < start + 8) continue;
        node.parentElement?.scrollIntoView({ block: 'center' });
        window.getSelection()?.setBaseAndExtent(node, start, node, start + 8);
        document.dispatchEvent(new Event('selectionchange'));
        return text.slice(start, start + 8).trim();
      }
      throw new Error('선택할 원고가 없어요.');
    }, offset);
    await page.getByTestId('selection-register-lore').click();
    return snippet;
  };
  const helper = page.locator('#helper-panel');
  const input = helper.getByLabel('도우미 요청 입력', { exact: true });
  const confirm = page.getByRole('alertdialog', { name: '도우미 요청을 바꿀까요?' });
  const first = await registerLore(0);
  await expect(input).toHaveValue(/다음 본문 발췌/);
  expect(await input.inputValue()).toContain(first);
  await expect(confirm).toBeHidden();

  // Replacing an untouched auto-filled template does not interrupt with a confirmation dialog.
  const replaced = await registerLore(1);
  await expect(confirm).toBeHidden();
  expect(await input.inputValue()).toContain(replaced);

  await input.fill('작성 중인 요청');
  await helper.locator('input[type="file"]').setInputFiles({
    name: '기존.png',
    mimeType: 'image/png',
    buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 4, height: 4 } }),
  });
  const attachment = helper.getByRole('img', { name: '기존.png' });
  await expect(attachment).toBeVisible();
  await registerLore(1);
  await confirm.getByRole('button', { name: '취소', exact: true }).click();
  await expect(input).toHaveValue('작성 중인 요청');
  await expect(attachment).toBeVisible();
  await input.fill('');
  const next = await registerLore(2);
  await confirm.getByRole('button', { name: '요청 바꾸기' }).click();
  await expect(attachment).toBeHidden();
  expect(await input.inputValue()).toContain(next);
  expect(sent).toHaveLength(0);
  await input.press('Control+Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).not.toHaveProperty('images');
  expect(sent[0]).not.toHaveProperty('editor');
  expect(sent[0]).not.toHaveProperty('selection');
});

test('Helper panel attaches open library bot context, submits on Ctrl+Enter including IME composition, and unified model roles render cleanly', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const bot = await createContent(request, `도우미 컨텍스트 봇 ${Date.now()}`);
  const sentPayloads = await mockHelperSession(page, { kind: 'library', workId: 'bot' });

  await page.goto('/');
  await navigationAction(page, '서재');
  const libraryPanel = page.getByTestId('library-panel');
  await expect(libraryPanel).toBeVisible();
  await libraryPanel.getByRole('button', { name: `${bot.title} 편집`, exact: true }).click();
  await expect(page.getByLabel('봇 이름', { exact: true })).toHaveValue(bot.title);

  await page.getByRole('button', { name: '도우미 열기', exact: true }).first().click();
  const helper = page.locator('#helper-panel');
  await expect(helper).toBeVisible();
  await expect(helper.locator('.acp-handoff-chip')).toContainText(`열린 봇: ${bot.title}`);

  const input = helper.getByLabel('도우미 요청 입력', { exact: true });
  await input.fill('이 봇 설명을 검토해 줘');
  await input.press('Control+Enter');
  await expect.poll(() => sentPayloads.length).toBe(1);
  await expect(input).toHaveValue('');
  expect(sentPayloads[0]).toMatchObject({
    text: '이 봇 설명을 검토해 줘',
    editor: {
      kind: 'content',
      targetId: bot.id,
      title: bot.title,
      source: 'saved',
    },
  });

  // Also verify Ctrl+Enter submits during Korean IME composition (keyCode 229 / isComposing)
  await input.fill('한글 조합 중 전송 테스트');
  await input.evaluate((node) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'isComposing', { value: true });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    node.dispatchEvent(event);
  });
  await expect.poll(() => sentPayloads.length).toBe(2);
  await expect(input).toHaveValue('');
  expect(sentPayloads[1]).toMatchObject({ text: '한글 조합 중 전송 테스트' });

  // Verify unified model roles & cleaned up legacy helper/deprecated controls
  await navigationAction(page, '설정');
  await selectSettingsSection(page, '역할별 모델');
  const modelSettings = page.getByRole('region', { name: '역할별 모델 설정', exact: true });
  await expect(modelSettings.getByLabel('선택 문장 수정 모델', { exact: true })).toHaveCount(0);
  await expect(modelSettings.getByLabel('보조 모델', { exact: true })).toBeVisible();
  await expect(modelSettings.getByLabel('삽화 프롬프트 모델', { exact: true })).toBeVisible();
  await expect(modelSettings.getByLabel('채팅 요약 길이', { exact: true })).toHaveCount(0);
  await expect(modelSettings.getByText('도우미 작업 제한 시간 (분)')).toHaveCount(0);
  await expect(modelSettings.getByText('도우미 요약 길이')).toHaveCount(0);

  // Verify 삽화 tab no longer shows duplicate prompt model selects and links to 역할별 모델
  await selectSettingsSection(page, '삽화');
  const illustrationSettings = page.getByRole('region', { name: '삽화 설정', exact: true });
  await expect(illustrationSettings.getByText('삽화 프롬프트 모델', { exact: true })).toBeVisible();
  await expect(illustrationSettings.getByLabel('프롬프트 모델', { exact: true })).toHaveCount(0);
  await illustrationSettings.getByRole('button', { name: /역할별 모델에서/ }).click();
  await expect(page.getByRole('region', { name: '역할별 모델 설정', exact: true })).toBeVisible();
});

test('Helper panel creates AGY conversations with picked model and thought level and switches cleanly', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const options = (id: string, ...values: string[]) => ({
    id,
    name: id,
    currentValue: values[0],
    options: values.map((value) => ({ value, name: value })),
  });
  const agyConfig = [
    options('model', 'model-A', 'model-B'),
    options('thought_level:model-A', 'low', 'medium'),
    options('thought_level:model-B', 'high', 'xhigh'),
  ];
  const status: AcpStatus = {
    state: 'idle',
    executable: 'agy',
    version: '1.5.30',
    accountTier: 'Google AI Ultra',
    idleShutdownMs: 900_000,
    activeSessions: 0,
    configOptions: agyConfig,
    loginCommand: '',
    customInstructions: '',
    error: null,
  };
  const sessions: AcpSession[] = [
    {
      id: 'old-session',
      scopeKey: 'library:bot',
      scope: { kind: 'library', workId: 'bot' },
      chatId: null,
      title: '기존 대화',
      modelId: 'model-A',
      thoughtLevel: 'low',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ];
  const creates: unknown[] = [];
  const messages: unknown[] = [];
  await page.route('**/api/acp/status', (route) => route.fulfill({ json: status }));
  await page.route('**/api/acp/sessions**', async (route) => {
    const req = route.request();
    const [, id, action] = new URL(req.url()).pathname.slice('/api/acp/sessions'.length).split('/');
    if (!id && req.method() === 'GET') {
      return route.fulfill({
        json: sessions.map((session) => ({ ...session, running: false, pendingPermissions: 0 })),
      });
    }
    if (!id && req.method() === 'POST') {
      const input = req.postDataJSON();
      creates.push(input);
      const created = { ...sessions[0], ...input, id: 'new-session', title: '새 도우미 대화' };
      sessions.push(created);
      return route.fulfill({ json: created });
    }
    const session = sessions.find((item) => item.id === id);
    if (!session) return route.fulfill({ status: 404 });
    if (action === 'messages') {
      messages.push({ id, ...req.postDataJSON() });
      return route.fulfill({ json: { accepted: true } });
    }
    const detail = {
      session,
      messages: [],
      running: false,
      pendingPermissions: [],
      configOptions: agyConfig,
      usage: null,
      loadedFromAcp: true,
    };
    if (action === 'stream') {
      return route.fulfill({
        contentType: 'text/event-stream',
        body: `event: acp\ndata: ${JSON.stringify({ type: 'snapshot', detail })}\n\n`,
      });
    }
    return route.fulfill({ json: detail });
  });
  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '도우미 열기', exact: true }).first().click();
  const helper = page.locator('#helper-panel');
  const input = helper.getByLabel('도우미 요청 입력');
  const modelTrigger = helper.locator('.acp-model-trigger');
  const thought = helper.getByLabel('사고 수준 선택');
  const session = helper.getByLabel('도우미 대화 선택');

  await expect(session).toHaveValue('old-session');
  await expect(input).toBeEnabled();
  await expect(modelTrigger).not.toContainText('AGY');
  await expect(modelTrigger).toContainText('model-A');

  await helper.getByRole('button', { name: '새 도우미 대화' }).click();
  await expect(session).toHaveValue('');
  await thought.selectOption('medium');

  await modelTrigger.click();
  const picker = page.getByRole('dialog', { name: '도우미 모델 선택' });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: /model-B/ }).click();
  await expect(picker).toBeHidden();
  await expect(modelTrigger).toContainText('model-B');
  await expect(thought).toHaveValue('high');
  await thought.selectOption('xhigh');

  await input.fill('전개를 세 가지 제안해 줘.');
  await helper.getByRole('button', { name: '요청 보내기' }).click();
  await expect
    .poll(() => messages)
    .toEqual([{ id: 'new-session', text: '전개를 세 가지 제안해 줘.' }]);
  expect(creates).toEqual([
    { scope: sessions[0].scope, modelId: 'model-B', thoughtLevel: 'xhigh' },
  ]);
  await expect(session).toHaveValue('new-session');
  await expect(input).toBeEnabled();
  if (visualReview) await captureThemes(helper, info, 'helper-agy');

  await page.setViewportSize({ width: MOBILE_WIDTH, height: 845 });
  await expect(modelTrigger).toBeVisible();
  await expect(helper.getByRole('button', { name: '요청 보내기' })).toBeInViewport();
  expect(
    await helper.locator('.acp-composer-box').evaluate((el) => el.scrollWidth <= el.clientWidth)
  ).toBe(true);
  if (visualReview) await captureThemes(helper, info, 'helper-agy-mobile');

  await session.selectOption('old-session');
  await expect(modelTrigger).toContainText('model-A');
  await session.selectOption('new-session');
  await expect(modelTrigger).toContainText('model-B');
  await expect(thought).toHaveValue('xhigh');
});

test('Helper model picker searches primary and secondary models without legacy AGY badges', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const agyConfig = [
    {
      id: 'model',
      name: '모델',
      category: 'model',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6', secondary: true },
        { value: 'gemini-flash-lite', name: 'Gemini Flash Lite', secondary: true },
      ],
    },
    {
      id: 'thought_level:gemini-4-neon',
      category: 'thought_level',
      name: '사고 강도',
      currentValue: 'high',
      options: [
        { value: 'low', name: '낮음' },
        { value: 'high', name: '높음' },
        { value: 'xhigh', name: '매우 높음' },
      ],
    },
    {
      id: 'thought_level:claude-opus-4-6',
      category: 'thought_level',
      name: '사고 강도',
      currentValue: 'default',
      options: [
        { value: 'default', name: '기본' },
        { value: 'high', name: '높음' },
        { value: 'max', name: '최대' },
      ],
    },
  ];
  const status: AcpStatus = {
    state: 'idle',
    executable: 'agy',
    version: '1.5.30',
    accountTier: 'Google AI Ultra',
    idleShutdownMs: 900_000,
    activeSessions: 0,
    configOptions: agyConfig,
    loginCommand: '',
    customInstructions: '',
    error: null,
  };

  await page.route('**/api/acp/status', (route) => route.fulfill({ json: status }));
  await page.route('**/api/acp/sessions**', (route) => route.fulfill({ json: [] }));

  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '도우미 열기', exact: true }).first().click();

  const helper = page.locator('#helper-panel');
  const modelTrigger = helper.locator('.acp-model-trigger');
  const thought = helper.getByLabel('사고 수준 선택');

  await expect(modelTrigger).not.toContainText('AGY');
  await expect(modelTrigger).toContainText('Gemini 4 Neon');
  await expect(thought).toHaveValue('high');

  await modelTrigger.click();
  const picker = page.getByRole('dialog', { name: '도우미 모델 선택' });
  await expect(picker).toBeVisible();
  const agyGroup = picker.getByRole('region', { name: 'Antigravity' });
  await expect(agyGroup.getByText('AGY', { exact: true })).toHaveCount(0);
  await expect(agyGroup.getByText('AGY 경유')).toHaveCount(0);
  await expect(agyGroup.getByText('Antigravity 구독 할당량으로 실행')).toHaveCount(0);
  if (visualReview) await captureThemes(picker, info, 'helper-model-picker-clean');

  await agyGroup.getByRole('button', { name: /Orchestrator \(Neon\)/ }).click();
  await expect(modelTrigger).not.toContainText('AGY');
  await expect(modelTrigger).toContainText('Orchestrator (Neon)');
  await expect(thought).toHaveCount(0);

  await modelTrigger.click();
  await expect(picker).toBeVisible();
  await picker.getByLabel('도우미 모델 검색').fill('4.6');
  await picker.getByRole('button', { name: /Claude Opus 4\.6/ }).click();
  await expect(modelTrigger).toContainText('Claude Opus 4.6');
  await expect(thought).toBeVisible();
  await expect(thought.locator('option')).toHaveText(['기본', '높음', '최대']);

  await modelTrigger.click();
  await picker.getByLabel('도우미 모델 검색').fill('Flash Lite');
  await picker.getByRole('button', { name: /Gemini Flash Lite/ }).click();
  await expect(modelTrigger).toContainText('Gemini Flash Lite');
  await expect(thought).toHaveCount(0);
});

test('Helper panel takes mobile menu focus, returns it on Escape and keeps a drafted starter', async ({
  page,
  request,
}) => {
  const bot = await createContent(request, `도우미 포커스 ${Date.now()}`);
  const chat = await request.post('/api/chats', { data: { title: bot.title, botId: bot.id } });
  expect(chat.ok()).toBe(true);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.route('**/api/acp/status', (route) =>
    route.fulfill({ json: { state: 'idle', configOptions: [] } })
  );
  await page.goto(`/?chat=${(await chat.json()).id}`);
  const menu = page.getByLabel('채팅 메뉴', { exact: true });
  const helper = page.getByRole('dialog', { name: '도우미 패널' });
  const open = async () => {
    await menu.click();
    await page.getByRole('button', { name: '도우미 열기', exact: true }).click();
    await expect(helper).toBeVisible();
  };
  await open();
  await expect(helper.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(helper).toBeHidden();
  await expect(menu).toBeFocused();
  await open();
  const input = helper.getByLabel('도우미 요청 입력');
  const starter = helper.getByRole('button', { name: '다음 장면 제안' });
  await starter.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(/전개 후보/);
  await expect(starter).toBeHidden();
  const draft = '무전기에서 들린 종소리를 중심으로 다음 장면을 제안해 줘.';
  await input.fill(draft);
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await open();
  await expect(input).toHaveValue(draft);
  await expect(helper.getByRole('button', { name: '요청 보내기' })).toBeInViewport();
});

test('LIBROLES native work menus and the all-items picker offer only usable roles', async ({
  page,
  request,
}) => {
  const prefix = `LIBROLES ${Date.now()}`;
  const title = `${prefix} 작품`;
  const legacy = await createContent(request, `${prefix} Risu`);
  const result = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      description: '',
      format: 'native-work-v1',
      work: createEmptyNativeWork(),
    },
  });
  expect(result.ok()).toBe(true);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const panel = page.getByTestId('library-panel');
  await panel.getByLabel('서재 검색', { exact: true }).fill(title);
  await panel.getByRole('button', { name: `${title} 편집`, exact: true }).click();
  const studio = panel.locator('.editor-studio');
  await studio.getByLabel('자료 메뉴', { exact: true }).click();
  await expect(studio.getByRole('button', { name: /페르소나로 사용|모듈로 추가/ })).toHaveCount(0);
  await studio.getByRole('button', { name: '설정 후 새 채팅', exact: true }).click();
  const persona = page.getByRole('button', { name: '시작 페르소나', exact: true });
  await persona.click();
  const picker = page.getByRole('dialog', { name: '시작 페르소나', exact: true });
  await picker.getByRole('radio', { name: '모든 자료' }).click();
  await picker.getByRole('searchbox').fill(prefix);
  await expect(picker.getByText(title, { exact: true })).toHaveCount(0);
  await picker.getByText(legacy.title, { exact: true }).click();
  await expect(persona).toContainText(legacy.title);
});

test('Native work chat attachments preserve titles without index shift and composer module picker toggles per-chat modules', async ({
  page,
  request,
}, info) => {
  const prefix = `CHATMOD ${Date.now()}`;
  const packageViews: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/packages/resolve')
      packageViews.push(req.postDataJSON().view);
  });
  const requiredModRes = await request.post('/api/content', {
    data: {
      kind: 'module',
      title: `${prefix} 필수 모듈`,
      description: '봇에 기본 포함된 모듈',
      format: 'native-module-v1',
      module: {
        ...createEmptyNativeModule(),
        documents: [{ id: 'ferry', title: '항해 일지', mode: 'always', textMd: '선원의 기록' }],
        translationGuide: {
          instructions: '뱃사람의 말투를 살린다.',
          terms: [{ source: 'Mira', target: '미라' }],
        },
      },
    },
  });
  expect(requiredModRes.ok()).toBe(true);
  const requiredMod = (await requiredModRes.json()) as Content;

  const extraModRes = await request.post('/api/content', {
    data: {
      kind: 'module',
      title: `${prefix} 채팅 전용 모듈`,
      description: '특정 채팅에만 추가하는 모듈',
      format: 'native-module-v1',
      module: createEmptyNativeModule(),
    },
  });
  expect(extraModRes.ok()).toBe(true);
  const extraMod = (await extraModRes.json()) as Content;

  const folderModRes = await request.post('/api/content', {
    data: {
      kind: 'module',
      title: `${prefix} 폴더 소속 모듈`,
      description: '폴더 필터 검증용 모듈',
      format: 'native-module-v1',
      module: createEmptyNativeModule(),
    },
  });
  expect(folderModRes.ok()).toBe(true);
  const folderMod = (await folderModRes.json()) as Content;

  const folderTitle = `${prefix} 전용 폴더`;
  const folderRes = await request.post('/api/library/folders', {
    data: { category: 'module', title: folderTitle },
  });
  expect(folderRes.ok()).toBe(true);
  const moduleFolder = ((await folderRes.json()) as LibraryOrganization).folders.find(
    (entry) => entry.title === folderTitle
  )!;
  const moveRes = await request.post('/api/library/organization/move', {
    data: {
      items: [{ kind: 'content', id: folderMod.id }],
      category: 'module',
      folderId: moduleFolder.id,
    },
  });
  expect(moveRes.ok()).toBe(true);

  const legacyBot = await createContent(request, `${prefix} 레거시 봇`);

  const work = createEmptyNativeWork();
  work.modules = [{ id: requiredMod.id, revision: requiredMod.revision }];
  const botRes = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title: `${prefix} 네이티브 작품`,
      description: '네이티브 테스트 작품',
      format: 'native-work-v1',
      work,
    },
  });
  expect(botRes.ok()).toBe(true);
  const bot = (await botRes.json()) as Content;

  const chatRes = await request.post('/api/chats', {
    data: {
      title: bot.title,
      botId: bot.id,
    },
  });
  expect(chatRes.ok()).toBe(true);
  const chat = (await chatRes.json()) as { id: string };

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${chat.id}`);

  // 1. Open composer more menu and toggle per-chat module in ChatModulePicker.
  const moreBtn = page.locator('button[data-composer-more]');
  await moreBtn.click();
  const moduleMenuBtn = page.getByTestId('composer-menu-modules');
  await expect(moduleMenuBtn).toContainText('모듈 1개');
  await moduleMenuBtn.click();

  const picker = page.getByRole('dialog', { name: '이 채팅의 모듈', exact: true });
  await expect(picker).toBeVisible();
  // The shared browser workspace may already have more than one page of bot cards.
  // Keep the same set of fixtures in view while testing folder and category filters.
  await picker.getByRole('searchbox', { name: '모듈 검색' }).fill(prefix);
  await expect(picker.getByRole('radio', { name: '모듈', exact: true })).toBeChecked();
  await expect(picker.getByRole('button', { name: new RegExp(legacyBot.title) })).toHaveCount(0);

  const requiredBtn = picker.getByRole('button', { name: new RegExp(requiredMod.title) });
  await expect(requiredBtn).toBeDisabled();
  await expect(requiredBtn).toContainText('봇 포함');
  expect(packageViews).toEqual(['summary']);

  // Folder filter narrows modules cleanly.
  const folderSelect = picker.getByLabel('모듈 폴더', { exact: true });
  await folderSelect.selectOption(moduleFolder.id);
  await expect(picker.getByRole('button', { name: new RegExp(folderMod.title) })).toBeVisible();
  await expect(picker.getByRole('button', { name: new RegExp(extraMod.title) })).toHaveCount(0);
  await folderSelect.selectOption('all');

  // Switching to "모든 자료" exposes legacy Risu cards usable as modules; attaching keeps them visible on the "모듈" tab until removed.
  await picker.getByRole('radio', { name: '모든 자료', exact: true }).click();
  const legacyBtn = picker.getByRole('button', { name: new RegExp(legacyBot.title) });
  await expect(legacyBtn).toBeVisible();
  await legacyBtn.click();
  await expect(legacyBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(legacyBtn).toContainText('추가됨');
  await picker.getByRole('radio', { name: '모듈', exact: true }).click();
  await expect(legacyBtn).toBeVisible();
  await expect(legacyBtn).toContainText('봇');
  await legacyBtn.click();
  await expect(legacyBtn).toHaveCount(0);

  const extraBtn = picker.getByRole('button', { name: new RegExp(extraMod.title) });
  await expect(extraBtn).toHaveAttribute('aria-pressed', 'false');
  await extraBtn.click();
  await expect(extraBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(extraBtn).toContainText('추가됨');

  if (visualReview) await captureThemes(picker, info, 'chat-module-picker-active');

  // 2. Jump directly from picker footer to Chat Settings -> 사용 자료 and verify no index shift or redundant resolve.
  const resolvesBeforeSettings = packageViews.length;
  await picker.getByRole('button', { name: '사용 자료에서 자세히 보기', exact: true }).click();
  const settingsDialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
  await expect(settingsDialog).toBeVisible();
  const attachmentsSection = settingsDialog.getByRole('region', { name: '사용 중인 자료' });
  await expect(attachmentsSection.locator('.package-attachment-fixed-bot h3')).toHaveText(
    bot.title
  );
  await expect(attachmentsSection.getByText('사용 중인 자료')).toHaveCount(0);
  await expect(
    attachmentsSection.locator('article').filter({ hasText: '필수 모듈 (자동 포함)' })
  ).toContainText(requiredMod.title);
  await expect(
    attachmentsSection.locator('article').filter({ hasText: '추가 모듈' })
  ).toContainText(extraMod.title);
  const linked = attachmentsSection.locator('article').filter({ hasText: requiredMod.title });
  await linked.locator('summary').filter({ hasText: '로어 1개' }).click();
  await expect(linked.getByText('항해 일지', { exact: true })).toBeVisible();
  await linked.locator('summary').filter({ hasText: '번역 지침, 용어 1개' }).click();
  await expect(linked.getByText('뱃사람의 말투를 살린다.')).toBeVisible();
  expect(packageViews.length).toBe(resolvesBeforeSettings);
  expect(new Set(packageViews)).toEqual(new Set(['summary']));

  // Bot-required and already-attached modules are excluded from the settings add picker.
  await attachmentsSection.getByRole('button', { name: '함께 사용하는 모듈', exact: true }).click();
  const addModuleDialog = page.getByRole('dialog', { name: '함께 사용하는 모듈', exact: true });
  await expect(addModuleDialog).toBeVisible();
  await expect(
    addModuleDialog.getByRole('button', { name: new RegExp(requiredMod.title) })
  ).toHaveCount(0);
  await expect(
    addModuleDialog.getByRole('button', { name: new RegExp(extraMod.title) })
  ).toHaveCount(0);
  await expect(
    addModuleDialog.getByRole('button', { name: new RegExp(folderMod.title) })
  ).toBeVisible();
  await addModuleDialog
    .getByRole('button', { name: '함께 사용하는 모듈 닫기', exact: true })
    .click();
  await expect(addModuleDialog).toBeHidden();

  await settingsDialog.getByRole('button', { name: '채팅 설정 닫기', exact: true }).click();
  await expect(settingsDialog).toBeHidden();

  // 3. Re-open composer menu, confirm count updated to 2, then remove extra module cleanly.
  await moreBtn.click();
  await expect(moduleMenuBtn).toContainText('모듈 2개');
  await moduleMenuBtn.click();
  await expect(picker).toBeVisible();
  await extraBtn.click();
  await expect(extraBtn).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();

  await moreBtn.click();
  await expect(moduleMenuBtn).toContainText('모듈 1개');
});

test('ChatModulePicker keeps multi-line choice cards unclipped and non-overlapping when scrolling many modules', async ({
  page,
  request,
}, info) => {
  const prefix = `MODSCROLL ${Date.now()}`;
  const createdIds: string[] = [];
  const createModule = async (index: number) => {
    const res = await request.post('/api/content', {
      data: {
        kind: 'module',
        title: `${prefix} 장문 설명 모듈 ${String(index).padStart(2, '0')} — 캠퍼스 로어와 관계 규칙`,
        description:
          '여러 줄에 걸쳐 표시되는 긴 모듈 설명입니다. 스크롤이 생길 만큼 모듈이 많아져도 카드 테두리가 납작하게 눌리거나 아래 카드의 제목과 겹치지 않아야 합니다.',
        format: 'native-module-v1',
        module: createEmptyNativeModule(),
      },
    });
    expect(res.ok(), await res.text()).toBe(true);
    const mod = (await res.json()) as Content;
    createdIds.push(mod.id);
    return mod;
  };

  try {
    const modules = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => createModule(idx + 1))
    );
    const work = createEmptyNativeWork();
    work.modules = [{ id: modules[0]!.id, revision: modules[0]!.revision }];
    const botRes = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title: `${prefix} 스크롤 테스트 작품`,
        description: '모듈 피커 스크롤 검증용 작품',
        format: 'native-work-v1',
        work,
      },
    });
    expect(botRes.ok(), await botRes.text()).toBe(true);
    const bot = (await botRes.json()) as Content;
    createdIds.push(bot.id);

    const chatRes = await request.post('/api/chats', {
      data: { title: bot.title, botId: bot.id },
    });
    expect(chatRes.ok(), await chatRes.text()).toBe(true);
    const chat = (await chatRes.json()) as { id: string };

    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1440 });
    await page.goto(`/?chat=${chat.id}`);

    await page.locator('button[data-composer-more]').click();
    await page.getByTestId('composer-menu-modules').click();

    const picker = page.getByRole('dialog', { name: '이 채팅의 모듈', exact: true });
    await expect(picker).toBeVisible();
    await expect(picker.locator('[data-content-choice]').first()).toBeVisible();

    const assertChoicesNotSquished = async () => {
      const metrics = await picker.locator('.content-picker-results').evaluate((container) => {
        const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-content-choice]')];
        const rows = buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          const copy = button.querySelector<HTMLElement>('.content-picker-copy');
          const copyRect = copy ? copy.getBoundingClientRect() : rect;
          return {
            top: rect.top,
            bottom: rect.bottom,
            height: rect.height,
            leadTop: copyRect.top,
            leadBottom: copyRect.bottom,
          };
        });
        return {
          clientHeight: container.clientHeight,
          scrollHeight: container.scrollHeight,
          count: rows.length,
          rows,
        };
      });

      expect(metrics.count).toBeGreaterThanOrEqual(12);
      expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
      for (let i = 0; i < metrics.rows.length; i++) {
        const row = metrics.rows[i]!;
        expect(
          row.leadTop,
          `row ${i} content overflows above button border`
        ).toBeGreaterThanOrEqual(row.top - 0.5);
        expect(
          row.leadBottom,
          `row ${i} content overflows below button border`
        ).toBeLessThanOrEqual(row.bottom + 0.5);
        if (i > 0) {
          const prev = metrics.rows[i - 1]!;
          expect(row.top, `row ${i} overlaps previous row ${i - 1}`).toBeGreaterThanOrEqual(
            prev.bottom - 0.5
          );
        }
      }
    };

    // Tall desktop viewport: 50dvh exceeds dialog-body available height, forcing flex shrink on the grid.
    await assertChoicesNotSquished();
    if (visualReview) await captureThemes(picker, info, 'chat-module-picker-overflow');

    // Short viewport: dialog-body shrinks tighter while search/footer stay intact and rows never squish.
    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 560 });
    await assertChoicesNotSquished();
    const searchBox = await picker.getByRole('searchbox', { name: '모듈 검색' }).boundingBox();
    const footerBox = await picker
      .getByRole('button', { name: '사용 자료에서 자세히 보기', exact: true })
      .boundingBox();
    expect(searchBox!.height).toBeGreaterThanOrEqual(40);
    expect(footerBox!.height).toBeGreaterThanOrEqual(40);
  } finally {
    for (const id of createdIds.reverse()) {
      await request.delete(`/api/content/${id}`);
    }
  }
});

test('LIBUI09 matching titles stay distinct across the library, mobile folders and new chat', async ({
  page,
  request,
}) => {
  const title = `LIBUI09 ${Date.now()}`;
  const card = await createContent(request, title);
  const response = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      format: 'native-work-v1',
      work: createEmptyNativeWork(),
      description: card.description,
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const work = (await response.json()) as Content;
  const folderName = `작업 중인 장편 ${title}`;
  const archive = `가져온 캐릭터 카드 ${title}`;
  for (const [name, item] of [
    [folderName, work],
    [archive, card],
  ] as const) {
    const created = await request.post('/api/library/folders', {
      data: { category: 'bot', title: name },
    });
    expect(created.ok()).toBe(true);
    const folder = ((await created.json()) as LibraryOrganization).folders.find(
      (entry) => entry.title === name
    )!;
    const moved = await request.post('/api/library/organization/move', {
      data: {
        items: [{ kind: 'content', id: item.id }],
        category: 'bot',
        folderId: folder.id,
      },
    });
    expect(moved.ok()).toBe(true);
  }
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 1440 });
  await page.goto('/');
  const panel = page.getByTestId('library-panel');
  const search = panel.getByRole('searchbox', { name: '서재 검색' });
  await search.fill(title);
  const heading = panel.getByRole('heading', { name: '서재', exact: true });
  expect(Math.abs((await heading.boundingBox())!.x - (await search.boundingBox())!.x)).toBeLessThan(
    2
  );
  const item = (id: string) => panel.locator(`[data-library-item-id="${id}"]`);
  await expect(item(work.id).locator('.library-open-content')).toHaveAccessibleDescription(
    `작품 ${folderName}`
  );
  await expect(item(card.id).locator('.library-start-chat')).toHaveAccessibleDescription(
    `Risu 카드 ${archive}`
  );

  for (const width of [360, 384, MOBILE_WIDTH]) {
    await page.setViewportSize({ width, height: 891 });
    await expect(
      panel
        .getByRole('button', { name: '새 작품', exact: true })
        .getByText('새 작품', { exact: true })
    ).toBeVisible();
    await expect(panel.getByLabel('자료 정렬')).toBeHidden();
    await expect(heading).toBeVisible();
    expect(
      await heading.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBeLessThanOrEqual(1);
    expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      1
    );
  }
  await panel.getByRole('button', { name: '폴더 찾기', exact: true }).click();
  const folders = page.getByRole('dialog', { name: '폴더 찾기' });
  const field = folders.getByRole('searchbox');
  await field.fill(folderName);
  await field.press('ArrowDown');
  await expect(folders.getByRole('button', { name: folderName })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(folders).toBeHidden();
  await expect(item(work.id)).toBeVisible();
  await expect(item(card.id)).toHaveCount(0);

  await page.getByRole('button', { name: '탐색 메뉴', exact: true }).click();
  await page.getByRole('button', { name: '새 채팅', exact: true }).click();
  const trigger = page.getByRole('button', { name: '시작할 봇', exact: true });
  await trigger.click();
  const picker = page.getByRole('dialog', { name: '시작할 봇', exact: true });
  await picker.getByRole('searchbox').fill(title);
  await expect(
    picker.getByRole('button', { name: `${title} Risu 카드 ${archive}`, exact: true })
  ).toBeVisible();
  await picker.getByRole('button', { name: `${title} 작품 ${folderName}`, exact: true }).click();
  await expect(trigger).toHaveAccessibleDescription(`${title} 작품 ${folderName}`);
});

test('installs opt-in Sherlock Holmes starter work without API keys and opens reader with directing state', async ({
  page,
}) => {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  const catalogResponse = await page.request.get('/api/starter-works');
  expect(catalogResponse.ok()).toBe(true);
  const catalog = (await catalogResponse.json()) as { id: string; title: string }[];
  expect(catalog.some((entry) => entry.id === 'sherlock-holmes')).toBe(true);

  await page.goto('/');
  await page.waitForSelector('#root > *', { state: 'visible' });
  const directStarterButton = page.getByTestId('onboarding-install-starter-work');
  const guideTrigger = page.getByTestId('open-onboarding-guide');
  // Wait for either onboarding, library catalog, or a reader shell to finish loading.
  await expect(
    guideTrigger
      .or(page.getByTestId('library-panel'))
      .or(page.getByTestId('directing-panel-button'))
      .first()
  ).toBeVisible();
  if (await directStarterButton.isVisible()) {
    await directStarterButton.click();
  } else if (await guideTrigger.isVisible()) {
    await guideTrigger.click();
    const guideDialog = page.getByTestId('onboarding-guide');
    await expect(guideDialog).toBeVisible();
    await guideDialog.getByRole('button', { name: '체험 작품 열기', exact: true }).click();
  } else {
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '명령 팔레트' });
    await expect(palette).toBeVisible();
    await palette.getByRole('combobox').fill('우이모리 시작 안내');
    await expect(
      palette.getByRole('option', { name: '우이모리 시작 안내', exact: true })
    ).toBeVisible();
    await palette.getByRole('combobox').press('Enter');
    const guideDialog = page.getByTestId('onboarding-guide');
    await expect(guideDialog).toBeVisible();
    await guideDialog.getByRole('button', { name: '체험 작품 열기', exact: true }).click();
  }

  await expect(page.getByText('로리스턴 가든 3번지의 빈 집', { exact: false })).toBeVisible();
  await page.getByTestId('directing-panel-button').click();
  const directingPanel = page.getByTestId('directing-panel');
  await expect(directingPanel).toBeVisible();
  await directingPanel.getByRole('tab', { name: /서사 상태/u }).click();
  const recap = directingPanel.getByTestId('narrative-recap-card');
  await expect(recap).toBeVisible();
  await expect(recap).toContainText('주인 모를 결혼반지의 출처');
});

test('P0 UI guards: native prompt backup, prompt selection click, bookmark access without rail, reading sheet links and empty story UI theme button', async ({
  page,
  request,
}) => {
  const prefix = `P0GUARD ${Date.now()}`;
  const createdIds: { kind: 'content' | 'prompt'; id: string }[] = [];
  try {
    // 1. Native prompt preset shows .uimori backup button and PromptLibrary selection mode toggles instead of opening editor.
    const promptRes = await request.post('/api/prompt-presets', {
      data: {
        role: 'main',
        title: `${prefix} 네이티브 창작 프롬프트`,
        program: createEmptyNativeCreativeProgram(),
        values: {},
      },
    });
    expect(promptRes.ok(), await promptRes.text()).toBe(true);
    const nativePrompt = (await promptRes.json()) as { id: string; title: string };
    createdIds.push({ kind: 'prompt', id: nativePrompt.id });

    const work = createEmptyNativeWork();
    work.openings = [{ id: 'open-1', title: '시작 장면', textMd: '첫 문장이 시작된다.' }];
    const botRes = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title: `${prefix} 작품`,
        description: 'P0 회귀 테스트 작품',
        format: 'native-work-v1',
        work,
      },
    });
    expect(botRes.ok(), await botRes.text()).toBe(true);
    const bot = (await botRes.json()) as Content;
    createdIds.push({ kind: 'content', id: bot.id });

    const chatRes = await request.post('/api/chats', {
      data: {
        title: bot.title,
        botId: bot.id,
        nativeStart: {
          packageRevision: bot.revision,
          startId: 'open-1',
          idempotencyKey: prefix,
        },
      },
    });
    expect(chatRes.ok(), await chatRes.text()).toBe(true);
    const chat = (await chatRes.json()) as { id: string };

    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
    await page.goto('/');

    // Check PromptLibrary selection mode click + native prompt .uimori backup button.
    await page.getByRole('button', { name: '프롬프트', exact: true }).click();
    const promptPanel = page.locator('#prompt-results');
    await expect(promptPanel).toBeVisible();
    await page.getByRole('button', { name: '선택', exact: true }).click();
    await promptPanel
      .getByRole('button', { name: `${nativePrompt.title} 선택 전환`, exact: true })
      .click();
    await expect(
      promptPanel.locator(`[data-library-item-id="${nativePrompt.id}"]`)
    ).toHaveAttribute('data-selected', 'true');
    await page.getByRole('button', { name: '완료', exact: true }).click();
    await promptPanel
      .getByRole('button', { name: `${nativePrompt.title} 프롬프트 편집`, exact: true })
      .click();
    const studio = page.locator('.editor-studio');
    await studio.getByLabel('프롬프트 관리', { exact: true }).click();
    await expect(studio.getByRole('button', { name: '자료 백업', exact: true })).toBeVisible();

    // 2. Open chat, disable Scene Navigator rail, verify 장면 목록 및 책갈피 + Reading sheet links + Story UI empty-state button.
    await page.goto(`/?chat=${chat.id}`);
    const chatMenu = page.locator('.chat-menu');
    await chatMenu.locator('summary').click();
    await chatMenu.getByRole('button', { name: '읽기 설정', exact: true }).click();
    const readingDialog = page.getByRole('dialog', { name: '읽기 설정', exact: true });
    await expect(readingDialog).toBeVisible();
    await expect(
      readingDialog.getByRole('combobox', { name: '색상 팔레트' }).locator('option').first()
    ).toHaveText('레이아웃 원래 색상');

    const navSwitch = readingDialog.getByRole('switch', { name: '장면 내비게이터' });
    if (await navSwitch.isChecked()) await navSwitch.click();
    await expect(page.getByRole('navigation', { name: '장면 탐색' })).toHaveCount(0);

    // Clicking 글꼴 등록과 관리 jumps to App Settings -> 테마와 색상 -> 글꼴 (verifying onOpenThemes is wired).
    await readingDialog.getByRole('button', { name: /글꼴.*관리/u }).click();
    const settingsDialog = page.getByRole('dialog', { name: '설정', exact: true });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: '이야기 UI', exact: true }).click();
    await expect(
      settingsDialog.getByRole('button', { name: '이야기 UI 테마 만들기', exact: true })
    ).toBeVisible();
    await settingsDialog.getByRole('button', { name: '설정 닫기', exact: true }).click();
    await expect(settingsDialog).toBeHidden();

    // With Scene Navigator rail hidden, Chat Menu still opens 장면 목록 (containing 책갈피).
    await chatMenu.locator('summary').click();
    await chatMenu.getByTestId('chat-menu-scene-list').click();
    const sceneDialog = page.getByRole('dialog', { name: '장면 목록', exact: true });
    await expect(sceneDialog).toBeVisible();
    await expect(sceneDialog.getByText('책갈피', { exact: true })).toBeVisible();
    await sceneDialog.getByRole('button', { name: '장면 목록 닫기', exact: true }).click();
  } finally {
    for (const item of createdIds.reverse()) {
      await request.delete(
        item.kind === 'prompt' ? `/api/prompt-presets/${item.id}` : `/api/content/${item.id}`
      );
    }
  }
});

test('bot edit shortcut opens editor directly from sidebar and chat settings with return-to-chat and draft preservation', async ({
  page,
  request,
}, info) => {
  const prefix = `BOTEDIT ${Date.now()}`;
  const createdIds: string[] = [];
  const createdChatIds: string[] = [];
  try {
    const bot = await createContent(request, `${prefix} 카드 봇`);
    createdIds.push(bot.id);

    const workRes = await request.post('/api/content', {
      data: {
        kind: 'bot',
        title: `${prefix} 네이티브 작품`,
        description: '네이티브 작품 요약',
        format: 'native-work-v1',
        work: createEmptyNativeWork(),
      },
    });
    expect(workRes.ok(), await workRes.text()).toBe(true);
    const work = (await workRes.json()) as Content;
    createdIds.push(work.id);

    const personaRes = await request.post('/api/content', {
      data: {
        kind: 'persona',
        title: `${prefix} 페르소나`,
        description: '페르소나 설명',
        text: '페르소나 본문',
        loading: 'pinned',
        relatedIds: [],
      },
    });
    expect(personaRes.ok(), await personaRes.text()).toBe(true);
    const persona = (await personaRes.json()) as Content;
    createdIds.push(persona.id);

    const chatRes = await request.post('/api/chats', {
      data: {
        title: `${prefix} 진행 채팅`,
        botId: bot.id,
        persona: { id: persona.id, revision: persona.revision },
      },
    });
    expect(chatRes.ok(), await chatRes.text()).toBe(true);
    const chat = (await chatRes.json()) as { id: string; title: string };
    createdChatIds.push(chat.id);

    await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
    await page.goto(`/?chat=${chat.id}`);

    // Type a draft sentence and move the caret into the middle so round-trip preservation is checked.
    const composer = page.getByLabel('다음 장면 요청', { exact: true });
    await expect(composer).toBeVisible();
    const draftText = '잠깐 봇 설명만 고치고 이어 쓸 문장';
    await composer.fill(draftText);
    await composer.evaluate((node: HTMLTextAreaElement) => {
      node.focus();
      node.setSelectionRange(6, 6);
    });

    // 1. Sidebar `...` shows `작품 편집` for Native Work and `봇 편집` for Risu bot.
    const workBranch = page.locator(`.bot-branch[data-bot-id="${work.id}"]`);
    await expect(workBranch).toBeVisible();
    await workBranch.locator('.bot-branch-heading').hover();
    await workBranch.getByLabel(`${work.title} 관리`, { exact: true }).click();
    await expect(workBranch.getByRole('button', { name: '작품 편집', exact: true })).toBeVisible();
    await expect(
      workBranch.getByRole('button', { name: '서재에서 관리', exact: true })
    ).toHaveCount(0);
    await workBranch.getByLabel(`${work.title} 관리`, { exact: true }).click();

    const botBranch = page.locator(`.bot-branch[data-bot-id="${bot.id}"]`);
    await botBranch.locator('.bot-branch-heading').hover();
    await botBranch.getByLabel(`${bot.title} 관리`, { exact: true }).click();
    await botBranch.getByRole('button', { name: '봇 편집', exact: true }).click();

    // Editor opens directly to this bot with `채팅으로 돌아가기`, and deduplicates `최근 채팅 이어가기`.
    const editor = page.locator('.library-content-editor');
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel('봇 이름', { exact: true })).toHaveValue(bot.title);
    const returnBtn = editor.getByRole('button', {
      name: `채팅으로 돌아가기: ${chat.title}`,
      exact: true,
    });
    await expect(returnBtn).toBeVisible();
    await editor.getByLabel('자료 메뉴', { exact: true }).click();
    await expect(
      editor.getByRole('button', { name: '최근 채팅 이어가기', exact: true })
    ).toHaveCount(0);
    await editor.getByLabel('자료 메뉴', { exact: true }).click();

    if (visualReview) await captureThemes(page, info, 'bot-edit-shortcut-editor');

    // Edit description so editor is dirty, click `채팅으로 돌아가기`, and verify dirty confirmation saves and returns.
    const descField = editor.getByLabel('카드 설명', { exact: true });
    await descField.fill('수정된 봇 설명입니다.');
    await returnBtn.click();
    const dirtyDialog = page.getByRole('dialog', { name: '편집 중인 자료', exact: true });
    await expect(dirtyDialog).toBeVisible();
    await dirtyDialog.getByRole('button', { name: '저장하고 이동', exact: true }).click();

    // Returned to the exact chat with draft text and cursor preserved.
    await expect(composer).toBeVisible();
    await expect(composer).toHaveValue(draftText);
    await expect
      .poll(() => composer.evaluate((node: HTMLTextAreaElement) => node.selectionStart))
      .toBe(6);

    // 2. Chat Settings -> 대화 자료 shows `원본 편집` on bot and persona, and guards unsaved changes.
    await page.getByRole('button', { name: '채팅 설정', exact: true }).click();
    const settingsDialog = page.getByRole('dialog', { name: '채팅 설정', exact: true });
    await expect(settingsDialog).toBeVisible();
    const attachments = settingsDialog.getByRole('region', { name: '사용 중인 자료' });
    await expect(
      attachments.getByRole('button', { name: `${bot.title} 원본 편집`, exact: true })
    ).toBeVisible();
    await expect(
      attachments.getByRole('button', { name: `${persona.title} 원본 편집`, exact: true })
    ).toBeVisible();

    if (visualReview) await captureThemes(settingsDialog, info, 'chat-settings-edit-source');

    // Make Chat Settings dirty by clearing persona, then click bot `원본 편집` to verify confirmation dialog.
    await attachments
      .getByRole('button', { name: `${persona.title} 선택 해제`, exact: true })
      .click();
    await attachments.getByRole('button', { name: `${bot.title} 원본 편집`, exact: true }).click();
    const settingsDirtyDialog = page.getByRole('alertdialog', {
      name: '미저장 채팅 설정 확인',
      exact: true,
    });
    await expect(settingsDirtyDialog).toBeVisible();
    await settingsDirtyDialog
      .getByRole('button', { name: '초안 버리고 닫기', exact: true })
      .click();

    await expect(editor).toBeVisible();
    await expect(editor.getByLabel('카드 설명', { exact: true })).toHaveValue(
      '수정된 봇 설명입니다.'
    );
    await expect(returnBtn).toBeVisible();

    // Leaving to library list clears return-to-chat so reopening from library does not show stale return button.
    await editor.getByRole('button', { name: '서재 목록', exact: true }).click();
    await expect(
      page.getByRole('button', { name: `${bot.title} 편집`, exact: true })
    ).toBeVisible();
    await page.getByRole('button', { name: `${bot.title} 편집`, exact: true }).click();
    await expect(editor).toBeVisible();
    await expect(
      editor.getByRole('button', { name: `채팅으로 돌아가기: ${chat.title}`, exact: true })
    ).toHaveCount(0);

    // 3. Mobile viewport: sidebar drawer closes when opening `봇 편집`, no horizontal overflow, and return-to-chat works.
    await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
    await page.goto(`/?chat=${chat.id}`);
    await page.getByRole('button', { name: '탐색 메뉴', exact: true }).click();
    const navDialog = page.getByRole('dialog', { name: '탐색', exact: true });
    await expect(navDialog).toBeVisible();
    const mobileBotBranch = navDialog.locator(`.bot-branch[data-bot-id="${bot.id}"]`);
    await mobileBotBranch.getByLabel(`${bot.title} 관리`, { exact: true }).click();
    await mobileBotBranch.getByRole('button', { name: '봇 편집', exact: true }).click();
    await expect(navDialog).toBeHidden();
    await expect(editor).toBeVisible();
    const mobileReturn = editor.getByRole('button', {
      name: `채팅으로 돌아가기: ${chat.title}`,
      exact: true,
    });
    await expect(mobileReturn).toBeVisible();
    if (visualReview) await captureThemes(page, info, 'bot-edit-shortcut-mobile-editor');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await mobileReturn.click();
    await expect(composer).toBeVisible();
  } finally {
    for (const chatId of createdChatIds.reverse()) {
      await request.delete(`/api/chats/${chatId}`);
    }
    for (const id of createdIds.reverse()) {
      await request.delete(`/api/content/${id}`);
    }
  }
});
