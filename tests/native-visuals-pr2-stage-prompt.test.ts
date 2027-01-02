import { createEmptyNativeCreativeProgram } from '../core/creative-preset.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import { libraryOperations } from '#contracts/operations';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import type { CastSelection } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { isNativeCreativeProgram } from '../core/creative-preset.js';
import {
  compileSceneVisualState,
  NATIVE_VISUAL_PALETTE_MAX_CHARS,
  projectWriterVisualPalette,
  resolveWorkVisualPresentation,
  selectVisualScene,
  toFrozenVisualScene,
} from '../core/native-visual-scene.js';
import {
  FACTORED_IMAGE_NAMES_GUIDANCE,
  IMAGE_NAME_TREE_GUIDANCE,
  ON_DEMAND_ASSETS_GUIDANCE,
  expandFactoredImageNames,
  type FactoredImageNameCatalog,
} from '../core/image-names.js';
import {
  buildNativeVisualCatalog,
  collectPublicNativeVisualNames,
  NATIVE_VISUAL_PUBLIC_CATALOG_HEADING,
  NATIVE_VISUAL_SEARCH_TOOL_CONTRACT,
  NATIVE_VISUAL_WRITER_CONTRACT,
  renderNativeWorkPublicVisualCatalog,
  renderNativeWorkVisualGuide,
  type NativeVisualEntityLike,
} from '../core/native-visuals.js';
import { createEmptyNativeWork, type NativeWork } from '../core/native-work.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { PackageImage } from '../core/package-images.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { buildMainInput, executeTool } from '../core/writer-tools.js';
import {
  NATIVE_STATIC_HOST_CONTEXT_ID,
  splitNativeHostContext,
} from '../core/provider-messages.js';
import { providerPromptFromCompilation } from '../core/provider-prompt.js';
import { ASSET_SEARCH_TOOL_NAME } from '../core/read-tools.js';
import { SEMANTIC_STATIC_HOST_CONTEXT_ID } from '../core/semantic-prompt-ir.js';
import { sha256Hex } from '../core/sha256.js';
import type { ProviderRequest } from '../core/transport.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { createApp, type App } from '../server/app.js';
import { createChat } from '../server/chat/chat-creation.js';
import {
  executionSnapshot,
  releaseEndedSnapshot,
  settleSnapshot,
} from '../server/execution/execution-snapshot.js';
import { buildSemanticHostContext, requestInput } from '../server/execution/main-host-context.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { readStoredRunSnapshot } from '../server/execution/run-projections.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  createEntity,
  createEpistemic,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { compileNativePresetToSemanticIr } from '../server/library/native-preset-compiler.js';
import { buildPackagePresentation } from '../server/library/package-presentation.js';
import { createPackageStart } from '../server/library/package-start.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const FIXED_CLOCK = () => ({ iso: '2026-12-17T08:00:00.000Z', unix: 1797494400 });

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-native-visuals-pr2-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test-native-visuals-pr2',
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

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function putTestImg(
  store: ReturnType<typeof createTestStore>,
  id: string,
  title = id,
  allowedUse: PackageImage['allowedUse'] = 'inline',
  blobSeed = `img:${id}`
): PackageImage {
  const bytes = Buffer.concat([PNG_MAGIC, Buffer.from(blobSeed, 'utf8')]);
  const blob = putImageBlob(store.product, {
    mime: 'image/png',
    base64: bytes.toString('base64'),
  });
  return {
    id,
    title,
    description: '',
    blobHash: blob.hash,
    mime: blob.mime,
    allowedUse,
  };
}

function makeCast(entityId: string, role: CastSelection['role']): CastSelection {
  return { entityId, role, reason: role === 'focal' ? 'author-focal' : 'opening-staging' };
}

const PROVIDERS = [
  {
    name: 'anthropic',
    protocol: 'anthropic-messages-v1' as const,
    modelId: 'claude-sonnet-4-5',
    generation: { maxOutputTokens: 4096, temperature: 0.7 },
    encode: (req: ProviderRequest) => encodeAnthropic(req),
  },
  {
    name: 'gemini',
    protocol: 'vertex-gemini-v1' as const,
    modelId: 'gemini-2.5-pro',
    generation: { maxOutputTokens: 4096, temperature: 0.7 },
    encode: (req: ProviderRequest) =>
      encodeVertex(req, 'vertex-gemini-v1', { executionMode: 'realtime' }),
  },
  {
    name: 'openai-responses',
    protocol: 'openai-responses-v1' as const,
    modelId: 'gpt-5',
    generation: { maxOutputTokens: 4096, temperature: 0.7 },
    encode: (req: ProviderRequest) => encodeResponses(req),
  },
  {
    name: 'openai-chat',
    protocol: 'deepseek-chat-v1' as const,
    modelId: 'deepseek-chat',
    generation: { maxOutputTokens: 4096, temperature: 0.7 },
    encode: (req: ProviderRequest) => encodeChat(req),
  },
];

