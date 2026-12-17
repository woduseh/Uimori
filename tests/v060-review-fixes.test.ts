import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import { nativeWorkSchema } from '#contracts/operations';
import { parseStoryUi } from '#story-ui';
import {
  collectInlineBotAssets,
  resolveWriterImagePlacement,
} from '../core/bot-asset-placement.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  compileSceneVisualState,
  revalidateSceneVisualReceipt,
} from '../core/native-visual-scene.js';
import { buildNativeVisualCatalog, renderNativeWorkVisualGuide } from '../core/native-visuals.js';
import { createEmptyNativeWork, validateNativeWork } from '../core/native-work.js';
import { resolveOpeningCoverImage } from '../core/opening-gallery.js';
import { executeTool } from '../core/provider.js';
import { ASSET_SEARCH_TOOL_NAME } from '../core/read-tools.js';
import { sha256Hex } from '../core/sha256.js';
import { splitSourceBlocks } from '../core/source-blocks.js';
import type { RunSnapshot } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import { editSource } from '../server/chat/source-editing.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { readStoredRunSnapshot } from '../server/execution/run-projections.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import {
  createEntity,
  createEpistemic,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { createPackageStart } from '../server/library/package-start.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import { compileStoryUiBlocks, normalizeStoryUiOutput } from '../server/story/story-ui.js';
import { storyUiAssetResolver, storyUiImageUrlGuard } from '../server/story/story-ui-assets.js';
import { selectPackagePresentationPlaceholder } from '../web/features/library/PackagePresentation.js';
import { SceneProseBody } from '../web/features/reader/SceneProseBody.js';
import { SourceReaderEnvContext } from '../web/features/reader/SourceReaderEnvContext.js';
import { StoryUi } from '../web/features/reader/StoryUi.js';
import { StreamingStoryText } from '../web/features/reader/StreamingResponse.js';
import { nativeContent } from './fixtures/native-content.js';

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v060-review-fixes-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'synthetic-v060-review-fixes',
    testMode: true,
  });
  apps.push(created);
  return created;
}

async function samplePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 20, height: 20, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

function makeEnv(
  overrides: Partial<
    import('../web/features/reader/SourceReaderEnvContext.js').SourceReaderEnv
  > = {}
) {
  return {
    assets: [],
    refresh: async () => {},
    onSceneContextSaved: (_source: unknown, context: unknown) => context,
    onError: () => {},
    onFork: async () => {},
    ...overrides,
  } as import('../web/features/reader/SourceReaderEnvContext.js').SourceReaderEnv;
}

function admitTestRun(
  app: App,
  chatId: string,
  command: {
    request: string;
    expectedRevision: string | null;
    expectedSettingsRevision: number;
    idempotencyKey: string;
    turnDirection?: import('../core/narrative-ledger.js').TurnDirection;
  }
) {
  const created = app.store.createRun(
    chatId,
    {
      request: command.request,
      expectedRevision: command.expectedRevision,
      expectedSettingsRevision: command.expectedSettingsRevision,
      idempotencyKey: command.idempotencyKey,
    },
    (currentChat) => {
      const profile = app.store.product.snapshotReadOnly(
        chatId,
        'inspect',
        currentChat.headRevision
      );
      return freezeReservationSnapshot(
        app.store,
        {
          chatId,
          parentRevision: currentChat.headRevision,
          settingsRevision: currentChat.settingsRevision,
          settings: currentChat.settings,
          request: command.request,
          history: app.store.history(currentChat.headRevision),
          resources: app.store.product.resources(chatId, profile),
          profile,
          ...(command.turnDirection ? { turnDirection: command.turnDirection } : {}),
        },
        { purpose: 'run', runId: randomUUID() }
      );
    }
  );
  app.store.startRun(created.run.id);
  return created;
}

