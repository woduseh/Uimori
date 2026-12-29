import { expect, test, type Locator, type Page } from '@playwright/test';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT } from '../core/product.js';
import type { PackageImage } from '../core/package-images.js';
import { DESKTOP_WIDTH, DESKTOP_HEIGHT } from './fixtures/browser-viewports.js';
import { selectEditorSection } from './ui-navigation.js';

async function openStudio(page: Page, title: string) {
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  return studio;
}

async function checkCustomKind(container: Locator, totalRows: number) {
  const chips = container.getByRole('group', { name: '항목 종류 필터' });
  const all = chips.getByRole('button', { name: '전체 3', exact: true });
  const custom = chips.getByRole('button', { name: 'all 1', exact: true });
  const selected = chips.getByRole('button', { pressed: true });
  const rows = container.locator('.studio-entity-row');
  await expect(selected).toHaveText('전체 3');
  await expect(rows).toHaveCount(totalRows);
  await custom.click();
  await expect(selected).toHaveText('all 1');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('공동 수첩');
  const search = container.getByRole('searchbox');
  await search.fill('하루');
  await expect(rows).toHaveCount(0);
  await search.fill('LAGOON');
  await search.press('Enter');
  await expect(rows).toBeFocused();
  await search.clear();
  await all.click();
  await expect(rows).toHaveCount(totalRows);
}

test('custom kind all can be selected in the directory and relationship picker', async ({
  page,
  request,
}) => {
  const title = `항구의 서점 ${Date.now()}`;
  const work = createEmptyNativeWork();
  work.premiseMd = '비 오는 항구 서점.';
  work.worldMd = '항구 도시.';
  const content = await request.post('/api/content', {
    data: { format: NATIVE_WORK_FORMAT, kind: 'bot', title, description: work.premiseMd, work },
  });
  expect(content.ok(), await content.text()).toBe(true);
  const { id } = (await content.json()) as { id: string };
  for (const [slug, kind, name] of [
    ['haru', 'character', '하루'],
    ['pier', 'location', '부두'],
    ['lagoon', 'all', '공동 수첩'],
  ]) {
    const response = await request.post(`/api/content/${id}/narrative-entities`, {
      data: { slug, kind, name, summaryMd: `${name}의 일지` },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }

  const studio = await openStudio(page, title);
  await selectEditorSection(studio, '인물과 세계');
  const graph = studio.getByTestId('entity-graph-editor');
  await checkCustomKind(graph.locator('.entity-directory'), 3);
  await graph.getByRole('tab', { name: /^관계/ }).click();
  await graph.getByRole('button', { name: '인물별 관계 필터' }).click();
  const picker = page.getByRole('dialog', { name: '인물별 관계 필터' });
  await checkCustomKind(picker, 4);
  await expect(picker.getByRole('button', { name: '전체 관계', exact: true })).toBeVisible();
});

test('Risu asset aliases, virtual folders and unmapped assets survive unrelated card edits', async ({
  page,
  request,
}) => {
  const { PNG_BASE64 } = await import('./fixtures/illustration.js');
  const { nativeContent } = await import('./fixtures/native-content.js');
  const uploaded = await request.post('/api/package-image-blobs', { data: { base64: PNG_BASE64 } });
  expect(uploaded.ok(), await uploaded.text()).toBe(true);
  const { hash, mime } = (await uploaded.json()) as { hash: string; mime: PackageImage['mime'] };
  const suffix = Date.now();
  const title = `서점의 에셋 ${suffix}`;
  const names = [0, 1, 2].flatMap((i) =>
    ['calm', 'surprise', 'angry'].map((m) => `character_in_the_harbour_${i}_${m}`)
  );
  const images: PackageImage[] = names.map((_, i) => ({
    id: `image-${i}`,
    title: `서점 ${i}`,
    description: '',
    blobHash: hash,
    mime,
    allowedUse: 'both',
  }));
  const assets = names.map((name, i) => ({
    name,
    uri: `embeded://assets/${i}.png`,
    imageId: images[i]!.id,
  }));
  assets.push({ ...assets[0]!, name: '등대의 미소' });
  const cardAssets = assets.map(({ name, uri }) => ({
    name,
    uri,
    ext: 'png',
    type: 'x-risu-asset',
  }));
  cardAssets.push({
    name: '미연결',
    uri: 'embeded://assets/missing.png',
    ext: 'png',
    type: 'x-risu-asset',
  });
  const pkg = nativeContent(
    { name: title, description: '이야기', first_mes: '등대로 가는 길', assets: cardAssets },
    { id: `risu-gallery-${suffix}`, images }
  );
  pkg.nativeRisu.assets = assets;
  const content = await request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      description: '이야기',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    },
  });
  expect(content.ok(), await content.text()).toBe(true);

  const studio = await openStudio(page, title);
  await studio.getByLabel('카드 설명', { exact: true }).fill('바닷가의 작은 서점.');
  await selectEditorSection(studio, '에셋');
  const panel = studio.getByRole('region', { name: 'Risu 에셋 편집' });
  await expect(panel.getByText(/이미지로 읽지 못한 원문 에셋 1개/)).toBeVisible();
  const tiles = panel.locator('.native-assets-tile-select');
  await expect(tiles).toHaveCount(images.length);
  await panel.getByRole('searchbox', { name: '에셋 검색' }).fill('등대의 미소');
  await expect(tiles).toHaveCount(1);
  await expect(tiles).toHaveAttribute('title', '서점 0');
  await tiles.click();
  const inspector = page.locator('.native-assets-detail');
  await expect(inspector.getByText(/가상 폴더/)).toBeVisible();
  await inspector.getByText('스크립트 참조 이름').click();
  await expect(inspector.locator('code')).toHaveText(`${names[0]}, 등대의 미소`);
});
