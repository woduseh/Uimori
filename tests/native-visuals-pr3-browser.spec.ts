import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import sharp from 'sharp';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import type { Chat } from '../core/types.js';
import { DESKTOP_WIDTH, MOBILE_WIDTH } from './fixtures/browser-viewports.js';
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

async function uploadSvgPng(
  request: APIRequestContext,
  svg: string
): Promise<{
  hash: string;
  mime: 'image/png';
  url: string;
}> {
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return apiJson(request, 'POST', '/api/package-image-blobs', {
    base64: png.toString('base64'),
  });
}

function backdropSvg(topColor: string, bottomColor: string, accent: string, label: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${topColor}"/>
        <stop offset="100%" stop-color="${bottomColor}"/>
      </linearGradient>
    </defs>
    <rect width="960" height="540" fill="url(#sky)"/>
    <rect x="64" y="64" width="240" height="220" rx="8" fill="${accent}" opacity="0.24"/>
    <rect x="360" y="64" width="240" height="220" rx="8" fill="${accent}" opacity="0.22"/>
    <rect x="656" y="64" width="240" height="220" rx="8" fill="${accent}" opacity="0.24"/>
    <rect y="360" width="960" height="180" fill="#2c2420" opacity="0.32"/>
    <text x="480" y="486" text-anchor="middle" fill="#ffffff" opacity="0.45" font-size="28" font-family="sans-serif">${label}</text>
  </svg>`;
}

function cutoutSvg(hair: string, coat: string, accent: string, mouth: 'smile' | 'angry' | 'calm') {
  const mouthPath =
    mouth === 'smile'
      ? 'M 192 182 Q 210 198 228 182'
      : mouth === 'angry'
        ? 'M 194 190 Q 210 176 226 190'
        : 'M 196 186 L 224 186';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="680" viewBox="0 0 420 680">
    <ellipse cx="210" cy="148" rx="76" ry="88" fill="${hair}"/>
    <circle cx="210" cy="154" r="58" fill="#fae6d6"/>
    <path d="M 142 146 Q 210 72 278 146 L 274 110 Q 210 48 146 110 Z" fill="${hair}"/>
    <circle cx="188" cy="150" r="6" fill="#2b211f"/>
    <circle cx="232" cy="150" r="6" fill="#2b211f"/>
    <path d="${mouthPath}" stroke="#8c4842" stroke-width="4" fill="none" stroke-linecap="round"/>
    <path d="M 118 286 Q 210 232 302 286 L 336 680 L 84 680 Z" fill="${coat}"/>
    <polygon points="210,256 184,332 210,368 236,332" fill="${accent}"/>
  </svg>`;
}

function cgSvg(bg: string, fg: string, label: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="520" viewBox="0 0 800 520">
    <rect width="800" height="520" fill="${bg}"/>
    <circle cx="400" cy="240" r="130" fill="${fg}" opacity="0.82"/>
    <circle cx="400" cy="240" r="64" fill="#fff7ec" opacity="0.88"/>
    <text x="400" y="468" text-anchor="middle" fill="#fff7ec" font-size="28" font-family="sans-serif">${label}</text>
  </svg>`;
}

async function startNativeChat(
  request: APIRequestContext,
  work: ReturnType<typeof createEmptyNativeWork>,
  title: string,
  entities: Array<{
    slug: string;
    name: string;
    summaryMd: string;
  }> = []
) {
  const created = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: `${title} description`,
    work,
  });

  const entityIds: Record<string, string> = {};
  for (const entity of entities) {
    const saved = await apiJson<{ entity: { id: string } }>(
      request,
      'POST',
      `/api/content/${created.id}/narrative-entities`,
      {
        slug: entity.slug,
        kind: 'character',
        name: entity.name,
        aliases: [],
        summaryMd: entity.summaryMd,
        sceneBriefMd: '',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
      }
    );
    entityIds[entity.slug] = saved.entity.id;
  }

  return { created, entityIds };
}

async function createAndOpenChat(
  request: APIRequestContext,
  page: Page,
  contentId: string,
  startId: string,
  title: string,
  options?: { storyUi?: boolean }
): Promise<Chat> {
  const latest = await apiJson<Content>(request, 'GET', `/api/content/${contentId}`);
  let chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title,
    botId: latest.id,
  });
  if (options?.storyUi) {
    chat = await apiJson<Chat>(request, 'PATCH', `/api/chats/${chat.id}/settings`, {
      ...chat.settings,
      storyUi: true,
      expectedSettingsRevision: chat.settingsRevision,
    });
  }
  const detail = await apiJson<{ profile: { revision: number } }>(
    request,
    'GET',
    `/api/chats/${chat.id}/reader`
  );
  await apiJson(request, 'POST', `/api/chats/${chat.id}/package-start`, {
    packageId: latest.id,
    packageRevision: latest.revision,
    startId,
    expectedSettingsRevision: chat.settingsRevision,
    expectedProfileRevision: detail.profile.revision,
    idempotencyKey: `pr3-browser-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  await page.goto(`/?chat=${chat.id}`);
  await expect(page.getByTestId('source-text').first()).toBeVisible();
  return chat;
}

