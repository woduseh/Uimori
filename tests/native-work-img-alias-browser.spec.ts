import { expect, test, type APIRequestContext } from '@playwright/test';
import sharp from 'sharp';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT, type Content } from '../core/product.js';
import type { Chat } from '../core/types.js';
import { DESKTOP_WIDTH } from './fixtures/browser-viewports.js';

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
  b: number
): Promise<{
  hash: string;
  mime: 'image/png' | 'image/webp' | 'image/jpeg' | 'image/avif' | 'image/gif';
  url: string;
}> {
  const png = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return apiJson(request, 'POST', '/api/package-image-blobs', {
    base64: png.toString('base64'),
  });
}

test('Native Work {{img::...}} tags render as real images in opening preview and active reader and obey botAssets toggle', async ({
  page,
  request,
}) => {
  const curious = await uploadSamplePng(request, 180, 120, 200);
  const hinanoSmile = await uploadSamplePng(request, 240, 200, 110);
  const sophiaSmile = await uploadSamplePng(request, 100, 180, 150);
  const profileOnly = await uploadSamplePng(request, 40, 40, 40);

  const title = `히나노 이미지 렌더 ${Date.now()}`;
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '302호의 오후 일상.';
  work.worldMd = '조용한 주택가 아파트.';
  work.openings = [
    {
      id: 'op-camellia',
      title: '설탕 동백꽃',
      textMd: [
        '오후 세 시 이십 분. 도어락이 짧게 노래했다.',
        '',
        '{{img::Hinano_Out_curious}}',
        '',
        '히나노가 환하게 웃었다. {{img::hinano/smile}}',
        '',
        'CBS는 실행되지 않는다: {{user}} {{getvar::gold}}',
        '',
        '{{img::smile}} {{img::portrait_only}} {{img::<script>alert(1)</script>}}',
      ].join('\n'),
    },
  ];
  work.images = [
    {
      id: 'Hinano_Out_curious',
      title: 'Hinano_Out_curious',
      description: '호기심 표정',
      blobHash: curious.hash,
      mime: curious.mime,
      allowedUse: 'inline',
    },
    {
      id: 'hinano_smile',
      title: 'hinano_smile',
      description: '히나노 미소',
      blobHash: hinanoSmile.hash,
      mime: hinanoSmile.mime,
      allowedUse: 'both',
    },
    {
      id: 'sophia_smile',
      title: 'sophia_smile',
      description: '소피아 미소',
      blobHash: sophiaSmile.hash,
      mime: sophiaSmile.mime,
      allowedUse: 'inline',
    },
    {
      id: 'portrait_only',
      title: 'portrait_only',
      description: '프로필 전용',
      blobHash: profileOnly.hash,
      mime: profileOnly.mime,
      allowedUse: 'profile',
    },
  ];
  work.portraitImageId = 'portrait_only';

  const created = await apiJson<Content>(request, 'POST', '/api/content', {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: 'Native Work browser img alias rendering test',
    work,
  });

  await apiJson(request, 'POST', `/api/content/${created.id}/narrative-entities`, {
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
        assetAliases: [
          { alias: 'Hinano_Out_curious', imageId: 'Hinano_Out_curious' },
          { alias: 'smile', imageId: 'hinano_smile' },
          { alias: 'portrait_only', imageId: 'portrait_only' },
        ],
      },
    },
  });

  await apiJson(request, 'POST', `/api/content/${created.id}/narrative-entities`, {
    slug: 'sophia',
    kind: 'character',
    name: '소피아',
    aliases: [],
    summaryMd: '같은 미소 별칭을 가진 인물.',
    sceneBriefMd: '',
    canonDetailMd: '',
    voiceProfile: {},
    projection: {
      storyUi: {
        assetAliases: [{ alias: 'smile', imageId: 'sophia_smile' }],
      },
    },
  });

  const latestContent = await apiJson<Content>(request, 'GET', `/api/content/${created.id}`);

  // 1. Opening Preview inside New Story renders real images via /risu-preview
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto('/');
  const library = page.getByTestId('library-panel');
  await expect(library).toBeVisible();
  await library.getByLabel('서재 검색', { exact: true }).fill(title);
  const botCard = library.locator('.library-card', { hasText: title }).first();
  await expect(botCard).toBeVisible();
  await botCard.getByRole('button', { name: /새 채팅/ }).click();

  const newStoryForm = page.locator('form.new-story');
  await expect(newStoryForm).toBeVisible();
  const previewDetails = newStoryForm.locator('.new-story-opening-preview details');
  await expect(previewDetails).toBeVisible();
  await previewDetails.locator('summary').click();

  const previewSurface = previewDetails.locator('.risu-message-surface');
  await expect(previewSurface).toBeVisible();
  await expect
    .poll(async () =>
      previewSurface.evaluate((host) => {
        const imgs = [...(host.shadowRoot?.querySelectorAll('img.prose-embedded-image') ?? [])];
        return imgs.map((img) => ({
          alt: img.getAttribute('alt'),
          src: img.getAttribute('src'),
          loaded: (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0,
        }));
      })
    )
    .toEqual([
      {
        alt: 'Hinano_Out_curious',
        src: `/api/package-image-blobs/${curious.hash}`,
        loaded: true,
      },
      {
        alt: 'hinano/smile',
        src: `/api/package-image-blobs/${hinanoSmile.hash}`,
        loaded: true,
      },
    ]);

  // 2. Active Reader renders Native Work opening with real loaded images and safe literal fallbacks
  const chat = await apiJson<Chat>(request, 'POST', '/api/chats', {
    title: `${title} 세션`,
    botId: latestContent.id,
  });
  const detail = await apiJson<{ profile: { revision: number } }>(
    request,
    'GET',
    `/api/chats/${chat.id}/reader`
  );
  await apiJson(request, 'POST', `/api/chats/${chat.id}/package-start`, {
    packageId: latestContent.id,
    packageRevision: latestContent.revision,
    startId: 'op-camellia',
    expectedSettingsRevision: chat.settingsRevision,
    expectedProfileRevision: detail.profile.revision,
    idempotencyKey: `browser-img-alias-${Date.now()}`,
  });

  await page.goto(`/?chat=${chat.id}`);
  const sourceText = page.getByTestId('source-text').first();
  await expect(sourceText).toBeVisible();

  const curiousImg = sourceText.locator('img.prose-embedded-image[alt="Hinano_Out_curious"]');
  const smileImg = sourceText.locator('img.prose-embedded-image[alt="hinano/smile"]');
  await expect(curiousImg).toHaveAttribute('src', `/api/package-image-blobs/${curious.hash}`);
  await expect(smileImg).toHaveAttribute('src', `/api/package-image-blobs/${hinanoSmile.hash}`);
  await expect
    .poll(() => curiousImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);
  await expect
    .poll(() => smileImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);

  // Risu CBS ({{getvar::...}}) stays literal text while {{user}} expands cleanly, and unresolved/disallowed/XSS {{img::...}} cues are cleanly omitted in Native Visuals reader
  await expect(sourceText.locator('img.prose-embedded-image')).toHaveCount(2);
  await expect(sourceText.locator('script')).toHaveCount(0);
  await expect(sourceText).toContainText('User {{getvar::gold}}');
  await expect(sourceText).toContainText('{{getvar::gold}}');
  await expect(sourceText).not.toContainText('{{img::smile}}');
  await expect(sourceText).not.toContainText('{{img::portrait_only}}');
  await expect(sourceText).not.toContainText('{{img::<script>alert(1)</script>}}');
  await expect(sourceText.locator('figure.prose-media-slot[data-native-media-slot]')).toHaveCount(
    1
  );

  // 3. Toggle botAssets OFF -> hides images non-destructively; toggle ON -> restores them
  const currentReader = await apiJson<{ chat: Chat }>(
    request,
    'GET',
    `/api/chats/${chat.id}/reader`
  );
  await apiJson(request, 'PATCH', `/api/chats/${chat.id}/settings`, {
    ...currentReader.chat.settings,
    botAssets: false,
    expectedSettingsRevision: currentReader.chat.settingsRevision,
  });
  await page.reload();
  await expect(sourceText).toBeVisible();
  await expect(sourceText.locator('img.prose-embedded-image')).toHaveCount(0);
  await expect(sourceText).toContainText('오후 세 시 이십 분');
  await expect(sourceText).not.toContainText('Hinano_Out_curious');

  const offReader = await apiJson<{ chat: Chat }>(request, 'GET', `/api/chats/${chat.id}/reader`);
  await apiJson(request, 'PATCH', `/api/chats/${chat.id}/settings`, {
    ...offReader.chat.settings,
    botAssets: true,
    expectedSettingsRevision: offReader.chat.settingsRevision,
  });
  await page.reload();
  await expect(sourceText.locator('img.prose-embedded-image')).toHaveCount(2);
  await expect(curiousImg).toHaveAttribute('src', `/api/package-image-blobs/${curious.hash}`);
});
