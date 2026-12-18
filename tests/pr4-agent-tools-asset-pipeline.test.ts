import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import {
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type NativeWorkContent,
} from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { emptyTheme } from '../core/themes.js';
import {
  previewAcpImage,
  type SaveAcpImageInput,
  type StageUimoriImageInput,
  saveAcpImageToUimori,
  stageUimoriImageForAcp,
} from '../server/acp/acp-image-airlock.js';
import { createChat } from '../server/chat/chat-creation.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import {
  executeAcpMcpTool,
  executeMcpTool,
  mcpToolDefinitions,
} from '../server/helper/mcp-tools.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { storeUpload } from '../server/library/uploads.js';
import { Store } from '../server/store.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function buildMinimalWoff2Bytes(seedByte = 0x42): Buffer {
  const buf = Buffer.alloc(56, seedByte);
  buf.write('wOF2', 0, 'ascii');
  buf.writeUInt32BE(0x00010000, 4);
  buf.writeUInt32BE(56, 8);
  buf.writeUInt16BE(1, 12);
  buf.writeUInt16BE(0, 14);
  buf.writeUInt32BE(128, 16);
  return buf;
}

function buildMinimalMp3Bytes(label = 'moonlight'): Buffer {
  return Buffer.from(`ID3\x04\x00\x00\x00\x00\x00\x10${label}-audio-stream`, 'binary');
}

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTestStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr4-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  updateAgentPermissions(store, { mcpAllowDelete: false });
  return { store, dir };
}

function createMcpPorts(store: Store) {
  return {
    store,
    signal: new AbortController().signal,
    chatChanged: () => {},
    chatDeleted: () => {},
    sceneChanged: () => {},
  };
}

async function callMcp(store: Store, name: string, args: Record<string, unknown>) {
  const res = await executeMcpTool(name, args, createMcpPorts(store));
  const parsed = JSON.parse(res.content[0]!.type === 'text' ? res.content[0]!.text : '{}');
  return { isError: res.isError === true, value: parsed };
}