function createRichVisualWork(store: ReturnType<typeof createTestStore>) {
  // Build a multi-character, multi-location, multi-outfit, secret/hidden/explicit visual fixture
  // including 120+ sprites to verify zero 787-style catalog dumps in staticHost.
  const img = (
    id: string,
    title = id,
    allowedUse: PackageImage['allowedUse'] = 'inline',
    blobSeed = `img:${id}`
  ) => putTestImg(store, id, title, allowedUse, blobSeed);

  const images: PackageImage[] = [
    img('work_cover', 'Work Cover', 'profile'),
    img('bg_club_day', 'Clubroom Day'),
    img('bg_club_evening', 'Clubroom Evening'),
    img('bg_club_night', 'Clubroom Night'),
    img('bg_rooftop_sunset', 'Rooftop Sunset'),
    img('leehana_maid_default', 'Leehana Maid Default'),
    img('leehana_maid_smile', 'Leehana Maid Smile'),
    img('leehana_maid_smug', 'Leehana Maid Smug'),
    img('leehana_maid_worried', 'Leehana Maid Worried'),
    img('leehana_casual_default', 'Leehana Casual Default'),
    img('leehana_casual_smile', 'Leehana Casual Smile'),
    img('kimyujin_casual_default', 'Kimyujin Casual Default'),
    img('kimyujin_casual_annoyed', 'Kimyujin Casual Annoyed'),
    img('kimyujin_casual_smile', 'Kimyujin Casual Smile'),
    img('parkcheolmin_casual_default', 'Parkcheolmin Casual Default'),
    img('parkcheolmin_casual_smile', 'Parkcheolmin Casual Smile'),
    img('Hinano_School_default', 'Hinano_School_default'),
    img('Hinano_School_smile', 'Hinano_School_smile'),
    img('Hinano_Home_default', 'Hinano_Home_default'),
    img('Hinano_Home_smile', 'Hinano_Home_smile'),
    img('Hinano_Sleep_default', 'Hinano_Sleep_default'),
    img('Hinano_Sleep_smile', 'Hinano_Sleep_smile'),
    img('Hinano_Sleep_curious', 'Hinano_Sleep_curious'),
    img('Hinano_Kitchen_default', 'Hinano_Kitchen_default'),
    img('seoeunha_neon_default', 'Seoeunha Neon Default'),
    img('seoeunha_neon_smile', 'Seoeunha Neon Smile'),
    img('extra1_casual_default', 'Extra1 Default'),
    img('extra2_casual_default', 'Extra2 Default'),
    img('cg_club_snack', 'Snack War CG'),
    img('cg_secret_truth', 'Secret Truth CG', 'inline', 'img:cg_club_snack'), // intentionally shares blobHash with cg_club_snack!
    img('cg_hidden_draft', 'Hidden Draft CG'),
  ];
  for (let i = 0; i < 90; i++) {
    images.push(img(`bg_extra_${String(i).padStart(3, '0')}`, `Extra Asset ${i}`));
  }

  const baseWork = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '만화경 통합 비주얼 테스트',
    description: 'PR 2 Stage & Prompt Fixture',
    work: {
      ...createEmptyNativeWork(),
      premiseMd: '동아리방 309호의 유쾌한 오후.',
      worldMd: '현대 한국 대학 만화동아리.',
      portraitImageId: 'work_cover',
      images,
    },
  }) as NativeWorkContent;

  const locClub = createEntity(store, baseWork.id, {
    kind: 'location',
    slug: 'room_309',
    name: '309호 동아리방',
    aliases: ['동아리방', '309호'],
    summaryMd: '만화동아리 부실',
  }).entity;

  const locRooftop = createEntity(store, baseWork.id, {
    kind: 'location',
    slug: 'rooftop',
    name: '옥상',
    aliases: ['학교 옥상'],
    summaryMd: '노을이 지는 옥상',
  }).entity;

  const hana = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'leehana',
    name: '이하나',
    aliases: ['하나'],
    summaryMd: '활발한 동아리 부장',
    projection: {
      illustration: {
        activeOutfitId: 'maid',
        outfits: [
          { id: 'maid', name: '메이드복', promptMd: 'maid outfit' },
          { id: 'casual', name: '사복', promptMd: 'casual outfit' },
        ],
      },
      storyUi: {
        assetAliases: [
          { alias: 'leehana_maid_default', imageId: 'leehana_maid_default' },
          { alias: 'leehana_maid_smile', imageId: 'leehana_maid_smile' },
          { alias: 'leehana_maid_smug', imageId: 'leehana_maid_smug' },
          { alias: 'leehana_maid_worried', imageId: 'leehana_maid_worried' },
          { alias: 'leehana_casual_default', imageId: 'leehana_casual_default' },
          { alias: 'leehana_casual_smile', imageId: 'leehana_casual_smile' },
        ],
      },
    },
  }).entity;

  const yujin = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'kimyujin',
    name: '김유진',
    aliases: ['유진'],
    summaryMd: '까칠하지만 성실한 부원',
    projection: {
      illustration: {
        activeOutfitId: 'casual',
        outfits: [{ id: 'casual', name: '사복', promptMd: 'casual' }],
      },
      storyUi: {
        assetAliases: [
          { alias: 'kimyujin_casual_default', imageId: 'kimyujin_casual_default' },
          { alias: 'kimyujin_casual_annoyed', imageId: 'kimyujin_casual_annoyed' },
          { alias: 'kimyujin_casual_smile', imageId: 'kimyujin_casual_smile' },
        ],
      },
    },
  }).entity;

  const cheolmin = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'parkcheolmin',
    name: '박철민',
    aliases: ['철민'],
    summaryMd: '느긋한 선배',
    projection: {
      illustration: {
        activeOutfitId: 'casual',
        outfits: [{ id: 'casual', name: '사복', promptMd: 'casual' }],
      },
      storyUi: {
        assetAliases: [
          { alias: 'parkcheolmin_casual_default', imageId: 'parkcheolmin_casual_default' },
          { alias: 'parkcheolmin_casual_smile', imageId: 'parkcheolmin_casual_smile' },
        ],
      },
    },
  }).entity;

  const hinano = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'hinano',
    name: '후지미야 히나노',
    aliases: ['히나노'],
    summaryMd: '다정한 이웃',
    projection: {
      illustration: {
        activeOutfitId: 'School',
        outfits: [
          { id: 'School', name: '교복', promptMd: 'school uniform' },
          { id: 'Home', name: '홈웨어', promptMd: 'homewear' },
          { id: 'Sleep', name: '잠옷', promptMd: 'pajamas' },
          { id: 'Kitchen', name: '주방 앞치마', promptMd: 'kitchen apron' },
        ],
      },
      storyUi: {
        assetAliases: [
          { alias: 'Hinano_School_default', imageId: 'Hinano_School_default' },
          { alias: 'Hinano_School_smile', imageId: 'Hinano_School_smile' },
          { alias: 'Hinano_Home_default', imageId: 'Hinano_Home_default' },
          { alias: 'Hinano_Home_smile', imageId: 'Hinano_Home_smile' },
          { alias: 'Hinano_Sleep_default', imageId: 'Hinano_Sleep_default' },
          { alias: 'Hinano_Sleep_smile', imageId: 'Hinano_Sleep_smile' },
          { alias: 'Hinano_Sleep_curious', imageId: 'Hinano_Sleep_curious' },
          { alias: 'Hinano_Kitchen_default', imageId: 'Hinano_Kitchen_default' },
        ],
      },
    },
  }).entity;

  const eunha = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'seoeunha',
    name: '서은하',
    aliases: ['은하'],
    summaryMd: '오프라인에서는 수수한 학생, 온라인에서는 버튜버',
    projection: {
      illustration: {
        activeOutfitId: 'neon',
        outfits: [{ id: 'neon', name: '네온 코스프레', promptMd: 'neon vtuber costume' }],
      },
      storyUi: {
        assetAliases: [
          { alias: 'seoeunha_neon_default', imageId: 'seoeunha_neon_default' },
          { alias: 'seoeunha_neon_smile', imageId: 'seoeunha_neon_smile' },
        ],
      },
    },
  }).entity;

  const extra1 = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'extra1',
    name: '강민수',
    aliases: ['민수'],
    summaryMd: '동아리 부원 1',
    projection: {
      storyUi: {
        assetAliases: [{ alias: 'extra1_casual_default', imageId: 'extra1_casual_default' }],
      },
    },
  }).entity;

  const extra2 = createEntity(store, baseWork.id, {
    kind: 'character',
    slug: 'extra2',
    name: '윤지아',
    aliases: ['지아'],
    summaryMd: '동아리 부원 2',
    projection: {
      storyUi: {
        assetAliases: [{ alias: 'extra2_casual_default', imageId: 'extra2_casual_default' }],
      },
    },
  }).entity;

  const secret = createEpistemic(store, baseWork.id, {
    slug: 'secret-truth',
    title: '동아리방의 비밀',
    truthMd: '하나가 숨겨 둔 원고의 정체',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;

  const latestRev = store.product.stored('content', baseWork.id).revision;
  const work = store.product.content(
    {
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: baseWork.title,
      description: baseWork.description,
      expectedRevision: latestRev,
      work: {
        ...baseWork.work,
        defaultLocationId: locClub.id,
        defaultCastIds: [hana.id],
        policy: {
          perspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: yujin.id,
            unreliableNarrator: false,
          },
        },
        presentation: {
          reader: {
            prose: {
              surface: 'paper',
              typeface: 'serif',
              frame: 'book',
              dialogue: 'accent',
              divider: 'ornament',
            },
            stage: { aspect: '16:9', framing: 'knee', atmosphere: 'day' },
            figure: { style: 'manga', defaultScale: 'md' },
          },
        },
        visuals: {
          guideMd:
            'Let the clubroom feel like a lively visual novel. Reserve CGs for moments the prose has earned.',
          defaultDensity: 'vn',
          assets: {
            bg_club_day: {
              role: 'background',
              locationId: locClub.id,
              use: 'ambient',
              tags: ['낮', '실내'],
              alt: '오후의 309호 동아리방',
            },
            bg_club_evening: {
              role: 'background',
              locationId: locClub.id,
              use: 'cue',
              tags: ['저녁', '노을'],
              alt: '노을 진 동아리방',
            },
            bg_club_night: {
              role: 'background',
              locationId: locClub.id,
              use: 'cue',
              tags: ['밤'],
              alt: '밤의 동아리방',
            },
            bg_rooftop_sunset: {
              role: 'background',
              locationId: locRooftop.id,
              use: 'ambient',
              tags: ['노을', '옥상'],
              alt: '노을 진 학교 옥상',
            },
            leehana_maid_default: {
              role: 'cutout',
              entityId: hana.id,
              outfitId: 'maid',
              expression: 'default',
              use: 'ambient',
            },
            leehana_maid_smile: {
              role: 'cutout',
              entityId: hana.id,
              outfitId: 'maid',
              expression: 'smile',
              use: 'ambient',
            },
            leehana_maid_smug: {
              role: 'cutout',
              entityId: hana.id,
              outfitId: 'maid',
              expression: 'smug',
              use: 'cue',
              tags: ['장난'],
            },
            leehana_maid_worried: {
              role: 'cutout',
              entityId: hana.id,
              outfitId: 'maid',
              expression: 'worried',
              use: 'cue',
            },
            leehana_casual_default: {
              role: 'cutout',
              entityId: hana.id,
              outfitId: 'casual',
              expression: 'default',
              use: 'cue',
            },
            leehana_casual_smile: {
              role: 'cutout',
              entityId: hana.id,
              outfitId: 'casual',
              expression: 'smile',
              use: 'cue',
            },
            kimyujin_casual_default: {
              role: 'cutout',
              entityId: yujin.id,
              outfitId: 'casual',
              expression: 'default',
              use: 'ambient',
            },
            kimyujin_casual_annoyed: {
              role: 'cutout',
              entityId: yujin.id,
              outfitId: 'casual',
              expression: 'annoyed',
              use: 'cue',
            },
            kimyujin_casual_smile: {
              role: 'cutout',
              entityId: yujin.id,
              outfitId: 'casual',
              expression: 'smile',
              use: 'cue',
            },
            parkcheolmin_casual_default: {
              role: 'cutout',
              entityId: cheolmin.id,
              outfitId: 'casual',
              expression: 'default',
              use: 'ambient',
            },
            parkcheolmin_casual_smile: {
              role: 'cutout',
              entityId: cheolmin.id,
              outfitId: 'casual',
              expression: 'smile',
              use: 'cue',
            },
            Hinano_School_default: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'School',
              expression: 'default',
              use: 'cue',
            },
            Hinano_School_smile: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'School',
              expression: 'smile',
              use: 'cue',
            },
            Hinano_Home_default: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'Home',
              expression: 'default',
              use: 'ambient',
            },
            Hinano_Home_smile: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'Home',
              expression: 'smile',
              use: 'cue',
            },
            Hinano_Sleep_default: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'Sleep',
              expression: 'default',
              use: 'cue',
            },
            Hinano_Sleep_smile: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'Sleep',
              expression: 'smile',
              use: 'cue',
            },
            Hinano_Sleep_curious: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'Sleep',
              expression: 'curious',
              use: 'cue',
            },
            Hinano_Kitchen_default: {
              role: 'portrait',
              entityId: hinano.id,
              outfitId: 'Kitchen',
              expression: 'default',
              use: 'cue',
            },
            seoeunha_neon_default: {
              role: 'cutout',
              entityId: eunha.id,
              outfitId: 'neon',
              expression: 'default',
              use: 'explicit',
            },
            seoeunha_neon_smile: {
              role: 'cutout',
              entityId: eunha.id,
              outfitId: 'neon',
              expression: 'smile',
              use: 'explicit',
            },
            cg_club_snack: {
              role: 'cg',
              locationId: locClub.id,
              entityId: hana.id,
              event: 'snack_war',
              use: 'cue',
              tags: ['간식', '축제'],
              alt: '동아리방 간식 쟁탈전',
            },
            cg_secret_truth: {
              role: 'cg',
              locationId: locClub.id,
              entityId: hana.id,
              event: 'secret_manuscript',
              use: 'cue',
              tags: ['비밀원고', '반전'],
              alt: '비밀 원고의 진실',
              visibility: { kind: 'requires-secret', secretId: secret.id },
            },
            cg_hidden_draft: {
              role: 'cg',
              locationId: locClub.id,
              entityId: hana.id,
              use: 'hidden',
              tags: ['미공개초안'],
              alt: '숨김 초안',
            },
          },
          expressionAliases: {
            smug: ['장난', '능글', 'smirk'],
          },
          presets: {
            clubroom_opening: {
              mode: 'stage',
              backdropImageId: 'bg_club_day',
              actors: [
                { entityId: yujin.id, imageId: 'kimyujin_casual_annoyed' },
                { entityId: hana.id, imageId: 'leehana_maid_smile' },
                { entityId: cheolmin.id, imageId: 'parkcheolmin_casual_default' },
              ],
              focusEntityId: hana.id,
              atmosphere: 'day',
            },
            group_chat_kakao: {
              mode: 'none',
            },
            hinano_pajama_preset: {
              mode: 'portrait',
              actors: [{ entityId: hinano.id, imageId: 'Hinano_Sleep_default' }],
              focusIndex: 0,
              atmosphere: 'night',
            },
          },
        },
        openings: [
          {
            id: 'op-clubroom',
            title: '309호 입부 신청',
            textMd: '오후의 309호. 하나가 신청서를 흔들었다.\n\n{{img::하나/장난}}',
            staging: {
              focalEntityId: yujin.id,
              presentIds: [yujin.id, hana.id, cheolmin.id],
              locationId: locClub.id,
            },
            visualPresetId: 'clubroom_opening',
          },
          {
            id: 'op-group-chat',
            title: '만화경 단톡방',
            textMd: '[단톡방] 하나: 다들 오늘 저녁 뭐 먹어?',
            staging: {
              focalEntityId: yujin.id,
              presentIds: [
                yujin.id,
                hana.id,
                cheolmin.id,
                hinano.id,
                eunha.id,
                extra1.id,
                extra2.id,
              ],
              locationId: locClub.id,
            },
            visualPresetId: 'group_chat_kakao',
          },
          {
            id: 'op-hinano-pajama-prose',
            title: '히나노 잠옷 아침 (프리셋 없음)',
            textMd:
              '이른 아침, 잠옷 차림의 히나노가 눈을 깜빡였다.\n\n{{img::Hinano_Sleep_curious}}',
            staging: {
              focalEntityId: hinano.id,
              presentIds: [hinano.id],
            },
          },
          {
            id: 'op-hinano-pajama-preset',
            title: '히나노 잠옷 (프리셋)',
            textMd: '밤늦게 잠옷 차림으로 인사를 건넸다.',
            staging: {
              focalEntityId: hinano.id,
              presentIds: [hinano.id],
            },
            visualPresetId: 'hinano_pajama_preset',
          },
        ],
      },
    },
    baseWork.id
  ) as NativeWorkContent;

  return {
    work,
    entities: { locClub, locRooftop, hana, yujin, cheolmin, hinano, eunha, extra1, extra2 },
    secret,
  };
}

