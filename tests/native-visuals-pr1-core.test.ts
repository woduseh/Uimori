import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import { nativeWorkSchema } from '#contracts/operations';
import { createStoryUiMarkerStreamFilter, prepareStoryUiTranslation } from '#story-ui';
import {
  collectInlineBotAssets,
  resolveWriterImagePlacement,
} from '../core/bot-asset-placement.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { projectVisibleStoryUiAssets } from '../core/entity-projection.js';
import {
  cleanManuscriptMarkdownText,
  parseManuscriptSceneContent,
  renderManuscriptProseHtml,
} from '../core/manuscript-export.js';
import {
  extractNativeMediaTokens,
  hasCompleteNativeMediaToken,
  stripIncompleteStreamingMediaTail,
  stripNativeMediaTokens,
} from '../core/native-media.js';
import {
  NATIVE_TRANSFER_VERSION_V2,
  NATIVE_TRANSFER_VERSION_V4,
  NATIVE_TRANSFER_VERSION_V5,
} from '../core/native-transfer.js';
import { validateNativeTransfer } from '../core/native-transfer-validation.js';
import {
  buildNativeVisualCatalog,
  canonicalNativeVisualTag,
  collectArchivedOnlyImageIds,
  inferNativeVisualRole,
  resolveNativeVisualCue,
  type NativeVisualEntityLike,
} from '../core/native-visuals.js';
import {
  createEmptyNativeWork,
  pruneNativeWorkEntityId,
  pruneNativeWorkEpistemicId,
  pruneNativeWorkImageId,
  remapNativeWorkEntityIds,
  remapNativeWorkImageIds,
  toReaderWorkPresentation,
  usesNativeWorkV5Fields,
  validateNativeWork,
  type NativeWork,
} from '../core/native-work.js';
import type { VisibleNarrativeContext } from '../core/narrative-visibility.js';
import type { PackageImage } from '../core/package-images.js';
import { compileReadingMarkdown } from '../core/reading-markdown.js';
import { splitSourceBlocks } from '../core/source-blocks.js';
import type { RunSnapshot } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import {
  exportChatBackupArchive,
  importChatBackupArchiveRequest,
} from '../server/chat/chat-backup.js';
import { exportManuscript, exportManuscriptFile } from '../server/chat/manuscript-export.js';
import { readerDetail } from '../server/chat/reader.js';
import { executionSnapshot } from '../server/execution/execution-snapshot.js';
import { readStoredRunSnapshot } from '../server/execution/run-projections.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import {
  createEntity,
  createEpistemic,
  deleteEpistemic,
  readNarrativeGraph,
} from '../server/library/narrative-graph-store.js';
import {
  exportNativeArchive,
  prepareNativeArchive,
} from '../server/library/native-transfer-archive.js';
import { readNativeArchive } from '../server/library/native-transfer-archive-codec.js';
import { buildPackagePresentation } from '../server/library/package-presentation.js';
import { createPackageStart } from '../server/library/package-start.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { transferRoutes } from '../server/library/transfer-routes.js';
import { uploadDirectory } from '../server/library/uploads.js';
import type { Store } from '../server/store.js';
import { nativeRisuStartPreview } from '../server/risu/risu-native-preview.js';
import {
  projectNativeWorkVisualCatalog,
  resolveNativeWorkPresentationImages,
} from '../server/story/story-ui-assets.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-native-visuals-pr1-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test-native-visuals-pr1',
    testMode: true,
  });
  apps.push(created);
  return created;
}

async function samplePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 16, height: 16, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