describe('v0.60 pre-release review fixes (P0/P1/P2 regressions)', () => {
  test('[P0-1] flashback presentation returns explicit empty imageAliases, pending flashback runs freeze aliases, and SceneProseBody/StreamingStoryText never leak head aliases', async () => {
    const app = await createTestApp();
    const secretBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(210, 40, 80)).toString('base64'),
    });
    const secretUrl = `/api/package-image-blobs/${secretBlob.hash}`;

    const initialWork = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '레만 비밀 작품',
      description: '오직 비밀 CG만 있는 테스트 작품',
      work: {
        ...createEmptyNativeWork('novel'),
        images: [
          {
            id: 'cg_secret_only',
            title: '성당 비밀 CG',
            description: '미래에만 공개되는 비밀 이미지',
            blobHash: secretBlob.hash,
            mime: secretBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { entity: protagonist } = createEntity(app.store, initialWork.id, {
      kind: 'character',
      slug: 'leman',
      name: '레만',
      aliases: ['레만'],
    });
    const { epistemic: secret } = createEpistemic(app.store, initialWork.id, {
      slug: 'cathedral-secret',
      title: '성당 지하의 비밀',
      truthMd: '지하 서고에 봉인된 고문서가 있다.',
    });
    const latestRev = app.store.product.stored('content', initialWork.id).revision;
    const work = app.store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: initialWork.title,
        description: initialWork.description,
        expectedRevision: latestRev,
        work: {
          ...initialWork.work,
          defaultPolicy: {
            ...initialWork.work.defaultPolicy,
            perspective: {
              ...initialWork.work.defaultPolicy.perspective,
              focalEntityId: protagonist.id,
            },
          },
          defaultCastIds: [protagonist.id],
          protagonistIds: [protagonist.id],
          visuals: {
            assets: {
              cg_secret_only: {
                role: 'cg',
                use: 'explicit',
                aliases: ['cg_secret_only'],
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
          },
          openings: [
            {
              id: 'op-1',
              title: '첫날 아침',
              textMd: '성당 앞 광장에 섰다.',
            },
          ],
        },
      },
      initialWork.id
    ) as NativeWorkContent;

    const chat = app.store.createChat('Flashback Leak Test', { botId: work.id });
    app.store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: true,
    });

    // Scene 1: secret is locked
    const start = createPackageStart(app.store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-1',
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'fb-start-1',
    });
    const scene1 = app.store.source(start.run.sourceRevision!);

    // Scene 2: commit a normal turn, then reveal the secret at scene 2
    const run2 = admitTestRun(app, chat.id, {
      request: '지하 서고로 내려간다',
      expectedRevision: scene1.id,
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      idempotencyKey: 'fb-run-2',
    });
    const scene2 = app.store.completeRun(
      run2.run.id,
      '지하 서고의 비밀을 알아냈다.\n\n{{img::cg_secret_only}}',
      { modelCalls: 1, inputTokens: 10, outputTokens: 10, costUsd: 0 }
    );
    app.store.narrativeLedger.appendEvent(chat.id, {
      sourceId: scene2.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: protagonist.id,
        state: 'knows',
      },
    });

    // Head readerDetail now sees cg_secret_only in reader.imageAliases
    const headReader = readerDetail(app.store, chat.id, {});
    expect(headReader.reader.imageAliases?.cg_secret_only).toBe(secretUrl);

    // Scene 3 (pending flashback anchored at scene 1 — BEFORE reveal!)
    const fbRun = admitTestRun(app, chat.id, {
      request: '첫날 아침을 회상한다',
      expectedRevision: scene2.id,
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      idempotencyKey: 'fb-run-3',
      turnDirection: {
        timeAnchor: { sourceId: scene1.id, sourceHash: scene1.hash },
      },
    });

    // While pending/streaming, readerDetail exposes readScope='flashback' and frozen empty imageAliases on the run
    const duringStream = readerDetail(app.store, chat.id, {});
    const pendingFb = duringStream.runs.find((r) => r.id === fbRun.run.id);
    expect(pendingFb?.snapshot.readScope?.mode).toBe('flashback');
    expect(pendingFb?.imageAliases).toEqual({});
    expect(pendingFb?.imageAliases?.cg_secret_only).toBeUndefined();

    // StreamingStoryText for Native Work with frozen empty aliases (or undefined) must NOT fall back to head env aliases
    const envWithHeadSecret = makeEnv({
      isNativeWork: true,
      botAssetsEnabled: true,
      imageAliases: headReader.reader.imageAliases,
    });
    const streamingHtmlWithFrozen = renderToStaticMarkup(
      createElement(
        SourceReaderEnvContext.Provider,
        { value: envWithHeadSecret },
        createElement(StreamingStoryText, {
          text: '회상 중이다.\n\n{{img::cg_secret_only}}',
          isNativeWork: true,
          imageAliases: pendingFb?.imageAliases,
          botAssetsEnabled: true,
          finished: true,
        })
      )
    );
    expect(streamingHtmlWithFrozen).not.toContain('<img');
    expect(streamingHtmlWithFrozen).not.toContain(secretBlob.hash);

    const streamingHtmlUnresolved = renderToStaticMarkup(
      createElement(
        SourceReaderEnvContext.Provider,
        { value: envWithHeadSecret },
        createElement(StreamingStoryText, {
          text: '회상 중이다.\n\n{{img::cg_secret_only}}',
          isNativeWork: true,
          imageAliases: undefined,
          botAssetsEnabled: true,
          finished: true,
        })
      )
    );
    expect(streamingHtmlUnresolved).not.toContain('<img');
    expect(streamingHtmlUnresolved).not.toContain(secretBlob.hash);

    // Complete flashback run attempting to emit {{img::cg_secret_only}}
    const fbSource = app.store.completeRun(
      fbRun.run.id,
      '회상 속 광장이다.\n\n{{img::cg_secret_only}}',
      { modelCalls: 1, inputTokens: 10, outputTokens: 10, costUsd: 0 }
    );

    // Saved presentation MUST explicitly return imageAliases: {} (never undefined!)
    const fbPresRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${fbSource.id}/presentation`,
    });
    expect(fbPresRes.statusCode).toBe(200);
    const fbPres = fbPresRes.json() as {
      imageAliases?: Record<string, string>;
      allowedImageUrls?: string[];
      visualScene?: { beats: unknown[] };
    };
    expect(fbPres.imageAliases).toEqual({});
    expect(fbPres.allowedImageUrls).toEqual([]);
    expect(fbPres.visualScene?.beats).toEqual([]);

    // SceneProseBody MUST NOT fall back to envImageAliases (head) either before OR after presentation arrives
    const renderScene = (presentation: Parameters<typeof SceneProseBody>[0]['presentation']) =>
      renderToStaticMarkup(
        createElement(
          SourceReaderEnvContext.Provider,
          { value: envWithHeadSecret },
          createElement(SceneProseBody, {
            source: fbSource,
            mode: 'original',
            hasPackages: false,
            presentation,
            nativeAction: (() => {}) as unknown as Parameters<
              typeof SceneProseBody
            >[0]['nativeAction'],
            editor: null,
            pending: '',
            translationOutdated: false,
            translationLoading: false,
            blocks: splitSourceBlocks(fbSource.id, fbSource.text),
            translationBlocks: [],
            illustrations: [],
            assets: [],
            jobs: [],
            displayJobs: [],
            hasActivityNode: false,
            revisionTarget: null,
            bookmarkRef: { current: null },
            onRetranslate: () => {},
            onSwitchMode: () => {},
            onApplyRevision: async () => {},
            onRefresh: async () => {},
            onReportActionError: () => {},
          })
        )
      );

    const htmlBeforePresentation = renderScene(undefined);
    expect(htmlBeforePresentation).not.toContain('<img');
    expect(htmlBeforePresentation).not.toContain(secretBlob.hash);

    const htmlAfterPresentation = renderScene({
      key: 'k',
      identity: 'i',
      sourceIdentity: `${chat.id}:${fbSource.id}`,
      refreshKey: 'r',
      pending: false,
      data: fbPres as unknown as NonNullable<
        Parameters<typeof SceneProseBody>[0]['presentation']
      >['data'],
    });
    expect(htmlAfterPresentation).not.toContain('<img');
    expect(htmlAfterPresentation).not.toContain(secretBlob.hash);
  });

  test('[P0-2] Story UI blocks direct secret/hidden image URLs, nested actor/item/node URLs, stored imageUrls, botAssets=false, and visuals.guideMd restricted URLs', async () => {
    const allowedHash = 'a'.repeat(64);
    const secretHash = 'b'.repeat(64);
    const hiddenHash = 'c'.repeat(64);
    const allowedUrl = `/api/package-image-blobs/${allowedHash}`;
    const secretUrl = `/api/package-image-blobs/${secretHash}`;
    const hiddenUrl = `/api/package-image-blobs/${hiddenHash}`;

    const raw = `<a2ui>