describe('PR 2.1: selectVisualScene, projectWriterVisualPalette, compileSceneVisualState', () => {
  test('keeps a late preset focus in the last slot with original indexes and visible images', () => {
    const { work, entities } = createRichVisualWork(createTestStore());
    const cast = [entities.yujin, entities.hana, entities.cheolmin, entities.hinano];
    const visuals = work.work.visuals!;
    const catalog = buildNativeVisualCatalog({
      images: work.work.images,
      visuals,
      entities: cast,
      audience: 'writer',
    });
    const actors = [
      ...visuals.presets!.clubroom_opening!.actors!,
      { imageId: 'Hinano_Sleep_default' },
    ];
    const scene = (focus: { focusEntityId?: string; focusIndex?: number }, maxStageActors = 3) =>
      selectVisualScene({
        catalog,
        entities: cast,
        cast: [],
        openingPresetId: 'late',
        maxStageActors,
        visuals: { ...visuals, presets: { late: { mode: 'stage', actors, ...focus } } },
      });
    for (const focus of [{ focusEntityId: entities.hinano.id, focusIndex: 0 }, { focusIndex: 3 }]) {
      const selected = scene(focus);
      const ids = [entities.yujin.id, entities.hana.id, entities.hinano.id];
      expect(selected.initial.actors.map((actor) => actor.entityId)).toEqual(ids);
      expect(selected.presetActorEntityIds).toEqual(ids);
      expect(selected.initial).toMatchObject({ focus: 2, focusEntityId: entities.hinano.id });
    }
    actors.unshift({ imageId: 'missing' });
    expect(scene({ focusIndex: 4 }, 1).initial).toMatchObject({
      focus: 0,
      focusEntityId: entities.hinano.id,
      actors: [{ imageId: 'Hinano_Sleep_default' }],
    });
    expect(scene({ focusIndex: 0 }).initial.focus).toBeUndefined();
  });

  test('separates physical cast from references and absences and honors group-chat mode: none', () => {
    const store = createTestStore();
    const { work, entities } = createRichVisualWork(store);
    const allEntities: NativeVisualEntityLike[] = [
      entities.locClub,
      entities.locRooftop,
      entities.hana,
      entities.yujin,
      entities.cheolmin,
      entities.hinano,
      entities.eunha,
      entities.extra1,
      entities.extra2,
    ];
    const catalog = buildNativeVisualCatalog({
      images: work.work.images,
      visuals: work.work.visuals,
      entities: allEntities,
      audience: 'writer',
      portraitImageId: work.work.portraitImageId,
    });

    // 1) Group chat opening with 9-person presentIds & preset.mode === 'none' -> 0 actors, no backdrop!
    const groupScene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [
        makeCast(entities.yujin.id, 'focal'),
        makeCast(entities.hana.id, 'present'),
        makeCast(entities.cheolmin.id, 'present'),
        makeCast(entities.hinano.id, 'present'),
        makeCast(entities.eunha.id, 'present'),
        makeCast(entities.extra1.id, 'present'),
        makeCast(entities.extra2.id, 'present'),
      ],
      activeLocationId: entities.locClub.id,
      openingPresetId: 'group_chat_kakao',
    });
    expect(groupScene.initial.mode).toBe('none');
    expect(groupScene.initial.presetId).toBe('group_chat_kakao');
    expect(groupScene.initial.actors).toEqual([]);
    expect(groupScene.initial.backdrop).toBeUndefined();
    expect(groupScene.physicalCastIds).toEqual([]);
    expect(projectWriterVisualPalette(catalog, groupScene, allEntities)).toBe('');

    // 2) Physical vs non-physical separation + max 3 stage slots (while physicalCastIds stays unbounded!)
    const mixedScene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [
        makeCast(entities.yujin.id, 'focal'),
        makeCast(entities.hana.id, 'present'),
        makeCast(entities.cheolmin.id, 'present'),
        makeCast(entities.extra1.id, 'present'),
        makeCast(entities.extra2.id, 'present'),
        { entityId: entities.hinano.id, role: 'reference', reason: 'request' },
        makeCast(entities.eunha.id, 'absent'),
      ],
      activeLocationId: entities.locClub.id,
    });
    expect(mixedScene.initial.mode).toBe('stage');
    expect(mixedScene.initial.backdrop?.imageId).toBe('bg_club_day');
    expect(mixedScene.initial.actors).toHaveLength(3);
    expect(mixedScene.initial.actors.map((a) => a.entityId)).toEqual([
      entities.yujin.id,
      entities.hana.id,
      entities.cheolmin.id,
    ]);
    expect(mixedScene.physicalCastIds).toHaveLength(5);
    expect(mixedScene).not.toHaveProperty('remoteCastIds');
    expect(mixedScene.initial.actors.some((a) => a.entityId === entities.hinano.id)).toBe(false);

    // 3) Only the direct request can supply an optional illustration cue.
    const nonPhysicalOnly = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [
        { entityId: entities.hana.id, role: 'reference', reason: 'recent-scene' },
        { entityId: entities.yujin.id, role: 'reference', reason: 'open-thread' },
        makeCast(entities.cheolmin.id, 'absent'),
        { entityId: entities.extra1.id, role: 'reference', reason: 'work-default' },
        { entityId: entities.hinano.id, role: 'reference', reason: 'request' },
      ],
      activeLocationId: entities.locClub.id,
    });
    expect(nonPhysicalOnly.initial.actors).toEqual([]);
    expect(nonPhysicalOnly.physicalCastIds).toEqual([]);
    expect(toFrozenVisualScene(nonPhysicalOnly)).not.toHaveProperty('remoteCastIds');
    expect(nonPhysicalOnly.referenceActors?.map((actor) => actor.entityId)).toEqual([
      entities.hinano.id,
    ]);
    expect(
      projectWriterVisualPalette(catalog, nonPhysicalOnly, allEntities).toLowerCase()
    ).toContain('hinano_');

    // 4) Opening visualPresetId priority: mode, backdrop, actors, focusEntityId, atmosphere
    const presetScene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [makeCast(entities.yujin.id, 'focal')],
      activeLocationId: entities.locRooftop.id,
      openingPresetId: 'clubroom_opening',
    });
    expect(presetScene.initial).toMatchObject({
      presetId: 'clubroom_opening',
      mode: 'stage',
      focus: 1,
      focusEntityId: entities.hana.id,
      atmosphere: 'day',
    });
    expect(presetScene.initial.backdrop?.imageId).toBe('bg_club_day');
    expect(presetScene.initial.actors.map((a) => a.imageId)).toEqual([
      'kimyujin_casual_annoyed',
      'leehana_maid_smile',
      'parkcheolmin_casual_default',
    ]);
  });

  test('enforces outfit consistency (Hinano pajama -> no School fallback, Kitchen single-image) and excludes use: explicit (Seo Eunha neon cosplay)', () => {
    const store = createTestStore();
    const { work, entities } = createRichVisualWork(store);
    const allEntities: NativeVisualEntityLike[] = [
      entities.locClub,
      entities.hinano,
      entities.eunha,
    ];
    const catalog = buildNativeVisualCatalog({
      images: work.work.images,
      visuals: work.work.visuals,
      entities: allEntities,
      audience: 'writer',
      portraitImageId: work.work.portraitImageId,
    });

    // 1) Hinano pajama opening preset -> stays strictly in Sleep (NEVER School!)
    const pajamaScene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [makeCast(entities.hinano.id, 'focal')],
      openingPresetId: 'hinano_pajama_preset',
    });
    expect(pajamaScene.activeOutfitByEntity[entities.hinano.id]).toBe('sleep');
    expect(pajamaScene.initial.actors[0]?.imageId).toBe('Hinano_Sleep_default');
    const pajamaPalette = projectWriterVisualPalette(catalog, pajamaScene, allEntities);
    expect(pajamaPalette.toLowerCase()).toContain('hinano_sleep_default');
    expect(pajamaPalette.toLowerCase()).not.toContain('school');
    expect(pajamaPalette.length).toBeLessThanOrEqual(NATIVE_VISUAL_PALETTE_MAX_CHARS);

    // 2) Next turn after pajama beat (NO preset on Turn 2!) -> inherits Sleep from previousScene, NEVER falls back to School!
    const receiptTurn0 = compileSceneVisualState({
      catalog,
      initial: pajamaScene.initial,
      activeOutfitByEntity: pajamaScene.activeOutfitByEntity,
      text: '히나노가 웃었다.\n\n{{img::히나노/웃음}}',
    });
    expect(receiptTurn0.beats).toHaveLength(1);
    expect(receiptTurn0.beats[0]).toMatchObject({
      ordinal: 0,
      imageId: 'Hinano_Sleep_smile',
      outfitId: 'sleep',
      expression: 'smile',
    });

    const nextTurnScene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [makeCast(entities.hinano.id, 'focal')],
      previousScene: receiptTurn0,
    });
    expect(nextTurnScene.activeOutfitByEntity[entities.hinano.id]).toBe('sleep');
    expect(nextTurnScene.initial.actors[0]?.imageId).toBe('Hinano_Sleep_default');
    const nextPalette = projectWriterVisualPalette(catalog, nextTurnScene, allEntities);
    expect(nextPalette.toLowerCase()).toContain('hinano_sleep_default');
    expect(nextPalette.toLowerCase()).not.toContain('hinano_school');

    // 3) Single-image outfit (Kitchen) -> never lists nonexistent expressions
    const kitchenReceipt = compileSceneVisualState({
      catalog,
      initial: { mode: 'portrait', actors: [] },
      text: '{{img::Hinano_Kitchen_default}}',
    });
    const kitchenScene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [makeCast(entities.hinano.id, 'focal')],
      previousScene: kitchenReceipt,
    });
    expect(kitchenScene.activeOutfitByEntity[entities.hinano.id]).toBe('kitchen');
    const kitchenPalette = projectWriterVisualPalette(catalog, kitchenScene, allEntities);
    expect(kitchenPalette.toLowerCase()).toContain('hinano_kitchen_default');
    expect(kitchenPalette).not.toContain('표정(');

    // 4) Seo Eunha offline scene -> ONLY has use: 'explicit' neon sprites -> NEVER auto-placed or auto-outfitted!
    const eunhaOffline = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [makeCast(entities.eunha.id, 'present')],
      activeLocationId: entities.locClub.id,
    });
    expect(eunhaOffline.activeOutfitByEntity[entities.eunha.id]).toBeUndefined();
    expect(eunhaOffline.initial.actors).toEqual([]);
    const eunhaPalette = projectWriterVisualPalette(catalog, eunhaOffline, allEntities);
    expect(eunhaPalette).not.toContain('neon');
    expect(eunhaPalette).not.toContain('seoeunha');

    // Bare cue `{{img::서은하/웃음}}` must NOT auto-resolve to explicit neon sprite when offline;
    // explicit exact cue `{{img::seoeunha_neon_smile}}` DOES resolve!
    const eunhaCompiled = compileSceneVisualState({
      catalog,
      initial: eunhaOffline.initial,
      activeOutfitByEntity: eunhaOffline.activeOutfitByEntity,
      text: '오프라인 {{img::서은하/웃음}} 그리고 명시적 {{img::seoeunha_neon_smile}}',
    });
    expect(eunhaCompiled.beats).toHaveLength(1);
    expect(eunhaCompiled.beats[0]?.imageId).toBe('seoeunha_neon_smile');
  });

  test('enforces strict 1,200-char cap on projectWriterVisualPalette without truncating {{img::...}} tags', () => {
    const store = createTestStore();
    const { work, entities } = createRichVisualWork(store);
    const allEntities: NativeVisualEntityLike[] = [
      entities.locClub,
      entities.hana,
      entities.yujin,
      entities.cheolmin,
    ];
    const catalog = buildNativeVisualCatalog({
      images: work.work.images,
      visuals: work.work.visuals,
      entities: allEntities,
      audience: 'writer',
      portraitImageId: work.work.portraitImageId,
    });
    const scene = selectVisualScene({
      catalog,
      visuals: work.work.visuals,
      entities: allEntities,
      cast: [
        makeCast(entities.yujin.id, 'focal'),
        makeCast(entities.hana.id, 'present'),
        makeCast(entities.cheolmin.id, 'present'),
      ],
      activeLocationId: entities.locClub.id,
    });
    const palette = projectWriterVisualPalette(catalog, scene, allEntities);
    expect(palette.length).toBeGreaterThan(100);
    expect(palette.length).toBeLessThanOrEqual(NATIVE_VISUAL_PALETTE_MAX_CHARS);
    expect(palette).toContain('bg_club_day');
    expect(palette).toContain('cg_club_snack');
    expect(palette).not.toContain('cg_secret_truth');
    expect(palette).not.toContain('cg_hidden_draft');

    // Even under a tight custom cap (220 chars), no partial/broken {{img::...}} tags!
    const tight = projectWriterVisualPalette(catalog, scene, allEntities, { maxChars: 220 });
    expect(tight.length).toBeLessThanOrEqual(220);
    const opens = tight.match(/\{\{/gu)?.length ?? 0;
    const closes = tight.match(/\}\}/gu)?.length ?? 0;
    expect(opens).toBe(closes);
  });
});