async function streamToBuffer(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function stageUpload(store: Store, bytes: Buffer): string {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}

function makeImg(
  id: string,
  title = id,
  allowedUse: PackageImage['allowedUse'] = 'inline'
): PackageImage {
  return {
    id,
    title,
    description: '',
    blobHash: sha(`img:${id}`),
    mime: 'image/png',
    allowedUse,
  };
}

function makeVisibleContext(
  entities: NativeVisualEntityLike[],
  overrides?: Partial<VisibleNarrativeContext>
): VisibleNarrativeContext {
  return {
    visibilityKey: 'vis-key',
    policyKey: 'pol-key',
    scope: {
      audience: 'writer',
      narration: 'omniscient',
      epistemicMode: 'strict',
      authorizedSecretIds: [],
      branchHead: null,
    },
    truthVisibleEpistemicIds: [],
    disclosures: [],
    entities: entities.map((e, idx) => ({
      ...e,
      summaryMd: '',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      sortOrder: idx,
    })),
    relations: [],
    voiceSeeds: [],
    facts: [],
    openThreads: [],
    entityLocations: {},
    history: [],
    withheldSecretCount: 0,
    ...overrides,
  };
}

describe('PR 1.1: Native Visuals schema, contracts, pruning/remapping, and conditional v5 transfer', () => {
  test('validates presentation prose/stage/figure, visuals definition, and opening visualPresetId in core & Zod', () => {
    const images: PackageImage[] = [
      makeImg('bg_club_day', 'Clubroom Day'),
      makeImg('leehana_maid_default', 'Lee Hana Maid Default'),
      makeImg('cg_secret', 'Secret CG'),
    ];
    const work: NativeWork = {
      ...createEmptyNativeWork('roleplay'),
      premiseMd: '동아리방의 오후',
      worldMd: '현대 학원',
      images,
      presentation: {
        reader: {
          baseThemeId: 'builtin:letter',
          prose: {
            surface: 'stationery',
            typeface: 'editorial',
            frame: 'letter',
            dialogue: 'accent',
            divider: 'camellia',
            dropCap: true,
          },
          stage: {
            aspect: '16:9',
            framing: 'bust',
            atmosphere: 'dusk',
          },
          figure: {
            style: 'polaroid',
            defaultScale: 'md',
          },
        },
      },
      visuals: {
        guideMd: '## 비주얼 연출 가이드\n표정 전환 시 {{img::하나/웃음}} 형식으로 쓰세요.',
        defaultDensity: 'vn',
        assets: {
          bg_club_day: {
            role: 'background',
            locationId: 'loc-club',
            aliases: ['동아리방', 'club_day'],
            tags: ['낮', '실내'],
            use: 'ambient',
            alt: '오후의 동아리방',
          },
          leehana_maid_default: {
            role: 'cutout',
            entityId: 'ent-hana',
            outfitId: 'maid',
            expression: 'default',
            aliases: ['하나_기본'],
            use: 'cue',
            framing: { focalX: 0.5, focalY: 0.25, scale: 1.05 },
          },
          cg_secret: {
            role: 'cg',
            event: 'rooftop_confession',
            use: 'explicit',
            visibility: { kind: 'requires-secret', secretId: 'epi-1' },
          },
        },
        expressionAliases: {
          smug: ['장난', '능글', 'smirk'],
        },
        presets: {
          opening_club: {
            mode: 'stage',
            backdropImageId: 'bg_club_day',
            actors: [{ entityId: 'ent-hana', imageId: 'leehana_maid_default' }],
            focusEntityId: 'ent-hana',
            focusIndex: 0,
            atmosphere: 'day',
          },
        },
        variants: [
          {
            when: { field: 'route', equals: 'noir' },
            reader: {
              prose: { surface: 'night', frame: 'panel' },
              stage: { atmosphere: 'rain' },
            },
            defaultDensity: 'expressive',
          },
        ],
      },
      openings: [
        {
          id: 'op-1',
          title: '첫 만남',
          textMd: '문이 열렸다.',
          visualPresetId: 'opening_club',
        },
      ],
    };

    const validated = validateNativeWork(work);
    const zodParsed = nativeWorkSchema.parse(work);
    expect(validated.visuals?.defaultDensity).toBe('vn');
    expect(validated.openings[0]?.visualPresetId).toBe('opening_club');
    expect(validated.presentation?.reader?.prose?.divider).toBe('camellia');
    expect(zodParsed.visuals?.presets?.opening_club?.backdropImageId).toBe('bg_club_day');
    expect(usesNativeWorkV5Fields(validated)).toBe(true);
    expect(usesNativeWorkV5Fields(createEmptyNativeWork('roleplay'))).toBe(false);

    const readerPres = toReaderWorkPresentation(validated.presentation, validated.visuals);
    expect(readerPres?.reader?.prose?.surface).toBe('stationery');
    expect(readerPres?.reader?.stage?.aspect).toBe('16:9');
    expect(readerPres?.reader?.figure?.style).toBe('polaroid');
    expect(readerPres?.visuals?.defaultDensity).toBe('vn');
    expect(readerPres?.visuals?.variants).toHaveLength(1);
    expect((readerPres?.visuals as Record<string, unknown>)?.guideMd).toBeUndefined();
  });

  test('rejects invalid enums, limit violations, dangling image/preset refs, and forbidden keys', () => {
    const base = createEmptyNativeWork('roleplay');
    const img = makeImg('img-1');

    // guideMd > 12,000 chars
    expect(() =>
      validateNativeWork({ ...base, visuals: { guideMd: 'a'.repeat(12_001) } })
    ).toThrow();
    expect(
      nativeWorkSchema.safeParse({ ...base, visuals: { guideMd: 'a'.repeat(12_001) } }).success
    ).toBe(false);

    // variants > 32
    const tooManyVariants = Array.from({ length: 33 }, (_, i) => ({
      when: { field: 'route', equals: `r${i}` },
      defaultDensity: 'subtle' as const,
    }));
    expect(() => validateNativeWork({ ...base, visuals: { variants: tooManyVariants } })).toThrow();
    expect(
      nativeWorkSchema.safeParse({ ...base, visuals: { variants: tooManyVariants } }).success
    ).toBe(false);

    // unknown asset imageId
    expect(() =>
      validateNativeWork({
        ...base,
        images: [img],
        visuals: { assets: { missing_img: { role: 'cutout' } } },
      })
    ).toThrow();
    expect(
      nativeWorkSchema.safeParse({
        ...base,
        images: [img],
        visuals: { assets: { missing_img: { role: 'cutout' } } },
      }).success
    ).toBe(false);

    // focusIndex out of bounds
    expect(() =>
      validateNativeWork({
        ...base,
        images: [img],
        visuals: {
          presets: {
            p1: { mode: 'stage', actors: [{ imageId: 'img-1' }], focusIndex: 2 },
          },
        },
      })
    ).toThrow();
    expect(
      nativeWorkSchema.safeParse({
        ...base,
        images: [img],
        visuals: {
          presets: {
            p1: { mode: 'stage', actors: [{ imageId: 'img-1' }], focusIndex: 2 },
          },
        },
      }).success
    ).toBe(false);

    // unknown opening visualPresetId
    expect(() =>
      validateNativeWork({
        ...base,
        openings: [{ id: 'o1', title: 'Start', textMd: 'Hi', visualPresetId: 'no_such_preset' }],
      })
    ).toThrow();
    expect(
      nativeWorkSchema.safeParse({
        ...base,
        openings: [{ id: 'o1', title: 'Start', textMd: 'Hi', visualPresetId: 'no_such_preset' }],
      }).success
    ).toBe(false);

    // arbitrary unknown keys like appCss are rejected
    expect(() =>
      validateNativeWork({
        ...base,
        presentation: {
          reader: { prose: { surface: 'paper', appCss: 'body{display:none}' } as never },
        },
      })
    ).toThrow();
  });

  test('prunes and remaps image IDs, entity IDs, and epistemic IDs fail-closed across visuals and openings', () => {
    const work: NativeWork = {
      ...createEmptyNativeWork('roleplay'),
      images: [makeImg('bg-1'), makeImg('actor-1'), makeImg('actor-2')],
      visuals: {
        assets: {
          'bg-1': { role: 'background', locationId: 'loc-1' },
          'actor-1': {
            role: 'cutout',
            entityId: 'ent-1',
            visibility: { kind: 'known-by', entityIds: ['ent-1'] },
          },
          'actor-2': {
            role: 'cg',
            entityId: 'ent-2',
            visibility: { kind: 'requires-secret', secretId: 'epi-secret' },
          },
        },
        presets: {
          intro: {
            mode: 'stage',
            backdropImageId: 'bg-1',
            actors: [
              { entityId: 'ent-1', imageId: 'actor-1' },
              { entityId: 'ent-2', imageId: 'actor-2' },
            ],
            focusEntityId: 'ent-2',
            focusIndex: 1,
          },
        },
      },
      openings: [{ id: 'op-1', title: 'Intro', textMd: 'Hello', visualPresetId: 'intro' }],
    };

    // Remap images
    const remappedImages = remapNativeWorkImageIds(
      work,
      new Map([
        ['bg-1', 'bg-new'],
        ['actor-1', 'actor-new-1'],
      ])
    );
    expect(remappedImages.visuals?.assets?.['bg-new']?.role).toBe('background');
    expect(remappedImages.visuals?.assets?.['bg-1']).toBeUndefined();
    expect(remappedImages.visuals?.presets?.intro?.backdropImageId).toBe('bg-new');
    expect(remappedImages.visuals?.presets?.intro?.actors?.[0]?.imageId).toBe('actor-new-1');

    // Prune image actor-1 adjusts focusIndex from 1 -> 0
    const prunedImg = pruneNativeWorkImageId(work, 'actor-1');
    expect(prunedImg.changed).toBe(true);
    expect(prunedImg.work.visuals?.assets?.['actor-1']).toBeUndefined();
    expect(prunedImg.work.visuals?.presets?.intro?.actors).toEqual([
      { entityId: 'ent-2', imageId: 'actor-2' },
    ]);
    expect(prunedImg.work.visuals?.presets?.intro?.focusIndex).toBe(0);

    // Remap entities + epistemics
    const remappedEntities = remapNativeWorkEntityIds(
      work,
      new Map([
        ['loc-1', 'loc-new'],
        ['ent-1', 'ent-new-1'],
        ['ent-2', 'ent-new-2'],
      ]),
      new Map([['epi-secret', 'epi-new']])
    );
    expect(remappedEntities.visuals?.assets?.['bg-1']?.locationId).toBe('loc-new');
    expect(remappedEntities.visuals?.assets?.['actor-1']?.visibility).toEqual({
      kind: 'known-by',
      entityIds: ['ent-new-1'],
    });
    expect(remappedEntities.visuals?.assets?.['actor-2']?.visibility).toEqual({
      kind: 'requires-secret',
      secretId: 'epi-new',
    });
    expect(remappedEntities.visuals?.presets?.intro?.focusEntityId).toBe('ent-new-2');

    // Prune entity ent-1 downgrades known-by:['ent-1'] fail-closed -> author-only
    const prunedEnt = pruneNativeWorkEntityId(work, 'ent-1');
    expect(prunedEnt.changed).toBe(true);
    expect(prunedEnt.work.visuals?.assets?.['actor-1']?.entityId).toBeUndefined();
    expect(prunedEnt.work.visuals?.assets?.['actor-1']?.visibility).toEqual({
      kind: 'author-only',
    });

    // Prune epistemic epi-secret downgrades requires-secret fail-closed -> author-only
    const prunedEpi = pruneNativeWorkEpistemicId(work, 'epi-secret');
    expect(prunedEpi.changed).toBe(true);
    expect(prunedEpi.work.visuals?.assets?.['actor-2']?.visibility).toEqual({
      kind: 'author-only',
    });
  });

  test('conditionally exports version 5 only when v5 fields exist, preserves v2/v4, and round-trips archive & chat backup', async () => {
    const sourceStore = createTestStore();
    const targetStore = createTestStore();
    const png = await samplePng(120, 160, 210);
    const blob = putImageBlob(sourceStore.product, {
      mime: 'image/png',
      base64: png.toString('base64'),
    });
    const publicPng = await samplePng(80, 140, 200);
    const publicBlob = putImageBlob(sourceStore.product, {
      mime: 'image/png',
      base64: publicPng.toString('base64'),
    });

    // 1) Plain native work without v5 fields -> stays v2 (NOT v5!)
    const plainWork = sourceStore.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Plain Work',
      description: 'No v5 fields',
      work: createEmptyNativeWork('roleplay'),
    });
    const plainBundle = captureResourceBundle(
      sourceStore,
      [{ kind: 'content', id: plainWork.id }],
      'preserve'
    );
    expect(plainBundle.version).toBe(NATIVE_TRANSFER_VERSION_V2);

    // 2) Native work WITH v5 visuals + guideMd blob URL + entity/epistemic refs -> v5!
    const v5WorkContent = sourceStore.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Visual Work v5',
      description: 'Has Native Visuals',
      work: {
        ...createEmptyNativeWork('roleplay'),
        images: [
          {
            id: 'bg_room',
            title: 'Room',
            description: '',
            blobHash: blob.hash,
            mime: blob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'bg_public',
            title: 'Public Hallway',
            description: '',
            blobHash: publicBlob.hash,
            mime: publicBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { entity: hana } = createEntity(sourceStore, v5WorkContent.id, {
      kind: 'character',
      slug: 'hana',
      name: '이하나',
      aliases: ['하나'],
    });
    const { epistemic: secret } = createEpistemic(sourceStore, v5WorkContent.id, {
      slug: 'hidden-letter',
      title: '비밀 편지',
      truthMd: '비밀 편지 내용',
    });
    const currentV5Rev = sourceStore.product.stored('content', v5WorkContent.id).revision;
    const updatedV5 = sourceStore.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Visual Work v5',
        description: 'Has Native Visuals',
        expectedRevision: currentV5Rev,
        work: {
          ...v5WorkContent.work,
          presentation: {
            reader: {
              prose: { surface: 'paper', divider: 'camellia', dropCap: true },
              figure: { style: 'polaroid', defaultScale: 'sm' },
            },
          },
          visuals: {
            guideMd: `참조 이미지: /api/package-image-blobs/${publicBlob.hash}`,
            defaultDensity: 'expressive',
            assets: {
              bg_room: {
                role: 'background',
                entityId: hana.id,
                aliases: ['동아리방'],
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
            presets: {
              p_intro: {
                mode: 'stage',
                backdropImageId: 'bg_room',
                actors: [{ entityId: hana.id, imageId: 'bg_room' }],
                focusEntityId: hana.id,
                focusIndex: 0,
              },
            },
          },
          openings: [
            {
              id: 'op-v5',
              title: '도입',
              textMd: '도입 본문 {{img::bg_room}}',
              visualPresetId: 'p_intro',
            },
          ],
        },
      },
      v5WorkContent.id
    ) as NativeWorkContent;

    const v5Bundle = captureResourceBundle(
      sourceStore,
      [{ kind: 'content', id: updatedV5.id }],
      'preserve'
    );
    expect(v5Bundle.version).toBe(NATIVE_TRANSFER_VERSION_V5);

    // Reject v5 payload if downgraded to version 4
    const forgedV4 = { ...structuredClone(v5Bundle), version: NATIVE_TRANSFER_VERSION_V4 };
    expect(() => validateNativeTransfer(forgedV4)).toThrow();

    // Full .uimori archive round-trip -> remaps entityId & epistemicId and preserves v5 fields
    const archiveBytes = await streamToBuffer(exportNativeArchive(sourceStore, v5Bundle));
    const archiveMembers = readNativeArchive(archiveBytes.length, (offset, length) =>
      archiveBytes.subarray(offset, offset + length)
    );
    const archiveManifest = JSON.parse(archiveMembers.get('manifest.json')!().toString('utf8'));
    expect(archiveManifest.resources.version).toBe(NATIVE_TRANSFER_VERSION_V5);

    const preview = await prepareNativeArchive(
      targetStore,
      stageUpload(targetStore, archiveBytes),
      'resources'
    );
    const destApp = Fastify();
    transferRoutes(destApp, targetStore, () => {});
    const applied = await destApp.inject({
      method: 'POST',
      url: '/api/native-transfers/apply-archive',
      payload: {
        preparedId: preview.preparedId,
        digest: preview.digest,
        idempotencyKey: 'test-v5-roundtrip',
      },
    });
    expect(applied.statusCode).toBe(200);
    const receipt = applied.json();
    const importedId = receipt.items[0]!.id as string;
    const imported = targetStore.product.stored('content', importedId) as NativeWorkContent;
    const importedGraph = readNarrativeGraph(targetStore.db, importedId);
    const importedHana = importedGraph.entities[0]!;
    const importedSecret = importedGraph.epistemics[0]!;
    expect(importedHana.id).not.toBe(hana.id);
    expect(importedSecret.id).not.toBe(secret.id);
    expect(imported.work.presentation?.reader?.prose?.surface).toBe('paper');
    expect(imported.work.visuals?.defaultDensity).toBe('expressive');
    expect(imported.work.visuals?.assets?.bg_room?.entityId).toBe(importedHana.id);
    expect(imported.work.visuals?.assets?.bg_room?.visibility).toEqual({
      kind: 'requires-secret',
      secretId: importedSecret.id,
    });
    expect(imported.work.visuals?.presets?.p_intro?.focusEntityId).toBe(importedHana.id);
    expect(imported.work.openings[0]?.visualPresetId).toBe('p_intro');
    // Imported archive re-processes image blobs and rewrites blob URLs inside visuals.guideMd
    const importedPublic = imported.work.images.find((img) => img.id === 'bg_public')!;
    expect(imported.work.visuals?.guideMd).toContain(
      `/api/package-image-blobs/${importedPublic.blobHash}`
    );

    // Deleting the epistemic in targetStore downgrades visuals.assets.bg_room fail-closed -> author-only
    deleteEpistemic(targetStore, importedId, importedSecret.id);
    const afterDeleteEpi = targetStore.product.stored('content', importedId) as NativeWorkContent;
    expect(afterDeleteEpi.work.visuals?.assets?.bg_room?.visibility).toEqual({
      kind: 'author-only',
    });

    // Chat backup round-trip preserves opening visualPresetId and sets archive resources version 5
    const v5Chat = sourceStore.createChat('v5 chat', { botId: updatedV5.id });
    createPackageStart(sourceStore, v5Chat.id, {
      packageId: updatedV5.id,
      packageRevision: updatedV5.revision,
      startId: 'op-v5',
      expectedSettingsRevision: v5Chat.settingsRevision,
      expectedProfileRevision: sourceStore.product.profile(v5Chat.id).revision,
      idempotencyKey: 'start-v5-chat',
    });
    const backupBytes = await streamToBuffer(exportChatBackupArchive(sourceStore, v5Chat.id));
    const backupMembers = readNativeArchive(backupBytes.length, (offset, length) =>
      backupBytes.subarray(offset, offset + length)
    );
    const backupManifest = JSON.parse(backupMembers.get('manifest.json')!().toString('utf8'));
    expect(backupManifest.resources.version).toBe(NATIVE_TRANSFER_VERSION_V5);

    const backupTargetStore = createTestStore();
    const preparedBackup = await prepareNativeArchive(
      backupTargetStore,
      stageUpload(backupTargetStore, backupBytes),
      'chat'
    );
    const importedBackup = importChatBackupArchiveRequest(backupTargetStore, {
      preparedId: preparedBackup.preparedId,
      digest: preparedBackup.digest,
      idempotencyKey: 'v5-chat-backup',
    });
    const restoredChat = backupTargetStore.chat(importedBackup.chat.id);
    const restoredHead = backupTargetStore.source(restoredChat.headRevision!);
    const restoredSnap = readStoredRunSnapshot(backupTargetStore, restoredHead.runId!);
    expect(restoredSnap?.packageStart?.visualPresetId).toBe('p_intro');
    await destApp.close();
  });
});

describe('PR 1.2: Shared Visual Catalog, Visibility Gate, and Zero-Miss 7-Step Resolver', () => {
  test('infers visual roles in priority order: explicit > entity/outfit ref > filename', () => {
    const hana: NativeVisualEntityLike = {
      id: 'e-hana',
      slug: 'leehana',
      kind: 'character',
      name: '이하나',
      aliases: ['하나'],
      projection: {
        illustration: { referenceImageId: 'ref_char' },
      },
    };
    const club: NativeVisualEntityLike = {
      id: 'e-club',
      slug: 'clubroom',
      kind: 'location',
      name: '동아리방',
      aliases: [],
      projection: { illustration: { referenceImageId: 'ref_loc' } },
    };

    expect(
      inferNativeVisualRole({
        image: makeImg('bg_something'),
        explicitAsset: { role: 'cg' },
        entities: [hana, club],
      })
    ).toBe('cg');
    expect(inferNativeVisualRole({ image: makeImg('ref_loc'), entities: [hana, club] })).toBe(
      'background'
    );
    expect(inferNativeVisualRole({ image: makeImg('ref_char'), entities: [hana, club] })).toBe(
      'portrait'
    );
    expect(inferNativeVisualRole({ image: makeImg('bg_night_alley') })).toBe('background');
    expect(inferNativeVisualRole({ image: makeImg('cg_op01_snack_war') })).toBe('cg');
    expect(inferNativeVisualRole({ image: makeImg('sd_hana_wink') })).toBe('icon');
    expect(inferNativeVisualRole({ image: makeImg('iconx2_badge') })).toBe('icon');
    expect(inferNativeVisualRole({ image: makeImg('prop_key') })).toBe('prop');
  });

  test('enforces visibility gate first: profile, archived, hidden, author-only, secret, and dramatic-irony never leak', () => {
    const activeChar: NativeVisualEntityLike = {
      id: 'e-active',
      slug: 'leehana',
      kind: 'character',
      name: '이하나',
      aliases: ['하나'],
      projection: {
        storyUi: {
          assetAliases: [
            { alias: 'hana_public', imageId: 'img_public' },
            { alias: 'hana_hidden', imageId: 'img_hidden' },
            { alias: 'hana_author', imageId: 'img_author' },
            { alias: 'hana_secret_unrevealed', imageId: 'img_secret_unrevealed' },
            { alias: 'hana_secret_irony', imageId: 'img_secret_irony' },
            { alias: 'hana_secret_known', imageId: 'img_secret_known' },
          ],
        },
      },
    };
    const archivedCheck = collectArchivedOnlyImageIds([
      {
        id: 'e-active',
        archived: false,
        projection: activeChar.projection,
      },
      {
        id: 'e-archived',
        archived: true,
        projection: {
          storyUi: {
            assetAliases: [{ alias: 'ghost_img', imageId: 'img_archived_only' }],
          },
        },
      },
    ]);

    const images = [
      makeImg('img_public', 'Public'),
      makeImg('img_unaliased', 'Unaliased Inline'),
      makeImg('img_profile', 'Profile Only', 'profile'),
      makeImg('img_archived_only', 'Archived Only'),
      makeImg('img_hidden', 'Hidden'),
      makeImg('img_author', 'Author Only'),
      makeImg('img_secret_unrevealed', 'Secret Unrevealed'),
      makeImg('img_secret_irony', 'Secret Dramatic Irony'),
      makeImg('img_secret_known', 'Secret Known'),
    ];

    const catalog = buildNativeVisualCatalog({
      images,
      entities: [activeChar],
      archivedEntityIds: archivedCheck.archivedEntityIds,
      archivedOnlyImageIds: archivedCheck.archivedOnlyImageIds,
      visuals: {
        assets: {
          img_hidden: { role: 'cutout', entityId: 'e-active', use: 'hidden' },
          img_author: {
            role: 'cg',
            entityId: 'e-active',
            visibility: { kind: 'author-only' },
          },
          img_secret_unrevealed: {
            role: 'cg',
            entityId: 'e-active',
            visibility: { kind: 'requires-secret', secretId: 'epi-unrevealed' },
          },
          img_secret_irony: {
            role: 'cg',
            entityId: 'e-active',
            visibility: { kind: 'requires-secret', secretId: 'epi-irony' },
          },
          img_secret_known: {
            role: 'cg',
            entityId: 'e-active',
            visibility: { kind: 'requires-secret', secretId: 'epi-known' },
          },
        },
      },
      visibility: {
        scope: {
          audience: 'story-guide',
          narration: 'omniscient',
          epistemicMode: 'dramatic_irony',
          authorizedSecretIds: [],
          branchHead: null,
        },
        truthVisibleEpistemicIds: ['epi-irony', 'epi-known'],
        disclosures: [
          {
            epistemicId: 'epi-irony',
            kind: 'dramatic-irony',
            title: 'Irony Secret',
            subjectEntityId: null,
            truthMd: 'Irony truth',
            holderSurfaces: [],
          },
          {
            epistemicId: 'epi-known',
            kind: 'known-fact',
            title: 'Known Secret',
            subjectEntityId: null,
            truthMd: 'Known truth',
          },
        ],
      },
      audience: 'reader',
    });

    const allowedIds = catalog.items.map((item) => item.imageId);
    expect(allowedIds).toEqual(['img_public', 'img_unaliased', 'img_secret_known']);
    expect(resolveNativeVisualCue(catalog, 'img_unaliased')?.step).toBe('default-id');
    expect(resolveNativeVisualCue(catalog, 'hana_secret_known')?.item.imageId).toBe(
      'img_secret_known'
    );

    // Every restricted asset must return null and stay absent from allowedUrls
    for (const blocked of [
      'img_profile',
      'img_archived_only',
      'ghost_img',
      'img_hidden',
      'hana_hidden',
      'img_author',
      'hana_author',
      'img_secret_unrevealed',
      'hana_secret_unrevealed',
      'img_secret_irony',
      'hana_secret_irony',
    ]) {
      expect(resolveNativeVisualCue(catalog, blocked)).toBeNull();
    }
    expect(catalog.allowedUrls).toHaveLength(3);
  });

  test('resolves all 7 steps accurately and never violates safety boundaries', () => {
    const hana: NativeVisualEntityLike = {
      id: 'e-hana',
      slug: 'leehana',
      kind: 'character',
      name: '이하나',
      aliases: ['하나'],
      projection: {
        illustration: {
          activeOutfitId: 'maid',
          outfits: [{ id: 'maid', name: '메이드복', promptMd: '' }],
        },
        storyUi: {
          assetAliases: [
            { alias: 'leehana_maid_default', imageId: 'hana_maid_default' },
            { alias: 'leehana_maid_smile', imageId: 'hana_maid_smile' },
            { alias: 'leehana_maid_smug', imageId: 'hana_maid_smug' },
            { alias: 'leehana_maid_angry', imageId: 'hana_maid_angry' },
            { alias: 'cg_hana_confess', imageId: 'cg_hana_confess' },
          ],
        },
      },
    };
    const hinano: NativeVisualEntityLike = {
      id: 'e-hinano',
      slug: 'fujimiya_hinano',
      kind: 'character',
      name: '후지미야 히나노',
      aliases: ['히나노', 'Hinano'],
      projection: {
        illustration: {
          activeOutfitId: 'School',
          outfits: [
            { id: 'School', name: '교복', promptMd: '' },
            { id: 'Kitchen', name: '주방', promptMd: '' },
          ],
        },
        storyUi: {
          assetAliases: [
            { alias: 'Hinano_School_default', imageId: 'hinano_school_default' },
            { alias: 'Hinano_School_smile', imageId: 'hinano_school_smile' },
            { alias: 'Hinano_Kitchen_default', imageId: 'hinano_kitchen_default' },
            { alias: 'smile', imageId: 'hinano_school_smile' },
          ],
        },
      },
    };
    const yujin: NativeVisualEntityLike = {
      id: 'e-yujin',
      slug: 'kimyujin',
      kind: 'character',
      name: '김유진',
      aliases: ['유진'],
      projection: {
        storyUi: {
          assetAliases: [
            { alias: 'yujin_smile', imageId: 'yujin_smile' },
            { alias: 'yujin_angry', imageId: 'yujin_angry' },
            { alias: 'smile', imageId: 'yujin_smile' },
          ],
        },
      },
    };
    const club: NativeVisualEntityLike = {
      id: 'e-club',
      slug: 'clubroom',
      kind: 'location',
      name: '동아리방',
      aliases: [],
      projection: {
        storyUi: { assetAliases: [{ alias: '밤', imageId: 'bg_club_night' }] },
      },
    };

    const images = [
      makeImg('hana_maid_default', 'leehana_maid_default'),
      makeImg('hana_maid_smile', 'leehana_maid_smile'),
      makeImg('hana_maid_smug', 'leehana_maid_smug'),
      makeImg('hana_maid_angry', 'leehana_maid_angry'),
      makeImg('cg_hana_confess', 'cg_hana_confess'),
      makeImg('hinano_school_default', 'Hinano_School_default'),
      makeImg('hinano_school_smile', 'Hinano_School_smile'),
      makeImg('hinano_kitchen_default', 'Hinano_Kitchen_default'),
      makeImg('yujin_smile', 'yujin_smile'),
      makeImg('yujin_angry', 'yujin_angry'),
      makeImg('bg_club_night', 'bg_club_night'),
      makeImg('unaliased_prop', 'Unaliased Prop'),
    ];

    const catalog = buildNativeVisualCatalog({
      images,
      entities: [hana, hinano, yujin, club],
      visuals: {
        assets: {
          hana_maid_default: {
            role: 'cutout',
            entityId: 'e-hana',
            outfitId: 'maid',
            expression: 'default',
          },
          hana_maid_smile: {
            role: 'cutout',
            entityId: 'e-hana',
            outfitId: 'maid',
            expression: 'smile',
          },
          hana_maid_smug: {
            role: 'cutout',
            entityId: 'e-hana',
            outfitId: 'maid',
            expression: 'smug',
          },
          hana_maid_angry: {
            role: 'cutout',
            entityId: 'e-hana',
            outfitId: 'maid',
            expression: 'angry',
          },
          cg_hana_confess: { role: 'cg', entityId: 'e-hana', event: 'confession' },
          hinano_school_default: { role: 'cutout', entityId: 'e-hinano' },
          hinano_school_smile: { role: 'cutout', entityId: 'e-hinano' },
          hinano_kitchen_default: { role: 'cutout', entityId: 'e-hinano' },
          yujin_smile: { role: 'cutout', entityId: 'e-yujin', expression: 'smile' },
          yujin_angry: { role: 'cutout', entityId: 'e-yujin', expression: 'angry' },
          bg_club_night: { role: 'background', locationId: 'e-club' },
        },
        expressionAliases: {
          smug: ['최애질문'],
        },
      },
      existingRisuUrls: new Map([['unaliased_prop', '/api/package-image-blobs/risu-override']]),
    });

    // Step 1: exact
    expect(resolveNativeVisualCue(catalog, 'leehana_maid_smile')?.step).toBe('exact');
    // Step 2: safe normalization (case, separators, extension)
    expect(resolveNativeVisualCue(catalog, 'LEEHANA-MAID-SMILE.webp')?.step).toBe('normalized');
    // Step 3: work default alias (does not overwrite existing Risu short key, still resolves work/<id>)
    expect(catalog.urlMap.get('unaliased_prop')).toBeUndefined();
    expect(resolveNativeVisualCue(catalog, 'work/unaliased_prop')?.step).toBe('default-id');
    // Step 4: entity name/alias -> slug substitution (character & location)
    expect(resolveNativeVisualCue(catalog, '하나/웃음')?.item.imageId).toBe('hana_maid_smile');
    expect(resolveNativeVisualCue(catalog, '동아리방/밤')?.item.imageId).toBe('bg_club_night');
    // Step 5: Ko/En expression synonym + author expressionAliases override
    expect(resolveNativeVisualCue(catalog, 'leehana_maid_smirk')).toMatchObject({
      step: 'expression-synonym',
      item: { imageId: 'hana_maid_smug' },
    });
    expect(resolveNativeVisualCue(catalog, '하나/장난')?.item.imageId).toBe('hana_maid_smug');
    expect(resolveNativeVisualCue(catalog, '하나/최애질문')?.item.imageId).toBe('hana_maid_smug');
    // Step 6: same-entity + same-outfit default standing fallback
    expect(resolveNativeVisualCue(catalog, 'Hinano_Kitchen_smile')).toMatchObject({
      step: 'outfit-default',
      item: { imageId: 'hinano_kitchen_default' },
    });

    // === ABSOLUTE SAFETY BOUNDARIES ===
    // 1) Never change outfit (Sleep/pajama MUST NOT fall back to School or Kitchen!)
    expect(resolveNativeVisualCue(catalog, 'Hinano_Sleep_smile')).toBeNull();
    expect(resolveNativeVisualCue(catalog, '히나노/잠옷/웃음')).toBeNull();
    // 2) Never substitute opposite emotion (yujin has ONLY smile & angry, NO default/cry/sad)
    expect(resolveNativeVisualCue(catalog, '유진/울음')).toBeNull();
    expect(resolveNativeVisualCue(catalog, '유진/슬픔')).toBeNull();
    // 3) Never jump to another character
    expect(resolveNativeVisualCue(catalog, '없는인물/웃음')).toBeNull();
    // 4) Ambiguous bare alias across characters returns null
    expect(resolveNativeVisualCue(catalog, 'smile')).toBeNull();
    // 5) CG & BG NEVER fuzzy-fall back, and standing requests NEVER substitute CG
    expect(resolveNativeVisualCue(catalog, 'cg_hana_missing')).toBeNull();
    expect(resolveNativeVisualCue(catalog, 'bg_club_missing')).toBeNull();
    expect(resolveNativeVisualCue(catalog, '동아리방/낮')).toBeNull();
    expect(resolveNativeVisualCue(catalog, '하나/cg_missing')).toBeNull();

    // Canonical Studio copy tag is always resolvable and omits blocked/ambiguous bare keys
    const propTag = canonicalNativeVisualTag(catalog, 'unaliased_prop');
    expect(propTag).toBe('{{img::work/unaliased_prop}}');
    expect(resolveNativeVisualCue(catalog, propTag!.slice(7, -2))?.item.imageId).toBe(
      'unaliased_prop'
    );
    const yujinTag = canonicalNativeVisualTag(catalog, 'yujin_smile');
    expect(yujinTag).toBe('{{img::yujin_smile}}');
  });
});

describe('PR 1.3: Bug fixes — case-folding compression, direct blob URL leak closure, translation, export, block slots', () => {
  test('fixes case-folding compression collapse for 113 Hinano-style mixed-case images', () => {
    const outfits = ['Home', 'Out', 'School', 'Kitchen', 'Sleep'];
    const expressions = [
      'default',
      'smile',
      'blush',
      'curious',
      'flustered',
      'surprised',
      'pout',
      'sad',
      'angry',
      'tired',
      'shy',
      'happy',
      'laugh',
      'sigh',
      'worried',
      'smug',
      'teary',
      'serious',
      'warm',
      'calm',
      'wink',
      'excited',
      'shy2',
    ];
    const names: string[] = [];
    for (const outfit of outfits) {
      for (const expr of expressions) {
        if (names.length < 113) names.push(`Hinano_${outfit}_${expr}`);
      }
    }
    expect(names).toHaveLength(113);

    const images = names.map((name) => makeImg(name, name, 'inline'));
    const hinano: NativeVisualEntityLike = {
      id: 'e-hinano',
      slug: 'hinano',
      kind: 'character',
      name: '후지미야 히나노',
      aliases: ['히나노'],
      projection: {
        storyUi: {
          assetAliases: names.map((name) => ({ alias: name, imageId: name })),
        },
      },
    };
    const projected = projectVisibleStoryUiAssets(
      makeVisibleContext([hinano]),
      'work-hinano',
      images,
      new Map(),
      true
    );

    expect(projected.inlineAssets).toHaveLength(113);
    // Case-insensitive title dedup: NO redundant title attached!
    expect(projected.inlineAssets.every((entry) => entry.title === undefined)).toBe(true);

    const snapshot = { profile: { packages: [] } } as unknown as RunSnapshot;
    const placement = resolveWriterImagePlacement(snapshot, {
      imagePlacement: { owner: 'writer', catalog: projected.inlineAssets },
    });
    expect(placement?.catalog ?? []).toHaveLength(0);
    expect(placement?.onDemand).not.toBe(true);
    const compressedText = JSON.stringify({
      factoredNames: placement?.factoredNames,
      nameTrees: placement?.nameTrees,
    });
    expect(compressedText.length).toBeLessThan(2000);
  });

  test('blocks direct /api/package-image-blobs/<hash> leaks for hidden/secret/archived Native Work images across all projection paths', async () => {
    const app = await createTestApp();
    const putPng = async (r: number, g: number, b: number) =>
      putImageBlob(app.store.product, {
        mime: 'image/png',
        base64: (await samplePng(r, g, b)).toString('base64'),
      });
    const pubBlob = await putPng(100, 180, 120);
    const hiddenBlob = await putPng(10, 10, 10);
    const secretBlob = await putPng(20, 20, 20);
    const archivedBlob = await putPng(30, 30, 30);

    const work = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Leak Guard Work',
      description: 'Tests visibility gate end-to-end',
      work: {
        ...createEmptyNativeWork('roleplay'),
        images: [
          {
            id: 'pub_img',
            title: 'Public',
            description: '',
            blobHash: pubBlob.hash,
            mime: pubBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'hidden_img',
            title: 'Hidden',
            description: '',
            blobHash: hiddenBlob.hash,
            mime: hiddenBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'secret_img',
            title: 'Secret',
            description: '',
            blobHash: secretBlob.hash,
            mime: secretBlob.mime,
            allowedUse: 'inline',
          },
          {
            id: 'archived_img',
            title: 'Archived',
            description: '',
            blobHash: archivedBlob.hash,
            mime: archivedBlob.mime,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;

    const { epistemic: secret } = createEpistemic(app.store, work.id, {
      slug: 'twist-secret',
      title: '반전 비밀',
      truthMd: '반전 비밀 본문',
    });
    const { entity: archivedEnt } = createEntity(app.store, work.id, {
      kind: 'character',
      slug: 'ghost',
      name: '유령',
      projection: {
        storyUi: { assetAliases: [{ alias: 'ghost_cg', imageId: 'archived_img' }] },
      },
    });
    app.store.db
      .prepare('UPDATE narrative_entities SET archived = 1 WHERE id = ?')
      .run(archivedEnt.id);

    const currentRev = app.store.product.stored('content', work.id).revision;
    const updated = app.store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Leak Guard Work',
        description: 'Tests visibility gate end-to-end',
        expectedRevision: currentRev,
        work: {
          ...work.work,
          visuals: {
            assets: {
              pub_img: { role: 'illustration' },
              hidden_img: { role: 'cg', use: 'hidden' },
              secret_img: {
                role: 'cg',
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
          },
          openings: [
            {
              id: 'op-1',
              title: 'Start',
              textMd:
                '시작 {{img::pub_img}} {{img::hidden_img}} {{img::secret_img}} {{img::archived_img}}',
            },
          ],
        },
      },
      work.id
    ) as NativeWorkContent;

    const leakChat = app.store.createChat('Leak Check Chat', { botId: updated.id });
    const started = createPackageStart(app.store, leakChat.id, {
      packageId: updated.id,
      packageRevision: updated.revision,
      startId: 'op-1',
      expectedSettingsRevision: leakChat.settingsRevision,
      expectedProfileRevision: app.store.product.profile(leakChat.id).revision,
      idempotencyKey: 'leak-check-start-1',
    });
    const headSource = app.store.source(started.run.sourceRevision!);
    const storedSnap = readStoredRunSnapshot(app.store, headSource.runId!);
    const snapshot = executionSnapshot(app.store, storedSnap, {
      narrativeAudience: 'story-guide',
    });

    // 1) resolveNativeWorkPresentationImages: ONLY pub_img allowed!
    const resolved = resolveNativeWorkPresentationImages(snapshot, [
      '{{img::pub_img}} {{img::hidden_img}} {{img::secret_img}} {{img::archived_img}}',
    ]);
    expect(resolved.allowedImageUrls).toEqual([`/api/package-image-blobs/${pubBlob.hash}`]);
    expect(resolved.imageAliases.pub_img).toBe(`/api/package-image-blobs/${pubBlob.hash}`);
    expect(resolved.imageAliases.hidden_img).toBeUndefined();
    expect(resolved.imageAliases.secret_img).toBeUndefined();
    expect(resolved.imageAliases.archived_img).toBeUndefined();

    // 2) buildPackagePresentation: hidden/secret/archived URLs never leaked
    const pres = await buildPackagePresentation(snapshot, headSource);
    expect(pres.format).toBe('plain-text');
    if (pres.format !== 'plain-text') throw new Error('expected plain-text presentation');
    expect(pres.allowedImageUrls).toEqual([`/api/package-image-blobs/${pubBlob.hash}`]);

    // 3) collectInlineBotAssets: never emits raw /api/package-image-blobs/ fallback for Native Work
    const inlineBot = collectInlineBotAssets(snapshot.profile!);
    expect(inlineBot.every((entry) => !entry.tag?.includes('/api/package-image-blobs/'))).toBe(
      true
    );

    // 4) nativeRisuStartPreview: respects visibility gate (only pub_img renders, restricted blobs never appear)
    const preview = await nativeRisuStartPreview(app.store, updated.id, { startId: 'op-1' });
    if ('failure' in preview) throw new Error(preview.failure);
    expect(preview.html).toContain(`/api/package-image-blobs/${pubBlob.hash}`);
    expect(preview.html).not.toContain(hiddenBlob.hash);
    expect(preview.html).not.toContain(secretBlob.hash);
    expect(preview.html).not.toContain(archivedBlob.hash);

    // 5) readerDetail exposes visibility-gated imageAliases and clears them when botAssets=false
    const readerOn = readerDetail(app.store, leakChat.id, {}).reader;
    expect(readerOn.imageAliases?.pub_img).toBe(`/api/package-image-blobs/${pubBlob.hash}`);
    expect(readerOn.imageAliases?.hidden_img).toBeUndefined();
    expect(readerOn.imageAliases?.secret_img).toBeUndefined();
    expect(readerOn.imageAliases?.archived_img).toBeUndefined();

    const chatBeforeToggle = app.store.chat(leakChat.id);
    const toggleRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${leakChat.id}/settings`,
      payload: {
        ...chatBeforeToggle.settings,
        botAssets: false,
        expectedSettingsRevision: chatBeforeToggle.settingsRevision,
      },
    });
    expect(toggleRes.statusCode).toBe(200);
    const readerOff = readerDetail(app.store, leakChat.id, {}).reader;
    expect(readerOff.imageAliases).toEqual({});

    // 6) projectNativeWorkVisualCatalog with botAssets disabled returns empty
    const catalogOff = projectNativeWorkVisualCatalog(app.store, updated, false);
    expect(catalogOff.catalog.items).toHaveLength(0);
    expect(catalogOff.allowedImageUrls).toHaveLength(0);
  });

  test('media token parser & translation <UIMORI_MEDIA_N/> protection, recovery, fabrication rejection, and streaming filter', () => {
    const sample = [
      '도입 문장 {{img::하나/웃음}}',
      '',
      '```md',
      '{{img::inside_fence}}',
      '```',
      '',
      '인라인 코드 `{{img::inside_code}}` 와 본문 {{img::동아리방/밤}}',
      '',
      '<story-ui>',
      '  <Image src="{{img::inside_story_ui}}" />',
      '</story-ui>',
    ].join('\n');

    const tokens = extractNativeMediaTokens(sample);
    expect(tokens.map((t) => t.alias)).toEqual(['하나/웃음', '동아리방/밤']);
    expect(hasCompleteNativeMediaToken('hello {{img::a}}')).toBe(true);
    expect(hasCompleteNativeMediaToken('`{{img::a}}`')).toBe(false);
    expect(stripNativeMediaTokens(sample)).toContain('{{img::inside_fence}}');
    expect(stripNativeMediaTokens(sample)).toContain('`{{img::inside_code}}`');
    expect(stripNativeMediaTokens(sample)).toContain('<Image src="{{img::inside_story_ui}}" />');
    expect(stripNativeMediaTokens(sample)).not.toContain('{{img::하나/웃음}}');
    expect(stripNativeMediaTokens(sample)).not.toContain('{{img::동아리방/밤}}');

    // Incomplete streaming tail stripping
    expect(stripIncompleteStreamingMediaTail('안녕 {{img::하나/웃음}} 계속 {{img::부분')).toBe(
      '안녕 {{img::하나/웃음}} 계속 '
    );
    expect(stripIncompleteStreamingMediaTail('텍스트 {{im')).toBe('텍스트 ');
    expect(stripIncompleteStreamingMediaTail('```txt\n{{img::unclosed')).toBe(
      '```txt\n{{img::unclosed'
    );

    // Translation protection: protects prose {{img::...}} even WITHOUT <a2ui>
    const src = '첫 번째 문단.\n\n{{img::하나/웃음}}\n\n두 번째 문단 {{img::동아리방/밤}} 끝.';
    const prep = prepareStoryUiTranslation(src);
    expect(prep.protected).toBe(true);
    expect(prep.hasMediaTokens).toBe(true);
    expect(prep.hasStoryUiBlocks).toBe(false);
    expect(prep.text).toContain(`<${prep.mediaMarkerPrefix}_0/>`);
    expect(prep.text).toContain(`<${prep.mediaMarkerPrefix}_1/>`);

    // Exact restoration (tolerates self-closing whitespace variant `<UIMORI_MEDIA_0 />`)
    const restored = prep.restore(
      `First paragraph.\n\n<${prep.mediaMarkerPrefix}_0 />\n\nSecond paragraph <${prep.mediaMarkerPrefix}_1/> end.`
    );
    expect(restored).toBe(
      'First paragraph.\n\n{{img::하나/웃음}}\n\nSecond paragraph {{img::동아리방/밤}} end.'
    );

    // Rejects (strips without paid re-translation) hallucinated {{img::fake}} invented by translator
    const strippedFabricated = prep.restore(
      `First.\n\n<${prep.mediaMarkerPrefix}_0/>\n\nSecond <${prep.mediaMarkerPrefix}_1/> {{img::hallucinated}}`
    );
    expect(strippedFabricated).not.toContain('{{img::hallucinated}}');
    expect(strippedFabricated).toContain('{{img::하나/웃음}}');
    expect(strippedFabricated).toContain('{{img::동아리방/밤}}');

    // Strips duplicated or out-of-range markers without throwing / paid retry
    const deduped = prep.restore(
      `First <${prep.mediaMarkerPrefix}_0/> <${prep.mediaMarkerPrefix}_0/> <${prep.mediaMarkerPrefix}_1/> <${prep.mediaMarkerPrefix}_9/>`
    );
    expect(deduped.match(/\{\{img::하나\/웃음\}\}/gu)).toHaveLength(1);
    expect(deduped).toContain('{{img::동아리방/밤}}');
    expect(deduped).not.toContain(prep.mediaMarkerPrefix);

    // Drops recovered safely by paragraph alignment without throwing / paid re-translation
    const alignedSrc = '문단 하나\n\n{{img::하나/웃음}}\n\n문단 둘';
    const alignedPrep = prepareStoryUiTranslation(alignedSrc);
    const recoveredAligned = alignedPrep.restore('Paragraph one\n\nParagraph two');
    expect(recoveredAligned).toBe('Paragraph one\n\n{{img::하나/웃음}}\n\nParagraph two');

    // Unalignable drop omits cleanly without throwing
    const unalignedRecovered = alignedPrep.restore('Single merged paragraph without breaks');
    expect(unalignedRecovered).toBe('Single merged paragraph without breaks');

    // Stream filter restores <UIMORI_MEDIA_N/> across arbitrary chunk boundaries
    const filter = createStoryUiMarkerStreamFilter(
      prep.markerPrefix,
      prep.mediaMarkerPrefix,
      prep.mediaRawTokens
    );
    const streamedSource = `Hello <${prep.mediaMarkerPrefix}_0/> and <${prep.mediaMarkerPrefix}_1 />!`;
    let emitted = '';
    for (let i = 0; i < streamedSource.length; i += 3) {
      const delta = filter.push(streamedSource.slice(i, i + 3));
      if (delta) emitted += delta.text;
    }
    const flushed = filter.flush();
    if (flushed) emitted += flushed.text;
    expect(emitted).toBe('Hello {{img::하나/웃음}} and {{img::동아리방/밤}}!');
  });

  test('strips prose {{img::...}} in manuscript export (Markdown, HTML, EPUB) while keeping code spans intact', async () => {
    const sceneText = [
      '문을 열자 차가운 공기가 밀려왔다.',
      '',
      '{{img::동아리방/밤}}',
      '',
      '인라인 태그 {{img::하나/웃음}}와 코드 `{{img::keep_in_code}}`가 함께 있다.',
    ].join('\n');

    expect(cleanManuscriptMarkdownText(sceneText)).not.toContain('{{img::동아리방/밤}}');
    expect(cleanManuscriptMarkdownText(sceneText)).not.toContain('{{img::하나/웃음}}');
    expect(cleanManuscriptMarkdownText(sceneText)).toContain('`{{img::keep_in_code}}`');

    const parsed = parseManuscriptSceneContent(sceneText);
    expect(parsed.paragraphs.join('\n')).not.toContain('{{img::동아리방/밤}}');
    expect(parsed.paragraphs.join('\n')).not.toContain('{{img::하나/웃음}}');
    expect(parsed.paragraphs.join('\n')).toContain('`{{img::keep_in_code}}`');
    expect(renderManuscriptProseHtml('본문 {{img::missing}} 끝')).not.toContain('{{img::missing}}');

    const store = createTestStore();
    const chat = createFixtureChat(store, 'Export Test');
    completedSource(store, chat.id, sceneText);

    const mdResult = exportManuscript(store, chat.id, { mode: 'source' });
    expect(mdResult.markdown).not.toContain('{{img::동아리방/밤}}');
    expect(mdResult.markdown).not.toContain('{{img::하나/웃음}}');
    expect(mdResult.markdown).toContain('`{{img::keep_in_code}}`');

    const mdFile = exportManuscriptFile(store, chat.id, { mode: 'source', format: 'markdown' });
    expect(mdFile.body.toString('utf8')).not.toContain('{{img::동아리방/밤}}');
    expect(mdFile.body.toString('utf8')).toContain('`{{img::keep_in_code}}`');

    const htmlFile = exportManuscriptFile(store, chat.id, { mode: 'source', format: 'html' });
    const html = htmlFile.body.toString('utf8');
    expect(html).not.toContain('{{img::동아리방/밤}}');
    expect(html).not.toContain('{{img::하나/웃음}}');
    expect(html).toContain('{{img::keep_in_code}}');

    const epubFile = exportManuscriptFile(store, chat.id, { mode: 'source', format: 'epub' });
    expect(epubFile.body.length).toBeGreaterThan(0);
  });

  test('renders standalone {{img::...}} as valid block media slot preserving prose anchors, and respects unresolvedImagePolicy', () => {
    const imgUrl = `/api/package-image-blobs/${sha('slot-img')}`;
    const source = [
      '도입 문단이다.',
      '',
      '{{img::hero_smile}}',
      '',
      '중간 {{img::missing_inline}} 문장이다.',
      '',
      '{{img::missing_block}}',
      '',
      '{{user}}와 {{getvar::gold}} 그리고 `{{img::code_literal}}`.',
    ].join('\n');

    const blocks = splitSourceBlocks('src-1', source);
    expect(blocks.length).toBe(5);

    // Default policy ('literal') preserves unresolved tags as literals
    const literalCompiled = compileReadingMarkdown(source, blocks, [imgUrl], [], {
      imageAliases: { hero_smile: imgUrl },
    });
    expect(literalCompiled.html).toContain('<figure class="prose-media-slot"');
    expect(literalCompiled.html).not.toContain('<p><figure');
    expect(literalCompiled.html).toContain('data-native-media-slot="media-0"');
    expect(literalCompiled.html).toContain('data-prose-start="');
    expect(literalCompiled.html).toContain('data-prose-end="');
    expect(literalCompiled.html).toContain('data-prose-slot="');
    expect(literalCompiled.html).toContain(
      `<img class="prose-embedded-image" src="${imgUrl}" alt="hero_smile" loading="lazy" decoding="async">`
    );
    expect(literalCompiled.html).toContain('{{img::missing_inline}}');
    expect(literalCompiled.html).toContain('{{img::missing_block}}');
    expect(literalCompiled.mediaSlots).toHaveLength(1);
    expect(literalCompiled.mediaSlots[0]).toMatchObject({
      id: 'media-0',
      alias: 'hero_smile',
      url: imgUrl,
      standalone: true,
    });
    expect(literalCompiled.inlineAnchors.length).toBeGreaterThanOrEqual(5);

    // Native Visuals policy ('omit') cleanly hides unresolved {{img::...}} while keeping CBS & code intact
    const omitCompiled = compileReadingMarkdown(source, blocks, [imgUrl], [], {
      imageAliases: { hero_smile: imgUrl },
      unresolvedImagePolicy: 'omit',
    });
    expect(omitCompiled.html).toContain('<figure class="prose-media-slot"');
    expect(omitCompiled.html).not.toContain('{{img::missing_inline}}');
    expect(omitCompiled.html).not.toContain('{{img::missing_block}}');
    expect(omitCompiled.html).toContain('{{user}}');
    expect(omitCompiled.html).toContain('{{getvar::gold}}');
    expect(omitCompiled.html).toContain('{{img::code_literal}}');
    expect(omitCompiled.inlineAnchors.length).toBeGreaterThanOrEqual(5);
  });
});
