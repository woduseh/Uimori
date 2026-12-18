import { expect, test, type APIRequestContext } from '@playwright/test';
import sharp from 'sharp';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
import { navigationAction } from './ui-navigation.js';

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

async function uploadSamplePng(
  request: APIRequestContext,
  r: number,
  g: number,
  b: number,
  width = 160,
  height = 100
): Promise<{
  hash: string;
  mime: 'image/png' | 'image/webp' | 'image/jpeg' | 'image/avif' | 'image/gif';
  url: string;
}> {
  const png = await sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return apiJson(request, 'POST', '/api/package-image-blobs', {
    base64: png.toString('base64'),
  });
}

test('Native Opening Gallery supports multilingual route switching, group filtering, preview, blank start, PackageStartPicker replacement, mobile layout, fallback, and Studio editing', async ({
  page,
  request,
}) => {
  const cgMorning = await uploadSamplePng(request, 210, 175, 130);
  const cgRain = await uploadSamplePng(request, 110, 145, 185);
  const portraitMain = await uploadSamplePng(request, 160, 120, 165);

  const suffix = Date.now();
  const galleryTitle = `갤러리 테스트 작품 ${suffix}`;
  const fallbackTitle = `일반 선택기 작품 ${suffix}`;

  const galleryWork = createEmptyNativeWork('roleplay');
  galleryWork.premiseMd = '302호의 아침과 방과 후 이야기.';
  galleryWork.worldMd = '주택가 언덕의 작은 아파트.';
  galleryWork.images = [
    {
      id: 'portrait_main',
      title: '대표 일러스트',
      description: '프로필 전용',
      blobHash: portraitMain.hash,
      mime: portraitMain.mime,
      allowedUse: 'profile',
    },
    {
      id: 'cg_morning',
      title: '아침 CG',
      description: '아침 침실',
      blobHash: cgMorning.hash,
      mime: cgMorning.mime,
      allowedUse: 'inline',
    },
    {
      id: 'cg_rain',
      title: '장마 CG',
      description: '비 오는 오후',
      blobHash: cgRain.hash,
      mime: cgRain.mime,
      allowedUse: 'both',
    },
  ];
  galleryWork.portraitImageId = 'portrait_main';
  galleryWork.openings = [
    {
      id: 'ep01_ko',
      title: '아침 침대 맡의 채점',
      textMd: [
        '도어락이 짧게 노래했다.',
        '',
        '{{img::morning_cg}}',
        '',
        '<a2ui>',
        'root = Column([Text("아침 채점표"), Text("오늘의 첫마디를 기다리는 중")])',
        '</a2ui>',
      ].join('\n'),
      card: {
        routeId: 'ep01',
        language: 'ko',
        group: '일상',
        coverImageId: 'cg_morning',
        summary: '첫마디에 걸린 히나포인트 채점이 시작된다.',
        tags: ['일상', '아침'],
        recommended: true,
      },
    },
    {
      id: 'ep01_en',
      title: 'Morning Bedside Grading',
      textMd: 'The door lock sang softly as morning sunlight crossed the tatami.',
      card: {
        routeId: 'ep01',
        language: 'en',
        group: 'Daily',
        coverImageId: 'cg_morning',
        summary: 'A sleepy bedside grading begins with your first words.',
        tags: ['daily', 'morning'],
        recommended: true,
      },
    },
    {
      id: 'ep02_ko',
      title: '6월의 천둥과 우산',
      textMd: '갑작스러운 소나기가 편의점 처마를 두드렸다.',
      card: {
        routeId: 'ep02',
        language: 'ko',
        group: '특별한 날',
        coverImageId: 'cg_rain',
        summary: '우산 하나로 함께 돌아오는 장마철 오후.',
        tags: ['장마', '약속'],
      },
    },
    {
      id: 'ep02_en',
      title: 'June Thunder and Umbrella',
      textMd: 'Sudden summer rain drummed across the convenience store awning.',
      card: {
        routeId: 'ep02',
        language: 'en',
        group: 'Special',
        coverImageId: 'cg_rain',
        summary: 'Walking home under a single shared umbrella.',
        tags: ['rain', 'promise'],
      },
    },
    {
      id: 'ep03_ko',
      title: '늦은 밤 부엌 메모',
      textMd: '냉장고 문에 붙은 노란 포스트잇이 바람에 흔들렸다.',
      card: {
        routeId: 'ep03',
        language: 'ko',
        group: '일상',
        summary: '커버 미지정 시 대표 이미지 폴백을 확인하는 장면.',
        tags: ['심야', '메모'],
      },
    },
    {
      id: 'ep03_en',
      title: 'Late Night Kitchen Note',
      textMd: 'A yellow sticky note fluttered gently on the refrigerator door.',
      card: {
        routeId: 'ep03',
        language: 'en',
        group: 'Daily',
        summary: 'Checking portrait fallback when coverImageId is omitted.',
        tags: ['midnight', 'note'],
      },
    },
  ];
  galleryWork.defaultOpeningId = 'ep01_ko';

  const createdGallery = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: galleryTitle,
    description: '다국어 오프닝 갤러리 브라우저 테스트',
    work: galleryWork,
  });

  const hinano = await apiJson<{ entity: { id: string } }>(
    request,
    'POST',
    `/api/content/${createdGallery.id}/narrative-entities`,
    {
      slug: 'hinano',
      kind: 'character',
      name: '후지미야 히나노',
      aliases: [],
      summaryMd: '302호의 여동생.',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {
        storyUi: {
          assetAliases: [{ alias: 'morning_cg', imageId: 'cg_morning' }],
        },
      },
    }
  );
  const apt302 = await apiJson<{ entity: { id: string } }>(
    request,
    'POST',
    `/api/content/${createdGallery.id}/narrative-entities`,
    {
      slug: 'apt-302',
      kind: 'location',
      name: '302호 침실',
      aliases: [],
      summaryMd: '아침 햇살이 드는 방.',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {},
    }
  );
  const refreshedGallery = await apiJson<Content>(
    request,
    'GET',
    `/api/content/${createdGallery.id}`
  );
  if (refreshedGallery.format !== NATIVE_WORK_FORMAT) throw new Error('expected native work');
  const stagedOpenings = refreshedGallery.work.openings.map((opening) =>
    opening.card?.routeId === 'ep01'
      ? {
          ...opening,
          staging: {
            focalEntityId: hinano.entity.id,
            presentIds: [hinano.entity.id],
            locationId: apt302.entity.id,
          },
        }
      : opening
  );
  await apiJson(request, 'PUT', `/api/content/${createdGallery.id}`, {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: refreshedGallery.title,
    description: refreshedGallery.description,
    expectedRevision: refreshedGallery.revision,
    work: { ...refreshedGallery.work, openings: stagedOpenings },
  });

  const fallbackWork = createEmptyNativeWork('novel');
  fallbackWork.premiseMd = '카드 메타데이터가 없는 기존 작품.';
  fallbackWork.openings = [
    { id: 'plain-1', title: '프롤로그 A', textMd: '첫 번째 도입.' },
    { id: 'plain-2', title: '프롤로그 B', textMd: '두 번째 도입.' },
  ];
  await apiJson(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: fallbackTitle,
    description: '카드 없는 기존 목록형 선택기 검증',
    work: fallbackWork,
  });

  // 1. Desktop: NewStory renders rich gallery (3 Korean cards, NOT 6 flat openings)
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(galleryTitle);
  const botCard = library.locator('.library-card', { hasText: galleryTitle }).first();
  await expect(botCard).toBeVisible();
  await botCard.getByRole('button', { name: /새 채팅/ }).click();

  const newStoryForm = page.locator('form.new-story');
  await expect(newStoryForm).toBeVisible();
  const gallery = newStoryForm.getByTestId('opening-gallery');
  await expect(gallery).toBeVisible();
  await expect(gallery.locator('.opening-gallery-card')).toHaveCount(3);

  // Selected default ep01_ko shows recommended badge, staging chips, and loaded cover thumbnail
  const ep01Ko = gallery.locator('.opening-gallery-card[data-opening-id="ep01_ko"]');
  await expect(ep01Ko).toHaveAttribute('aria-pressed', 'true');
  await expect(ep01Ko).toContainText('추천');
  await expect(ep01Ko).toContainText('302호 침실');
  await expect(ep01Ko).toContainText('후지미야 히나노');
  await expect
    .poll(() =>
      ep01Ko
        .locator('img')
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)
    )
    .toBe(true);

  // Preview renders {{img::...}} and <a2ui> cleanly
  const previewDetails = gallery.locator(
    '.new-story-opening-preview > details.package-start-preview'
  );
  await previewDetails.locator('> summary').click();
  const previewSurface = previewDetails.locator('.risu-message-surface');
  await previewSurface.scrollIntoViewIfNeeded();
  await expect(previewSurface).toBeVisible();
  await expect
    .poll(() =>
      previewSurface.evaluate((host) => {
        const imgs = [...(host.shadowRoot?.querySelectorAll('img.prose-embedded-image') ?? [])];
        return imgs.some(
          (img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0
        );
      })
    )
    .toBe(true);
  await expect(previewDetails.getByText('아침 채점표')).toBeVisible();

  // Group filter works
  const groupBar = gallery.getByTestId('opening-gallery-groups');
  await groupBar.getByRole('button', { name: '특별한 날', exact: true }).click();
  await expect(gallery.locator('.opening-gallery-card')).toHaveCount(1);
  await expect(gallery.locator('.opening-gallery-card[data-opening-id="ep02_ko"]')).toBeVisible();
  await groupBar.getByRole('button', { name: '전체', exact: true }).click();
  await expect(gallery.locator('.opening-gallery-card')).toHaveCount(3);

  // Select route ep02_ko then switch language to English -> selects ep02_en preserving routeId!
  await gallery.locator('.opening-gallery-card[data-opening-id="ep02_ko"]').click();
  await expect(gallery.locator('.opening-gallery-card[data-opening-id="ep02_ko"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await gallery
    .getByTestId('opening-gallery-languages')
    .getByRole('radio', { name: 'English' })
    .click();
  await expect(gallery.locator('.opening-gallery-card[data-opening-id="ep02_en"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  // Select blank start and create chat -> empty chat with "첫 메시지 고르기"
  await gallery.getByTestId('opening-gallery-blank').click();
  await expect(gallery.getByTestId('opening-gallery-blank')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await newStoryForm.getByRole('button', { name: '채팅 만들기' }).click();

  const pickStartButton = page.getByRole('button', { name: '첫 메시지 고르기' });
  await expect(pickStartButton).toBeVisible();

  // 2. PackageStartPicker shares OpeningGallery: pick ep01_ko from empty chat, then replace with ep01_en
  await pickStartButton.click();
  const pickerDialog = page.getByRole('dialog', { name: '첫 메시지 바꾸기' });
  await expect(pickerDialog).toBeVisible();
  const pickerGallery = pickerDialog.getByTestId('opening-gallery');
  await expect(pickerGallery).toBeVisible();
  await pickerGallery.locator('.opening-gallery-card[data-opening-id="ep01_ko"]').click();
  await pickerDialog.getByRole('button', { name: '첫 메시지 바꾸기', exact: true }).click();

  const firstScene = page.getByTestId('source-text').first();
  await expect(firstScene).toContainText('도어락이 짧게 노래했다.');

  // Replace opening via PackageStartPicker -> switch to English (keeps routeId ep01 -> ep01_en!)
  const firstSourceCard = page.getByTestId('source').first();
  await firstSourceCard.locator('.action-menu > summary').click();
  await firstSourceCard.getByRole('button', { name: '더 보기' }).click();
  await firstSourceCard.getByRole('button', { name: '첫 메시지 바꾸기' }).click();
  await expect(pickerDialog).toBeVisible();
  await expect(
    pickerDialog.locator('.opening-gallery-card[data-opening-id="ep01_ko"]')
  ).toHaveAttribute('aria-pressed', 'true');
  await pickerDialog
    .getByTestId('opening-gallery-languages')
    .getByRole('radio', { name: 'English' })
    .click();
  await expect(
    pickerDialog.locator('.opening-gallery-card[data-opening-id="ep01_en"]')
  ).toHaveAttribute('aria-pressed', 'true');
  await pickerDialog.getByRole('button', { name: '첫 메시지 바꾸기', exact: true }).click();
  await expect(page.getByTestId('source-text').first()).toContainText(
    'The door lock sang softly as morning sunlight crossed the tatami.'
  );

  // 3. Fallback work without card metadata uses classic select picker (no gallery chrome)
  await page.getByRole('button', { name: '서재', exact: true }).click();
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(fallbackTitle);
  const plainCard = library.locator('.library-card', { hasText: fallbackTitle }).first();
  await expect(plainCard).toBeVisible();
  await plainCard.getByRole('button', { name: /새 채팅/ }).click();
  await expect(newStoryForm.getByLabel('첫 메시지 선택')).toBeVisible();
  await expect(newStoryForm.getByTestId('opening-gallery')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 4. Mobile viewport: zero horizontal overflow in OpeningGallery
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await library.getByLabel('서재 검색', { exact: true }).fill(galleryTitle);
  const mobileBotCard = library.locator('.library-card', { hasText: galleryTitle }).first();
  await expect(mobileBotCard).toBeVisible();
  await mobileBotCard.getByRole('button', { name: /새 채팅/ }).click();
  await expect(newStoryForm.getByTestId('opening-gallery')).toBeVisible();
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
  await page.keyboard.press('Escape');

  // 5. Studio minimal editor persists defaultOpeningId and card metadata
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await library.locator('.library-open-content', { hasText: galleryTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: /첫 장면/ }).click();
  await expect(studio.getByLabel('기본 첫 장면')).toHaveValue('ep01_ko');
  await studio.getByLabel('기본 첫 장면').selectOption('__none__');
  const cardDisclosure = studio.getByTestId('opening-card-disclosure');
  await cardDisclosure.locator('summary').click();
  await cardDisclosure.getByLabel('카드 요약').fill('스튜디오에서 수정한 카드 요약.');
  const saveResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  expect((await saveResPromise).status()).toBe(200);

  await expect
    .poll(async () => {
      const latest = await apiJson<Content>(request, 'GET', `/api/content/${createdGallery.id}`);
      return latest.format === NATIVE_WORK_FORMAT
        ? {
            defaultOpeningId: latest.work.defaultOpeningId,
            summary: latest.work.openings[0]?.card?.summary,
          }
        : null;
    })
    .toEqual({
      defaultOpeningId: null,
      summary: '스튜디오에서 수정한 카드 요약.',
    });
});

test('OpeningGallery syncs activeGroup when a Start Setup preset switches openingId across groups', async ({
  page,
  request,
}) => {
  const title = `그룹 동기화 작품 ${Date.now()}`;
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '그룹 동기화 검증용.';
  work.openings = [
    {
      id: 'op_daily',
      title: '평범한 아침',
      textMd: '햇살이 비친다.',
      card: { group: '일상', summary: '평온한 출발' },
    },
    {
      id: 'op_special',
      title: '폭풍우의 밤',
      textMd: '천둥이 울렸다.',
      card: { group: '특별한 날', summary: '긴박한 출발' },
    },
  ];
  work.defaultOpeningId = 'op_daily';
  work.controls = [
    {
      id: 'mood',
      type: 'select',
      label: '분위기',
      default: 'calm',
      options: [
        { id: 'calm', label: '차분함' },
        { id: 'tense', label: '긴박함', intent: '긴장감 있는 전개.' },
      ],
    },
  ];
  work.startSetup = {
    controlIds: ['mood'],
    presets: [
      {
        id: 'storm_seed',
        title: '폭풍 시드',
        openingId: 'op_special',
        values: { mood: 'tense' },
      },
    ],
  };

  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: '그룹 동기화 테스트',
    work,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const card = library.locator('.library-card', { hasText: title }).first();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: /새 채팅/ }).click();

  const newStoryForm = page.locator('form.new-story');
  const gallery = newStoryForm.getByTestId('opening-gallery');
  await expect(gallery).toBeVisible();

  // Filter gallery to '일상' group (only op_daily is visible)
  const groupBar = gallery.getByTestId('opening-gallery-groups');
  await groupBar.getByRole('button', { name: '일상', exact: true }).click();
  await expect(gallery.locator('.opening-gallery-card')).toHaveCount(1);
  await expect(gallery.locator('.opening-gallery-card[data-opening-id="op_daily"]')).toBeVisible();

  // Pick preset targeting op_special ('특별한 날') -> activeGroup syncs so op_special is visible & selected!
  await newStoryForm
    .getByTestId('work-setup-section')
    .getByRole('button', { name: /폭풍 시드/ })
    .click();
  await expect(
    gallery.locator('.opening-gallery-card[data-opening-id="op_special"]')
  ).toBeVisible();
  await expect(
    gallery.locator('.opening-gallery-card[data-opening-id="op_special"]')
  ).toHaveAttribute('aria-pressed', 'true');
});

test('OpeningGallery and Studio openings switch portrait covers to top-aligned contain with blurred backdrop while keeping landscape covers full-bleed', async ({
  page,
  request,
}) => {
  const portraitCover = await uploadSamplePng(request, 232, 184, 198, 240, 360);
  const landscapeCover = await uploadSamplePng(request, 128, 168, 210, 320, 180);
  const title = `세로 표지 감지 작품 ${Date.now()}`;

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '세로 전신 표지와 가로 배경 표지를 함께 검증해요.';
  work.images = [
    {
      id: 'cover_portrait',
      title: '히나노 세로 일러스트',
      description: '2:3 세로 전신',
      blobHash: portraitCover.hash,
      mime: portraitCover.mime,
      allowedUse: 'inline',
    },
    {
      id: 'cover_landscape',
      title: '동아리방 가로 배경',
      description: '16:9 가로 배경',
      blobHash: landscapeCover.hash,
      mime: landscapeCover.mime,
      allowedUse: 'inline',
    },
  ];
  work.openings = [
    {
      id: 'op_portrait',
      title: '세로 표지 장면',
      textMd: '세로 원화 커버가 머리를 자르지 않아야 해요.',
      card: {
        group: '일상',
        coverImageId: 'cover_portrait',
        summary: '전신 세로 표지 카드.',
        recommended: true,
      },
    },
    {
      id: 'op_landscape',
      title: '가로 표지 장면',
      textMd: '가로 원화 커버는 풀블리드 cover를 유지해요.',
      card: {
        group: '일상',
        coverImageId: 'cover_landscape',
        summary: '배경 가로 표지 카드.',
      },
    },
  ];
  work.defaultOpeningId = 'op_portrait';

  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: '세로 표지 프레이밍 회귀 테스트',
    work,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const botCard = library.locator('.library-card', { hasText: title }).first();
  await expect(botCard).toBeVisible();
  await botCard.getByRole('button', { name: /새 채팅/ }).click();

  const gallery = page.locator('form.new-story').getByTestId('opening-gallery');
  await expect(gallery).toBeVisible();

  const portraitCard = gallery.locator('.opening-gallery-card[data-opening-id="op_portrait"]');
  const landscapeCard = gallery.locator('.opening-gallery-card[data-opening-id="op_landscape"]');

  await expect(portraitCard.locator('.opening-cover-media')).toHaveAttribute(
    'data-orientation',
    'portrait'
  );
  await expect(portraitCard.locator('.opening-cover-backdrop')).toHaveAttribute(
    'aria-hidden',
    'true'
  );
  await expect(portraitCard.locator('img')).toHaveCSS('object-fit', 'contain');
  await expect(portraitCard.locator('img')).toHaveCSS('object-position', '50% 0%');

  await expect(landscapeCard.locator('.opening-cover-media')).toHaveAttribute(
    'data-orientation',
    'landscape'
  );
  await expect(landscapeCard.locator('.opening-cover-backdrop')).toHaveCount(0);
  await expect(landscapeCard.locator('img')).toHaveCSS('object-fit', 'cover');

  await page.keyboard.press('Escape');

  // Studio 첫 장면 탭: 사이드바 썸네일, 커버 피커, 카드 미리보기 모두 세로 표지 contain + center top 유지
  await library.locator('.library-open-content', { hasText: title }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: /첫 장면/ }).click();

  const firstThumb = studio.locator('.studio-opening-row').first().locator('.opening-cover-media');
  await expect(firstThumb).toHaveAttribute('data-orientation', 'portrait');
  await expect(firstThumb.locator('img')).toHaveCSS('object-fit', 'contain');
  await expect(firstThumb.locator('img')).toHaveCSS('object-position', '50% 0%');

  const cardDisclosure = studio.getByTestId('opening-card-disclosure');
  await cardDisclosure.locator('summary').click();

  const previewMedia = cardDisclosure.locator('.studio-opening-card-preview .opening-cover-media');
  await expect(previewMedia).toHaveAttribute('data-orientation', 'portrait');
  await expect(previewMedia.locator('img')).toHaveCSS('object-fit', 'contain');
  await expect(previewMedia.locator('img')).toHaveCSS('object-position', '50% 0%');

  const portraitPickerTile = cardDisclosure.locator(
    '.studio-cover-pick-tile[aria-pressed="true"] .opening-cover-media'
  );
  await portraitPickerTile.scrollIntoViewIfNeeded();
  await expect(portraitPickerTile).toHaveAttribute('data-orientation', 'portrait');
  await expect(portraitPickerTile.locator('img')).toHaveCSS('object-fit', 'contain');
  await expect(portraitPickerTile.locator('img')).toHaveCSS('object-position', '50% 0%');
});

test('Native openings[].hidden hides launcher episodes from NewStory and OpeningGallery while scripts select them on Turn 0 and Studio persists the toggle', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const launcherTitle = `런처 숨김 테스트 ${suffix}`;
  const allHiddenTitle = `전체 숨김 폴백 테스트 ${suffix}`;

  const launcherWork = createEmptyNativeWork('roleplay');
  launcherWork.premiseMd = '전용 0턴 철문 런처가 있는 작품.';
  launcherWork.openings = [
    {
      id: '00_door_launcher',
      title: '309호 철문 런처',
      textMd: '<ui:door-launcher />',
      card: { language: 'ko', group: '런처', summary: '철문 인터랙티브 런처' },
    },
    {
      id: 'ep01_kr',
      title: '숨김 에피소드 1',
      textMd: '숨김 에피소드 1의 본문이 열렸다.',
      hidden: true,
      card: { routeId: 'ep01', language: 'ko', group: '에피소드', summary: '입부 면접' },
    },
    {
      id: 'ep02_kr',
      title: '숨김 에피소드 2',
      textMd: '숨김 에피소드 2의 본문이 열렸다.',
      hidden: true,
      card: { routeId: 'ep02', language: 'ko', group: '에피소드', summary: '정전 소동' },
    },
  ];
  launcherWork.defaultOpeningId = '00_door_launcher';
  launcherWork.views = [
    {
      tag: 'door-launcher',
      title: '철문 런처',
      placement: 'block',
      includeInPrompt: false,
    },
  ];
  launcherWork.scripts = {
    entry: 'main.js',
    modules: [
      {
        id: 'main.js',
        language: 'js',
        source: `
          export function renderView(ctx) {
            const hiddenCount = ctx.meta.openings.filter((o) => o.hidden).length;
            return '<div class="door-box"><p>숨김 에피소드 ' + hiddenCount + '개 준비됨</p><button type="button" data-ui-script="enterEp1">에피소드 1 입장</button></div>';
          }
          export function onAction(ctx) {
            if (ctx.action.name === 'enterEp1') {
              ctx.selectOpening('ep01_kr');
            }
          }
        `,
      },
    ],
  };

  const createdLauncher = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: launcherTitle,
    description: '전용 런처 + 숨김 에피소드 E2E',
    work: launcherWork,
  });

  const allHiddenWork = createEmptyNativeWork('roleplay');
  allHiddenWork.premiseMd = '모든 오프닝이 숨김인 예외 폴백 작품.';
  allHiddenWork.openings = [
    { id: 'h1', title: '숨김 A', textMd: '숨김 A 본문.', hidden: true },
    { id: 'h2', title: '숨김 B', textMd: '숨김 B 폴백 본문.', hidden: true },
  ];
  allHiddenWork.defaultOpeningId = 'h2';
  await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: allHiddenTitle,
    description: '전체 숨김 폴백 E2E',
    work: allHiddenWork,
  });

  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');

  // 1. "설정 후 새 채팅" for launcher work: NO OpeningGallery card grid, hidden episodes excluded from picker
  await navigationAction(page, '설정 후 새 채팅', launcherTitle);
  const newStoryForm = page.locator('form.new-story');
  await expect(newStoryForm).toBeVisible();
  await expect(newStoryForm.getByTestId('opening-gallery')).toHaveCount(0);
  const startSelect = newStoryForm.getByLabel('첫 메시지 선택');
  await expect(startSelect).toBeVisible();
  const optionTexts = await startSelect.locator('option').allTextContents();
  expect(optionTexts).toContain('309호 철문 런처');
  expect(optionTexts).not.toContain('숨김 에피소드 1');
  expect(optionTexts).not.toContain('숨김 에피소드 2');

  // Create chat -> lands on 00_door_launcher, launcher view renders hidden count, clicking launches hidden ep01_kr
  await newStoryForm.getByRole('button', { name: '채팅 만들기', exact: true }).click();
  await expect(newStoryForm).toHaveCount(0);
  const viewHost = page.locator('[data-custom-view="door-launcher"]').first();
  await expect(viewHost).toBeVisible();
  await expect(viewHost).toContainText('숨김 에피소드 2개 준비됨', { timeout: 10_000 });
  await viewHost.getByRole('button', { name: '에피소드 1 입장' }).click();
  await expect(page.getByTestId('source-text').first()).toContainText(
    '숨김 에피소드 1의 본문이 열렸다.'
  );

  // 2. "설정 후 새 채팅" for all-hidden work: opening section omitted, still falls back to defaultOpeningId (h2)
  await navigationAction(page, '설정 후 새 채팅', allHiddenTitle);
  await expect(newStoryForm).toBeVisible();
  await expect(newStoryForm.getByTestId('opening-gallery')).toHaveCount(0);
  await expect(newStoryForm.getByLabel('첫 메시지 선택')).toHaveCount(0);
  await newStoryForm.getByRole('button', { name: '채팅 만들기', exact: true }).click();
  await expect(newStoryForm).toHaveCount(0);
  await expect(page.getByTestId('source-text').first()).toContainText('숨김 B 폴백 본문.');

  // 3. Studio Openings panel shows 숨김 badge and persists ToggleRow change
  await navigationAction(page, '서재');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(launcherTitle);
  await library.locator('.library-open-content', { hasText: launcherTitle }).first().click();
  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();
  await studio.getByRole('tab', { name: /첫 장면/ }).click();

  const ep1Row = studio.locator('.studio-opening-row', { hasText: '숨김 에피소드 1' });
  await expect(ep1Row).toContainText('숨김');
  await ep1Row.click();
  const hiddenSwitch = studio.getByRole('switch', { name: '새 채팅 목록에서 숨김' });
  await expect(hiddenSwitch).toBeChecked();
  await hiddenSwitch.click();
  await expect(hiddenSwitch).not.toBeChecked();

  const saveResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/resources/save') && r.request().method() === 'POST'
  );
  await studio.getByRole('button', { name: '변경사항 저장', exact: true }).click();
  const saveRes = await saveResPromise;
  expect(saveRes.ok()).toBe(true);
  await expect(ep1Row.locator('.studio-inline-tag', { hasText: '숨김' })).toHaveCount(0);

  await expect
    .poll(async () => {
      const latest = await apiJson<Content>(request, 'GET', `/api/content/${createdLauncher.id}`);
      return latest.format === NATIVE_WORK_FORMAT
        ? latest.work.openings.map((o) => ({ id: o.id, hidden: o.hidden ?? false }))
        : null;
    })
    .toEqual([
      { id: '00_door_launcher', hidden: false },
      { id: 'ep01_kr', hidden: false },
      { id: 'ep02_kr', hidden: true },
    ]);
});