describe('PR 2.2: Zone 1~2 0-byte prefix cache invariance, static assets.search, and storyUi=false support', () => {
  test('Zone 1~2 serialization, static contract, and static tools are 0-byte identical across cast, location and secret changes for both native programs and all 4 providers', async () => {
    const store = createTestStore();
    const { work, entities, secret } = createRichVisualWork(store);
    const chat = store.createChat('Cache Invariance Chat', { botId: work.id });
    store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: true,
      promptCacheOptimizePrompt: true,
    });

    // Keep the same transcript across snapshots, beyond the opening's explicit staging.
    await createPackageStart(store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-clubroom',
      expectedSettingsRevision: store.chat(chat.id).settingsRevision,
      expectedProfileRevision: store.profiles.get(chat.id).revision,
      idempotencyKey: 'cache-inv-start',
    });
    const source = completedSource(store, chat.id, '방과 후 빗소리가 잦아들었다.');
    const moveTo = (location: typeof entities.locClub) => {
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: source.id,
        kind: 'fact',
        op: 'assert',
        payload: {
          kind: 'fact',
          factType: 'location',
          locationId: location.id,
          textMd: `일행은 ${location.name}에 도착했다.`,
        },
      });
    };

    const buildTurnSnapshot = (request: string): RunSnapshot => {
      const cur = store.chat(chat.id);
      const profile = store.profiles.snapshot(chat.id, 'inspect', cur.headRevision);
      const base: RunSnapshot = {
        chatId: chat.id,
        parentRevision: cur.headRevision,
        settingsRevision: cur.settingsRevision,
        settings: cur.settings,
        request,
        history: store.history(cur.headRevision),
        resources: store.profiles.resources(chat.id, profile),
        profile,
      };
      return freezeReservationSnapshot(store, base, {
        purpose: 'preview-main',
        executionClock: FIXED_CLOCK,
      });
    };

    const snapA = buildTurnSnapshot('하나에게 말을 건다.');
    moveTo(entities.locRooftop);
    const snapB = buildTurnSnapshot('철민과 대화한다.');
    moveTo(entities.locClub);
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: source.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: entities.yujin.id,
        state: 'knows',
      },
    });
    const snapC = buildTurnSnapshot(
      '하나가 원고 이야기를 꺼냈다. 히나노가 민수에게 종이를 건넸다. 지아와 은하가 옆에 앉았다.'
    );

    // Verify dynamic Zone 5 Turn Frame DOES differ and obeys visibility/stage rules!
    expect(snapA.narrative!.turnFrameMd).toContain('## 장면 그림 · 선택 사항');
    expect(snapA.narrative!.turnFrameMd).toContain('bg_club_day');
    expect(snapA.narrative!.turnFrameMd).toContain('leehana_maid_');
    expect(snapA.narrative!.turnFrameMd).not.toContain('cg_secret_truth');
    expect(snapA.narrative!.turnFrameMd).not.toContain('cg_hidden_draft');
    expect(snapB.narrative!.turnFrameMd).toContain('bg_rooftop_sunset');
    expect(snapB.narrative!.turnFrameMd).toContain('parkcheolmin_casual_');
    expect(snapB.narrative!.turnFrameMd).not.toContain('leehana_maid_');
    expect(snapC.narrative!.turnFrameMd).toContain('cg_secret_truth');
    expect(snapC.narrative!.turnFrameMd).not.toContain('cg_hidden_draft');
    expect(snapC.narrative!.turnFrameMd).not.toContain('seoeunha_neon');

    // Verify ZERO 787-style imagePlacement dump in staticHost!
    for (const snap of [snapA, snapB, snapC]) {
      const host = buildSemanticHostContext(snap, buildMainInput(snap));
      expect(host.staticHost?.imagePlacement).toBeUndefined();
    }

    const phemeTemplate = builtinPromptTemplate('pheme-novel')!;
    if (!isNativeCreativeProgram(phemeTemplate.program)) {
      throw new Error('Expected canonical Native Creative Preset');
    }
    const nativePhemeProgram = phemeTemplate.program;

    const compilers = [
      {
        name: 'native-work',
        compile: (snapshot: RunSnapshot) =>
          compileNativePresetToSemanticIr({
            program: createEmptyNativeCreativeProgram(),
            snapshot,
            packages: [],
            input: buildMainInput(snapshot, [], [], { excludeIndexedEntityCatalog: true }),
          }),
      },
      {
        name: 'native-pheme',
        compile: (snapshot: RunSnapshot) =>
          compileNativePresetToSemanticIr({
            snapshot,
            program: nativePhemeProgram,
            packages: [],
            input: buildMainInput(snapshot, [], [], { excludeIndexedEntityCatalog: true }),
          }),
      },
    ];

    for (const { compile } of compilers) {
      const compA = compile(snapA);
      const compB = compile(snapB);
      const compC = compile(snapC);

      const zone12 = (comp: ReturnType<typeof compile>) =>
        comp.messages.filter((msg) => {
          const z = comp.layout!.blocks[msg.id]?.zone;
          return z === 'constitution' || z === 'canon';
        });

      // Exact 0-byte identity of Zone 1 & Zone 2 across cast/location/outfit/secret changes!
      const z12A = JSON.stringify(zone12(compA));
      const z12B = JSON.stringify(zone12(compB));
      const z12C = JSON.stringify(zone12(compC));
      expect(z12B).toBe(z12A);
      expect(z12C).toBe(z12A);

      // Zone 2 contains <work_visual_guide> (contract + guideMd + compressed public catalog) even when storyUi === false!
      const visualGuideBlock = compA.messages.find((m) => m.id === 'semantic.canon.visual-guide');
      const visualGuideText =
        (visualGuideBlock?.content[0] as { text?: string } | undefined)?.text ?? '';
      expect(z12A).toContain('<work_visual_guide>');
      expect(visualGuideText).toContain(NATIVE_VISUAL_WRITER_CONTRACT);
      expect(visualGuideText).toContain('Let the clubroom feel like a lively visual novel.');
      expect(visualGuideText).toContain(NATIVE_VISUAL_PUBLIC_CATALOG_HEADING);
      expect(visualGuideText).toContain(IMAGE_NAME_TREE_GUIDANCE);
      expect(z12A).not.toContain('<work_story_ui_guide>');
      expect(z12A).not.toContain('STORY_UI_ONLY_GUIDE_SENTINEL');
      expect(z12A).not.toContain('imagePlacement');
      expect(z12A).not.toContain('bg_extra_000');
      expect(z12A).not.toContain('cg_secret_truth');
      expect(z12A).not.toContain('cg_hidden_draft');
      expect(z12A).not.toContain('work_cover');

      // Static contract & static tools are 0-byte identical across A, B, C!
      const model = {
        id: 'm1',
        revision: 1,
        title: 'Test Model',
        connectionId: 'c1',
        modelId: 'claude-sonnet-4-5',
        maxOutputTokens: 4096,
        temperature: 0.7,
        inputTokenLimit: 200000,
        connection: {
          id: 'c1',
          revision: 1,
          title: 'Conn',
          protocol: 'anthropic-messages-v1' as const,
          endpoint: 'https://example.invalid',
          enabled: true,
          catalog: [
            {
              id: 'claude-sonnet-4-5',
              name: 'Claude Sonnet 4.5',
              capabilities: {},
              priceRevision: null,
            },
          ],
          catalogError: null,
        },
      };
      const reqA = buildMainProviderRequest({
        ...snapA,
        promptCompilation: compA,
        profile: { ...snapA.profile!, promptPresets: {}, models: { main: model } },
      }).request;
      const builtB = buildMainProviderRequest({
        ...snapB,
        promptCompilation: compB,
        profile: { ...snapB.profile!, promptPresets: {}, models: { main: model } },
      }).request;
      const builtC = buildMainProviderRequest({
        ...snapC,
        promptCompilation: compC,
        profile: { ...snapC.profile!, promptPresets: {}, models: { main: model } },
      }).request;

      expect(builtB.stable.contract).toBe(reqA.stable.contract);
      expect(builtC.stable.contract).toBe(reqA.stable.contract);
      expect(JSON.stringify(builtB.stable.tools)).toBe(JSON.stringify(reqA.stable.tools));
      expect(JSON.stringify(builtC.stable.tools)).toBe(JSON.stringify(reqA.stable.tools));
      expect(reqA.stable.tools.map((t) => t.name)).toContain(ASSET_SEARCH_TOOL_NAME);
      expect(reqA.stable.contract).toContain(NATIVE_VISUAL_SEARCH_TOOL_CONTRACT);
      expect(reqA.stable.contract).not.toContain(
        'Use assets.search to find exact existing image names or tags before emitting images.'
      );

      // Verify 4-provider prefix fingerprint invariance through Zone 1-2 + transcript!
      for (const provider of PROVIDERS) {
        const makeFp = (comp: ReturnType<typeof compile>, snap: RunSnapshot) => {
          const req: ProviderRequest = {
            role: 'main',
            modelId: provider.modelId,
            stable: reqA.stable,
            generation: provider.generation,
            input: { task: snap.request, controls: {}, results: [] },
            prompt: providerPromptFromCompilation(comp),
          };
          const encoded = provider.encode(req);
          return buildPrefixFingerprint(
            provider.protocol,
            req.modelId,
            encoded.body,
            req,
            encoded.messageMetadata?.wireBlockMap
          )!;
        };
        const fpA = makeFp(compA, snapA);
        const fpB = makeFp(compB, snapB);
        const fpC = makeFp(compC, snapC);

        for (const otherFp of [fpB, fpC]) {
          const diff = diffPrefixFingerprints(fpA, otherFp);
          expect(diff.divergedAtIndex).not.toBeNull();
          const lastAssistantIdx = fpA.blocks.findLastIndex(
            (block) => block.role === 'assistant' || block.role === 'model'
          );
          expect(lastAssistantIdx).toBeGreaterThanOrEqual(0);
          expect(diff.divergedAtIndex!).toBeGreaterThan(lastAssistantIdx);
        }
      }
    }

    // Custom RISUP (non-Semantic IR) path also puts workVisualGuide in staticText and Zone 5 palette in postEverything!
    const customRisu = createDefaultRisuPrompt('Custom RISUP system prompt.');
    const risuCompiledA = compileSnapshotPrompt(
      { ...snapA, profile: { ...snapA.profile!, promptPresets: {}, promptControls: {} } },
      customRisu
    );
    const risuStaticMsg = risuCompiledA.promptCompilation!.messages.find(
      (m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID
    );
    expect(risuStaticMsg).toBeDefined();
    const risuStaticText = (risuStaticMsg!.content[0] as { text: string }).text;
    expect(risuStaticText).toContain('workVisualGuide');
    expect(risuStaticText).not.toContain('imagePlacement');
    const risuAllText = JSON.stringify(risuCompiledA.promptCompilation!.messages);
    expect(risuAllText).toContain('## 장면 그림 · 선택 사항');
    const splitParts = splitNativeHostContext({
      input: requestInput(snapA, buildMainInput(snapA)),
    });
    expect(splitParts.staticText).toContain('workVisualGuide');
    expect(splitParts.dynamicText).not.toContain('workVisualGuide');
  });

  test('botAssets=false strips visual guide, Zone 5 palette, assets.search tool, and denies execution', () => {
    const store = createTestStore();
    const { work, entities } = createRichVisualWork(store);
    const chat = store.createChat('BotAssets Off Chat', { botId: work.id });
    store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: false,
    });
    const cur = store.chat(chat.id);
    const profile = store.profiles.snapshot(chat.id, 'inspect', cur.headRevision);
    const frozen = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: cur.settingsRevision,
        settings: cur.settings,
        request: '동아리방에서 하나에게 말을 건다.',
        history: [],
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );

    expect(frozen.narrative!.activeLocationId).toBe(entities.locClub.id);
    expect(frozen.narrative!.cast.some((member) => member.entityId === entities.hana.id)).toBe(
      true
    );
    expect(frozen.narrative!.turnFrameMd).not.toContain('## 장면 그림 · 선택 사항');
    const input = buildMainInput(frozen);
    expect(input.tools).not.toContain(ASSET_SEARCH_TOOL_NAME);
    const comp = compileNativePresetToSemanticIr({
      program: createEmptyNativeCreativeProgram(),
      snapshot: frozen,
      packages: [],
      input,
    });
    expect(comp.messages.some((m) => m.id === 'semantic.canon.visual-guide')).toBe(false);
    expect(comp.messages.some((m) => m.id === SEMANTIC_STATIC_HOST_CONTEXT_ID)).toBe(false);

    const denied = executeTool(
      frozen,
      { callId: 't-off', name: ASSET_SEARCH_TOOL_NAME, args: { query: '하나' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(denied.denied).toBe(true);
    expect(denied.result).toEqual({ code: 'TOOL_NOT_ALLOWED' });
  });
});

