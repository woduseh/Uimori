import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import { parseStoryUi } from '#story-ui';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  compileReadingMarkdown,
  filterReadingImageAliases,
  isSafeReadingImageUrl,
} from '../core/reading-markdown.js';
import { splitSourceBlocks } from '../core/source-blocks.js';
import { createApp, type App } from '../server/app.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { createEntity } from '../server/library/narrative-graph-store.js';
import { buildPackagePresentation } from '../server/library/package-presentation.js';
import { createPackageStart } from '../server/library/package-start.js';
import { nativeRisuStartPreview } from '../server/risu/risu-native-preview.js';
import { nativeContent } from './fixtures/native-content.js';

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-native-img-alias-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'synthetic-native-img-alias',
    testMode: true,
  });
  apps.push(created);
  return created;
}

async function samplePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 24, height: 24, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function createHinanoStyleNativeWork(app: App) {
  const blobCurious = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(180, 120, 200)).toString('base64'),
  });
  const blobFlustered = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(220, 140, 160)).toString('base64'),
  });
  const blobCgOp01 = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(90, 130, 190)).toString('base64'),
  });
  const blobHinanoSmile = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(240, 200, 120)).toString('base64'),
  });
  const blobSophiaSmile = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(110, 170, 150)).toString('base64'),
  });
  const blobProfileOnly = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(50, 50, 50)).toString('base64'),
  });
  const blobArchived = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(20, 20, 90)).toString('base64'),
  });
  const blobUnaliasedInline = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: (await samplePng(60, 180, 90)).toString('base64'),
  });

  const sugarCamelliaOpening = [
    '오후 세 시 이십 분. 302호의 도어락이 짧게 노래했다.',
    '',
    '{{img::Hinano_Out_curious}}',
    '',
    '연보라색 가디건 소매를 걷어붙인 히나노가 웃었다. {{img::hinano/smile}}',
    '',
    '{{img::Hinano_Out_flustered}}',
    '',
    '{{user}}와 {{char}}의 소지금은 {{getvar::gold}}G 그대로 남아야 한다.',
    '',
    '{{img::smile}} {{img::portrait_only}} {{img::unknown_tag}} {{img::<script>alert(1)</script>}}',
  ].join('\n');

  const storyUiOpening = [
    '{{img::cg_op01}}',
    '',
    '<story-ui>',
    '  <Image src="{{img::Hinano_Out_curious}}" alt="히나노" />',
    '  <Text>인사: {{user}} / {{getvar::gold}}</Text>',
    '</story-ui>',
  ].join('\n');

  const work = app.store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '후지미야 히나노',
    description: 'Native Work {{img::...}} rendering fixture',
    work: {
      ...createEmptyNativeWork('roleplay'),
      premiseMd: '302호의 일상',
      worldMd: '도쿄의 조용한 주택가',
      openings: [
        {
          id: 'op-sugar-camellia',
          title: '설탕 동백꽃',
          textMd: sugarCamelliaOpening,
        },
        {
          id: 'op-story-ui',
          title: '스토리 UI 오프닝',
          textMd: storyUiOpening,
        },
      ],
      images: [
        {
          id: 'Hinano_Out_curious',
          title: 'Hinano_Out_curious',
          description: '호기심 표정',
          blobHash: blobCurious.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'Hinano_Out_flustered',
          title: 'Hinano_Out_flustered',
          description: '당황 표정',
          blobHash: blobFlustered.hash,
          mime: 'image/png',
          allowedUse: 'both',
        },
        {
          id: 'cg_op01',
          title: 'cg_op01',
          description: '오프닝 CG',
          blobHash: blobCgOp01.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'hinano_smile',
          title: 'hinano_smile',
          description: '히나노 미소',
          blobHash: blobHinanoSmile.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'sophia_smile',
          title: 'sophia_smile',
          description: '소피아 미소',
          blobHash: blobSophiaSmile.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'portrait_only',
          title: 'portrait_only',
          description: '프로필 전용 초상화',
          blobHash: blobProfileOnly.hash,
          mime: 'image/png',
          allowedUse: 'profile',
        },
        {
          id: 'archived_cg',
          title: 'archived_cg',
          description: '보관된 엔티티 이미지',
          blobHash: blobArchived.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'unaliased_inline',
          title: 'unaliased_inline',
          description: '별칭 없는 인라인 이미지',
          blobHash: blobUnaliasedInline.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
      ],
      portraitImageId: 'portrait_only',
    },
  }) as NativeWorkContent;

  createEntity(app.store, work.id, {
    slug: 'hinano',
    kind: 'character',
    name: '후지미야 히나노',
    projection: {
      storyUi: {
        assetAliases: [
          { alias: 'Hinano_Out_curious', imageId: 'Hinano_Out_curious' },
          { alias: 'Hinano_Out_flustered', imageId: 'Hinano_Out_flustered' },
          { alias: 'cg_op01', imageId: 'cg_op01' },
          { alias: 'smile', imageId: 'hinano_smile' },
          { alias: 'portrait_only', imageId: 'portrait_only' },
        ],
      },
    },
  });

  createEntity(app.store, work.id, {
    slug: 'sophia',
    kind: 'character',
    name: '소피아',
    projection: {
      storyUi: {
        assetAliases: [{ alias: 'smile', imageId: 'sophia_smile' }],
      },
    },
  });

  const archived = createEntity(app.store, work.id, {
    slug: 'ghost',
    kind: 'character',
    name: '보관 인물',
    projection: {
      storyUi: {
        assetAliases: [{ alias: 'archived_cg', imageId: 'archived_cg' }],
      },
    },
  }).entity;
  app.store.db.prepare('UPDATE narrative_entities SET archived=1 WHERE id=?').run(archived.id);

  const latest = app.store.product.stored('content', work.id) as NativeWorkContent;
  return {
    work: latest,
    hashes: {
      curious: blobCurious.hash,
      flustered: blobFlustered.hash,
      cgOp01: blobCgOp01.hash,
      hinanoSmile: blobHinanoSmile.hash,
      sophiaSmile: blobSophiaSmile.hash,
      profileOnly: blobProfileOnly.hash,
      archived: blobArchived.hash,
      unaliasedInline: blobUnaliasedInline.hash,
    },
  };
}