test('VN Stage renders sticky backdrop + 3 fixed-slot cutouts, tracks scroll beats up/down, obeys stage/density controls without regeneration, and omits unresolved cues', async ({
  page,
  request,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  let runPostCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chats\/[^/]+\/runs$/u.test(req.url())) {
      runPostCount++;
    }
  });

  const bgClub = await uploadSvgPng(
    request,
    backdropSvg('#5f789a', '#d7b68a', '#fff4dc', 'CLUBROOM')
  );
  const bgRoof = await uploadSvgPng(
    request,
    backdropSvg('#304369', '#d87a58', '#ffd8a8', 'ROOFTOP')
  );
  const aliceSmile = await uploadSvgPng(
    request,
    cutoutSvg('#4a3140', '#2b4f6e', '#e7c676', 'smile')
  );
  const bobCalm = await uploadSvgPng(request, cutoutSvg('#2c3242', '#3c4a3e', '#d97b54', 'calm'));
  const bobAngry = await uploadSvgPng(request, cutoutSvg('#2c3242', '#7d2f2b', '#f2b84b', 'angry'));
  const carolCalm = await uploadSvgPng(request, cutoutSvg('#7e4b3b', '#524066', '#98d2c0', 'calm'));
  const cgTea = await uploadSvgPng(request, cgSvg('#4d3830', '#d89b56', 'AFTERNOON TEA'));

  const filler = (label: string) =>
    Array.from(
      { length: 4 },
      (_, idx) =>
        `${label} 문단 ${idx + 1}. 창밖으로 늦은 오후의 햇빛이 길게 기울어 책상 위의 원고지를 따뜻하게 물들이고 있었다. 바람이 커튼 끝을 가볍게 스치며 지나갔다.`
    ).join('\n\n');

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '문예부실과 옥상을 오가는 방과 후 비주얼 노벨.';
  work.worldMd = '별관 2층 문예부실.';
  work.presentation = {
    reader: {
      stage: { aspect: '16:9', framing: 'knee', atmosphere: 'day' },
      figure: { style: 'editorial', defaultScale: 'md' },
    },
  };
  work.images = [
    {
      id: 'bg_club',
      title: '문예부실',
      description: '방과 후 문예부실',
      blobHash: bgClub.hash,
      mime: bgClub.mime,
      allowedUse: 'inline',
    },
    {
      id: 'bg_roof',
      title: '학교 옥상',
      description: '노을 진 옥상',
      blobHash: bgRoof.hash,
      mime: bgRoof.mime,
      allowedUse: 'inline',
    },
    {
      id: 'alice_smile',
      title: '앨리스 미소',
      description: '앨리스 미소',
      blobHash: aliceSmile.hash,
      mime: aliceSmile.mime,
      allowedUse: 'inline',
    },
    {
      id: 'bob_calm',
      title: '밥 기본',
      description: '밥 차분함',
      blobHash: bobCalm.hash,
      mime: bobCalm.mime,
      allowedUse: 'inline',
    },
    {
      id: 'bob_angry',
      title: '밥 분노',
      description: '밥 화남',
      blobHash: bobAngry.hash,
      mime: bobAngry.mime,
      allowedUse: 'inline',
    },
    {
      id: 'carol_calm',
      title: '캐롤 기본',
      description: '캐롤 차분함',
      blobHash: carolCalm.hash,
      mime: carolCalm.mime,
      allowedUse: 'inline',
    },
    {
      id: 'cg_tea',
      title: '홍차 CG',
      description: '창가 테이블의 홍차',
      blobHash: cgTea.hash,
      mime: cgTea.mime,
      allowedUse: 'inline',
    },
  ];

  const { created, entityIds } = await startNativeChat(
    request,
    work,
    `VN 무대 테스트 ${Date.now()}`,
    [
      { slug: 'alice', name: '앨리스', summaryMd: '문예부 부장' },
      { slug: 'bob', name: '밥', summaryMd: '열혈 부원' },
      { slug: 'carol', name: '캐롤', summaryMd: '기록 담당' },
    ]
  );

  // Patch work with entity-linked visual metadata and opening preset.
  const latestWorkRes = await apiJson<Content & { work: ReturnType<typeof createEmptyNativeWork> }>(
    request,
    'GET',
    `/api/content/${created.id}`
  );
  const updatedWork = structuredClone(latestWorkRes.work);
  updatedWork.openings = [
    {
      id: 'op-vn',
      title: '방과 후의 회의',
      visualPresetId: 'preset-clubroom',
      textMd: [
        filler('도입부'),
        '',
        '{{img::bob/angry}}',
        '',
        '"잠깐, 원고 마감 날짜가 내일이라고?!" 밥이 의자에서 벌떡 일어났다.',
        '',
        '{{img::missing_secret_pose}}',
        '',
        '{{img::cg_tea}}',
        '',
        filler('중반부'),
        '',
        '{{img::bg_roof}}',
        '',
        '세 사람은 결국 옥상 난간에 나란히 기대어 노을을 바라보았다.',
        '',
        filler('결말부'),
      ].join('\n'),
    },
  ];
  updatedWork.visuals = {
    defaultDensity: 'vn',
    assets: {
      bg_club: { role: 'background', aliases: ['bg_club'], alt: '문예부실' },
      bg_roof: { role: 'background', aliases: ['bg_roof'], alt: '학교 옥상' },
      alice_smile: {
        role: 'cutout',
        entityId: entityIds.alice,
        expression: 'smile',
        aliases: ['alice/smile'],
        alt: '앨리스',
      },
      bob_calm: {
        role: 'cutout',
        entityId: entityIds.bob,
        expression: 'default',
        aliases: ['bob/default'],
        alt: '밥',
      },
      bob_angry: {
        role: 'cutout',
        entityId: entityIds.bob,
        expression: 'angry',
        aliases: ['bob/angry'],
        alt: '밥',
      },
      carol_calm: {
        role: 'cutout',
        entityId: entityIds.carol,
        expression: 'default',
        aliases: ['carol/default'],
        alt: '캐롤',
      },
      cg_tea: { role: 'cg', aliases: ['cg_tea'], alt: '창가 테이블의 홍차' },
    },
    presets: {
      'preset-clubroom': {
        mode: 'stage',
        backdropImageId: 'bg_club',
        actors: [
          { entityId: entityIds.alice, imageId: 'alice_smile' },
          { entityId: entityIds.bob, imageId: 'bob_calm' },
          { entityId: entityIds.carol, imageId: 'carol_calm' },
        ],
        focusEntityId: entityIds.alice,
        atmosphere: 'day',
      },
    },
  };
  await apiJson(request, 'PUT', `/api/content/${created.id}`, {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: latestWorkRes.title,
    description: latestWorkRes.description,
    expectedRevision: latestWorkRes.revision,
    work: updatedWork,
  });

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 800 });
  await createAndOpenChat(request, page, created.id, 'op-vn', 'VN 무대 세션');

  // 1. Sticky VN Stage renders backdrop + 3 fixed-slot standing characters with slot 0 focused.
  const stageDock = page.locator('.scene-stage-dock');
  const stage = stageDock.locator('.scene-stage');
  await expect(stage).toBeVisible();
  await expect(stage.locator('.scene-stage-backdrop:not(.is-leaving)')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${bgClub.hash}`
  );
  const actors = stage.locator('.scene-stage-actor');
  await expect(actors).toHaveCount(3);
  await expect(stage.locator('.scene-stage-actor[data-slot="0"]')).toHaveAttribute(
    'data-focused',
    'true'
  );
  await expect(stage.locator('.scene-stage-actor[data-slot="1"]')).toHaveAttribute(
    'data-dimmed',
    'true'
  );
  await expect(stage.locator('.scene-stage-actor[data-slot="1"] img')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${bobCalm.hash}`
  );

  // Cutout/background beats do NOT flood prose with images; only the CG figure appears in prose.
  const sourceText = page.getByTestId('source-text').first();
  await expect(sourceText).not.toContainText('{{img::missing_secret_pose}}');
  await expect(sourceText.locator('.native-figure')).toHaveCount(1);
  await expect(sourceText.locator('.native-figure img')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${cgTea.hash}`
  );
  await expect(sourceText.locator('.inline-beat-cut')).toHaveCount(0);

  // 2. Scroll down past bob/angry beat -> slot 1 stays fixed while image & spotlight switch to bob!
  const scrollport = page.locator('.reader-scrollport');
  await page.evaluate(() => {
    const sp = document.querySelector('.reader-scrollport');
    const beat0 = document.querySelector('[data-visual-stage-beat="0"]');
    if (sp && beat0) {
      const spRect = sp.getBoundingClientRect();
      const beatRect = beat0.getBoundingClientRect();
      sp.scrollTop += beatRect.top - spRect.top - 40;
    }
  });
  await expect(stage.locator('.scene-stage-actor[data-slot="1"]')).toHaveAttribute(
    'data-focused',
    'true'
  );
  await expect(stage.locator('.scene-stage-actor[data-slot="1"] img')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${bobAngry.hash}`
  );
  await expect(stage.locator('.scene-stage-actor[data-slot="0"]')).toHaveAttribute(
    'data-dimmed',
    'true'
  );

  // Scroll to bottom -> rooftop backdrop takes over while all 3 actors remain mounted.
  await scrollport.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(stage.locator('.scene-stage-backdrop:not(.is-leaving)')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${bgRoof.hash}`
  );

  // Scroll back to top -> restores initial clubroom backdrop, calm bob, and alice focus!
  await scrollport.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(stage.locator('.scene-stage-backdrop:not(.is-leaving)')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${bgClub.hash}`
  );
  await expect(stage.locator('.scene-stage-actor[data-slot="0"]')).toHaveAttribute(
    'data-focused',
    'true'
  );
  await expect(stage.locator('.scene-stage-actor[data-slot="1"] img')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${bobCalm.hash}`
  );

  // 3. Stage corner controls: clear of center actor on desktop md, size sm/lg + collapse/expand.
  const desktopControlsBox = await stage.locator('.scene-stage-controls').boundingBox();
  const desktopCenterActorBox = await stage
    .locator('.scene-stage-actor[data-slot="1"] img')
    .boundingBox();
  expect(desktopControlsBox).not.toBeNull();
  expect(desktopCenterActorBox).not.toBeNull();
  expect(desktopControlsBox!.x).toBeGreaterThanOrEqual(
    desktopCenterActorBox!.x + desktopCenterActorBox!.width * 0.5
  );
  await stage.getByRole('radio', { name: '소', exact: true }).click();
  await expect(stage).toHaveAttribute('data-size', 'sm');
  await stage.getByRole('radio', { name: '대', exact: true }).click();
  await expect(stage).toHaveAttribute('data-size', 'lg');
  await stage.getByRole('radio', { name: '중', exact: true }).click();
  await expect(stage).toHaveAttribute('data-size', 'md');
  await stage.getByRole('button', { name: '무대 접기' }).click();
  await expect(stageDock.locator('.scene-stage-collapsed-bar')).toBeVisible();
  await stageDock.locator('.scene-stage-expand-trigger').click();
  await expect(stage).toBeVisible();

  // 4. Local instant controls via header menu: switch to expressive -> off -> work (0 runs fired!).
  await page.locator('.visual-quick-menu > summary').click();
  const visualMenu = page.getByTestId('visual-quick-controls');
  await expect(visualMenu).toBeVisible();
  await visualMenu.getByRole('radio', { name: '풍부하게' }).click();
  await expect(stageDock).toHaveCount(0);
  await expect(sourceText.locator('.inline-beat-cut')).toHaveCount(1);
  await expect(sourceText.locator('.scene-divider-banner')).toHaveCount(1);

  await visualMenu.getByRole('radio', { name: '끄기' }).click();
  await expect(sourceText.locator('.native-figure')).toHaveCount(0);
  await expect(sourceText.locator('.inline-beat-cut')).toHaveCount(0);
  await expect(sourceText.locator('.scene-divider-banner')).toHaveCount(0);

  await visualMenu.getByRole('radio', { name: '작품 기본' }).click();
  await expect(stage).toBeVisible();
  expect(runPostCount).toBe(0);

  // 5. Mobile viewport: controls move cleanly above stage viewport (0% overlap), captions stay 1-line, bounded height & zero horizontal overflow.
  await page.setViewportSize({ width: MOBILE_WIDTH, height: 844 });
  await expect(stage).toBeVisible();
  const mobileBox = await stage.boundingBox();
  expect(mobileBox).not.toBeNull();
  expect(mobileBox!.height).toBeLessThan(360);
  const mobileControlsBox = await stage.locator('.scene-stage-controls').boundingBox();
  const mobileViewportBox = await stage.locator('.scene-stage-viewport').boundingBox();
  expect(mobileControlsBox).not.toBeNull();
  expect(mobileViewportBox).not.toBeNull();
  expect(mobileControlsBox!.y + mobileControlsBox!.height).toBeLessThanOrEqual(
    mobileViewportBox!.y + 1
  );
  const captionStyle = await stage.locator('.scene-stage-footer').evaluate((footer) => {
    const loc = footer.querySelector('.scene-stage-location');
    const spk = footer.querySelector('.scene-stage-speaker');
    const read = (el: Element | null) =>
      el
        ? {
            whiteSpace: getComputedStyle(el).whiteSpace,
            textOverflow: getComputedStyle(el).textOverflow,
            height: Math.round(el.getBoundingClientRect().height),
          }
        : null;
    return { loc: read(loc), spk: read(spk) };
  });
  expect(captionStyle.loc ?? captionStyle.spk).not.toBeNull();
  for (const part of [captionStyle.loc, captionStyle.spk]) {
    if (!part) continue;
    expect(part.whiteSpace).toBe('nowrap');
    expect(part.textOverflow).toBe('ellipsis');
    expect(part.height).toBeLessThanOrEqual(24);
  }
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(mobileOverflow).toBe(false);
  expect(pageErrors).toEqual([]);
});

test('Work prose design (stationery/polaroid), native lightbox, reader explicit precedence, and live variants genre switching', async ({
  page,
  request,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const hinanoCut = await uploadSvgPng(
    request,
    cutoutSvg('#4b2e33', '#f2e4d8', '#c65a63', 'smile')
  );
  const cgCamellia = await uploadSvgPng(request, cgSvg('#f3e3d3', '#b83b5e', 'SUGAR CAMELLIA'));

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '설탕 동백꽃과 오후의 편지지.';
  work.worldMd = '302호 햇살 든 거실.';
  work.controls = [
    {
      id: 'genre',
      type: 'select',
      label: '장르',
      group: '세계 설정',
      default: 'daily',
      options: [
        { id: 'daily', label: '일상 편지지' },
        { id: 'noir', label: '미드나잇 느와르' },
      ],
    },
  ];
  work.presentation = {
    reader: {
      baseThemeId: 'builtin:letter',
      prose: {
        surface: 'stationery',
        typeface: 'hand',
        frame: 'letter',
        dialogue: 'accent',
        divider: 'camellia',
        dropCap: true,
      },
      figure: {
        style: 'polaroid',
        defaultScale: 'md',
      },
    },
  };
  work.images = [
    {
      id: 'hinano_smile',
      title: '히나노 미소',
      description: '히나노 표정',
      blobHash: hinanoCut.hash,
      mime: hinanoCut.mime,
      allowedUse: 'inline',
    },
    {
      id: 'cg_camellia',
      title: '설탕 동백꽃',
      description: '설탕 동백꽃 화과자',
      blobHash: cgCamellia.hash,
      mime: cgCamellia.mime,
      allowedUse: 'inline',
    },
  ];

  const { created, entityIds } = await startNativeChat(
    request,
    work,
    `히나노 편지지 테스트 ${Date.now()}`,
    [{ slug: 'hinano', name: '후지미야 히나노', summaryMd: '여동생' }]
  );

  const latest = await apiJson<Content & { work: ReturnType<typeof createEmptyNativeWork> }>(
    request,
    'GET',
    `/api/content/${created.id}`
  );
  const updatedWork = structuredClone(latest.work);
  updatedWork.openings = [
    {
      id: 'op-hinano',
      title: '설탕 동백꽃',
      textMd: [
        '오후 세 시의 햇살이 거실 식탁 위로 부드럽게 내려앉았다.',
        '',
        '"오빠, 이거 오늘 새로 만들어 본 설탕 동백꽃이야!" {{img::hinano/smile}}',
        '',
        '---',
        '',
        '{{img::cg_camellia}}',
        '',
        '분홍빛 설탕 결정이 손끝에서 반짝였다.',
      ].join('\n'),
    },
  ];
  updatedWork.visuals = {
    defaultDensity: 'expressive',
    assets: {
      hinano_smile: {
        role: 'cutout',
        entityId: entityIds.hinano,
        expression: 'smile',
        aliases: ['hinano/smile'],
        framing: { focalX: 0.5, focalY: 0.22 },
        alt: '히나노 미소',
      },
      cg_camellia: {
        role: 'cg',
        aliases: ['cg_camellia'],
        alt: '설탕 동백꽃 화과자',
      },
    },
    variants: [
      {
        when: { field: 'genre', equals: 'noir' },
        reader: {
          prose: {
            surface: 'night',
            frame: 'book',
            divider: 'stars',
          },
        },
      },
    ],
  };
  await apiJson(request, 'PUT', `/api/content/${created.id}`, {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: latest.title,
    description: latest.description,
    expectedRevision: latest.revision,
    work: updatedWork,
  });

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 860 });
  await createAndOpenChat(request, page, created.id, 'op-hinano', '히나노 세션');

  // 1. Reader applies work prose design attributes and polaroid / inline beat cut.
  const reader = page.locator('section.reader');
  await expect(reader).toHaveAttribute('data-work-surface', 'stationery');
  await expect(reader).toHaveAttribute('data-work-typeface', 'hand');
  await expect(reader).toHaveAttribute('data-work-frame', 'letter');
  await expect(reader).toHaveAttribute('data-work-dialogue', 'accent');
  await expect(reader).toHaveAttribute('data-work-divider', 'camellia');
  await expect(reader).toHaveAttribute('data-work-dropcap', 'true');

  const polaroidFigure = reader.locator('.native-figure[data-frame="polaroid"]');
  await expect(polaroidFigure).toBeVisible();
  await expect
    .poll(() =>
      polaroidFigure
        .locator('img')
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)
    )
    .toBe(true);

  const inlineCut = reader.locator('.inline-beat-cut');
  await expect(inlineCut).toBeVisible();
  await expect(inlineCut).toHaveAttribute('data-has-focal', 'true');
  await expect(inlineCut.locator('.inline-beat-cut-img')).toHaveCSS('object-fit', 'cover');

  // 2. Click polaroid figure -> opens native <dialog> lightbox and closes cleanly.
  await polaroidFigure.getByTestId('native-figure-trigger').click();
  const lightbox = page.locator('dialog[data-testid="visual-lightbox"][open]');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator('img')).toHaveAttribute(
    'src',
    `/api/package-image-blobs/${cgCamellia.hash}`
  );
  await lightbox.getByTestId('visual-lightbox-close').click();
  await expect(lightbox).toHaveCount(0);

  // 3. Toggle work design OFF -> data-work-* attributes vanish; toggle back ON -> restored.
  await page.locator('.visual-quick-menu > summary').click();
  const designSwitch = page
    .getByTestId('visual-quick-controls')
    .getByRole('switch', { name: '작품 고유 디자인' });
  await expect(designSwitch).toBeChecked();
  await designSwitch.click();
  await expect(designSwitch).not.toBeChecked();
  await expect(reader).not.toHaveAttribute('data-work-surface', /.+/);
  await expect(reader).not.toHaveAttribute('data-work-frame', /.+/);
  await designSwitch.click();
  await expect(reader).toHaveAttribute('data-work-surface', 'stationery');
  await page.keyboard.press('Escape');

  // 4. Reader explicit quote emphasis OFF overrides work dialogue emphasis.
  await expect(
    reader.locator('.reading-quote[data-quote-role="dialogue"]').first()
  ).toHaveAttribute('data-emphasis', 'work');
  await page.locator('.chat-menu > summary').click();
  await page.locator('.chat-menu').getByRole('button', { name: '읽기 설정' }).click();
  const settings = page.locator('dialog[open]').last();
  await expect(settings).toBeVisible();
  await settings
    .getByRole('radiogroup', { name: '본문 글꼴' })
    .getByRole('radio', { name: '명조', exact: true })
    .click();
  await expect(page.locator('html')).toHaveAttribute('data-reading-font-explicit', 'true');
  const emphasisGroup = settings.getByRole('radiogroup', { name: '인용 강조' });
  await emphasisGroup.getByRole('radio', { name: '은은하게', exact: true }).click();
  await expect(
    reader.locator('.reading-quote[data-quote-role="dialogue"]').first()
  ).toHaveAttribute('data-emphasis', 'subtle');
  await emphasisGroup.getByRole('radio', { name: '끄기', exact: true }).click();
  await expect(reader.locator('.reading-quote[data-quote-role="dialogue"]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 5. Switch work control genre -> 'noir' via DirectingPanel Work tab -> variants update book surface LIVE without reload!
  await page.getByRole('button', { name: '디렉팅' }).click();
  const directingPanel = page.getByTestId('directing-panel');
  await expect(directingPanel).toBeVisible();
  await directingPanel.getByRole('tab', { name: /작품/ }).click();
  const workControlsTab = directingPanel.getByTestId('work-controls-tab');
  await expect(workControlsTab).toBeVisible();
  await workControlsTab.getByRole('button', { name: '미드나잇 느와르' }).click();
  await workControlsTab.getByTestId('work-controls-apply').click();
  await expect(reader).toHaveAttribute('data-work-surface', 'night');
  await expect(reader).toHaveAttribute('data-work-frame', 'book');
  await expect(reader).toHaveAttribute('data-work-divider', 'stars');

  // 6. Framed themes (builtin:letter and builtin:classic-frame) suppress duplicate work surface/frame box while keeping prose attrs.
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:letter');
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme-framed', 'true');
  const readContentMetrics = () =>
    page.evaluate(() => {
      const content = document.querySelector('.reader .source-reading-content') as HTMLElement;
      const heading = document.querySelector('.reader .scene-header') as HTMLElement;
      const scrollport = document.querySelector('.reader-scrollport') as HTMLElement;
      const cs = getComputedStyle(content);
      const contentRect = content.getBoundingClientRect();
      const headingRect = heading.getBoundingClientRect();
      return {
        width: contentRect.width,
        scrollportWidth: scrollport.clientWidth,
        borderTop: cs.borderTopWidth,
        borderLeft: cs.borderLeftWidth,
        borderRight: cs.borderRightWidth,
        borderRadius: cs.borderRadius,
        backgroundColor: cs.backgroundColor,
        boxShadow: cs.boxShadow,
        textLeft: contentRect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft),
        headingLeft: headingRect.left,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    });
  const letterFramedMetrics = await readContentMetrics();
  expect(letterFramedMetrics.borderTop).toBe('0px');
  expect(letterFramedMetrics.borderLeft).toBe('0px');
  expect(letterFramedMetrics.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(letterFramedMetrics.boxShadow).toBe('none');

  await apiJson(request, 'POST', '/api/themes/selection', {
    dimension: 'theme',
    scope: 'bot',
    targetId: created.id,
    themeId: 'builtin:classic-frame',
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:classic-frame');
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme-framed', 'true');
  await expect(reader).toHaveAttribute('data-work-surface', 'night');
  await expect(reader).toHaveAttribute('data-work-frame', 'book');
  const classicFramedMetrics = await readContentMetrics();
  expect(classicFramedMetrics.borderTop).toBe('0px');
  expect(classicFramedMetrics.borderLeft).toBe('0px');
  expect(classicFramedMetrics.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(classicFramedMetrics.boxShadow).toBe('none');

  // 7. Unframed theme (builtin:forest) renders open desktop frame aligned with heading and full-bleed mobile surface.
  await apiJson(request, 'POST', '/api/themes/selection', {
    dimension: 'theme',
    scope: 'bot',
    targetId: created.id,
    themeId: 'builtin:forest',
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:forest');
  await expect(page.locator('html')).not.toHaveAttribute('data-uimori-theme-framed', /.+/);
  await expect(reader).toHaveAttribute('data-work-surface', 'night');
  await expect(reader).toHaveAttribute('data-work-frame', 'book');
  const desktopOpenMetrics = await readContentMetrics();
  expect(desktopOpenMetrics.borderLeft).toBe('2px');
  expect(desktopOpenMetrics.borderRight).toBe('0px');
  expect(desktopOpenMetrics.boxShadow).toBe('none');
  expect(
    Math.abs(desktopOpenMetrics.textLeft - desktopOpenMetrics.headingLeft)
  ).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-uimori-theme', 'builtin:forest');
  await expect(reader).toHaveAttribute('data-work-frame', 'book');
  await expect
    .poll(() =>
      readContentMetrics().then((metrics) => Math.abs(metrics.width - metrics.scrollportWidth))
    )
    .toBeLessThanOrEqual(1);
  const mobileMetrics = await readContentMetrics();
  expect(mobileMetrics.borderLeft).toBe('0px');
  expect(mobileMetrics.borderRight).toBe('0px');
  expect(mobileMetrics.borderRadius).toBe('0px');
  expect(mobileMetrics.overflow).toBe(false);
  expect(pageErrors).toEqual([]);
});

test('Story UI Stage, Figure, Strip and framed Image render cleanly in both light and dark modes with lightbox support', async ({
  page,
  request,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const bgDusk = await uploadSvgPng(
    request,
    backdropSvg('#3f355c', '#db825b', '#ffdcb4', 'DUSK STATION')
  );
  const actorA = await uploadSvgPng(request, cutoutSvg('#2b3556', '#3c4a6b', '#f4d38c', 'smile'));
  const actorB = await uploadSvgPng(request, cutoutSvg('#5e3343', '#493d54', '#a4d4c6', 'calm'));
  const figArt = await uploadSvgPng(request, cgSvg('#2b3e52', '#e8a86b', 'EDITORIAL FRAME'));
  const strip1 = await uploadSvgPng(request, cgSvg('#60434e', '#f2c185', 'CUT 01'));
  const strip2 = await uploadSvgPng(request, cgSvg('#3a5450', '#d8a47f', 'CUT 02'));
  const strip3 = await uploadSvgPng(request, cgSvg('#464266', '#e09f7d', 'CUT 03'));

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = 'Story UI 비주얼 카탈로그 쇼케이스.';
  work.worldMd = '황혼역 승강장.';
  work.images = [
    {
      id: 'bg_dusk',
      title: '황혼역',
      description: '황혼역 배경',
      blobHash: bgDusk.hash,
      mime: bgDusk.mime,
      allowedUse: 'inline',
    },
    {
      id: 'actor_a',
      title: '리아',
      description: '리아 스탠딩',
      blobHash: actorA.hash,
      mime: actorA.mime,
      allowedUse: 'inline',
    },
    {
      id: 'actor_b',
      title: '시아',
      description: '시아 스탠딩',
      blobHash: actorB.hash,
      mime: actorB.mime,
      allowedUse: 'inline',
    },
    {
      id: 'fig_art',
      title: '에디토리얼 삽화',
      description: '삽화',
      blobHash: figArt.hash,
      mime: figArt.mime,
      allowedUse: 'inline',
    },
    {
      id: 'strip_1',
      title: '컷 1',
      description: '첫 번째 컷',
      blobHash: strip1.hash,
      mime: strip1.mime,
      allowedUse: 'inline',
    },
    {
      id: 'strip_2',
      title: '컷 2',
      description: '두 번째 컷',
      blobHash: strip2.hash,
      mime: strip2.mime,
      allowedUse: 'inline',
    },
    {
      id: 'strip_3',
      title: '컷 3',
      description: '세 번째 컷',
      blobHash: strip3.hash,
      mime: strip3.mime,
      allowedUse: 'inline',
    },
  ];
  work.openings = [
    {
      id: 'op-story-ui-visuals',
      title: '황혼역의 기록',
      textMd: [
        '열차가 막 떠난 뒤, 승강장에 남은 기록이 펼쳐졌다.',
        '',
        `<story-ui>
  <Frame title="황혼역 비주얼 카드" kind="note">
    <Image src="{{img::fig_art}}" caption="승강장 끝의 가로등" subtitle="오후 여섯 시 십 분" frame="editorial" />
    <Image src="{{img::bg_dusk}}" caption="황혼역 3번 승강장" frame="manga" alt="황혼역" />
    <Canvas>
      <style>
        .strip { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
        .strip figure { margin: 0; padding: 6px; background: var(--story-surface); border: 1px solid var(--story-line); border-radius: 6px; }
        .strip img { width: 100%; height: 80px; object-fit: cover; display: block; border-radius: 4px; }
        .strip figcaption { font-size: 12px; margin-top: 4px; color: var(--story-muted); }
      </style>
      <div class="strip">
        <figure><img src="{{img::strip_1}}" alt="기차표" /><figcaption>01 기차표</figcaption></figure>
        <figure><img src="{{img::strip_2}}" alt="창가 자리" /><figcaption>02 창가 자리</figcaption></figure>
        <figure><img src="{{img::strip_3}}" alt="붉은 노을" /><figcaption>03 붉은 노을</figcaption></figure>
      </div>
    </Canvas>
  </Frame>
</story-ui>`,
      ].join('\n'),
    },
  ];
  work.visuals = {
    defaultDensity: 'expressive',
    assets: {
      bg_dusk: { role: 'background', aliases: ['bg_dusk'] },
      actor_a: { role: 'cutout', aliases: ['actor_a'] },
      actor_b: { role: 'cutout', aliases: ['actor_b'] },
      fig_art: { role: 'cg', aliases: ['fig_art'] },
      strip_1: { role: 'illustration', aliases: ['strip_1'] },
      strip_2: { role: 'illustration', aliases: ['strip_2'] },
      strip_3: { role: 'illustration', aliases: ['strip_3'] },
    },
  };

  const { created } = await startNativeChat(request, work, `Story UI 비주얼 테스트 ${Date.now()}`);

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await createAndOpenChat(
    request,
    page,
    created.id,
    'op-story-ui-visuals',
    'Story UI 비주얼 세션',
    { storyUi: true }
  );

  const uiCard = page.locator('section.story-ui').first();
  await expect(uiCard).toBeVisible();
  await expect(uiCard.locator('.story-ui-figure[data-frame="editorial"]')).toBeVisible();
  await expect(uiCard.locator('.story-ui-figure[data-frame="manga"]')).toBeVisible();
  await expect(uiCard.locator('.story-ui-canvas-host')).toBeVisible();
  await expect(uiCard).toContainText('황혼역 3번 승강장');
  await expect(uiCard).toContainText('승강장 끝의 가로등');
  await expect(uiCard.locator('.story-ui-canvas-host').getByText('01 기차표')).toBeVisible();

  // Verify framed images and Canvas Shadow DOM images all loaded cleanly.
  await uiCard.locator('.story-ui-figure[data-frame="manga"]').scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      uiCard.evaluate((root) => {
        const lightImgs = [...root.querySelectorAll('img')];
        const shadowImgs = [...root.querySelectorAll('.story-ui-canvas-host')].flatMap((h) => [
          ...(h.shadowRoot?.querySelectorAll('img') ?? []),
        ]);
        const all = [...lightImgs, ...shadowImgs] as HTMLImageElement[];
        return all.length >= 5 && all.every((img) => img.complete && img.naturalWidth > 0);
      })
    )
    .toBe(true);

  // Framed figure opens native lightbox.
  await uiCard.locator('.story-ui-figure[data-frame="editorial"] button').first().click();
  const lightbox = page.locator('dialog[data-testid="visual-lightbox"][open]');
  await expect(lightbox).toBeVisible();
  await lightbox.getByTestId('visual-lightbox-close').click();
  await expect(lightbox).toHaveCount(0);

  // Switch to Dark Mode and verify clean rendering without overflow or errors.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(uiCard.locator('.story-ui-figure[data-frame="editorial"]')).toBeVisible();
  const darkOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(darkOverflow).toBe(false);
  expect(pageErrors).toEqual([]);
});

test('InlineBeatCut preserves full portrait and landscape aspect ratios with object-fit contain and lightbox zoom', async ({
  page,
  request,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const tallPortrait = await uploadSvgPng(
    request,
    cutoutSvg('#5b3a3a', '#f7b7c4', '#ffffff', 'smile')
  );
  const widePortrait = await uploadSvgPng(request, cgSvg('#3a5068', '#f2d0a7', 'WIDE CUT'));

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '세로 전신 원화 표정 컷과 가로 컷의 자연 비율 보존 테스트.';
  work.presentation = {
    reader: {
      figure: { style: 'polaroid', defaultScale: 'md' },
    },
  };
  work.images = [
    {
      id: 'hinano_sleep',
      title: '히나노 잠옷 미소',
      description: '전신 세로 원화',
      blobHash: tallPortrait.hash,
      mime: tallPortrait.mime,
      allowedUse: 'inline',
    },
    {
      id: 'wide_cut',
      title: '가로 컷',
      description: '가로 비율 컷',
      blobHash: widePortrait.hash,
      mime: widePortrait.mime,
      allowedUse: 'inline',
    },
  ];
  work.openings = [
    {
      id: 'op-cuts',
      title: '표정 컷 검증',
      textMd: [
        '아침 햇살이 커튼 사이로 번졌다.',
        '',
        '{{img::hinano_sleep}}',
        '',
        '{{img::wide_cut}}',
      ].join('\n'),
    },
  ];
  work.visuals = {
    defaultDensity: 'expressive',
    assets: {
      hinano_sleep: { role: 'cutout', aliases: ['hinano_sleep'], alt: '히나노 잠옷 미소' },
      wide_cut: { role: 'portrait', aliases: ['wide_cut'], alt: '가로 컷' },
    },
  };

  const { created } = await startNativeChat(
    request,
    work,
    `표정 컷 자연 비율 테스트 ${Date.now()}`
  );

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await createAndOpenChat(request, page, created.id, 'op-cuts', '표정 컷 세션');

  const cuts = page.locator('section.reader .inline-beat-cut.is-block');
  await expect(cuts).toHaveCount(2);

  const portraitCut = cuts.nth(0);
  const portraitImg = portraitCut.locator('.inline-beat-cut-img');
  await expect(portraitImg).toHaveCSS('object-fit', 'contain');
  await expect
    .poll(() =>
      portraitImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)
    )
    .toBe(true);
  const portraitMetrics = await portraitImg.evaluate((img: HTMLImageElement) => {
    const rect = img.getBoundingClientRect();
    return {
      naturalRatio: img.naturalWidth / img.naturalHeight,
      renderedRatio: rect.width / rect.height,
      renderedHeight: Math.round(rect.height),
    };
  });
  expect(Math.abs(portraitMetrics.renderedRatio - portraitMetrics.naturalRatio)).toBeLessThan(0.03);
  expect(portraitMetrics.renderedHeight).toBeGreaterThan(260);
  expect(portraitMetrics.renderedHeight).toBeLessThanOrEqual(362);

  // Scale control switches sm / lg heights smoothly while preserving contain ratio.
  await page.locator('.visual-quick-menu > summary').click();
  const visualMenu = page.getByTestId('visual-quick-controls');
  await visualMenu.getByRole('radio', { name: '작게' }).click();
  await expect
    .poll(async () => Math.round((await portraitImg.boundingBox())!.height))
    .toBeLessThanOrEqual(242);
  await visualMenu.getByRole('radio', { name: '크게' }).click();
  await expect
    .poll(async () => Math.round((await portraitImg.boundingBox())!.height))
    .toBeGreaterThan(360);
  await page.keyboard.press('Escape');

  // Landscape cut also preserves its natural ratio cleanly.
  const wideImg = cuts.nth(1).locator('.inline-beat-cut-img');
  await wideImg.scrollIntoViewIfNeeded();
  await expect(wideImg).toHaveCSS('object-fit', 'contain');
  const wideMetrics = await wideImg.evaluate((img: HTMLImageElement) => {
    const rect = img.getBoundingClientRect();
    return {
      naturalRatio: img.naturalWidth / img.naturalHeight,
      renderedRatio: rect.width / rect.height,
    };
  });
  expect(Math.abs(wideMetrics.renderedRatio - wideMetrics.naturalRatio)).toBeLessThan(0.03);

  // Clicking inline cut still opens native <dialog> lightbox.
  await portraitCut.getByTestId('inline-beat-cut-trigger').click();
  const lightbox = page.locator('dialog[data-testid="visual-lightbox"][open]');
  await expect(lightbox).toBeVisible();
  await lightbox.getByTestId('visual-lightbox-close').click();
  await expect(lightbox).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('Shared persistent atmosphere motion pause control works across docked stage, inline divider, studio preview, openings panel, and reading settings', async ({
  page,
  request,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const bgRain = await uploadSvgPng(
    request,
    backdropSvg('#1d2b44', '#101828', '#7ba4d9', '비 오는 서점')
  );
  const actorSmile = await uploadSvgPng(
    request,
    cutoutSvg('#2e334b', '#d8e0f2', '#5a7cc6', 'smile')
  );

  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '비 오는 저녁의 서점 장면.';
  work.worldMd = '구도심 서점.';
  work.presentation = {
    reader: {
      stage: {
        aspect: '16:9',
        framing: 'knee',
        atmosphere: 'rain',
      },
    },
  };
  work.images = [
    {
      id: 'bg_rain',
      title: '비 오는 서점',
      description: '비가 내리는 서점 창가',
      blobHash: bgRain.hash,
      mime: bgRain.mime,
      allowedUse: 'inline',
    },
    {
      id: 'seoha_smile',
      title: '서하',
      description: '서하 미소',
      blobHash: actorSmile.hash,
      mime: actorSmile.mime,
      allowedUse: 'inline',
    },
  ];

  const workTitle = `빗줄기 일시정지 테스트 ${Date.now()}`;
  const { created, entityIds } = await startNativeChat(request, work, workTitle, [
    { slug: 'seoha', name: '서하', summaryMd: '서점 주인' },
  ]);

  const latestWorkRes = await apiJson<Content & { work: ReturnType<typeof createEmptyNativeWork> }>(
    request,
    'GET',
    `/api/content/${created.id}`
  );
  const updatedWork = structuredClone(latestWorkRes.work);
  updatedWork.openings = [
    {
      id: 'op-rain',
      title: '빗소리 오프닝',
      textMd: '유리창 밖으로 빗줄기가 길게 흘러내렸다.\n\n{{img::bg_rain}}\n\n서점 안은 조용했다.',
      visualPresetId: 'rain_opening',
    },
  ];
  updatedWork.visuals = {
    defaultDensity: 'vn',
    assets: {
      bg_rain: { role: 'background', aliases: ['bg_rain'], alt: '비 오는 서점' },
      seoha_smile: {
        role: 'cutout',
        entityId: entityIds.seoha,
        expression: 'smile',
        aliases: ['seoha/smile'],
        alt: '서하 미소',
      },
    },
    presets: {
      rain_opening: {
        mode: 'stage',
        backdropImageId: 'bg_rain',
        actors: [{ entityId: entityIds.seoha!, imageId: 'seoha_smile' }],
        focusEntityId: entityIds.seoha,
        atmosphere: 'rain',
      },
    },
  };
  await apiJson(request, 'PUT', `/api/content/${created.id}`, {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: latestWorkRes.title,
    description: latestWorkRes.description,
    expectedRevision: latestWorkRes.revision,
    work: updatedWork,
  });

  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await createAndOpenChat(request, page, created.id, 'op-rain', '빗줄기 세션');

  // 1. Docked SceneStage renders rain motion toggle and pauses/resumes via keyboard/click.
  const stage = page.locator('.scene-stage-dock .scene-stage');
  await expect(stage).toBeVisible();
  const stageAtmosphere = stage.locator('.scene-stage-atmosphere');
  const stageToggle = stage.getByTestId('scene-stage-motion-toggle');
  await expect(stageToggle).toBeVisible();
  await expect(stageToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(stageToggle).toHaveAccessibleName('움직임 일시정지');
  await expect(stageAtmosphere).toHaveCSS('animation-play-state', 'running');

  await stageToggle.focus();
  await page.keyboard.press('Enter');
  await expect(stageToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(stageToggle).toHaveAccessibleName('움직임 재생');
  await expect(stageAtmosphere).toHaveAttribute('data-atmosphere-paused', 'true');
  await expect(stageAtmosphere).toHaveCSS('animation-play-state', 'paused');

  // 2. Reload preserves paused state from localStorage.
  await page.reload();
  await expect(stage).toBeVisible();
  await expect(stageToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(stageToggle).toHaveAccessibleName('움직임 재생');
  await expect(stageAtmosphere).toHaveAttribute('data-atmosphere-paused', 'true');
  await expect(stageAtmosphere).toHaveCSS('animation-play-state', 'paused');

  // 3. Inline SceneDivider inherits paused state and toggles back to running.
  await stage.getByTestId('scene-stage-inline-switch').click();
  const divider = page.getByTestId('scene-divider-banner').first();
  await expect(divider).toBeVisible();
  const dividerAtmosphere = divider.locator('.scene-stage-atmosphere');
  const dividerToggle = divider.getByTestId('scene-divider-motion-toggle');
  await expect(dividerToggle).toBeVisible();
  await expect(dividerToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(dividerToggle).toHaveAccessibleName('움직임 재생');
  await expect(dividerAtmosphere).toHaveAttribute('data-atmosphere-paused', 'true');
  await expect(dividerAtmosphere).toHaveCSS('animation-play-state', 'paused');

  await dividerToggle.click();
  await expect(dividerToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(dividerToggle).toHaveAccessibleName('움직임 일시정지');
  await expect(dividerAtmosphere).toHaveCSS('animation-play-state', 'running');

  // 4. ReadingSettingsContent switch stays synchronized with visual surfaces.
  await page.locator('.chat-menu > summary').click();
  await page.locator('.chat-menu').getByRole('button', { name: '읽기 설정' }).click();
  const settingsDialog = page.locator('dialog[open]').last();
  await expect(settingsDialog).toBeVisible();
  const motionSwitch = settingsDialog.getByTestId('reading-atmosphere-motion-paused-toggle');
  await expect(motionSwitch).toBeVisible();
  await expect(motionSwitch).not.toBeChecked();
  await motionSwitch.click();
  await expect(motionSwitch).toBeChecked();
  await page.keyboard.press('Escape');

  await expect(dividerToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(dividerAtmosphere).toHaveAttribute('data-atmosphere-paused', 'true');
  await expect(dividerAtmosphere).toHaveCSS('animation-play-state', 'paused');

  // 5. Library Studio: NativeWorkPresentationPreview + embedded SceneStage in NativeWorkOpeningsPanel.
  await page.getByRole('button', { name: '서재', exact: true }).click();
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(workTitle);
  await library.locator('.library-open-content', { hasText: workTitle }).first().click();

  const studio = page.locator('.editor-studio');
  await expect(studio).toBeVisible();

  await selectEditorSection(studio, '표현과 UI');
  const previewStage = studio.getByTestId('presentation-preview-stage');
  await expect(previewStage).toBeVisible();
  const previewAtmosphere = previewStage.locator('.scene-stage-atmosphere');
  const previewToggle = previewStage.getByTestId('presentation-preview-motion-toggle');
  await expect(previewToggle).toBeVisible();
  await expect(previewToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(previewAtmosphere).toHaveCSS('animation-play-state', 'paused');

  await previewToggle.click();
  await expect(previewToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(previewAtmosphere).toHaveCSS('animation-play-state', 'running');

  // Static atmosphere preset hides the motion pause button.
  await studio.getByLabel('무대 분위기', { exact: true }).selectOption('clear');
  await expect(previewStage.getByTestId('presentation-preview-motion-toggle')).toHaveCount(0);

  // Embedded SceneStage in NativeWorkOpeningsPanel exposes the toggle for rain preset.
  await selectEditorSection(studio, '첫 장면');
  const openingPreview = studio.getByTestId('opening-visual-preset-preview');
  await expect(openingPreview).toBeVisible();
  const embeddedStage = openingPreview.getByTestId('story-ui-stage');
  const embeddedToggle = embeddedStage.getByTestId('scene-stage-motion-toggle');
  const embeddedAtmosphere = embeddedStage.locator('.scene-stage-atmosphere');
  await expect(embeddedToggle).toBeVisible();
  await expect(embeddedToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(embeddedAtmosphere).toHaveCSS('animation-play-state', 'running');

  await embeddedToggle.click();
  await expect(embeddedToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(embeddedAtmosphere).toHaveAttribute('data-atmosphere-paused', 'true');
  await expect(embeddedAtmosphere).toHaveCSS('animation-play-state', 'paused');

  expect(pageErrors).toEqual([]);
});