describe('PR 4 — Ergonomic MCP/ACP Agent Tools, Asset/Theme Pipeline & 18 Author SQL Views', () => {
  test('1. opens work-image, work-font, work-audio, theme-asset, local presentation font, NativeWork image rename, resource_patch media roots, asset_delete gate, and ACP image_studio', async () => {
    const { store, dir } = createTestStore();

    const baseWork = createEmptyNativeWork();
    baseWork.openings = [
      {
        id: 'op-main',
        title: '제1장 만월전',
        textMd: '만월전의 등불이 켜졌다.',
      },
    ];
    const workContent = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '황궁 연대기',
      description: '네이티브 작품 에셋 파이프라인 검증',
      work: baseWork,
    });

    const cecilia = createEntity(store, workContent.id, {
      kind: 'character',
      name: '세실리아',
      slug: 'cecilia',
      summaryMd: '제1황녀',
    }).entity;

    const themeCreated = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'theme',
      model: {
        ...emptyTheme(),
        title: '황궁 양피지 테마',
        description: '에이전트 테마 에셋 업로드 검증',
      },
    });
    expect(themeCreated.isError, JSON.stringify(themeCreated.value)).toBe(false);
    const customTheme = { id: String(themeCreated.value.id) };

    // 1) Upload work-image via data URI with meaningful slug + portrait + visualAsset entity slug resolution
    const imgUpload = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-image',
      contentId: workContent.id,
      assetId: 'cecilia_smile',
      title: '세실리아 미소',
      setAsPortrait: true,
      visualAsset: {
        role: 'portrait',
        entityId: 'cecilia',
        outfitId: 'royal',
        expression: 'smile',
      },
      base64: `data:image/png;base64,${TINY_PNG_BASE64}`,
    });
    expect(imgUpload.isError, JSON.stringify(imgUpload.value)).toBe(false);
    expect(imgUpload.value).toMatchObject({
      assetKind: 'work-image',
      contentId: workContent.id,
      imageId: 'cecilia_smile',
      isPortrait: true,
    });

    // Wire opening card coverImageId and entity projection to cecilia_smile before testing cascade rename
    const wireOpeningCard = await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: workContent.id,
      changes: [
        {
          op: 'set',
          path: '/openings/op-main/card',
          value: { coverImageId: 'cecilia_smile', summary: '첫 만남' },
        },
        {
          op: 'set',
          path: `/entities/cecilia/projection`,
          value: {
            illustration: { referenceImageId: 'cecilia_smile' },
            storyUi: { assetAliases: [{ alias: '세실리아_미소', imageId: 'cecilia_smile' }] },
          },
        },
      ],
    });
    expect(wireOpeningCard.isError, JSON.stringify(wireOpeningCard.value)).toBe(false);

    // 2) Upload work-font via staged uploadId
    const fontBytes = buildMinimalWoff2Bytes(0x31);
    const stagedFont = await storeUpload(store.path, Readable.from([fontBytes]), fontBytes.length);
    const fontUpload = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-font',
      contentId: workContent.id,
      assetId: 'crimson_serif',
      title: '크림슨 세리프',
      family: 'Crimson Serif',
      uploadId: stagedFont.uploadId,
    });
    expect(fontUpload.isError, JSON.stringify(fontUpload.value)).toBe(false);
    expect(fontUpload.value).toMatchObject({
      assetKind: 'work-font',
      fontId: 'crimson_serif',
      family: 'Crimson Serif',
      mime: 'font/woff2',
    });

    // 3) Upload work-audio via base64 and wire directly into BGM theme pool 'night'
    const audioUpload = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-audio',
      contentId: workContent.id,
      assetId: 'moonlight_bgm',
      title: '달빛 야상곡',
      audioKind: 'bgm',
      themeId: 'night',
      themeLabel: '달밤 테마',
      crossfadeMs: 1600,
      base64: buildMinimalMp3Bytes('moonlight').toString('base64'),
    });
    expect(audioUpload.isError, JSON.stringify(audioUpload.value)).toBe(false);
    expect(audioUpload.value).toMatchObject({
      assetKind: 'work-audio',
      trackId: 'moonlight_bgm',
      audioKind: 'bgm',
      themeId: 'night',
      mime: 'audio/mpeg',
    });

    // Upload a second unreferenced SFX track to test pruneUnused later
    const unusedSfx = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-audio',
      contentId: workContent.id,
      assetId: 'unused_bell',
      audioKind: 'sfx',
      base64: buildMinimalMp3Bytes('unused-bell-sfx').toString('base64'),
    });
    expect(unusedSfx.isError).toBe(false);

    // 4) Upload theme-asset directly into customTheme over MCP
    const themeAssetUpload = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'theme-asset',
      themeId: customTheme.id,
      assetName: 'parchment_bg',
      base64: TINY_PNG_BASE64,
    });
    expect(themeAssetUpload.isError, JSON.stringify(themeAssetUpload.value)).toBe(false);
    expect(themeAssetUpload.value).toMatchObject({
      assetKind: 'theme-asset',
      themeAssetKind: 'image',
      themeId: customTheme.id,
      assetName: 'parchment-bg',
    });
    expect(String(themeAssetUpload.value.cssUrl)).toContain('/api/theme-assets/');

    // 5) Local base64 font upload in settings_manage(presentation_save) works over MCP while HTTPS url stays blocked
    const globalFontSave = await callMcp(store, 'settings_manage', {
      action: 'presentation_save',
      kind: 'font',
      title: '황실 본문체',
      base64: buildMinimalWoff2Bytes(0x55).toString('base64'),
    });
    expect(globalFontSave.isError, JSON.stringify(globalFontSave.value)).toBe(false);
    expect(globalFontSave.value.title).toBe('황실 본문체');

    const remoteFontBlocked = await callMcp(store, 'settings_manage', {
      action: 'presentation_save',
      kind: 'font',
      title: '원격 폰트',
      url: 'https://example.com/font.woff2',
    });
    expect(remoteFontBlocked.isError).toBe(true);

    // 6) NativeWork image_metadata rename cascades across portrait, visuals.assets, openings[].card.coverImageId, and entity projection
    const renameRes = await callMcp(store, 'resource_save', {
      action: 'image_metadata',
      id: workContent.id,
      updates: [
        {
          imageId: 'cecilia_smile',
          newImageId: 'cecilia_royal_smile',
          title: '세실리아 황실 미소',
          description: '만월전 연회복 초상',
        },
      ],
    });
    expect(renameRes.isError, JSON.stringify(renameRes.value)).toBe(false);

    const afterRename = store.product.stored('content', workContent.id) as NativeWorkContent;
    expect(isNativeWorkContent(afterRename)).toBe(true);
    expect(afterRename.work.portraitImageId).toBe('cecilia_royal_smile');
    expect(afterRename.work.visuals?.assets?.cecilia_royal_smile?.entityId).toBe(cecilia.id);
    expect(afterRename.work.openings[0]?.card?.coverImageId).toBe('cecilia_royal_smile');
    const graphAfterRename = readNarrativeGraph(store.db, workContent.id);
    const ceciliaAfter = graphAfterRename.entities.find((e) => e.id === cecilia.id);
    expect(ceciliaAfter?.projection.illustration?.referenceImageId).toBe('cecilia_royal_smile');
    expect(ceciliaAfter?.projection.storyUi?.assetAliases?.[0]?.imageId).toBe(
      'cecilia_royal_smile'
    );

    // 7) resource_patch supports /images/<id>, /views, /audio/tracks/<id>, and /presentation/css/readerCss
    const patchMedia = await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: workContent.id,
      changes: [
        {
          op: 'set',
          path: '/images/cecilia_royal_smile/description',
          value: '패치된 연회복 초상 설명',
        },
        {
          op: 'insert',
          path: '/views/-',
          value: {
            tag: 'quest-card',
            title: '임무 카드',
            htmlTemplate: '<section class="quest"><h4>{{title}}</h4><slot></slot></section>',
            css: '.quest { padding: 12px; border: 1px solid var(--border); }',
            props: [{ name: 'title', type: 'string' }],
            slots: [{ name: 'default', translatable: true }],
          },
        },
        {
          op: 'set',
          path: '/audio/tracks/moonlight_bgm/volume',
          value: 0.75,
        },
        {
          op: 'set',
          path: '/presentation/css/readerCss',
          value: '.prose { letter-spacing: -0.01em; }',
        },
      ],
    });
    expect(patchMedia.isError, JSON.stringify(patchMedia.value)).toBe(false);
    const afterPatch = store.product.stored('content', workContent.id) as NativeWorkContent;
    expect(afterPatch.work.views?.map((v) => v.tag)).toEqual(['quest-card']);
    expect(afterPatch.work.audio?.tracks?.find((t) => t.id === 'moonlight_bgm')?.volume).toBe(0.75);
    expect(afterPatch.work.presentation?.css?.readerCss).toContain('letter-spacing');

    // 8) asset_delete honors mcpAllowDelete gate and supports pruneUnused
    const blockedDelete = await callMcp(store, 'resource_save', {
      action: 'asset_delete',
      assetKind: 'work-audio',
      contentId: workContent.id,
      pruneUnused: true,
    });
    expect(blockedDelete.isError).toBe(true);
    expect(blockedDelete.value.code).toBe('MCP_DELETE_DISABLED');

    updateAgentPermissions(store, { mcpAllowDelete: true });
    // Reference crimson_serif in CSS so pruneUnused preserves crimson_serif and moonlight_bgm (in 'night' theme), while pruning unused_bell
    await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: workContent.id,
      changes: [
        {
          op: 'set',
          path: '/presentation/css/readerCss',
          value: ".prose { font-family: 'Crimson Serif', serif; }",
        },
      ],
    });
    const prunedAudio = await callMcp(store, 'resource_save', {
      action: 'asset_delete',
      assetKind: 'work-audio',
      contentId: workContent.id,
      pruneUnused: true,
    });
    expect(prunedAudio.isError, JSON.stringify(prunedAudio.value)).toBe(false);
    expect(prunedAudio.value.removedTracks).toEqual(['unused_bell']);
    const afterPrune = store.product.stored('content', workContent.id) as NativeWorkContent;
    expect(afterPrune.work.audio?.tracks?.map((t) => t.id)).toEqual(['moonlight_bgm']);

    // 9) ACP image_studio save supports optional expectedRevision, new slug imageId on package-image, and theme-asset targetKind
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const airlockPaths = {
      brainDir: join(dir, 'brain'),
      stagedImagesDir: join(dir, 'staged'),
    } as never;
    const sessionBrain = join(dir, 'brain', sessionId);
    mkdirSync(sessionBrain, { recursive: true });
    const generatedPath = join(sessionBrain, 'generated.png');
    writeFileSync(generatedPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

    const acpPorts = {
      ...createMcpPorts(store),
      services: {
        imageAirlock: {
          stage: (input: StageUimoriImageInput) =>
            stageUimoriImageForAcp(store, airlockPaths, sessionId, input),
          preview: (input: { path: string; caption?: string }) =>
            previewAcpImage(airlockPaths, sessionId, input),
          save: (input: SaveAcpImageInput) =>
            saveAcpImageToUimori(store, airlockPaths, sessionId, input, {
              chatChanged: () => {},
            }),
        },
      },
    };
    const savePkgImg = await executeAcpMcpTool(
      'image_studio',
      {
        action: 'save',
        path: generatedPath,
        targetKind: 'package-image',
        contentId: workContent.id,
        imageId: 'courtyard_banner',
        title: '중정 배너',
      },
      acpPorts
    );
    expect(savePkgImg.isError).not.toBe(true);
    const parsedPkgImg = JSON.parse(
      savePkgImg.content[0]!.type === 'text' ? savePkgImg.content[0]!.text : '{}'
    );
    expect(parsedPkgImg.imageId).toBe('courtyard_banner');

    const saveThemeImg = await executeAcpMcpTool(
      'image_studio',
      {
        action: 'save',
        path: generatedPath,
        targetKind: 'theme-asset',
        themeId: customTheme.id,
        assetName: 'header_crest',
      },
      acpPorts
    );
    expect(saveThemeImg.isError).not.toBe(true);
    const parsedThemeImg = JSON.parse(
      saveThemeImg.content[0]!.type === 'text' ? saveThemeImg.content[0]!.text : '{}'
    );
    expect(parsedThemeImg).toMatchObject({
      targetKind: 'theme-asset',
      themeId: customTheme.id,
      assetName: 'header-crest',
    });
  });

  test('2. single-call resource_save creates NativeWork body + narrativeGraph + custom views atomically, protects embedded media assets, and supports atomic body+graph undo', async () => {
    const { store } = createTestStore();

    const created = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'content',
      model: {
        format: NATIVE_WORK_FORMAT,
        title: '단일 호출 창작 세계',
        description: '본문 + 서사 그래프 + 커스텀 뷰 원샷 생성',
        work: {
          premiseMd: '별빛이 내리는 황성에서 벌어지는 비밀 연대기.',
          worldMd: '제국 수도 아르카디아.',
          protagonistIds: ['cecilia'],
          defaultLocationId: 'manwol-hall',
          views: [
            {
              tag: 'status-chip',
              title: '상태 칩',
              htmlTemplate: '<span class="chip">{{label}}: <strong><slot></slot></strong></span>',
              css: '.chip { display: inline-flex; gap: 4px; }',
              props: [{ name: 'label', type: 'string' }],
              slots: [{ name: 'default', translatable: true }],
            },
          ],
          openings: [
            {
              id: 'op-1',
              title: '개막',
              textMd:
                '<ui:status-chip label="장소">만월전</ui:status-chip>\n\n세실리아가 레온을 맞이했다.',
              staging: {
                presentIds: ['cecilia', 'leon'],
                locationId: 'manwol-hall',
              },
            },
          ],
        },
        entities: [
          {
            slug: 'cecilia',
            kind: 'character',
            name: '세실리아',
            summaryMd: '제국의 황녀',
          },
          {
            slug: 'leon',
            kind: 'character',
            name: '레온',
            summaryMd: '호위 기사',
          },
          {
            slug: 'manwol-hall',
            kind: 'location',
            name: '만월전',
            summaryMd: '달빛이 비치는 황궁 별전',
          },
        ],
        relations: [
          {
            id: 'rel_trust',
            fromEntityId: 'cecilia',
            toEntityId: 'leon',
            relationKind: '비밀 서약',
            summaryMd: '어린 시절부터 맹세한 절대 신임',
            visibility: 'known-by',
            epistemicId: 'imperial-seal-secret',
          },
        ],
        voiceSeeds: [
          {
            id: 'vs_cecilia',
            entityId: 'cecilia',
            title: '황실 독대 어조',
            channel: 'dialogue',
            visibility: {
              kind: 'known-by',
              entityIds: ['cecilia'],
            },
            textMd: '품위 있고 절제된 경어체로 말한다.',
          },
        ],
        epistemics: [
          {
            slug: 'imperial-seal-secret',
            title: '옥새의 진짜 행방',
            truthMd: '옥새는 만월전 바닥 아래 봉인되어 있다.',
            holders: [
              {
                holderEntityId: 'cecilia',
                state: 'knows',
                perceivedMd: '어머니에게 직접 전해 들었다.',
              },
              {
                holderEntityId: 'leon',
                state: 'unaware',
              },
            ],
          },
        ],
      },
    });

    expect(created.isError, JSON.stringify(created.value)).toBe(false);
    const savedId = String(created.value.id);
    const savedContent = store.product.stored('content', savedId) as NativeWorkContent;
    const graph = readNarrativeGraph(store.db, savedId);

    expect(graph.entities).toHaveLength(3);
    const cecilia = graph.entities.find((e) => e.slug === 'cecilia')!;
    const leon = graph.entities.find((e) => e.slug === 'leon')!;
    const hall = graph.entities.find((e) => e.slug === 'manwol-hall')!;
    const sealSecret = graph.epistemics.find((e) => e.slug === 'imperial-seal-secret')!;

    // Slugs inside work body, relations, and voiceSeeds resolved to canonical entity/epistemic IDs
    expect(savedContent.work.protagonistIds).toEqual([cecilia.id]);
    expect(savedContent.work.defaultLocationId).toBe(hall.id);
    expect(savedContent.work.openings[0]?.staging?.presentIds).toEqual([cecilia.id, leon.id]);
    expect(savedContent.work.openings[0]?.staging?.locationId).toBe(hall.id);
    expect(savedContent.work.views?.map((v) => v.tag)).toEqual(['status-chip']);
    expect(graph.relations[0]?.epistemicId).toBe(sealSecret.id);
    expect(graph.voiceSeeds[0]?.visibility).toEqual({
      kind: 'known-by',
      entityIds: [cecilia.id],
    });
    expect(graph.epistemics[0]?.holders).toHaveLength(2);

    // Attach an audio asset, then confirm accidental empty save is blocked with 409 RESOURCE_SAVE_WOULD_DROP_ASSETS
    const audioUp = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-audio',
      contentId: savedId,
      assetId: 'seal_theme',
      base64: buildMinimalMp3Bytes('seal').toString('base64'),
    });
    expect(audioUp.isError).toBe(false);

    const dropAttempt = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'content',
      id: savedId,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '실수로 빈 오디오 덮어쓰기',
        description: '',
        work: createEmptyNativeWork(),
      },
    });
    expect(dropAttempt.isError).toBe(true);
    expect(dropAttempt.value.code).toBe('RESOURCE_SAVE_WOULD_DROP_ASSETS');

    // Update work + graph via resource_save(narrativeGraph) keeping audio, then undo both atomically
    const withAudio = store.product.stored('content', savedId) as NativeWorkContent;
    const preUndoRevision = withAudio.revision;
    const updated = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'content',
      id: savedId,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '제2막 개정판',
        description: withAudio.description,
        work: {
          ...withAudio.work,
          premiseMd: '개정된 줄거리',
          protagonistIds: [],
          defaultLocationId: null,
          openings: [
            {
              id: 'op-1',
              title: '개막',
              textMd: '개정된 개막.',
            },
          ],
        },
      },
      narrativeGraph: {
        entities: [
          { slug: 'cecilia', kind: 'character', name: '세실리아(개정)', summaryMd: '여제' },
        ],
        relations: [],
        voiceSeeds: [],
        epistemics: [],
      },
    });
    expect(updated.isError, JSON.stringify(updated.value)).toBe(false);
    expect(readNarrativeGraph(store.db, savedId).entities).toHaveLength(1);

    const undone = await callMcp(store, 'resource_save', {
      action: 'undo',
      kind: 'content',
      id: savedId,
    });
    expect(undone.isError, JSON.stringify(undone.value)).toBe(false);
    const restoredContent = store.product.stored('content', savedId) as NativeWorkContent;
    const restoredGraph = readNarrativeGraph(store.db, savedId);
    expect(restoredContent.title).toBe('단일 호출 창작 세계');
    expect(restoredContent.revision).toBeGreaterThan(preUndoRevision);
    expect(restoredGraph.entities).toHaveLength(3);
    expect(restoredGraph.epistemics).toHaveLength(1);
  });

  test('3. context_notes supports optional expectedRevision, root & off-head branch notes, work_controls_*, work_state_*, $0 narrative_eyes on active & inactive branches, and handover_apply', async () => {
    const { store } = createTestStore();

    const baseWork = createEmptyNativeWork();
    baseWork.controls = [
      {
        id: 'tension',
        label: '긴장도',
        type: 'select',
        options: [
          { id: 'calm', label: '평온' },
          { id: 'high', label: '고조' },
        ],
        default: 'calm',
      },
      {
        id: 'chapter',
        label: '장',
        type: 'text',
        default: '1장',
      },
    ];
    const nativeContent = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '분기 시야 연대기',
      description: '시야 및 분기 상태 도구 검증',
      work: baseWork,
    });
    const cecilia = createEntity(store, nativeContent.id, {
      kind: 'character',
      name: '세실리아',
      slug: 'cecilia',
      aliases: ['황녀님'],
      summaryMd: '주인공 황녀',
    }).entity;
    const leon = createEntity(store, nativeContent.id, {
      kind: 'character',
      name: '레온',
      slug: 'leon',
      summaryMd: '근위대장',
    }).entity;
    const secret = createEpistemic(store, nativeContent.id, {
      slug: 'dagger-truth',
      title: '은장도의 주인',
      truthMd: '은장도는 재상이 심어 둔 암살구다.',
    }).epistemic;
    upsertEpistemicHolder(store, nativeContent.id, secret.id, cecilia.id, {
      state: 'knows',
      perceivedMd: '암살자의 품에서 재상의 인장을 확인했다.',
    });

    const createdChat = createChat(store, {
      title: '분기 시야 테스트방',
      botId: nativeContent.id,
    }).chat;
    const chatId = createdChat.id;
    const s1Append = await callMcp(store, 'story_edit', {
      action: 'append',
      chatId,
      requestText: '1장 시작',
      text: '세실리아와 레온이 정원에 섰다.',
    });
    expect(s1Append.isError, JSON.stringify(s1Append.value)).toBe(false);
    const s1 = { id: String(s1Append.value.sourceId) };

    const s2aAppend = await callMcp(store, 'story_edit', {
      action: 'append',
      chatId,
      parentRevision: s1.id,
      requestText: 'A 분기',
      text: 'A 분기: 평온한 다과회가 이어졌다.',
    });
    expect(s2aAppend.isError, JSON.stringify(s2aAppend.value)).toBe(false);
    const s2a = { id: String(s2aAppend.value.sourceId) };

    // Append inactive branch s2b off s1 (advanceHead: false keeps active head at s2a!), where Leon suspects the secret in the ledger!
    const s2bAppend = await callMcp(store, 'story_edit', {
      action: 'append',
      chatId,
      parentRevision: s1.id,
      advanceHead: false,
      requestText: 'B 분기',
      text: 'B 분기: 레온이 은장도의 인장을 눈치챘다.',
    });
    expect(s2bAppend.isError, JSON.stringify(s2bAppend.value)).toBe(false);
    const s2b = { id: String(s2bAppend.value.sourceId) };
    const ledgerWriteB = await callMcp(store, 'context_notes', {
      action: 'ledger_write',
      chatId,
      sourceId: s2b.id,
      status: 'confirmed',
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: leon.id,
        state: 'suspects',
        perceivedMd: 'B 분기에서 은장도에 찍힌 재상 가문의 문양을 의심한다.',
      },
    });
    expect(ledgerWriteB.isError, JSON.stringify(ledgerWriteB.value)).toBe(false);

    // 1) notes_write without expectedRevision, plus atRevision: null (root) and atRevision: s2b.id (inactive branch)
    const rootNote = await callMcp(store, 'context_notes', {
      action: 'notes_write',
      chatId,
      atRevision: null,
      text: '채팅 루트 공통 작가 노트',
    });
    expect(rootNote.isError, JSON.stringify(rootNote.value)).toBe(false);

    const branchBNote = await callMcp(store, 'context_notes', {
      action: 'notes_write',
      chatId,
      atRevision: s2b.id,
      text: 'B 분기 전용 비밀 폭로 노트',
    });
    expect(branchBNote.isError, JSON.stringify(branchBNote.value)).toBe(false);

    const readActive = await callMcp(store, 'context_notes', {
      action: 'read',
      chatId,
      sections: ['notes'],
    });
    expect(readActive.value.notes.map((n: { text: string }) => n.text)).toEqual([
      '채팅 루트 공통 작가 노트',
    ]);

    const readBranchB = await callMcp(store, 'context_notes', {
      action: 'read',
      chatId,
      atSourceId: s2b.id,
      sections: ['notes'],
    });
    expect(readBranchB.value.notes.map((n: { text: string }) => n.text)).toEqual([
      '채팅 루트 공통 작가 노트',
      'B 분기 전용 비밀 폭로 노트',
    ]);

    // 2) guide_update without expectedRevision
    const guideUp = await callMcp(store, 'context_notes', {
      action: 'guide_update',
      chatId,
      changes: { enabled: true, work: '분기 시야 연대기' },
    });
    expect(guideUp.isError, JSON.stringify(guideUp.value)).toBe(false);

    // 3) work_controls_update partial merge without expectedRevision + work_controls_read
    const ctrlUp = await callMcp(store, 'context_notes', {
      action: 'work_controls_update',
      chatId,
      values: { tension: 'high' },
    });
    expect(ctrlUp.isError, JSON.stringify(ctrlUp.value)).toBe(false);
    expect(ctrlUp.value.values).toEqual({ tension: 'high', chapter: '1장' });

    const ctrlRead = await callMcp(store, 'context_notes', {
      action: 'work_controls_read',
      chatId,
    });
    expect(ctrlRead.value.values).toEqual({ tension: 'high', chapter: '1장' });

    // 4) work_state_apply & work_state_read isolated per branch
    const stateA = await callMcp(store, 'context_notes', {
      action: 'work_state_apply',
      chatId,
      sourceId: s2a.id,
      operations: [
        { op: 'set', key: 'teaParty', value: true },
        { op: 'inc', key: 'trust', delta: 2 },
      ],
    });
    expect(stateA.isError, JSON.stringify(stateA.value)).toBe(false);
    expect(stateA.value.workState).toEqual({ teaParty: true, trust: 2 });

    const stateReadB = await callMcp(store, 'context_notes', {
      action: 'work_state_read',
      chatId,
      sourceId: s2b.id,
    });
    expect(stateReadB.value.workState).toEqual({});

    // 5) $0 narrative_eyes by Korean name & slug on active branch (s2a) vs inactive branch (s2b)
    const attemptsBefore = (
      store.db.prepare('SELECT COUNT(*) AS cnt FROM attempts').get() as { cnt: number }
    ).cnt;

    const ceciliaEyes = await callMcp(store, 'context_notes', {
      action: 'narrative_eyes',
      chatId,
      entityId: '세실리아',
    });
    expect(ceciliaEyes.isError, JSON.stringify(ceciliaEyes.value)).toBe(false);
    expect(ceciliaEyes.value.entityId).toBe(cecilia.id);
    expect(ceciliaEyes.value.hiddenSecretCount).toBe(0);

    const leonEyesActive = await callMcp(store, 'context_notes', {
      action: 'narrative_eyes',
      chatId,
      entityId: 'leon',
    });
    expect(leonEyesActive.isError, JSON.stringify(leonEyesActive.value)).toBe(false);
    expect(leonEyesActive.value.hiddenSecretCount).toBe(1);
    expect(leonEyesActive.value.beliefs).toHaveLength(0);

    const leonEyesBranchB = await callMcp(store, 'context_notes', {
      action: 'narrative_eyes',
      chatId,
      entityId: 'leon',
      atSourceId: s2b.id,
    });
    expect(leonEyesBranchB.isError, JSON.stringify(leonEyesBranchB.value)).toBe(false);
    expect(leonEyesBranchB.value.beliefs).toHaveLength(1);
    expect(leonEyesBranchB.value.beliefs[0]?.perceivedMd).toContain('재상 가문의 문양');

    const attemptsAfter = (
      store.db.prepare('SELECT COUNT(*) AS cnt FROM attempts').get() as { cnt: number }
    ).cnt;
    expect(attemptsAfter).toBe(attemptsBefore);

    // 6) ledger_read cumulative replay on inactive branch s2b
    const ledgerB = await callMcp(store, 'context_notes', {
      action: 'ledger_read',
      chatId,
      atSourceId: s2b.id,
    });
    expect(ledgerB.isError).toBe(false);
    expect(ledgerB.value.events).toHaveLength(1);

    // 7) variables_update without expectedRevision & handover_apply on a Risu bot chat
    const risuBot = store.product.content(fixtureBotInput('모험 길드 봇', '리수 호환 봇'));
    const risuChat = createChat(store, {
      title: '1화 모험',
      botId: risuBot.id,
    }).chat;
    completedSource(store, risuChat.id, '모험이 시작되었다.');

    const varUp = await callMcp(store, 'context_notes', {
      action: 'variables_update',
      chatId: risuChat.id,
      set: { gold: '150', rank: 'silver' },
    });
    expect(varUp.isError, JSON.stringify(varUp.value)).toBe(false);
    expect(varUp.value.set).toEqual(['gold', 'rank']);
    const varRead = await callMcp(store, 'context_notes', {
      action: 'variables_read',
      chatId: risuChat.id,
    });
    expect(varRead.value.variables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'gold', value: '150' }),
        expect.objectContaining({ name: 'rank', value: 'silver' }),
      ])
    );

    const handover = await callMcp(store, 'context_notes', {
      action: 'handover_apply',
      chatId: risuChat.id,
      handoverMode: 'spinoff-bot',
      spinoffTitle: '모험 길드 봇 - 2부',
      chatTitle: '2화 왕도 편',
      firstMessage: '왕도의 성문이 열렸다.',
      loreEntries: [
        {
          name: '1부 결산',
          keys: ['길드', '은등급'],
          content: '주인공은 1부에서 은등급으로 승급했다.',
          constant: true,
        },
      ],
    });
    expect(handover.isError, JSON.stringify(handover.value)).toBe(false);
    expect(handover.value.mode).toBe('spinoff-bot');
    expect(handover.value.chat.id).toBeTruthy();
  });

  test('4. db_query exposes all 18 read-only author views (including inactive branches, secrets, ledger & checkpoints) while confining base tables, and ACP task_control(scene_request) forwards inline turnDirection/readScope', async () => {
    const { store } = createTestStore();

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'SQL 뷰 검증 작품',
      description: '18개 뷰 검증',
      work: createEmptyNativeWork(),
    });
    const hiddenWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '숨김 작품',
      description: 'library_hidden',
      work: createEmptyNativeWork(),
    });
    const eHidden = createEntity(store, hiddenWork.id, {
      kind: 'character',
      name: '비공개 인물',
      slug: 'hidden-char',
    }).entity;
    const epHidden = createEpistemic(store, hiddenWork.id, {
      slug: 'hidden-secret',
      title: '숨겨진 비밀',
      truthMd: '노출 금지',
    }).epistemic;
    upsertEpistemicHolder(store, hiddenWork.id, epHidden.id, eHidden.id, {
      state: 'knows',
    });
    store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(hiddenWork.id);

    const e1 = createEntity(store, work.id, {
      kind: 'character',
      name: '아리아',
      slug: 'aria',
    }).entity;
    const loc1 = createEntity(store, work.id, {
      kind: 'location',
      name: '북쪽 탑',
      slug: 'north-tower',
    }).entity;
    const epVis = createEpistemic(store, work.id, {
      slug: 'crown-cipher',
      title: '왕관 암호',
      truthMd: '북쪽 탑의 별자리다.',
    }).epistemic;
    upsertEpistemicHolder(store, work.id, epVis.id, e1.id, {
      state: 'suspects',
      perceivedMd: '별자리와 관련이 있다고 의심한다.',
    });

    const chat = createChat(store, { title: '뷰 테스트 채팅', botId: work.id }).chat;
    const s1Res = await callMcp(store, 'story_edit', {
      action: 'append',
      chatId: chat.id,
      requestText: '장면 1',
      text: '첫 장면',
    });
    const s1 = { id: String(s1Res.value.sourceId) };
    const s2ActiveRes = await callMcp(store, 'story_edit', {
      action: 'append',
      chatId: chat.id,
      parentRevision: s1.id,
      requestText: '장면 2A',
      text: '활성 분기 장면',
    });
    const s2Active = { id: String(s2ActiveRes.value.sourceId) };
    const s2InactiveRes = await callMcp(store, 'story_edit', {
      action: 'append',
      chatId: chat.id,
      parentRevision: s1.id,
      advanceHead: false,
      requestText: '장면 2B',
      text: '비활성 분기 장면',
    });
    const s2Inactive = { id: String(s2InactiveRes.value.sourceId) };

    await callMcp(store, 'context_notes', {
      action: 'work_state_apply',
      chatId: chat.id,
      sourceId: s2Active.id,
      operations: [{ op: 'set', key: 'flag', value: 'active-flag' }],
    });
    const frameUp = await callMcp(store, 'context_notes', {
      action: 'frame_update',
      chatId: chat.id,
      direction: { locationId: loc1.id },
    });
    expect(frameUp.isError, JSON.stringify(frameUp.value)).toBe(false);
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2Active.id,
      origin: 'writer',
      status: 'confirmed',
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'world',
        locationId: loc1.id,
        textMd: '북쪽 탑의 봉인이 풀렸다.',
      },
    });

    // Query inactive & active scenes via agent_messages
    const msgRows = executeDbQuery(store.path, {
      sql: 'SELECT id, active_branch, scene_number, parent_revision FROM agent_messages WHERE chat_id = ? ORDER BY active_branch DESC, scene_number ASC',
      params: [chat.id],
    }) as { rows: Record<string, unknown>[] };
    expect(msgRows.rows).toHaveLength(3);
    expect(msgRows.rows.find((r) => r.id === s2Active.id)).toMatchObject({
      active_branch: 1,
      scene_number: 2,
      parent_revision: s1.id,
    });
    expect(msgRows.rows.find((r) => r.id === s2Inactive.id)).toMatchObject({
      active_branch: 0,
      scene_number: null,
      parent_revision: s1.id,
    });

    // Epistemics & holders exclude library_hidden works
    const epRows = executeDbQuery(store.path, {
      sql: 'SELECT e.slug, h.state FROM agent_narrative_epistemics e JOIN agent_narrative_epistemic_holders h ON h.epistemic_id = e.id',
    }) as { rows: Record<string, unknown>[] };
    expect(epRows.rows).toEqual([{ slug: 'crown-cipher', state: 'suspects' }]);

    // Ledger, turn frames, and scene checkpoints views all resolve cleanly
    const ledgerRows = executeDbQuery(store.path, {
      sql: 'SELECT origin, kind FROM agent_narrative_ledger WHERE chat_id = ?',
      params: [chat.id],
    }) as { rows: Record<string, unknown>[] };
    expect(ledgerRows.rows).toEqual([{ origin: 'writer', kind: 'fact' }]);

    const frameRows = executeDbQuery(store.path, {
      sql: 'SELECT revision FROM agent_turn_frames WHERE chat_id = ?',
      params: [chat.id],
    }) as { rows: Record<string, unknown>[] };
    expect(frameRows.rows).toEqual([{ revision: 1 }]);

    const cpRows = executeDbQuery(store.path, {
      sql: 'SELECT source_id, work_state_json FROM agent_scene_checkpoints WHERE chat_id = ? AND source_id = ?',
      params: [chat.id, s2Active.id],
    }) as { rows: Record<string, unknown>[] };
    expect(cpRows.rows).toHaveLength(1);
    expect(String(cpRows.rows[0]?.work_state_json)).toContain('active-flag');

    // Direct base tables remain denied by SQLite authorizer
    for (const forbidden of [
      'SELECT * FROM scene_checkpoints',
      'SELECT * FROM narrative_epistemics',
      'SELECT * FROM credentials',
      'SELECT * FROM app_metadata',
    ]) {
      expect(() => executeDbQuery(store.path, { sql: forbidden })).toThrow(/prohibited/i);
    }

    // MCP schema prunes ACP-only scene_request params & blocks execution on MCP
    const mcpTaskSchema = mcpToolDefinitions().find((t) => t.name === 'task_control')!
      .inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(mcpTaskSchema.properties.turnDirection).toBeUndefined();
    expect(mcpTaskSchema.properties.readScope).toBeUndefined();

    const mcpSceneAttempt = await callMcp(store, 'task_control', {
      action: 'scene_request',
      chatId: chat.id,
      request: '외부 MCP 유료 생성 차단 확인',
    });
    expect(mcpSceneAttempt.isError).toBe(true);

    // ACP task_control(scene_request) auto-fills revisions and forwards inline turnDirection & readScope into RunSnapshot
    let capturedSnapshot: Record<string, unknown> | undefined;
    const acpSceneRes = await executeAcpMcpTool(
      'task_control',
      {
        action: 'scene_request',
        chatId: chat.id,
        request: '인라인 연출 지시로 다음 장면 집필',
        turnDirection: {
          includeIds: [e1.id],
          locationId: loc1.id,
          situationTags: ['night'],
        },
        readScope: {
          writeParentRevision: s2Active.id,
          readThroughRevision: s1.id,
          mode: 'flashback',
        },
      },
      {
        ...createMcpPorts(store),
        services: {
          story: {
            requireRunModel: (snapshot) => {
              capturedSnapshot = snapshot as unknown as Record<string, unknown>;
            },
            requireTranslationModel: () => {},
            started: () => {},
          },
        },
      }
    );
    expect(
      acpSceneRes.isError,
      acpSceneRes.content[0]?.type === 'text' ? acpSceneRes.content[0].text : ''
    ).not.toBe(true);
    expect(capturedSnapshot).toMatchObject({
      chatId: chat.id,
      parentRevision: s2Active.id,
      turnDirection: {
        includeIds: [e1.id],
        locationId: loc1.id,
        situationTags: ['night'],
      },
      readScope: {
        writeParentRevision: s2Active.id,
        readThroughRevision: s1.id,
        mode: 'flashback',
      },
    });
    expect(
      (capturedSnapshot?.history as { revision: string }[] | undefined)?.map((h) => h.revision)
    ).toEqual([s1.id]);
  });

  test('5. adversarial audit regressions: blocks /audio root set bypass (P0-1), preserves --theme-* CSS var assets (P1-1), preserves projections across rename+undo (P1-2), inherits graph UUIDs by slug & supports Risu hybrid create (P1-3), cleans focusIndex & followUpThemeIds (P1-4), isolates null root & rejects off-branch flashback scene_request (P1-5), and resolves visualAsset visibility slugs (P2-1)', async () => {
    const { store } = createTestStore();

    // [P1-3b] Single-call legacy Risu hybrid bot + narrativeGraph creation does not crash
    const hybridCreated = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'content',
      model: {
        ...fixtureBotInput('하이브리드 리수 봇', '단일 호출 그래프 동시 생성'),
        entities: [{ slug: 'keeper', kind: 'character', name: '등대지기', summaryMd: '수호자' }],
      },
    });
    expect(hybridCreated.isError, JSON.stringify(hybridCreated.value)).toBe(false);
    expect(readNarrativeGraph(store.db, String(hybridCreated.value.id)).entities).toHaveLength(1);

    // Create NativeWork with entities + epistemic via single-call resource_save
    const created = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'content',
      model: {
        format: NATIVE_WORK_FORMAT,
        title: '감사 회귀 작품',
        work: {
          premiseMd: '전제',
          protagonistIds: ['cecilia'],
          openings: [{ id: 'op-1', title: '1장', textMd: '시작' }],
        },
        entities: [
          { slug: 'cecilia', kind: 'character', name: '세실리아', summaryMd: '황녀' },
          { slug: 'leon', kind: 'character', name: '레온', summaryMd: '기사' },
        ],
        voiceSeeds: [
          {
            id: 'vs_night_only',
            entityId: 'cecilia',
            title: '심야 밀담',
            channel: 'dialogue',
            situationTags: ['midnight-secret-tag'],
            textMd: '밤에만 쓰는 비밀 어조',
          },
        ],
        epistemics: [
          {
            slug: 'seal-secret',
            title: '옥새 비밀',
            truthMd: '진실',
            holders: [{ holderEntityId: 'cecilia', state: 'knows' }],
          },
        ],
      },
    });
    expect(created.isError, JSON.stringify(created.value)).toBe(false);
    const workId = String(created.value.id);
    const initialGraph = readNarrativeGraph(store.db, workId);
    const origCeciliaId = initialGraph.entities.find((e) => e.slug === 'cecilia')!.id;
    const origSealId = initialGraph.epistemics.find((e) => e.slug === 'seal-secret')!.id;

    // [P1-3a] Updating graph via resource_save using slugs (omitting id) inherits existing UUIDs & keeps protagonistIds intact
    const currentBeforeUpdate = store.product.stored('content', workId) as NativeWorkContent;
    const slugUpdated = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'content',
      id: workId,
      model: {
        format: NATIVE_WORK_FORMAT,
        title: '감사 회귀 작품',
        work: currentBeforeUpdate.work,
      },
      narrativeGraph: {
        entities: [
          { slug: 'cecilia', kind: 'character', name: '세실리아(갱신)', summaryMd: '여제' },
          { slug: 'leon', kind: 'character', name: '레온', summaryMd: '기사' },
        ],
        voiceSeeds: initialGraph.voiceSeeds,
        epistemics: [
          {
            slug: 'seal-secret',
            title: '옥새 비밀(갱신)',
            truthMd: '진실',
            holders: [{ holderEntityId: 'cecilia', state: 'knows' }],
          },
        ],
      },
    });
    expect(slugUpdated.isError, JSON.stringify(slugUpdated.value)).toBe(false);
    const updatedGraph = readNarrativeGraph(store.db, workId);
    expect(updatedGraph.entities.find((e) => e.slug === 'cecilia')?.id).toBe(origCeciliaId);
    expect(updatedGraph.epistemics.find((e) => e.slug === 'seal-secret')?.id).toBe(origSealId);
    expect(
      (store.product.stored('content', workId) as NativeWorkContent).work.protagonistIds
    ).toEqual([origCeciliaId]);

    // [P2-1] asset_upload visualAsset.visibility resolves secret slug -> UUID
    const imgA = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-image',
      contentId: workId,
      assetId: 'actor_a',
      visualAsset: {
        role: 'cutout',
        entityId: 'cecilia',
        visibility: { kind: 'requires-secret', secretId: 'seal-secret' },
      },
      base64: TINY_PNG_BASE64,
    });
    expect(imgA.isError, JSON.stringify(imgA.value)).toBe(false);
    const imgB = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-image',
      contentId: workId,
      assetId: 'actor_b',
      base64: TINY_PNG_BASE64,
    });
    expect(imgB.isError).toBe(false);
    expect(
      (store.product.stored('content', workId) as NativeWorkContent).work.visuals?.assets?.actor_a
        ?.visibility
    ).toEqual({
      kind: 'requires-secret',
      secretId: origSealId,
    });

    // Wire entity projection + visual preset with focusIndex=1, then test [P1-2] rename + undo projection preservation
    const wirePreset = await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: workId,
      changes: [
        {
          op: 'set',
          path: '/entities/cecilia/projection',
          value: { illustration: { referenceImageId: 'actor_a' } },
        },
        {
          op: 'set',
          path: '/visuals/presets',
          value: {
            duel: {
              mode: 'stage',
              actors: [{ entityId: origCeciliaId, imageId: 'actor_a' }, { imageId: 'actor_b' }],
              focusIndex: 1,
            },
          },
        },
      ],
    });
    expect(wirePreset.isError, JSON.stringify(wirePreset.value)).toBe(false);

    const renamedImg = await callMcp(store, 'resource_save', {
      action: 'image_metadata',
      contentId: workId,
      updates: [{ imageId: 'actor_a', newImageId: 'actor_a_v2' }],
    });
    expect(renamedImg.isError, JSON.stringify(renamedImg.value)).toBe(false);
    expect(
      readNarrativeGraph(store.db, workId).entities.find((e) => e.id === origCeciliaId)?.projection
        .illustration?.referenceImageId
    ).toBe('actor_a_v2');

    const undoRename = await callMcp(store, 'resource_save', {
      action: 'undo',
      kind: 'content',
      id: workId,
    });
    expect(undoRename.isError, JSON.stringify(undoRename.value)).toBe(false);
    expect(
      readNarrativeGraph(store.db, workId).entities.find((e) => e.id === origCeciliaId)?.projection
        .illustration?.referenceImageId
    ).toBe('actor_a');

    // [P0-1] Upload audio, then confirm resource_patch /audio root overwrite is blocked while mcpAllowDelete=false
    const bgmA = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-audio',
      contentId: workId,
      assetId: 'bgm_intro',
      themeId: 'intro',
      base64: buildMinimalMp3Bytes('intro').toString('base64'),
    });
    const bgmB = await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'work-audio',
      contentId: workId,
      assetId: 'bgm_boss',
      themeId: 'boss',
      base64: buildMinimalMp3Bytes('boss').toString('base64'),
    });
    expect(bgmA.isError || bgmB.isError).toBe(false);
    await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: workId,
      changes: [{ op: 'set', path: '/audio/themes/intro/followUpThemeIds', value: ['boss'] }],
    });

    const audioWipeAttempt = await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: workId,
      changes: [{ op: 'set', path: '/audio', value: { tracks: [] } }],
    });
    expect(audioWipeAttempt.isError).toBe(true);
    expect(audioWipeAttempt.value.code).toBe('PATCH_INVALID_CHANGE');

    // Enable delete for [P1-1] & [P1-4] checks
    updateAgentPermissions(store, { mcpAllowDelete: true });

    // [P1-4] Deleting actor_a adjusts preset.focusIndex (1 -> 0) without 400; deleting bgm_boss with themeId passed cleans followUpThemeIds without 404 THEME_NOT_FOUND
    const delActorA = await callMcp(store, 'resource_save', {
      action: 'asset_delete',
      assetKind: 'work-image',
      contentId: workId,
      assetId: 'actor_a',
    });
    expect(delActorA.isError, JSON.stringify(delActorA.value)).toBe(false);
    expect(
      (store.product.stored('content', workId) as NativeWorkContent).work.visuals?.presets?.duel
        ?.focusIndex
    ).toBe(0);

    const delBossTrack = await callMcp(store, 'resource_save', {
      action: 'asset_delete',
      assetKind: 'work-audio',
      contentId: workId,
      assetId: 'bgm_boss',
      themeId: 'boss',
    });
    expect(delBossTrack.isError, JSON.stringify(delBossTrack.value)).toBe(false);
    expect(
      (store.product.stored('content', workId) as NativeWorkContent).work.audio?.themes?.intro
        ?.followUpThemeIds
    ).toBeUndefined();

    // [P1-1] Theme pruneUnused preserves --theme-image-<name> CSS variable references!
    const themeSaved = await callMcp(store, 'resource_save', {
      action: 'save',
      kind: 'theme',
      model: {
        ...emptyTheme(),
        title: '변수 참조 테마',
        appCss: 'body { background-image: var(--theme-image-kept-paper); }',
      },
    });
    const themeId = String(themeSaved.value.id);
    await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'theme-asset',
      themeId,
      assetName: 'kept-paper',
      base64: TINY_PNG_BASE64,
    });
    await callMcp(store, 'resource_save', {
      action: 'asset_upload',
      assetKind: 'theme-asset',
      themeId,
      assetName: 'unused-ornament',
      base64: TINY_PNG_BASE64,
    });
    const themePruned = await callMcp(store, 'resource_save', {
      action: 'asset_delete',
      assetKind: 'theme-asset',
      themeId,
      pruneUnused: true,
    });
    expect(themePruned.isError, JSON.stringify(themePruned.value)).toBe(false);
    expect(themePruned.value.removedNames).toEqual(['unused-ornament']);

    // [P1-5] Root null isolation in narrative_eyes / work_state_*, activeDirection exclusion on flashback eyes, and off-branch flashback rejection in scene_request
    const chat = createChat(store, { title: '회귀 격리 채팅', botId: workId }).chat;
    const s1 = String(
      (
        await callMcp(store, 'story_edit', {
          action: 'append',
          chatId: chat.id,
          text: '1장',
        })
      ).value.sourceId
    );
    const s2Active = String(
      (
        await callMcp(store, 'story_edit', {
          action: 'append',
          chatId: chat.id,
          parentRevision: s1,
          text: '2A장',
        })
      ).value.sourceId
    );
    const s2Sibling = String(
      (
        await callMcp(store, 'story_edit', {
          action: 'append',
          chatId: chat.id,
          parentRevision: s1,
          advanceHead: false,
          text: '2B장(비활성 형제 분기)',
        })
      ).value.sourceId
    );

    const leonId = updatedGraph.entities.find((e) => e.slug === 'leon')!.id;
    await callMcp(store, 'context_notes', {
      action: 'ledger_write',
      chatId: chat.id,
      sourceId: s2Active,
      status: 'confirmed',
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: origSealId,
        holderEntityId: leonId,
        state: 'suspects',
        perceivedMd: '2A장에서 옥새 비밀을 의심하게 됨',
      },
    });
    // Stage 1-shot activeDirection on head s2Active
    await callMcp(store, 'context_notes', {
      action: 'frame_update',
      chatId: chat.id,
      direction: { situationTags: ['midnight-secret-tag'] },
    });

    // At 0-scene root (atSourceId: null), Leon does NOT yet have 2A's suspicion, and Cecilia's flashback eyes do NOT inherit head's 1-shot situationTags
    const leonRootEyes = await callMcp(store, 'context_notes', {
      action: 'narrative_eyes',
      chatId: chat.id,
      entityId: 'leon',
      atSourceId: null,
    });
    expect(leonRootEyes.isError).toBe(false);
    expect(leonRootEyes.value.anchorSceneNumber).toBe(0);
    expect(leonRootEyes.value.beliefs).toHaveLength(0);

    const ceciliaHeadEyes = await callMcp(store, 'context_notes', {
      action: 'narrative_eyes',
      chatId: chat.id,
      entityId: 'cecilia',
    });
    const ceciliaPastEyes = await callMcp(store, 'context_notes', {
      action: 'narrative_eyes',
      chatId: chat.id,
      entityId: 'cecilia',
      atSourceId: s1,
    });
    expect(
      ceciliaHeadEyes.value.voicePreview.selectedSeeds.some(
        (s: { id: string }) => s.id === 'vs_night_only'
      )
    ).toBe(true);
    expect(
      ceciliaPastEyes.value.voicePreview.selectedSeeds.some(
        (s: { id: string }) => s.id === 'vs_night_only'
      )
    ).toBe(false);

    // work_state_apply with sourceId: null mutates root without touching s2Active head state after s2Active overrides it
    await callMcp(store, 'context_notes', {
      action: 'work_state_apply',
      chatId: chat.id,
      sourceId: s2Active,
      operations: [{ type: 'setState', key: 'stage', value: 'act2' }],
    });
    await callMcp(store, 'context_notes', {
      action: 'work_state_apply',
      chatId: chat.id,
      sourceId: null,
      operations: [{ type: 'setState', key: 'stage', value: 'prologue' }],
    });
    const rootState = await callMcp(store, 'context_notes', {
      action: 'work_state_read',
      chatId: chat.id,
      sourceId: null,
    });
    const headState = await callMcp(store, 'context_notes', {
      action: 'work_state_read',
      chatId: chat.id,
    });
    expect(rootState.value.workState).toEqual({ stage: 'prologue' });
    expect(headState.value.workState).toEqual({ stage: 'act2' });

    // ACP scene_request rejects sibling branch readThroughRevision (409) and unknown scene ID (404)
    const acpStoryPorts = {
      ...createMcpPorts(store),
      services: {
        story: {
          requireRunModel: () => {},
          requireTranslationModel: () => {},
          started: () => {},
        },
      },
    };
    const siblingFlashback = await executeAcpMcpTool(
      'task_control',
      {
        action: 'scene_request',
        chatId: chat.id,
        request: '형제 분기 회상 차단 확인',
        readScope: {
          writeParentRevision: s2Active,
          readThroughRevision: s2Sibling,
          mode: 'flashback',
        },
      },
      acpStoryPorts
    );
    expect(siblingFlashback.isError).toBe(true);
    expect(
      JSON.parse(
        siblingFlashback.content[0]!.type === 'text' ? siblingFlashback.content[0]!.text : '{}'
      ).code
    ).toBe('FLASHBACK_ANCHOR_OFF_BRANCH');

    const unknownFlashback = await executeAcpMcpTool(
      'task_control',
      {
        action: 'scene_request',
        chatId: chat.id,
        request: '존재하지 않는 회상 장면 차단 확인',
        readScope: {
          writeParentRevision: s2Active,
          readThroughRevision: 'nonexistent-scene-id',
          mode: 'flashback',
        },
      },
      acpStoryPorts
    );
    expect(unknownFlashback.isError).toBe(true);
    expect(
      JSON.parse(
        unknownFlashback.content[0]!.type === 'text' ? unknownFlashback.content[0]!.text : '{}'
      ).code
    ).toBe('READING_SCENE_NOT_FOUND');
  });
});