describe('PR 2.3: Semantic assets.search, secret/flashback visibility gates, and branch/regeneration isolation', () => {
  test('assets.search searches semantically by role/character/outfit/expression/tags/aliases and enforces visibility gate strictly (including flashback & same-blobHash)', async () => {
    const store = createTestStore();
    const { work, entities, secret } = createRichVisualWork(store);
    const chat = store.createChat('Search & Flashback Chat', { botId: work.id });
    store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: true,
    });

    const start = await createPackageStart(store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-clubroom',
      expectedSettingsRevision: store.chat(chat.id).settingsRevision,
      expectedProfileRevision: store.profiles.get(chat.id).revision,
      idempotencyKey: 'search-start-1',
    });
    const scene1Id = start.run.sourceRevision!;
    const scene1 = store.source(scene1Id);

    const makePreview = (
      parentRevision: string | null,
      direction?: NonNullable<RunSnapshot['turnDirection']>
    ) => {
      const cur = store.chat(chat.id);
      const profile = store.profiles.snapshot(chat.id, 'inspect', parentRevision);
      return freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision,
          settingsRevision: cur.settingsRevision,
          settings: cur.settings,
          request: '장면 진행',
          history: store.history(parentRevision),
          resources: store.profiles.resources(chat.id, profile),
          profile,
          ...(direction ? { turnDirection: direction } : {}),
        },
        { purpose: 'preview-main', executionClock: FIXED_CLOCK }
      );
    };

    // 1) Before secret reveal: semantic search works for public items, 0 leaks for secret/hidden/profile!
    const snapLocked = makePreview(scene1Id);

    const koExprSearch = executeTool(
      snapLocked,
      { callId: 's1', name: ASSET_SEARCH_TOOL_NAME, args: { query: '하나 장난' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(koExprSearch.denied).toBe(false);
    expect(
      (koExprSearch.result as { items: { name: string }[] }).items.some(
        (item) => item.name === 'leehana_maid_smug'
      )
    ).toBe(true);

    const outfitSearch = executeTool(
      snapLocked,
      { callId: 's2', name: ASSET_SEARCH_TOOL_NAME, args: { query: '히나노 잠옷' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(outfitSearch.denied).toBe(false);
    expect(
      (outfitSearch.result as { items: { name: string }[] }).items.some((item) =>
        item.name.toLowerCase().startsWith('hinano_sleep_')
      )
    ).toBe(true);

    const bgSearch = executeTool(
      snapLocked,
      { callId: 's3', name: ASSET_SEARCH_TOOL_NAME, args: { query: '배경 옥상' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(
      (bgSearch.result as { items: { name: string }[] }).items.some(
        (item) => item.name === 'bg_rooftop_sunset'
      )
    ).toBe(true);

    // Unrevealed secret CG (even sharing blobHash with public cg_club_snack!), hidden CG, and profile cover: 0 results!
    for (const forbiddenQuery of ['cg_secret_truth', '비밀원고', 'cg_hidden_draft', 'work_cover']) {
      const res = executeTool(
        snapLocked,
        {
          callId: `forbid-${forbiddenQuery}`,
          name: ASSET_SEARCH_TOOL_NAME,
          args: { query: forbiddenQuery },
        },
        undefined,
        'main',
        undefined,
        [ASSET_SEARCH_TOOL_NAME]
      );
      expect(res.denied).toBe(false);
      expect((res.result as { matched: number }).matched).toBe(0);
    }

    // 2) Create Scene 2 where secret is revealed!
    const run2Base = makePreview(scene1Id);
    const run2 = store.createRun(
      chat.id,
      {
        request: '진실을 확인한다.',
        expectedRevision: scene1Id,
        expectedSettingsRevision: store.chat(chat.id).settingsRevision,
        idempotencyKey: randomUUID(),
      },
      () => run2Base
    ).run;
    store.startRun(run2.id);
    const scene2 = store.completeRun(
      run2.id,
      '하나가 비밀 원고를 꺼냈다.\n\n{{img::cg_secret_truth}}',
      { modelCalls: 0, inputTokens: null, outputTokens: null, costUsd: null }
    );
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: scene2.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: entities.yujin.id,
        state: 'knows',
      },
    });

    // After reveal (at scene2 head): secret CG IS searchable and allowed!
    const snapRevealed = makePreview(scene2.id);
    const revealedSearch = executeTool(
      snapRevealed,
      { callId: 's-rev', name: ASSET_SEARCH_TOOL_NAME, args: { query: '비밀원고' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(
      (revealedSearch.result as { items: { name: string }[] }).items.some(
        (item) => item.name === 'cg_secret_truth'
      )
    ).toBe(true);

    // 3) Flashback anchored at scene1 (BEFORE scene2 revealed the secret!): 0 leaks in Zone 5, assets.search, AND playback!
    const flashbackSnap = makePreview(scene2.id, {
      timeAnchor: { sourceId: scene1.id, sourceHash: scene1.hash },
    });
    expect(flashbackSnap.readScope?.mode).toBe('flashback');
    expect(flashbackSnap.narrative!.activeLocationId).toBe(entities.locClub.id);
    expect(flashbackSnap.narrative!.turnFrameMd).toContain('cg_club_snack');
    expect(flashbackSnap.narrative!.turnFrameMd).not.toContain('cg_secret_truth');
    const flashbackSearch = executeTool(
      flashbackSnap,
      { callId: 's-fb', name: ASSET_SEARCH_TOOL_NAME, args: { query: '비밀원고' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect((flashbackSearch.result as { matched: number }).matched).toBe(0);

    // Even if flashback prose attempted to emit {{img::cg_secret_truth}}, buildPackagePresentation omits it completely!
    const fbSourceText = '회상 장면이다.\n\n{{img::cg_secret_truth}} {{img::cg_club_snack}}';
    const fbPres = await buildPackagePresentation(flashbackSnap, {
      id: 'fb-src',
      chatId: chat.id,
      hash: sha256Hex(fbSourceText),
      text: fbSourceText,
    });
    expect(fbPres.format).toBe('plain-text');
    if (fbPres.format !== 'plain-text') throw new Error('expected plain-text');
    expect(fbPres.visualScene?.beats.map((b) => b.imageId)).toEqual(['cg_club_snack']);
    expect(fbPres.imageAliases?.cg_secret_truth).toBeUndefined();
  });

  test('isolates sibling branches and regenerations and preserves settled visualReceipt across settleSnapshot/releaseEndedSnapshot', async () => {
    const store = createTestStore();
    const { work, entities } = createRichVisualWork(store);
    const chat = store.createChat('Branch Isolation Chat', { botId: work.id });
    store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: false,
      botAssets: true,
    });

    // Opening without preset whose prose puts Hinano in Sleep (must NOT fall back to School!)
    const start = await createPackageStart(store, chat.id, {
      packageId: work.id,
      packageRevision: work.revision,
      startId: 'op-hinano-pajama-prose',
      expectedSettingsRevision: store.chat(chat.id).settingsRevision,
      expectedProfileRevision: store.profiles.get(chat.id).revision,
      idempotencyKey: 'branch-start-1',
    });
    const openingId = start.run.sourceRevision!;
    const openingStoredSnap = readStoredRunSnapshot(store, start.run.id);
    expect(openingStoredSnap.settled).toBe(true);
    expect(openingStoredSnap.visualReceipt?.activeOutfitByEntity[entities.hinano.id]).toBe('sleep');
    expect(openingStoredSnap.visualReceipt?.beats[0]?.imageId).toBe('Hinano_Sleep_curious');

    // Branch A (scene-2a): Hinano changes into Homewear (`{{img::Hinano_Home_smile}}`)
    const profileAtOpen = store.profiles.snapshot(chat.id, 'inspect', openingId);
    const branchARun = store.createRun(
      chat.id,
      {
        request: '홈웨어로 갈아입었다.',
        expectedRevision: openingId,
        expectedSettingsRevision: store.chat(chat.id).settingsRevision,
        idempotencyKey: randomUUID(),
      },
      (c) => ({
        chatId: chat.id,
        parentRevision: openingId,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: '홈웨어로 갈아입었다.',
        history: store.history(openingId),
        resources: store.profiles.resources(chat.id, profileAtOpen),
        profile: profileAtOpen,
      })
    ).run;
    store.startRun(branchARun.id);
    const scene2A = store.completeRun(
      branchARun.id,
      '히나노가 홈웨어로 갈아입고 웃었다.\n\n{{img::Hinano_Home_smile}}',
      { modelCalls: 0, inputTokens: null, outputTokens: null, costUsd: null }
    );
    const snap2AStored = readStoredRunSnapshot(store, branchARun.id);
    expect(snap2AStored.visualReceipt?.activeOutfitByEntity[entities.hinano.id]).toBe('home');

    // Child of Branch A (scene-3a preview): inherits `home` from scene-2a!
    const branchAChildContext = resolveNarrativeContext(
      store,
      {
        chatId: chat.id,
        parentRevision: scene2A.id,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '히나노와 거실 테이블에 마주 앉아 따뜻한 차를 마셨다.',
        history: store.history(scene2A.id),
        resources: [],
        profile: store.profiles.snapshot(chat.id, 'inspect', scene2A.id),
      },
      { consumeDirection: false }
    )!;
    expect(
      branchAChildContext.narrative.visualScene?.activeOutfitByEntity[entities.hinano.id]
    ).toBe('home');
    expect(branchAChildContext.narrative.turnFrameMd.toLowerCase()).toContain(
      'hinano_home_default'
    );

    // Branch B / Regeneration from openingId (sibling of scene-2a): MUST inherit `sleep` from openingId, NEVER `home` from sibling scene-2a!
    const branchBContext = resolveNarrativeContext(
      store,
      {
        chatId: chat.id,
        parentRevision: openingId,
        replacement: { sourceRevision: scene2A.id, sourceHash: scene2A.hash },
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '히나노와 잠옷 그대로 아침 차를 마시며 이야기를 나눈다.',
        history: store.history(openingId),
        resources: [],
        profile: profileAtOpen,
      },
      { consumeDirection: false }
    )!;
    expect(branchBContext.narrative.visualScene?.activeOutfitByEntity[entities.hinano.id]).toBe(
      'sleep'
    );
    expect(branchBContext.narrative.turnFrameMd.toLowerCase()).toContain('hinano_sleep_default');
    expect(branchBContext.narrative.turnFrameMd.toLowerCase()).not.toContain('hinano_home_');
    expect(branchBContext.narrative.turnFrameMd.toLowerCase()).not.toContain('hinano_school_');

    // settleSnapshot / releaseEndedSnapshot preserve minimal visualReceipt without keeping bloated narrative!
    const unsettledSnap: RunSnapshot = {
      chatId: chat.id,
      parentRevision: openingId,
      settingsRevision: 1,
      settings: store.chat(chat.id).settings,
      request: '테스트',
      history: store.history(openingId),
      resources: [],
      profile: profileAtOpen,
      narrative: branchBContext.narrative,
    };
    const settled = settleSnapshot(unsettledSnap);
    expect(settled.narrative).toBeUndefined();
    expect(settled.visualReceipt).toBeDefined();
    expect(settled.visualReceipt!.activeOutfitByEntity[entities.hinano.id]).toBe('sleep');
    const released = releaseEndedSnapshot(unsettledSnap);
    expect(released.visualReceipt).toEqual(settled.visualReceipt);

    // Re-reading past opening via buildPackagePresentation stays anchored in `sleep` even after scene-2a changed to `home`!
    const restoredOpening = executionSnapshot(store, openingStoredSnap, {
      narrativeAudience: 'reader',
    });
    const openingSource = store.source(openingId);
    const openingPres = await buildPackagePresentation(restoredOpening, openingSource);
    expect(openingPres.format).toBe('plain-text');
    if (openingPres.format !== 'plain-text') throw new Error('expected plain-text');
    expect(openingPres.visualScene?.activeOutfitByEntity?.[entities.hinano.id]).toBe('sleep');
    expect(openingPres.visualScene?.beats[0]?.imageId).toBe('Hinano_Sleep_curious');
  });
});

describe('PR 2.4: Variants (workSession -> resolvedReaderPresentation) & PackagePresentation contract', () => {
  test('switches resolvedReaderPresentation and workVisualDefaults when workSession fields match visuals.variants and validates against PackagePresentation Zod contract', async () => {
    const app = await createTestApp();
    const bgBlob = putImageBlob(app.store.product, {
      mime: 'image/png',
      base64: (await samplePng(30, 50, 90)).toString('base64'),
    });

    const work = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'World Simulator Variants',
      description: 'Tests workSession variants evaluation',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '무한한 세계 시뮬레이터.',
        worldMd: '장르에 따라 화면 질감이 달라진다.',
        images: [
          {
            id: 'bg_orbital',
            title: 'Orbital Station',
            description: 'SF station panorama',
            blobHash: bgBlob.hash,
            mime: bgBlob.mime,
            allowedUse: 'inline',
          },
        ],
        controls: [
          {
            id: 'genre',
            type: 'select',
            label: '장르',
            options: [
              { id: 'modern', label: '현대 일상' },
              { id: 'sci-fi', label: 'SF' },
              { id: 'noir', label: '누아르' },
            ],
            default: 'modern',
          },
          {
            id: 'rainy',
            type: 'boolean',
            label: '비 오는 밤',
            intent: '비가 내리는 밤 분위기로 서술한다.',
            default: false,
          },
        ],
        presentation: {
          reader: {
            baseThemeId: 'builtin:letter',
            prose: {
              surface: 'paper',
              typeface: 'serif',
              frame: 'book',
              divider: 'ornament',
            },
            stage: { aspect: '16:9', atmosphere: 'day' },
            figure: { style: 'editorial', defaultScale: 'md' },
          },
        },
        visuals: {
          defaultDensity: 'subtle',
          assets: {
            bg_orbital: { role: 'background', use: 'ambient', alt: '궤도 정거장' },
          },
          variants: [
            {
              when: { field: 'genre', equals: 'sci-fi' },
              reader: {
                prose: { surface: 'film', typeface: 'sans', divider: 'stars' },
                stage: { atmosphere: 'night' },
                figure: { style: 'cinema' },
              },
              defaultDensity: 'expressive',
            },
            {
              when: { field: 'genre', equals: 'noir' },
              reader: {
                prose: { surface: 'night', frame: 'panel' },
                stage: { atmosphere: 'rain' },
              },
              defaultDensity: 'vn',
            },
            {
              when: { field: 'rainy', equals: 'true' },
              reader: {
                stage: { atmosphere: 'rain' },
              },
            },
          ],
        },
        openings: [
          {
            id: 'op-world',
            title: '세계 시작',
            textMd: '새로운 세계가 열렸다.\n\n{{img::bg_orbital}}',
          },
        ],
      } satisfies NativeWork,
    }) as NativeWorkContent;

    // 1) Pure unit check of resolveWorkVisualPresentation
    const modernRes = resolveWorkVisualPresentation({
      presentation: work.work.presentation,
      visuals: work.work.visuals,
      workValues: { genre: 'modern', rainy: false },
    });
    expect(modernRes.matchedVariantCount).toBe(0);
    expect(modernRes.defaultDensity).toBe('subtle');
    expect(modernRes.resolvedReaderPresentation?.prose).toMatchObject({
      surface: 'paper',
      typeface: 'serif',
      frame: 'book',
      divider: 'ornament',
    });

    const scifiRainRes = resolveWorkVisualPresentation({
      presentation: work.work.presentation,
      visuals: work.work.visuals,
      workValues: { genre: 'sci-fi', rainy: true },
    });
    expect(scifiRainRes.matchedVariantCount).toBe(2);
    expect(scifiRainRes.defaultDensity).toBe('expressive');
    expect(scifiRainRes.resolvedReaderPresentation?.prose).toMatchObject({
      surface: 'film',
      typeface: 'sans',
      frame: 'book', // preserved from base!
      divider: 'stars',
    });
    expect(scifiRainRes.resolvedReaderPresentation?.stage?.atmosphere).toBe('rain');
    expect(scifiRainRes.resolvedReaderPresentation?.figure?.style).toBe('cinema');

    // 2) End-to-end HTTP GET /api/chats/:id/sources/:sourceId/presentation with workSession = sci-fi!
    const { chat: scifiChat } = createChat(app.store, {
      title: 'SF World Chat',
      botId: work.id,
      nativeStart: {
        packageRevision: work.revision,
        startId: 'op-world',
        values: { genre: 'sci-fi', rainy: false },
        idempotencyKey: 'variant-scifi-chat',
      },
    });
    const scifiSourceId = scifiChat.headRevision!;

    const presRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${scifiChat.id}/sources/${scifiSourceId}/presentation`,
    });
    expect(presRes.statusCode).toBe(200);
    const parsedPres = libraryOperations.readPackagePresentation.output.parse(presRes.json());
    expect(parsedPres.format).toBe('plain-text');
    expect(parsedPres.visualScene).toBeDefined();
    expect(parsedPres.visualScene!.workVisualDefaults).toMatchObject({
      defaultDensity: 'expressive',
      stage: { aspect: '16:9', atmosphere: 'night' },
      figure: { style: 'cinema', defaultScale: 'md' },
    });
    expect(parsedPres.visualScene!.resolvedReaderPresentation?.prose).toMatchObject({
      surface: 'film',
      typeface: 'sans',
      frame: 'book',
      divider: 'stars',
    });
    expect(parsedPres.visualScene!.beats).toHaveLength(1);
    expect(parsedPres.visualScene!.beats[0]).toMatchObject({
      ordinal: 0,
      imageId: 'bg_orbital',
      role: 'background',
      url: `/api/package-image-blobs/${bgBlob.hash}`,
    });

    // 3) Separate chat with workSession = noir switches to noir presentation cleanly!
    const { chat: noirChat } = createChat(app.store, {
      title: 'Noir World Chat',
      botId: work.id,
      nativeStart: {
        packageRevision: work.revision,
        startId: 'op-world',
        values: { genre: 'noir', rainy: false },
        idempotencyKey: 'variant-noir-chat',
      },
    });
    const noirPresRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${noirChat.id}/sources/${noirChat.headRevision!}/presentation`,
    });
    expect(noirPresRes.statusCode).toBe(200);
    const parsedNoir = libraryOperations.readPackagePresentation.output.parse(noirPresRes.json());
    expect(parsedNoir.visualScene?.workVisualDefaults?.defaultDensity).toBe('vn');
    expect(parsedNoir.visualScene?.resolvedReaderPresentation?.prose).toMatchObject({
      surface: 'night',
      frame: 'panel',
    });
    expect(parsedNoir.visualScene?.resolvedReaderPresentation?.stage?.atmosphere).toBe('rain');
  });

  test('Zone 2 <work_visual_guide> compresses public visual catalogs, enforces fail-closed filtering, and falls back cleanly above 12,000 chars', () => {
    const hash = 'a'.repeat(64);
    const makeImg = (
      id: string,
      allowedUse: PackageImage['allowedUse'] = 'inline'
    ): PackageImage => ({
      id,
      title: id,
      description: '',
      blobHash: hash,
      mime: 'image/webp',
      allowedUse,
    });

    // 1) 3-axis structured catalog (chars x outfits x exprs + standalone CGs) -> factored compression
    const chars = ['Hana', 'Mina', 'Sora', 'Yuna', 'Rina', 'Kana'];
    const outfits = ['Casual', 'Uniform', 'Swim'];
    const exprs = ['Default', 'Smile', 'Angry', 'Sad', 'Blush', 'Surprised'];
    const structuredNames: string[] = [];
    for (const c of chars) {
      for (const o of outfits) {
        for (const e of exprs) {
          structuredNames.push(`${c}_${o}_${e}`);
        }
      }
    }
    structuredNames.push('CG_Opening_01', 'CG_Festival_02');

    let blobReads = 0;
    const makeGuardedImg = (
      id: string,
      allowedUse: PackageImage['allowedUse'] = 'inline'
    ): PackageImage => ({
      id,
      title: id,
      description: '',
      get blobHash() {
        blobReads++;
        return hash;
      },
      mime: 'image/webp',
      allowedUse,
    });

    const structuredWork: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'> = {
      portraitImageId: 'default_cover',
      images: [
        makeGuardedImg('default_cover', 'both'),
        makeGuardedImg('profile_only', 'profile'),
        makeGuardedImg('hidden_draft'),
        makeGuardedImg('secret_reveal'),
        makeGuardedImg('author_only_note'),
        makeGuardedImg('known_by_only'),
        makeGuardedImg('archived_char_smile'),
        ...structuredNames.map((id) => makeGuardedImg(id)),
      ],
      visuals: {
        assets: {
          hidden_draft: { role: 'cg', use: 'hidden' },
          secret_reveal: { role: 'cg', visibility: { kind: 'requires-secret', secretId: 's-1' } },
          author_only_note: { role: 'illustration', visibility: { kind: 'author-only' } },
          known_by_only: {
            role: 'cg',
            visibility: { kind: 'known-by', entityIds: ['e-1'] },
          },
          archived_char_smile: { role: 'portrait', entityId: 'e-archived' },
        },
      },
    };

    const excluded = new Set(['archived_char_smile']);
    const rendered = renderNativeWorkVisualGuide(structuredWork, { excludedImageIds: excluded });
    expect(rendered).toBeDefined();
    expect(blobReads).toBe(0);
    expect(rendered).toContain(NATIVE_VISUAL_PUBLIC_CATALOG_HEADING);
    expect(rendered).toContain(FACTORED_IMAGE_NAMES_GUIDANCE);
    for (const forbidden of [
      'default_cover',
      'profile_only',
      'hidden_draft',
      'secret_reveal',
      'author_only_note',
      'known_by_only',
      'archived_char_smile',
    ]) {
      expect(rendered).not.toContain(forbidden);
    }
    const payloadLine = rendered!.split('\n').at(-1)!;
    const parsedCatalog = JSON.parse(payloadLine) as FactoredImageNameCatalog;
    expect(expandFactoredImageNames(parsedCatalog)).toEqual([...structuredNames].sort());
    expect(payloadLine.length).toBeLessThan(JSON.stringify(structuredNames).length * 0.5);

    // 2) Explicit alias preference & case-insensitive collision fallback to `work/<id>`
    const aliasWork: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'> = {
      images: [makeImg('img_001'), makeImg('img_002'), makeImg('img_003'), makeImg('shared_alias')],
      visuals: {
        assets: {
          img_001: { role: 'portrait', aliases: ['mina_happy'] },
          img_002: { role: 'portrait', aliases: ['dup_alias'] },
          img_003: { role: 'portrait', aliases: ['DUP_ALIAS'] },
          shared_alias: { role: 'cg' },
        },
      },
    };
    expect(collectPublicNativeVisualNames(aliasWork)).toEqual([
      'img_002',
      'img_003',
      'mina_happy',
      'shared_alias',
    ]);
    const idCollisionWork: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'> = {
      images: [
        makeImg('hero_pose'),
        makeImg('other_img'),
        makeImg('icon_badge'),
        makeImg('sd_hana'),
      ],
      visuals: {
        assets: {
          other_img: { role: 'portrait', aliases: ['HERO_POSE'] },
          sd_hana: { role: 'icon' },
        },
      },
    };
    expect(collectPublicNativeVisualNames(idCollisionWork)).toEqual([
      'other_img',
      'sd_hana',
      'work/hero_pose',
    ]);

    // 3) Over-12,000-char unstructured mega-catalog falls back to ON_DEMAND_ASSETS_GUIDANCE
    const megaImages = Array.from({ length: 700 }, (_, i) =>
      makeImg(`unique_${sha256Hex(`asset:${i}`).slice(0, 24)}`)
    );
    const megaCatalog = renderNativeWorkPublicVisualCatalog({ images: megaImages });
    expect(megaCatalog).toBeDefined();
    expect(megaCatalog).toContain(ON_DEMAND_ASSETS_GUIDANCE);
    expect(megaCatalog).toContain('700 public assets');
    expect(megaCatalog!.length).toBeLessThan(500);

    // 4) End-to-end archived entity exclusion in Zone 2 <work_visual_guide>
    const store = createTestStore();
    const { work, entities } = createRichVisualWork(store);
    updateEntity(store, work.id, entities.eunha.id, { archived: true });
    const chat = store.createChat('Archived Visual Exclusion Chat', { botId: work.id });
    const cur = store.chat(chat.id);
    const profile = store.profiles.snapshot(chat.id, 'inspect', cur.headRevision);
    const frozen = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: cur.settingsRevision,
        settings: cur.settings,
        request: '동아리방으로 들어선다.',
        history: [],
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    expect(frozen.narrative?.archivedVisualImageIds).toEqual(
      expect.arrayContaining(['seoeunha_neon_default', 'seoeunha_neon_smile'])
    );
    const comp = compileNativePresetToSemanticIr({
      program: createEmptyNativeCreativeProgram(),
      snapshot: frozen,
      packages: [],
      input: buildMainInput(frozen, [], [], { excludeIndexedEntityCatalog: true }),
    });
    const visualGuideMsg = comp.messages.find((m) => m.id === 'semantic.canon.visual-guide');
    expect(visualGuideMsg).toBeDefined();
    const guideText = (visualGuideMsg!.content[0] as { text: string }).text;
    expect(guideText).toContain(NATIVE_VISUAL_PUBLIC_CATALOG_HEADING);
    expect(guideText).not.toContain('seoeunha_neon');
    expect(guideText).not.toContain('cg_secret_truth');
    expect(guideText).not.toContain('cg_hidden_draft');
  });
});