root = Column([
  Image("${secretUrl}", description="비밀 이미지"),
  Image("${allowedUrl}", description="공개 이미지"),
  Figure("${secretUrl}", caption="비밀 피겨"),
  Figure("{{img::locked}}", caption="저장별칭 피겨"),
  Stage(backdrop="${secretUrl}", actors=[{image: "${secretUrl}", label: "비밀 배우"}, {image: "${allowedUrl}", label: "공개 배우"}]),
  Strip([{image: "${secretUrl}", caption: "비밀 스트립"}, {image: "${allowedUrl}", caption: "공개 스트립"}]),
  Graph(nodes=[{id: "n1", label: "비밀 노드", image: "${secretUrl}"}, {id: "n2", label: "공개 노드", image: "${allowedUrl}"}], edges=[{from: "n1", to: "n2"}])
])
</a2ui>`;

    // Even if compiled without server URL guard and with a forged stored imageUrls map:
    const compiled = normalizeStoryUiOutput(raw, (name) =>
      name === 'locked' ? secretUrl : undefined
    );
    const parsed = parseStoryUi(compiled);
    expect(parsed).toHaveLength(1);
    const seg = parsed[0]!;
    expect(seg.kind).toBe('ui');
    if (seg.kind !== 'ui') throw new Error('expected ui segment');
    expect(seg.imageUrls?.locked).toBe(secretUrl);

    // 1) Render-time allowlist enforcement: ONLY allowedUrl renders, ZERO secretUrl leaks!
    const htmlAllowlisted = renderToStaticMarkup(
      createElement(StoryUi, {
        segment: seg,
        allowedImageUrls: [allowedUrl],
        disableBotAssets: false,
      })
    );
    expect(htmlAllowlisted).toContain(allowedUrl);
    expect(htmlAllowlisted).not.toContain(secretUrl);
    expect(htmlAllowlisted).not.toContain(secretHash);

    // 2) Render-time botAssets=false enforcement: even allowedUrl & stored imageUrls are blocked!
    const htmlBotAssetsOff = renderToStaticMarkup(
      createElement(StoryUi, {
        segment: seg,
        allowedImageUrls: [allowedUrl],
        disableBotAssets: true,
      })
    );
    expect(htmlBotAssetsOff).not.toContain('<img');
    expect(htmlBotAssetsOff).not.toContain(allowedUrl);
    expect(htmlBotAssetsOff).not.toContain(secretUrl);

    // 3) Server-side compile-time guard strips unauthorized direct URLs and stored imageUrls
    const snapshot = {
      chatId: 'chat-1',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 4, botAssets: true, storyUi: true },
      request: 'test',
      history: [],
      resources: [],
      narrative: {
        isNativeWork: true,
        storyUiAssetUrls: { pub: allowedUrl },
        allowedVisualImageUrls: [allowedUrl],
      },
    } as unknown as RunSnapshot;
    const serverCompiled = compileStoryUiBlocks(raw, {
      resolveImage: storyUiAssetResolver(() => snapshot),
      isImageUrlAllowed: storyUiImageUrlGuard(() => snapshot),
      allowRegex: false,
    });
    const serverSeg = parseStoryUi(serverCompiled.text)[0]!;
    expect(serverSeg.kind).toBe('ui');
    if (serverSeg.kind !== 'ui') throw new Error('expected ui segment');
    expect(JSON.stringify(serverSeg.messages)).toContain(allowedUrl);
    expect(JSON.stringify(serverSeg.messages)).not.toContain(secretUrl);
    expect(serverSeg.imageUrls).toBeUndefined();

    // Server compile-time guard with botAssets=false blocks ALL package blobs in messages & imageUrls
    const disabledSnapshot = {
      ...snapshot,
      settings: { maxCalls: 4, botAssets: false, storyUi: true },
    } as unknown as RunSnapshot;
    const serverDisabled = compileStoryUiBlocks(raw, {
      resolveImage: storyUiAssetResolver(() => disabledSnapshot),
      isImageUrlAllowed: storyUiImageUrlGuard(() => disabledSnapshot),
      allowRegex: false,
    });
    const disabledSeg = parseStoryUi(serverDisabled.text)[0]!;
    expect(disabledSeg.kind).toBe('ui');
    if (disabledSeg.kind !== 'ui') throw new Error('expected ui segment');
    expect(JSON.stringify(disabledSeg.messages)).not.toContain(allowedUrl);
    expect(JSON.stringify(disabledSeg.messages)).not.toContain(secretUrl);
    expect(disabledSeg.imageUrls).toBeUndefined();

    // 4) visuals.guideMd static validation + renderNativeWorkVisualGuide scrubbing
    const baseWork = {
      ...createEmptyNativeWork('novel'),
      images: [
        {
          id: 'pub_bg',
          title: '공개 배경',
          description: '',
          blobHash: allowedHash,
          mime: 'image/png' as const,
          allowedUse: 'inline' as const,
        },
        {
          id: 'secret_cg',
          title: '비밀 CG',
          description: '',
          blobHash: secretHash,
          mime: 'image/png' as const,
          allowedUse: 'inline' as const,
        },
        {
          id: 'hidden_cg',
          title: '숨김 CG',
          description: '',
          blobHash: hiddenHash,
          mime: 'image/png' as const,
          allowedUse: 'inline' as const,
        },
      ],
      visuals: {
        assets: {
          secret_cg: {
            role: 'cg' as const,
            visibility: { kind: 'requires-secret' as const, secretId: 'sec-1' },
          },
          hidden_cg: {
            role: 'cg' as const,
            use: 'hidden' as const,
          },
        },
      },
    };

    const withSecretInGuide = {
      ...baseWork,
      visuals: { ...baseWork.visuals, guideMd: `비밀 참조: ${secretUrl}` },
    };
    expect(() => validateNativeWork(withSecretInGuide)).toThrow(
      'NATIVE_WORK_VISUAL_GUIDE_RESTRICTED_ASSET'
    );
    expect(nativeWorkSchema.safeParse(withSecretInGuide).success).toBe(false);

    const withHiddenInGuide = {
      ...baseWork,
      visuals: { ...baseWork.visuals, guideMd: `숨김 참조: ${hiddenUrl}` },
    };
    expect(() => validateNativeWork(withHiddenInGuide)).toThrow(
      'NATIVE_WORK_VISUAL_GUIDE_RESTRICTED_ASSET'
    );
    expect(nativeWorkSchema.safeParse(withHiddenInGuide).success).toBe(false);

    const withPublicInGuide = {
      ...baseWork,
      visuals: { ...baseWork.visuals, guideMd: `공개 참조: ${allowedUrl}` },
    };
    expect(() => validateNativeWork(withPublicInGuide)).not.toThrow();
    expect(nativeWorkSchema.safeParse(withPublicInGuide).success).toBe(true);

    // Defensive Zone 2 static scrubbing even on pre-existing DB works
    const renderedGuide = renderNativeWorkVisualGuide({
      ...baseWork,
      visuals: {
        ...baseWork.visuals,
        guideMd: `공개: ${allowedUrl}\n비밀: ${secretUrl}\n숨김: ${hiddenUrl}`,
      },
    });
    expect(renderedGuide).toContain(allowedUrl);
    expect(renderedGuide).not.toContain(secretUrl);
    expect(renderedGuide).not.toContain(hiddenUrl);
  });

  test('[P0-3] OpeningGallery blocks requires-secret and hidden inline coverImageId while preserving main portrait with use:hidden', () => {
    const mainHash = '1'.repeat(64);
    const profileHash = '2'.repeat(64);
    const publicHash = '3'.repeat(64);
    const secretHash = '4'.repeat(64);
    const hiddenHash = '5'.repeat(64);

    const baseWork = {
      ...createEmptyNativeWork('novel'),
      portraitImageId: 'main',
      images: [
        {
          id: 'main',
          title: '대표 표지',
          description: '',
          blobHash: mainHash,
          mime: 'image/png' as const,
          allowedUse: 'both' as const,
        },
        {
          id: 'profile_only',
          title: '프로필 전용',
          description: '',
          blobHash: profileHash,
          mime: 'image/png' as const,
          allowedUse: 'profile' as const,
        },
        {
          id: 'cg_public',
          title: '공개 CG',
          description: '',
          blobHash: publicHash,
          mime: 'image/png' as const,
          allowedUse: 'inline' as const,
        },
        {
          id: 'cg_secret',
          title: '레만 비밀 CG',
          description: '',
          blobHash: secretHash,
          mime: 'image/png' as const,
          allowedUse: 'inline' as const,
        },
        {
          id: 'cg_hidden',
          title: '숨김 CG',
          description: '',
          blobHash: hiddenHash,
          mime: 'image/png' as const,
          allowedUse: 'inline' as const,
        },
      ],
      visuals: {
        assets: {
          main: { role: 'portrait' as const, use: 'hidden' as const },
          profile_only: { role: 'portrait' as const, use: 'hidden' as const },
          cg_secret: {
            role: 'cg' as const,
            use: 'explicit' as const,
            visibility: { kind: 'requires-secret' as const, secretId: 'sec-leman' },
          },
          cg_hidden: { role: 'cg' as const, use: 'hidden' as const },
        },
      },
    };

    // Allowed covers: main portrait (use:hidden), profile_only (use:hidden), public CG, and fallback to main
    const validWork = {
      ...baseWork,
      openings: [
        { id: 'op-main', title: '메인 표지', textMd: '시작', card: { coverImageId: 'main' } },
        {
          id: 'op-profile',
          title: '프로필 표지',
          textMd: '시작',
          card: { coverImageId: 'profile_only' },
        },
        {
          id: 'op-public',
          title: '공개 표지',
          textMd: '시작',
          card: { coverImageId: 'cg_public' },
        },
        { id: 'op-fallback', title: '기본 표지', textMd: '시작' },
      ],
    };
    expect(() => validateNativeWork(validWork)).not.toThrow();
    expect(nativeWorkSchema.safeParse(validWork).success).toBe(true);
    expect(resolveOpeningCoverImage(validWork, validWork.openings[0]!)?.url).toContain(mainHash);
    expect(resolveOpeningCoverImage(validWork, validWork.openings[1]!)?.url).toContain(profileHash);
    expect(resolveOpeningCoverImage(validWork, validWork.openings[2]!)?.url).toContain(publicHash);
    expect(resolveOpeningCoverImage(validWork, validWork.openings[3]!)?.source).toBe('portrait');
    expect(resolveOpeningCoverImage(validWork, validWork.openings[3]!)?.url).toContain(mainHash);

    // Rejected covers: requires-secret CG and non-portrait inline use:hidden CG
    const secretCoverWork = {
      ...baseWork,
      openings: [
        {
          id: 'op-secret',
          title: '비밀 오프닝',
          textMd: '시작',
          card: { coverImageId: 'cg_secret' },
        },
      ],
    };
    expect(() => validateNativeWork(secretCoverWork)).toThrow(
      'NATIVE_WORK_OPENING_COVER_RESTRICTED'
    );
    expect(nativeWorkSchema.safeParse(secretCoverWork).success).toBe(false);

    const hiddenCoverWork = {
      ...baseWork,
      openings: [
        {
          id: 'op-hidden',
          title: '숨김 오프닝',
          textMd: '시작',
          card: { coverImageId: 'cg_hidden' },
        },
      ],
    };
    expect(() => validateNativeWork(hiddenCoverWork)).toThrow(
      'NATIVE_WORK_OPENING_COVER_RESTRICTED'
    );
    expect(nativeWorkSchema.safeParse(hiddenCoverWork).success).toBe(false);

    // Legacy stored work runtime protection: skips restricted coverImageId, falls back safely to main portrait (or null without portrait)
    const resolvedSecretCover = resolveOpeningCoverImage(
      secretCoverWork,
      secretCoverWork.openings[0]!
    );
    expect(resolvedSecretCover?.url).not.toContain(secretHash);
    expect(resolvedSecretCover?.source).toBe('portrait');
    expect(resolvedSecretCover?.url).toContain(mainHash);

    const resolvedWithoutPortrait = resolveOpeningCoverImage(
      { ...secretCoverWork, portraitImageId: undefined },
      secretCoverWork.openings[0]!
    );
    expect(resolvedWithoutPortrait).toBeNull();
  });

  test('[P1-4] deleting a secret reveal event advances readerPresentationRevisions and drops React Query placeholderData', async () => {
    const app = await createTestApp();
    const secretBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(180, 70, 120)).toString('base64'),
    });
    const secretUrl = `/api/package-image-blobs/${secretBlob.hash}`;

    const created = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '리비전 갱신 작품',
      description: '비밀 이벤트 삭제 회귀 테스트',
      work: {
        ...createEmptyNativeWork('novel'),
        images: [
          {
            id: 'cg_rev',
            title: '비밀 CG',
            description: '',
            blobHash: secretBlob.hash,
            mime: secretBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { entity: hero } = createEntity(app.store, created.id, {
      kind: 'character',
      slug: 'hero',
      name: '주인공',
      aliases: [],
    });
    const { epistemic: secret } = createEpistemic(app.store, created.id, {
      slug: 'rev-secret',
      title: '숨겨진 진실',
      truthMd: '진실이다.',
    });
    const work = app.store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: created.title,
        description: created.description,
        expectedRevision: app.store.product.stored('content', created.id).revision,
        work: {
          ...created.work,
          defaultPolicy: {
            ...created.work.defaultPolicy,
            perspective: {
              ...created.work.defaultPolicy.perspective,
              focalEntityId: hero.id,
            },
          },
          defaultCastIds: [hero.id],
          visuals: {
            assets: {
              cg_rev: {
                role: 'cg',
                aliases: ['cg_rev'],
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
          },
          openings: [{ id: 'op-1', title: '시작', textMd: '시작한다.' }],
        },
      },
      created.id
    ) as NativeWorkContent;

    const chat = app.store.createChat('Revision Invalidation Chat', { botId: work.id });
    app.store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: true,
    });
    const start = createPackageStart(app.store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-1',
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'rev-start-1',
    });
    const s1 = app.store.source(start.run.sourceRevision!);
    const revealEvent = app.store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: hero.id,
        state: 'knows',
      },
    });

    const run2 = admitTestRun(app, chat.id, {
      request: '진실을 본다',
      expectedRevision: s1.id,
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      idempotencyKey: 'rev-run-2',
    });
    const s2 = app.store.completeRun(run2.run.id, '진실의 장면\n\n{{img::cg_rev}}', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    const beforeDetail = readerDetail(app.store, chat.id, {});
    const revBefore = beforeDetail.reader.presentationRevisions[s2.id];
    const presBefore = (
      await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
      })
    ).json() as import('#contracts').PackagePresentation;
    expect(presBefore.imageAliases?.cg_rev).toBe(secretUrl);

    // Delete the secret reveal event -> presentationRevision MUST advance and presentation MUST revoke cg_rev
    app.store.narrativeLedger.deleteEvent(chat.id, revealEvent.id);
    const afterDetail = readerDetail(app.store, chat.id, {});
    const revAfter = afterDetail.reader.presentationRevisions[s2.id];
    expect(revAfter).not.toBe(revBefore);

    const presAfter = (
      await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
      })
    ).json() as { imageAliases?: Record<string, string> };
    expect(presAfter.imageAliases).toEqual({});

    // React Query placeholderData selector drops stale plain-text Native Work data when refreshKey changes,
    // preserves same refreshKey, and preserves risu-html Shadow DOM morphing across variable refreshes (except botAssets OFF)
    const prevCached = {
      sourceIdentity: `${chat.id}:${s2.id}`,
      refreshKey: `${revBefore}:1`,
      data: presBefore,
    };
    expect(
      selectPackagePresentationPlaceholder(prevCached, `${chat.id}:${s2.id}`, `${revAfter}:1`)
    ).toBeUndefined();
    expect(
      selectPackagePresentationPlaceholder(prevCached, `${chat.id}:${s2.id}`, `${revBefore}:1`)
    ).toBe(prevCached);
    const prevRisu = {
      sourceIdentity: `${chat.id}:${s2.id}`,
      refreshKey: `${revBefore}:1`,
      data: { ...presBefore, format: 'risu-html' as const },
    };
    expect(
      selectPackagePresentationPlaceholder(prevRisu, `${chat.id}:${s2.id}`, `${revAfter}:1`)
    ).toBe(prevRisu);
    expect(
      selectPackagePresentationPlaceholder(prevRisu, `${chat.id}:${s2.id}`, `${revAfter}:0`)
    ).toBeUndefined();
  });

  test('[P1-5] legacy RisuAI card with narrative graph keeps 0 duplicate images, preserves manual ![](url), and only projects explicit entity assetAliases', async () => {
    const app = await createTestApp();
    const risuImages: NonNullable<ReturnType<typeof nativeContent>['images']> = [];
    const risuAssets: NonNullable<ReturnType<typeof nativeContent>['nativeRisu']>['assets'] = [];
    for (let i = 0; i < 40; i++) {
      const blob = putImageBlob(app.store.product, {
        mime: 'image/png',
        base64: (await samplePng((i * 7) % 255, (i * 13) % 255, (i * 29) % 255)).toString('base64'),
      });
      const imageId = `image-${i}`;
      risuImages.push({
        id: imageId,
        title: `Sprite ${i}`,
        description: '',
        blobHash: blob.hash,
        mime: blob.mime,
        allowedUse: 'inline',
      });
      risuAssets.push({
        imageId,
        name: `risu_expr_${i}`,
        uri: `embeded://assets/risu_expr_${i}.png`,
      });
    }
    const manualBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(10, 220, 120)).toString('base64'),
    });
    risuImages.push({
      id: 'manual-extra',
      title: '수동 추가 일러스트',
      description: '직접 첨부한 이미지',
      blobHash: manualBlob.hash,
      mime: manualBlob.mime,
      allowedUse: 'inline',
    });

    const basePkg = nativeContent(
      { name: 'Legacy Risu Bot With Graph' },
      { images: risuImages },
      'bot'
    );
    const pkg = {
      ...basePkg,
      nativeRisu: {
        ...basePkg.nativeRisu,
        assets: risuAssets,
      },
    };
    const bot = app.store.product.content({
      kind: 'bot',
      title: pkg.title,
      description: pkg.description,
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    });

    // Adding a narrative character without assetAliases must NOT duplicate Risu images or emit {{img::image-0}}
    const { entity: alice } = createEntity(app.store, bot.id, {
      kind: 'character',
      slug: 'alice',
      name: '앨리스',
      aliases: [],
    });
    const chat = app.store.createChat('Legacy Risu + Graph Chat', { botId: bot.id });
    app.store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      botAssets: true,
    });

    const snapshot = freezeReservationSnapshot(
      app.store,
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: app.store.chat(chat.id).settingsRevision,
        settings: app.store.chat(chat.id).settings,
        request: '안녕',
        history: [],
        resources: [],
        profile: app.store.product.snapshotReadOnly(chat.id, 'inspect', null),
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({
          iso: new Date().toISOString(),
          unix: Math.floor(Date.now() / 1000),
        }),
      }
    );
    expect(snapshot.narrative).toBeDefined();
    expect(snapshot.narrative!.isNativeWork).toBe(false);
    expect(snapshot.narrative!.inlineBotAssets).toEqual([]);
    expect(snapshot.narrative!.storyUiAssetUrls).toEqual({});

    const combined = collectInlineBotAssets(snapshot.profile, snapshot.narrative);
    expect(combined).toHaveLength(41); // 40 native Risu + 1 manual ![](url), 0 duplicates!
    expect(
      combined.some((item) => item.name === 'image-0' || item.tag === '{{img::image-0}}')
    ).toBe(false);
    expect(
      combined.some((item) => item.tag === `![](/api/package-image-blobs/${manualBlob.hash})`)
    ).toBe(true);
    const placement = resolveWriterImagePlacement(snapshot, {
      imagePlacement: { owner: 'writer', catalog: combined },
    });
    expect(placement?.onDemand).toBeUndefined();

    // Now add an explicit entity.projection.storyUi.assetAliases for manual-extra ONLY
    updateEntity(app.store, bot.id, alice.id, {
      projection: {
        storyUi: { assetAliases: [{ imageId: 'manual-extra', alias: 'alice_manual' }] },
      },
    });
    const resolvedWithAlias = resolveNarrativeContext(
      app.store,
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: app.store.chat(chat.id).settingsRevision,
        settings: app.store.chat(chat.id).settings,
        request: '안녕',
        history: [],
        resources: [],
        profile: app.store.product.snapshotReadOnly(chat.id, 'inspect', null),
      },
      { consumeDirection: false }
    );
    expect(resolvedWithAlias?.narrative.inlineBotAssets).toEqual([
      expect.objectContaining({ name: 'alice_manual', tag: '{{img::alice_manual}}' }),
    ]);
    expect(Object.keys(resolvedWithAlias?.narrative.storyUiAssetUrls ?? {})).not.toContain(
      'image-0'
    );
    expect(Object.keys(resolvedWithAlias?.narrative.storyUiAssetUrls ?? {})).not.toContain(
      'work/manual-extra'
    );
  });

  test('[P1-6 & P2-7a] manuscript outfit edit propagates to next turn Zone 5 from initial scene outfits, and intra-scene outfit switch uses beat.url', async () => {
    const app = await createTestApp();
    const schoolDefBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(40, 80, 180)).toString('base64'),
    });
    const schoolSmileBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(60, 100, 200)).toString('base64'),
    });
    const homeDefBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(200, 120, 60)).toString('base64'),
    });
    const homeSmileBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(220, 140, 80)).toString('base64'),
    });

    const created = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '히나노 복장 테스트',
      description: '복장 상속 및 장면 내 전환 테스트',
      work: {
        ...createEmptyNativeWork('roleplay'),
        images: [
          {
            id: 'Hinano_School_default',
            title: '교복 기본',
            description: '',
            blobHash: schoolDefBlob.hash,
            mime: schoolDefBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'Hinano_School_smile',
            title: '교복 미소',
            description: '',
            blobHash: schoolSmileBlob.hash,
            mime: schoolSmileBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'Hinano_Home_default',
            title: '홈웨어 기본',
            description: '',
            blobHash: homeDefBlob.hash,
            mime: homeDefBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'Hinano_Home_smile',
            title: '홈웨어 미소',
            description: '',
            blobHash: homeSmileBlob.hash,
            mime: homeSmileBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { entity: hinano } = createEntity(app.store, created.id, {
      kind: 'character',
      slug: 'hinano',
      name: '히나노',
      aliases: ['히나노'],
      projection: {
        illustration: {
          activeOutfitId: 'school',
          outfits: [
            { id: 'school', name: '교복', promptMd: 'school uniform' },
            { id: 'home', name: '홈웨어', promptMd: 'casual homewear' },
          ],
        },
      },
    });
    const work = app.store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: created.title,
        description: created.description,
        expectedRevision: app.store.product.stored('content', created.id).revision,
        work: {
          ...created.work,
          defaultCastIds: [hinano.id],
          visuals: {
            defaultDensity: 'expressive',
            assets: {
              Hinano_School_default: {
                role: 'cutout',
                entityId: hinano.id,
                outfitId: 'school',
                expression: 'default',
                use: 'ambient',
              },
              Hinano_School_smile: {
                role: 'cutout',
                entityId: hinano.id,
                outfitId: 'school',
                expression: 'smile',
                use: 'cue',
              },
              Hinano_Home_default: {
                role: 'cutout',
                entityId: hinano.id,
                outfitId: 'home',
                expression: 'default',
                use: 'cue',
              },
              Hinano_Home_smile: {
                role: 'cutout',
                entityId: hinano.id,
                outfitId: 'home',
                expression: 'smile',
                use: 'cue',
              },
            },
          },
          openings: [
            {
              id: 'op-school',
              title: '등교',
              textMd: '히나노가 교복을 입고 웃었다.\n\n{{img::Hinano_School_default}}',
            },
          ],
        },
      },
      created.id
    ) as NativeWorkContent;

    const chat = app.store.createChat('Outfit Edit Chat', { botId: work.id });
    app.store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: true,
    });
    const start = createPackageStart(app.store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-school',
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'outfit-start-1',
    });
    const s1 = app.store.source(start.run.sourceRevision!);

    // Scene 2 starts in school, switches to home mid-scene and reuses {{img::hinano/smile}}!
    const run2 = admitTestRun(app, chat.id, {
      request: '집에 돌아가서 갈아입는다',
      expectedRevision: s1.id,
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      idempotencyKey: 'outfit-run-2',
    });
    const scene2Text = [
      '먼저 교복 차림으로 미소 지었다.',
      '{{img::hinano/smile}}',
      '잠시 뒤 홈웨어로 갈아입고 나왔다.',
      '{{img::Hinano_Home_default}}',
      '편한 차림으로 다시 웃었다.',
      '{{img::hinano/smile}}',
    ].join('\n\n');
    const s2 = app.store.completeRun(run2.run.id, scene2Text, {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    // Verify settled visualReceipt captured initialOutfitByEntity='school' and final activeOutfitByEntity='home'
    const storedRun2Snap = readStoredRunSnapshot(app.store, run2.run.id);
    expect(storedRun2Snap.visualReceipt?.initialOutfitByEntity?.[hinano.id]).toBe('school');
    expect(storedRun2Snap.visualReceipt?.activeOutfitByEntity?.[hinano.id]).toBe('home');

    // [P2-7a] Intra-scene outfit switch reusing {{img::hinano/smile}}:
    // 1st img = School_smile, 2nd img = Home_default, 3rd img = Home_smile (NOT School_smile!)
    const s2PresRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
    });
    expect(s2PresRes.statusCode).toBe(200);
    const s2Pres = s2PresRes.json() as NonNullable<
      Parameters<typeof SceneProseBody>[0]['presentation']
    >['data'];
    expect(s2Pres?.visualScene?.beats.map((b) => b.imageId)).toEqual([
      'Hinano_School_smile',
      'Hinano_Home_default',
      'Hinano_Home_smile',
    ]);
    const renderedScene2 = renderToStaticMarkup(
      createElement(
        SourceReaderEnvContext.Provider,
        { value: makeEnv({ isNativeWork: true, botAssetsEnabled: true }) },
        createElement(SceneProseBody, {
          source: s2,
          mode: 'original',
          hasPackages: false,
          presentation: {
            key: 'k2',
            identity: 'i2',
            sourceIdentity: `${chat.id}:${s2.id}`,
            refreshKey: 'r2',
            pending: false,
            data: s2Pres,
          },
          nativeAction: (() => {}) as unknown as Parameters<
            typeof SceneProseBody
          >[0]['nativeAction'],
          editor: null,
          pending: '',
          translationOutdated: false,
          translationLoading: false,
          blocks: splitSourceBlocks(s2.id, s2.text),
          translationBlocks: [],
          illustrations: [],
          assets: [],
          jobs: [],
          displayJobs: [],
          hasActivityNode: false,
          revisionTarget: null,
          bookmarkRef: { current: null },
          onRetranslate: () => {},
          onSwitchMode: () => {},
          onApplyRevision: async () => {},
          onRefresh: async () => {},
          onReportActionError: () => {},
        })
      )
    );
    const imgSrcs = [...renderedScene2.matchAll(/<img[^>]+src="([^"]+)"/gu)].map((m) => m[1]);
    expect(imgSrcs).toEqual([
      `/api/package-image-blobs/${schoolSmileBlob.hash}`,
      `/api/package-image-blobs/${homeDefBlob.hash}`,
      `/api/package-image-blobs/${homeSmileBlob.hash}`,
    ]);

    // [P1-6a] Edit Scene 2 manuscript directly so Hinano stays in school (removing Home completely, leaving {{img::hinano/smile}})
    const editedToSchoolText = '갈아입지 않고 교복 그대로 웃었다.\n\n{{img::hinano/smile}}';
    editSource(app.store, s2.id, { text: editedToSchoolText, expectedRevision: 0 });

    // Next turn MUST recompute Scene 2 from its INITIAL outfit ('school') + edited text -> inherits 'school' in Zone 5!
    const nextTurnCtx = resolveNarrativeContext(
      app.store,
      {
        chatId: chat.id,
        parentRevision: s2.id,
        settingsRevision: app.store.chat(chat.id).settingsRevision,
        settings: app.store.chat(chat.id).settings,
        request: '히나노에게 다음 대화를 이어간다',
        history: app.store.history(s2.id),
        resources: [],
        profile: app.store.product.snapshotReadOnly(chat.id, 'inspect', s2.id),
      },
      { consumeDirection: false, inlineDirection: { includeIds: [hinano.id] } }
    );
    expect(nextTurnCtx?.narrative.visualScene?.activeOutfitByEntity?.[hinano.id]).toBe('school');
    expect(nextTurnCtx?.narrative.turnFrameMd).toContain('Hinano_School_default');
    expect(nextTurnCtx?.narrative.turnFrameMd).not.toContain('Hinano_Home_default');

    // [P1-6b] Direct unit check of revalidateSceneVisualReceipt on an edited scene whose original beats changed outfit
    const catalog = buildNativeVisualCatalog({
      images: work.work.images,
      visuals: work.work.visuals,
      entities: [
        {
          id: hinano.id,
          slug: hinano.slug,
          kind: hinano.kind,
          name: hinano.name,
          aliases: hinano.aliases,
          projection: hinano.projection,
        },
      ],
      audience: 'reader',
      botAssetsEnabled: true,
    });
    const originalReceipt = compileSceneVisualState({
      catalog,
      initial: { mode: 'stage', actors: [] },
      activeOutfitByEntity: { [hinano.id]: 'school' },
      text: '교복에서 홈웨어로 {{img::Hinano_Home_smile}}',
      sourceHash: sha256Hex('교복에서 홈웨어로 {{img::Hinano_Home_smile}}'),
    });
    expect(originalReceipt.initialOutfitByEntity?.[hinano.id]).toBe('school');
    expect(originalReceipt.activeOutfitByEntity[hinano.id]).toBe('home');

    const editedText = '그냥 웃었다 {{img::hinano/smile}}';
    const revalidated = revalidateSceneVisualReceipt(
      originalReceipt,
      catalog,
      editedText,
      sha256Hex(editedText)
    );
    expect(revalidated.beats.map((b) => b.imageId)).toEqual(['Hinano_School_smile']);
    expect(revalidated.activeOutfitByEntity[hinano.id]).toBe('school');
  });

  test('[P2-7c] assets.search combines Native Work visible assets with attached Risu module assets while blocking secret/hidden Native Work assets', async () => {
    const app = await createTestApp();
    const pubBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(30, 150, 220)).toString('base64'),
    });
    const secretBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(220, 30, 30)).toString('base64'),
    });
    const hiddenBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(90, 90, 90)).toString('base64'),
    });
    const modSwordBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(210, 210, 40)).toString('base64'),
    });
    const modShieldBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(40, 210, 160)).toString('base64'),
    });

    const createdWork = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '모듈 병합 작품',
      description: '네이티브 + 리수 모듈 검색 테스트',
      work: {
        ...createEmptyNativeWork('roleplay'),
        images: [
          {
            id: 'pub_bg',
            title: '광장 배경',
            description: '공개된 광장',
            blobHash: pubBlob.hash,
            mime: pubBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'sec_cg',
            title: '비밀 문서',
            description: '미공개 비밀 CG',
            blobHash: secretBlob.hash,
            mime: secretBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'hid_bg',
            title: '숨김 배경',
            description: '숨김 처리된 배경',
            blobHash: hiddenBlob.hash,
            mime: hiddenBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { epistemic: secret } = createEpistemic(app.store, createdWork.id, {
      slug: 'mod-secret',
      title: '봉인된 비밀',
      truthMd: '비밀',
    });
    const work = app.store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: createdWork.title,
        description: createdWork.description,
        expectedRevision: app.store.product.stored('content', createdWork.id).revision,
        work: {
          ...createdWork.work,
          visuals: {
            assets: {
              pub_bg: { role: 'background', aliases: ['pub_bg'] },
              sec_cg: {
                role: 'cg',
                aliases: ['sec_cg'],
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
              hid_bg: { role: 'background', use: 'hidden', aliases: ['hid_bg'] },
            },
          },
        },
      },
      createdWork.id
    ) as NativeWorkContent;

    const baseModulePkg = nativeContent(
      { name: 'Item Icon Module' },
      {
        images: [
          {
            id: 'mod-img-1',
            title: '강철 검',
            description: '모듈 검 아이콘',
            blobHash: modSwordBlob.hash,
            mime: modSwordBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'mod-img-2',
            title: '기사 방패',
            description: '모듈 방패 아이콘',
            blobHash: modShieldBlob.hash,
            mime: modShieldBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
      'module'
    );
    const modulePkg = {
      ...baseModulePkg,
      nativeRisu: {
        ...baseModulePkg.nativeRisu,
        assets: [
          { imageId: 'mod-img-1', name: 'mod_sword', uri: 'embeded://assets/mod_sword.png' },
          { imageId: 'mod-img-2', name: 'mod_shield', uri: 'embeded://assets/mod_shield.png' },
        ],
      },
    };
    const risuModule = app.store.product.content({
      kind: 'module',
      title: modulePkg.title,
      description: modulePkg.description,
      loading: 'pinned',
      relatedIds: [],
      package: modulePkg,
    });

    const chat = app.store.createChat('Native + Module Chat', { botId: work.id });
    const prof = app.store.product.profile(chat.id);
    app.store.product.updateProfile(chat.id, {
      expectedRevision: prof.revision,
      packageAttachments: [
        ...(prof.packageAttachments ?? []),
        { id: risuModule.id, revision: risuModule.revision, role: 'module' },
      ],
    });
    app.store.settings(chat.id, app.store.chat(chat.id).settingsRevision, {
      ...app.store.chat(chat.id).settings,
      botAssets: true,
    });

    const snapshot = freezeReservationSnapshot(
      app.store,
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: app.store.chat(chat.id).settingsRevision,
        settings: app.store.chat(chat.id).settings,
        request: '장비를 찾아본다',
        history: [],
        resources: [],
        profile: app.store.product.snapshotReadOnly(chat.id, 'inspect', null),
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({
          iso: new Date().toISOString(),
          unix: Math.floor(Date.now() / 1000),
        }),
      }
    );

    const searchAll = executeTool(
      snapshot,
      { callId: 'c1', name: ASSET_SEARCH_TOOL_NAME, args: { query: '' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    const allResult = searchAll.result as {
      total: number;
      matched: number;
      items: { name?: string }[];
    };
    expect(allResult.total).toBe(3);
    expect(allResult.matched).toBe(3);
    expect(allResult.items.map((i) => i.name)).toEqual(['pub_bg', 'mod_sword', 'mod_shield']);

    const searchModule = executeTool(
      snapshot,
      { callId: 'c2', name: ASSET_SEARCH_TOOL_NAME, args: { query: 'mod_sword' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    const modResult = searchModule.result as { matched: number; items: { name?: string }[] };
    expect(modResult.matched).toBe(1);
    expect(modResult.items[0]?.name).toBe('mod_sword');

    // Secret & hidden Native Work assets MUST remain strictly blocked!
    for (const forbidden of ['sec_cg', 'hid_bg', '비밀', '숨김']) {
      const blocked = executeTool(
        snapshot,
        { callId: `b-${forbidden}`, name: ASSET_SEARCH_TOOL_NAME, args: { query: forbidden } },
        undefined,
        'main',
        undefined,
        [ASSET_SEARCH_TOOL_NAME]
      );
      expect((blocked.result as { matched: number }).matched).toBe(0);
    }
  });
});