describe('compileReadingMarkdown allowlisted {{img::...}} rendering', () => {
  const hashA = sha('img-a');
  const hashB = sha('img-b');
  const urlA = `/api/package-image-blobs/${hashA}`;
  const urlB = `/api/package-image-blobs/${hashB}`;

  test('resolves bare and qualified {{img::...}} aliases case-insensitively while preserving prose offsets and block anchors', () => {
    const text = [
      '첫 문단입니다.',
      '',
      '{{img::cg_op01}}',
      '',
      '둘째 문단 {{ img::HINANO/SMILE }} 끝.',
    ].join('\n');
    const blocks = splitSourceBlocks('src-img-alias', text);
    const compiled = compileReadingMarkdown(text, blocks, [], [], {
      imageAliases: {
        cg_op01: urlA,
        'hinano/smile': urlB,
      },
    });

    expect(compiled.html).toContain(
      `<img class="prose-embedded-image" src="${urlA}" alt="cg_op01" loading="lazy" decoding="async">`
    );
    expect(compiled.html).toContain(
      `<img class="prose-embedded-image" src="${urlB}" alt="HINANO/SMILE" loading="lazy" decoding="async">`
    );
    expect(compiled.html).not.toContain('data-reading-literal');
    // Character offsets and block anchors must match sourceBlocks(text) 100% without drift.
    expect(compiled.inlineAnchors).toEqual(blocks.map((block) => block.anchor));
    const lastBlock = blocks.at(-1)!;
    expect(compiled.html).toContain(
      `data-prose-start="${lastBlock.start}" data-prose-end="${lastBlock.end}"`
    );
  });

  test('rejects unknown aliases, null collisions, unsafe URLs, prototype keys, XSS payloads, code spans, and non-img CBS tokens', () => {
    expect(isSafeReadingImageUrl(urlA)).toBe(true);
    expect(isSafeReadingImageUrl('/api/assets/asset_123')).toBe(true);
    expect(isSafeReadingImageUrl('https://evil.example/a.png')).toBe(false);
    expect(isSafeReadingImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeReadingImageUrl('/api/package-image-blobs/not-a-sha')).toBe(false);
    expect(isSafeReadingImageUrl(`/api/package-image-blobs/${hashA}?x=1`)).toBe(false);

    const filtered = filterReadingImageAliases({
      valid: urlA,
      ambiguous: null,
      missing: undefined,
      external: 'https://evil.example/x.png',
      jsUrl: 'javascript:alert(1)',
      traversal: '/api/package-image-blobs/../secret',
      __proto__: urlB,
      constructor: urlB,
      prototype: urlB,
    });
    expect(Object.keys(filtered)).toEqual(['valid']);

    const hostileAlias = '" onerror="alert(1)';
    const text = [
      '{{img::unknown_alias}}',
      '{{img::ambiguous}}',
      '{{img::external}}',
      '{{img::constructor}}',
      '{{img::toString}}',
      '{{img::<script>alert(1)</script>}}',
      '{{img::foo"><img src=x onerror=alert(1)>}}',
      `{{img::${hostileAlias}}}`,
      '{{img::line1\nline2}}',
      '{{getvar::gold}} {{user}} {{char}} {{#when::1}}secret{{/when}} {{raw::valid}} {{path::valid}} {{image::valid}}',
      'Inline code: `{{img::valid}}`',
      '',
      '```',
      '{{img::valid}}',
      '```',
    ].join('\n\n');

    const { html } = compileReadingMarkdown(text, [], [], [], {
      imageAliases: {
        valid: urlA,
        ambiguous: null,
        external: 'https://evil.example/x.png',
        [hostileAlias]: urlB,
      },
    });

    // Only the hostile-keyed allowlisted entry emits an <img>, and its alt attribute is safely HTML-escaped.
    expect(html).toContain(
      `<img class="prose-embedded-image" src="${urlB}" alt="&quot; onerror=&quot;alert(1)" loading="lazy" decoding="async">`
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('onerror="alert(1)"');
    expect(html).not.toContain('https://evil.example/x.png');
    expect(html).toContain('<span data-reading-literal>{{img::unknown_alias}}</span>');
    expect(html).toContain('<span data-reading-literal>{{img::ambiguous}}</span>');
    expect(html).toContain('<span data-reading-literal>{{img::constructor}}</span>');
    expect(html).toContain(
      '<span data-reading-literal>{{img::&lt;script&gt;alert(1)&lt;/script&gt;}}</span>'
    );
    expect(html).toContain('<span data-reading-literal>{{getvar::gold}}</span>');
    expect(html).toContain('<span data-reading-literal>{{user}}</span>');
    expect(html).toContain('<span data-reading-literal>{{char}}</span>');
    expect(html).toContain('<span data-reading-literal>{{#when::1}}</span>');
    expect(html).toContain('<span data-reading-literal>{{raw::valid}}</span>');
    expect(html).toContain('<span data-reading-literal>{{image::valid}}</span>');
    expect(html).toContain('<code>{{img::valid}}</code>');
    expect(html.match(/<img\b/gu)?.length).toBe(1);
  });

  test('disableBotAssets suppresses {{img::...}} and package blob markdown images while keeping chat-uploaded /api/assets/ images and literal CBS', () => {
    const text = [
      '{{img::cg_op01}}',
      `![blob](${urlA})`,
      '![upload](/api/assets/user_upload_1)',
      '{{getvar::gold}}',
    ].join('\n\n');

    const { html } = compileReadingMarkdown(text, [], [urlA, '/api/assets/user_upload_1'], [], {
      imageAliases: { cg_op01: urlA },
      disableBotAssets: true,
    });

    expect(html).not.toContain(urlA);
    expect(html).toContain('<span data-uimori-asset-removed="1" hidden></span>');
    expect(html).toContain(
      '<img class="prose-embedded-image" src="/api/assets/user_upload_1" alt="upload" loading="lazy" decoding="async">'
    );
    expect(html).toContain('<span data-reading-literal>{{getvar::gold}}</span>');
  });
});

describe('Native Work {{img::...}} presentation, openings, scenes, translations, and previews', () => {
  test('renders projected aliases in Native Work openings, non-<a2ui> chat scenes, translations, and respects botAssets toggle even under Phēmē Risu preset', async () => {
    const app = await createTestApp();
    const { work, hashes } = await createHinanoStyleNativeWork(app);

    const chat = app.store.createChat('히나노 네이티브 채팅', { botId: work.id });
    const profile = app.store.product.profile(chat.id);
    const started = await createPackageStart(app.store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-sugar-camellia',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'native-hinano-open-1',
    });
    expect(started.created).toBe(true);
    const openingSource = app.store.source(started.run.sourceRevision!);
    // Saved manuscript keeps canonical {{img::...}} syntax without mutation.
    expect(openingSource.text).toContain('{{img::Hinano_Out_curious}}');

    // 1. Presentation endpoint for Native Work opening (default Phēmē V6.1.1 preset is active!)
    const openingPresRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${openingSource.id}/presentation`,
    });
    expect(openingPresRes.statusCode).toBe(200);
    const openingPres = openingPresRes.json() as {
      format: string;
      original: { text: string; html?: string };
      imageAliases?: Record<string, string>;
      allowedImageUrls?: string[];
      botAssetsDisabled?: boolean;
      issues: string[];
    };
    expect(openingPres.format).toBe('plain-text');
    expect(openingPres.original.html).toBeUndefined();
    expect(openingPres.issues).toEqual([]);
    expect(openingPres.botAssetsDisabled).toBeUndefined();
    expect(openingPres.imageAliases).toMatchObject({
      hinano_out_curious: `/api/package-image-blobs/${hashes.curious}`,
      'hinano/hinano_out_curious': `/api/package-image-blobs/${hashes.curious}`,
      hinano_out_flustered: `/api/package-image-blobs/${hashes.flustered}`,
      cg_op01: `/api/package-image-blobs/${hashes.cgOp01}`,
      'hinano/smile': `/api/package-image-blobs/${hashes.hinanoSmile}`,
      'sophia/smile': `/api/package-image-blobs/${hashes.sophiaSmile}`,
    });
    // Ambiguous bare `smile`, profile-only `portrait_only`, and archived entity aliases must NEVER be exposed.
    expect(openingPres.imageAliases?.smile).toBeUndefined();
    expect(openingPres.imageAliases?.portrait_only).toBeUndefined();
    expect(openingPres.imageAliases?.['hinano/portrait_only']).toBeUndefined();
    expect(openingPres.imageAliases?.archived_cg).toBeUndefined();
    expect(openingPres.imageAliases?.['ghost/archived_cg']).toBeUndefined();
    expect(openingPres.allowedImageUrls).toContain(
      `/api/package-image-blobs/${hashes.unaliasedInline}`
    );
    expect(openingPres.allowedImageUrls).not.toContain(
      `/api/package-image-blobs/${hashes.profileOnly}`
    );

    const renderedOpening = compileReadingMarkdown(
      openingPres.original.text,
      openingSource.blocks ?? [],
      openingPres.allowedImageUrls ?? [],
      [],
      {
        imageAliases: openingPres.imageAliases,
        disableBotAssets: openingPres.botAssetsDisabled,
      }
    );
    expect(renderedOpening.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.curious}" alt="Hinano_Out_curious" loading="lazy" decoding="async">`
    );
    expect(renderedOpening.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.hinanoSmile}" alt="hinano/smile" loading="lazy" decoding="async">`
    );
    expect(renderedOpening.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.flustered}" alt="Hinano_Out_flustered" loading="lazy" decoding="async">`
    );
    // Native Work opening template expands {{user}} cleanly while Risu CBS ({{char}}, {{getvar::...}})
    // and disallowed/XSS tags NEVER execute or render as <img>.
    expect(renderedOpening.html).toContain('User와 <span data-reading-literal>{{char}}</span>');
    expect(renderedOpening.html).toContain('<span data-reading-literal>{{char}}</span>');
    expect(renderedOpening.html).toContain('<span data-reading-literal>{{getvar::gold}}</span>');
    expect(renderedOpening.html).toContain('<span data-reading-literal>{{img::smile}}</span>');
    expect(renderedOpening.html).toContain(
      '<span data-reading-literal>{{img::portrait_only}}</span>'
    );
    expect(renderedOpening.html).toContain(
      '<span data-reading-literal>{{img::unknown_tag}}</span>'
    );
    expect(renderedOpening.html).toContain(
      '<span data-reading-literal>{{img::&lt;script&gt;alert(1)&lt;/script&gt;}}</span>'
    );
    expect(renderedOpening.html).not.toContain(hashes.profileOnly);

    // 2. Non-<a2ui> assistant chat turn + translation preserving {{img::...}}
    const latestChat = app.store.chat(chat.id);
    const turnSnapshot = {
      chatId: chat.id,
      parentRevision: openingSource.id,
      settingsRevision: latestChat.settingsRevision,
      settings: latestChat.settings,
      request: '히나노에게 말을 건다.',
      resources: app.store.product.resources(
        chat.id,
        app.store.product.snapshot(chat.id, 'inspect')
      ),
      history: app.store.history(openingSource.id),
      profile: app.store.product.snapshot(chat.id, 'inspect', openingSource.id),
    };
    const turnRun = app.store.transaction(
      () =>
        app.store.createRunInTransaction(
          chat.id,
          {
            request: turnSnapshot.request,
            expectedRevision: openingSource.id,
            expectedSettingsRevision: latestChat.settingsRevision,
            idempotencyKey: 'native-turn-1',
          },
          () => turnSnapshot
        ).run
    );
    app.store.db
      .prepare("UPDATE runs SET status='running' WHERE id=? AND status='queued'")
      .run(turnRun.id);
    const assistantProse = [
      '{{img::cg_op01}}',
      '',
      'She smiled softly. {{img::sophia/smile}}',
      '',
      `![extra](/api/package-image-blobs/${hashes.unaliasedInline})`,
    ].join('\n');
    const turnSource = app.store.transaction(() =>
      app.store.completeRunInTransaction(turnRun.id, assistantProse, {
        modelCalls: 1,
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0,
      })
    );

    const translatedText = [
      '{{img::cg_op01}}',
      '',
      '그녀는 부드럽게 미소 지었다. {{img::sophia/smile}}',
    ].join('\n');
    app.store.editTranslation(turnSource.id, {
      text: translatedText,
      expectedRevision: 0,
      expectedSourceHash: turnSource.hash,
    });

    const turnPresRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${turnSource.id}/presentation`,
    });
    expect(turnPresRes.statusCode).toBe(200);
    const turnPres = turnPresRes.json() as {
      format: string;
      original: { text: string };
      translation?: { text: string };
      imageAliases?: Record<string, string>;
      allowedImageUrls?: string[];
    };
    expect(turnPres.format).toBe('plain-text');
    expect(turnPres.translation?.text).toBe(translatedText);

    const renderedTurnOrig = compileReadingMarkdown(
      turnPres.original.text,
      [],
      turnPres.allowedImageUrls ?? [],
      [],
      { imageAliases: turnPres.imageAliases }
    );
    expect(renderedTurnOrig.html).toContain(`/api/package-image-blobs/${hashes.cgOp01}`);
    expect(renderedTurnOrig.html).toContain(`/api/package-image-blobs/${hashes.sophiaSmile}`);
    expect(renderedTurnOrig.html).toContain(`/api/package-image-blobs/${hashes.unaliasedInline}`);

    const renderedTurnTrans = compileReadingMarkdown(
      turnPres.translation!.text,
      [],
      turnPres.allowedImageUrls ?? [],
      [],
      { imageAliases: turnPres.imageAliases }
    );
    expect(renderedTurnTrans.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.cgOp01}" alt="cg_op01" loading="lazy" decoding="async">`
    );
    expect(renderedTurnTrans.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.sophiaSmile}" alt="sophia/smile" loading="lazy" decoding="async">`
    );

    // 3. Dynamic botAssets toggle OFF -> zero aliases/blob URLs exposed; toggle ON -> non-destructively restored!
    const detailOn = (
      await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/reader` })
    ).json();
    const revOn = detailOn.reader.presentationRevisions[openingSource.id];

    const chatBeforeToggle = app.store.chat(chat.id);
    const offRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        ...chatBeforeToggle.settings,
        botAssets: false,
        expectedSettingsRevision: chatBeforeToggle.settingsRevision,
      },
    });
    expect(offRes.statusCode).toBe(200);

    const detailOff = (
      await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/reader` })
    ).json();
    expect(detailOff.reader.presentationRevisions[openingSource.id]).not.toBe(revOn);

    const presOffRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${openingSource.id}/presentation`,
    });
    expect(presOffRes.statusCode).toBe(200);
    const presOff = presOffRes.json() as {
      format: string;
      original: { text: string };
      imageAliases?: Record<string, string>;
      allowedImageUrls?: string[];
      botAssetsDisabled?: boolean;
    };
    expect(presOff.format).toBe('plain-text');
    expect(presOff.botAssetsDisabled).toBe(true);
    expect(presOff.imageAliases).toBeUndefined();
    expect(presOff.allowedImageUrls).toBeUndefined();

    const renderedOff = compileReadingMarkdown(
      presOff.original.text,
      [],
      presOff.allowedImageUrls ?? [],
      [],
      {
        imageAliases: presOff.imageAliases,
        disableBotAssets: presOff.botAssetsDisabled,
      }
    );
    expect(renderedOff.html).not.toContain('<img');
    expect(renderedOff.html).not.toContain('package-image-blobs');
    expect(renderedOff.html).toContain('data-uimori-asset-removed="1"');
    expect(renderedOff.html).toContain('302호의 도어락');

    // Toggle back ON -> restores aliases without ever mutating saved text.
    const chatAfterOff = app.store.chat(chat.id);
    const onAgainRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        ...chatAfterOff.settings,
        botAssets: true,
        expectedSettingsRevision: chatAfterOff.settingsRevision,
      },
    });
    expect(onAgainRes.statusCode).toBe(200);

    const presOnAgain = (
      await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/sources/${openingSource.id}/presentation`,
      })
    ).json() as { imageAliases?: Record<string, string>; botAssetsDisabled?: boolean };
    expect(presOnAgain.botAssetsDisabled).toBeUndefined();
    expect(presOnAgain.imageAliases?.hinano_out_curious).toBe(
      `/api/package-image-blobs/${hashes.curious}`
    );
  });

  test('Native Work authored opening with <story-ui> resolves projected Story UI assets without executing CBS', async () => {
    const app = await createTestApp();
    const { work, hashes } = await createHinanoStyleNativeWork(app);
    const chat = app.store.createChat('네이티브 Story UI 오프닝', { botId: work.id });
    app.store.settings(chat.id, chat.settingsRevision, { ...chat.settings, storyUi: true });
    const updatedChat = app.store.chat(chat.id);

    const started = await createPackageStart(app.store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-story-ui',
      expectedSettingsRevision: updatedChat.settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'native-sui-open-1',
    });
    const source = app.store.source(started.run.sourceRevision!);
    const segments = parseStoryUi(source.text);
    const uiBlock = segments.find((part) => part.kind === 'ui');
    expect(uiBlock?.kind).toBe('ui');
    if (uiBlock?.kind !== 'ui') throw new Error('expected compiled Story UI block');
    expect(uiBlock.imageUrls).toEqual({
      Hinano_Out_curious: `/api/package-image-blobs/${hashes.curious}`,
    });
    // CBS inside <story-ui> MUST NOT execute on Native Works.
    expect(uiBlock.markup).toContain('인사: {{user}} / {{getvar::gold}}');
    // Prose {{img::cg_op01}} outside <a2ui> renders via presentation + compileReadingMarkdown.
    const presRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${source.id}/presentation`,
    });
    const pres = presRes.json() as {
      original: { text: string };
      imageAliases?: Record<string, string>;
      allowedImageUrls?: string[];
    };
    const slots = segments
      .filter((part) => part.kind !== 'prose')
      .map((part) => ({ id: part.id, start: part.start, end: part.end, kind: part.kind }));
    const compiled = compileReadingMarkdown(
      pres.original.text,
      source.blocks ?? [],
      pres.allowedImageUrls ?? [],
      slots,
      { imageAliases: pres.imageAliases }
    );
    expect(compiled.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.cgOp01}" alt="cg_op01" loading="lazy" decoding="async">`
    );
    expect(compiled.html).toContain(`data-story-ui-slot="${uiBlock.id}"`);
  });

  test('content preview endpoint renders Native Work openings with allowlisted {{img::...}} and Story UI without CBS', async () => {
    const app = await createTestApp();
    const { work, hashes } = await createHinanoStyleNativeWork(app);

    const previewRes = await app.inject({
      method: 'GET',
      url: `/api/content/${work.id}/risu-preview?revision=${work.revision}&startId=op-sugar-camellia&userName=Tester`,
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as {
      html: string;
      css: string;
      issues: string[];
      storyUiText?: string;
    };
    expect(preview.issues).toEqual([]);
    expect(preview.storyUiText).toBeUndefined();
    expect(preview.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.curious}" alt="Hinano_Out_curious" loading="lazy" decoding="async">`
    );
    expect(preview.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.hinanoSmile}" alt="hinano/smile" loading="lazy" decoding="async">`
    );
    expect(preview.html).toContain('Tester와 <span data-reading-literal>{{char}}</span>');
    expect(preview.html).toContain('<span data-reading-literal>{{getvar::gold}}</span>');
    expect(preview.html).not.toContain(hashes.profileOnly);
    expect(preview.html).not.toContain('<script>');

    const suiPreview = await nativeRisuStartPreview(app.store, work.id, {
      revision: work.revision,
      startId: 'op-story-ui',
    });
    expect('failure' in suiPreview).toBe(false);
    if ('failure' in suiPreview) throw new Error(suiPreview.failure);
    expect(suiPreview.html).toContain(
      `<img class="prose-embedded-image" src="/api/package-image-blobs/${hashes.cgOp01}" alt="cg_op01" loading="lazy" decoding="async">`
    );
    expect(suiPreview.html).toContain('<div data-uimori-story-ui="0"></div>');
    expect(suiPreview.storyUiText).toContain('```uimori-ui\n');
    const previewUi = parseStoryUi(suiPreview.storyUiText!).find((part) => part.kind === 'ui');
    expect(previewUi?.kind).toBe('ui');
    if (previewUi?.kind === 'ui') {
      expect(previewUi.imageUrls).toEqual({
        Hinano_Out_curious: `/api/package-image-blobs/${hashes.curious}`,
      });
      expect(previewUi.markup).toContain('{{user}}');
    }
  });

  test('legacy Risu bots remain 100% unchanged (risu-html + CBS + preview)', async () => {
    const app = await createTestApp();
    const blob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(100, 140, 220)).toString('base64'),
    });
    const pkg = nativeContent(
      {
        name: 'Legacy Bot',
        description: 'Legacy Risu card',
        first_mes: 'Hello {{user}}! {{img::legacy_smile}}',
        extensions: { risuai: { defaultVariables: 'gold=77' } },
      },
      {
        id: 'legacy-risu-parity',
        images: [
          {
            id: 'img-legacy',
            title: 'legacy_smile',
            description: 'smile',
            blobHash: blob.hash,
            mime: 'image/png',
            allowedUse: 'inline',
          },
        ],
      }
    );
    pkg.nativeRisu!.assets = [
      { name: 'legacy_smile', uri: 'embeded://assets/legacy_smile.png', imageId: 'img-legacy' },
    ];
    const bot = app.store.product.content({
      kind: 'bot',
      title: 'Legacy Bot',
      description: 'Legacy Risu bot',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    });
    const persona = app.store.product.content({
      kind: 'persona',
      title: 'Alice',
      description: 'Reader',
      text: 'Reader',
      loading: 'pinned',
      relatedIds: [],
    });
    const chat = app.store.createChat('Legacy Parity Chat', {
      botId: bot.id,
      persona: { id: persona.id, revision: persona.revision },
    });
    const started = await createPackageStart(app.store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-0',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'legacy-parity-start-0',
    });
    const source = app.store.source(started.run.sourceRevision!);

    const presRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${source.id}/presentation`,
    });
    expect(presRes.statusCode).toBe(200);
    const pres = presRes.json() as {
      format: string;
      original: { html?: string };
      imageAliases?: Record<string, string>;
    };
    expect(pres.format).toBe('risu-html');
    expect(pres.imageAliases).toBeUndefined();
    expect(pres.original.html).toContain('Hello Alice!');
    expect(pres.original.html).toContain(`/api/package-image-blobs/${blob.hash}`);

    // Direct buildPackagePresentation check when snapshot has narrative.storyUiAssetUrls but botAssets is false
    const disabledSnap = {
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 4, botAssets: false },
      request: 'test',
      history: [],
      resources: [],
      narrative: {
        isNativeWork: true,
        storyUiAssetUrls: { cg_op01: `/api/package-image-blobs/${blob.hash}` },
      } as unknown as NonNullable<import('../core/types.js').RunSnapshot['narrative']>,
    };
    const disabledPres = await buildPackagePresentation(disabledSnap, {
      id: source.id,
      chatId: chat.id,
      hash: source.hash,
      text: source.text,
    });
    expect(disabledPres.format).toBe('plain-text');
    if (disabledPres.format !== 'plain-text') throw new Error('expected plain-text');
    expect(disabledPres.botAssetsDisabled).toBe(true);
    expect('imageAliases' in disabledPres).toBe(false);
  });
});
