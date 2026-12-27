import { defaultCreativePolicy, resolveCreativePolicy } from '../core/creative-policy.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { isNativeWorkContent, NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { NATIVE_TRANSFER_FORMAT } from '../core/native-transfer.js';
import {
  validateNativeTransfer,
  validatePreparedNativeTransfer,
} from '../core/native-transfer-validation.js';
import { createEmptyNativeWork, validateNativeWork } from '../core/native-work.js';
import {
  applyNativeArchive,
  prepareNativeArchive,
} from '../server/library/native-transfer-archive.js';
import { nativeArchiveStream } from '../server/library/native-transfer-archive-codec.js';
import { importResourceBundle, inspectBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import type { Store } from '../server/store.js';
import { createTestStore } from './fixtures/story.js';

function createMinimalWav(): Buffer {
  const dataBytes = 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24); // sample rate
  buf.writeUInt32LE(16000, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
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

/**
 * Permanent regression fixture reproducing a v0.63.1 (native-transfer v6) export
 * containing retired Mustache htmlTemplate/renderMode views, pin/overlay placements,
 * pinSlot, and native presentation.storyUi.
 */
function buildLegacyV0631Transfer(prepared: boolean) {
  const baseWork = createEmptyNativeWork();
  return {
    format: NATIVE_TRANSFER_FORMAT,
    version: 6,
    roots: [{ kind: 'content', key: 'content-1' }],
    contents: [
      {
        key: 'content-1',
        modules: [],
        source: {
          id: 'legacy-v0631-work',
          revision: 1,
          kind: 'bot',
          format: NATIVE_WORK_FORMAT,
          title: 'v0.63.1 레거시 커스텀 뷰 작품',
          description: 'v0.63.1 시절에 내보낸 백업 픽스처',
          work: {
            ...baseWork,
            premiseMd: '안개 낀 항구 도시의 이야기.',
            worldMd: '항구와 등대.',
            openings: [
              {
                id: 'opening-1',
                title: '첫 장면',
                textMd: '파도 소리가 멀리서 들려왔다.',
              },
            ],
            presentation: {
              reader: {
                prose: {
                  surface: 'paper',
                },
              },
              storyUi: {
                baseStyle: 'editorial',
                customCss: '.card { color: inherit; }',
              },
            },
            views: [
              {
                tag: 'status-pin',
                title: '상태 핀',
                placement: 'pin',
                pinSlot: 'hud',
                renderMode: 'template',
                htmlTemplate: '<div class="pin">{{props.title}}</div>',
                css: '.pin { padding: 8px; }',
              },
              {
                tag: 'quest-card',
                title: '의뢰 카드',
                placement: 'block',
                htmlTemplate: '<article>{{slots.default}}</article>',
              },
            ],
          },
        },
      },
    ],
    prompts: [],
    images: [],
    ...(prepared ? {} : {}),
  };
}

/**
 * Permanent regression fixture reproducing a v0.66.0 (native-transfer v7) export
 * containing retired startSetup wizard, dock placement + dock config, and
 * deprecated audio theme playback keys (dailyFirstTrack, followUpThemeIds).
 */
function buildLegacyV0660Transfer(wavBytes: Buffer, prepared: boolean) {
  const audioHash = createHash('sha256').update(wavBytes).digest('hex');
  const baseWork = createEmptyNativeWork();
  return {
    audioHash,
    payload: {
      format: NATIVE_TRANSFER_FORMAT,
      version: 7,
      roots: [{ kind: 'content', key: 'content-1' }],
      contents: [
        {
          key: 'content-1',
          modules: [],
          source: {
            id: 'legacy-v0660-work',
            revision: 1,
            kind: 'bot',
            format: NATIVE_WORK_FORMAT,
            title: 'v0.66.0 레거시 독·시작마법사 작품',
            description: 'v0.66.0 시절에 내보낸 백업 픽스처',
            work: {
              ...baseWork,
              premiseMd: '겨울 기숙학교의 기록.',
              worldMd: '눈 덮인 본관과 온실.',
              openings: [
                {
                  id: 'opening-1',
                  title: '입학식 전날',
                  textMd: '창밖으로 함박눈이 내렸다.',
                },
              ],
              controls: [
                {
                  id: 'difficulty',
                  label: '분위기',
                  type: 'select',
                  options: [
                    { id: 'calm', label: '차분함' },
                    { id: 'tense', label: '긴장감' },
                  ],
                  default: 'calm',
                },
              ],
              startSetup: {
                enabled: true,
                title: '시작 설정',
                steps: [{ id: 'step-1', title: '분위기 선택', controlIds: ['difficulty'] }],
              },
              audio: {
                tracks: [
                  {
                    id: 'track-snow',
                    kind: 'bgm',
                    title: '눈 내리는 밤',
                    blobHash: audioHash,
                    mime: 'audio/wav',
                  },
                ],
                themes: {
                  winter: {
                    label: '겨울',
                    trackIds: ['track-snow'],
                    dailyFirstTrack: 'track-snow',
                    followUpThemeIds: ['winter'],
                  },
                },
              },
              views: [
                {
                  tag: 'handbook-dock',
                  title: '학생 수첩',
                  placement: 'dock',
                  dock: {
                    label: '수첩',
                    icon: 'book',
                    presentation: 'drawer',
                    position: 'bottom-right',
                  },
                  includeInPrompt: false,
                },
              ],
            },
          },
        },
      ],
      prompts: [],
      images: [],
      media: [
        {
          id: audioHash,
          revision: 1 as const,
          hash: audioHash,
          kind: 'audio' as const,
          mime: 'audio/wav' as const,
          ...(prepared ? {} : { base64: wavBytes.toString('base64') }),
        },
      ],
    },
  };
}

test.each(['novel', 'roleplay'] as const)(
  'old %s defaults disappear field-by-field, leaving only deliberate work settings',
  (mode) => {
    const legacy = buildLegacyV0631Transfer(false);
    const saved = defaultCreativePolicy(mode);
    const convert = (extra: object = {}) => {
      const source = legacy.contents[0]!.source;
      const file = {
        ...legacy,
        contents: [
          {
            ...legacy.contents[0],
            source: {
              ...source,
              work: { ...createEmptyNativeWork(), defaultPolicy: saved, ...extra },
            },
          },
        ],
      };
      const checked = validateNativeTransfer(file);
      const restored = checked.file.contents[0]!.source;
      if (!isNativeWorkContent(restored)) throw new Error('expected native work');
      expect(checked.warnings.map((w) => w.code)).toEqual(['NATIVE_WORK_POLICY_MIGRATED']);
      expect(validateNativeTransfer(checked.file).warnings).toEqual([]);
      return restored.work;
    };
    expect(convert()).toEqual(createEmptyNativeWork());
    saved.context.epistemicMode = 'strict';
    expect(convert().policy).toEqual({ context: { epistemicMode: 'strict' } });
    saved.frame = mode === 'novel' ? 'character' : 'ensemble';
    saved.context.preloadActiveCast = false;
    saved.perspective.focalEntityId = 'focus';
    saved.perspective.person = 'third';
    saved.form = 'epistolary';
    const { policy } = convert();
    expect(policy).toEqual({
      frame: saved.frame,
      form: saved.form,
      perspective: { focalEntityId: 'focus', person: 'third' },
      context: { epistemicMode: 'strict', preloadActiveCast: false },
    });
    expect(
      convert({
        policyInheritance: { authorship: true, perspective: true, form: true, context: true },
      })
    ).toEqual(createEmptyNativeWork());
    for (const next of ['novel', 'roleplay'] as const) {
      const preset = defaultCreativePolicy(next);
      preset.context.voice = 'off';
      preset.perspective.distance = 'omniscient';
      expect(resolveCreativePolicy(preset, policy)).toMatchObject({
        mode: next,
        authorship: preset.authorship,
        frame: saved.frame,
        perspective: { distance: 'limited', focalEntityId: 'focus' },
        context: { epistemicMode: 'strict', voice: 'off' },
      });
    }
  }
);

test('imports v0.63.1 legacy native work transfer (htmlTemplate, pin placement, pinSlot, presentation.storyUi) across JSON and .uimori archive', async () => {
  const legacyJson = buildLegacyV0631Transfer(false);
  const validated = validateNativeTransfer(legacyJson);
  const warningCodes = validated.warnings.map((w) => w.code);
  expect(warningCodes).toContain('NATIVE_WORK_LEGACY_STORY_UI_DROPPED');
  expect(warningCodes).toContain('NATIVE_WORK_LEGACY_HTML_TEMPLATE_DROPPED');
  expect(warningCodes).toContain('NATIVE_WORK_LEGACY_VIEW_PLACEMENT_MIGRATED');

  // Normalized transfer file is self-consistent and idempotent on re-validation.
  const revalidated = validateNativeTransfer(validated.file);
  expect(revalidated.warnings).toEqual([]);

  const entry = validated.file.contents[0]!;
  expect(isNativeWorkContent(entry.source)).toBe(true);
  if (!isNativeWorkContent(entry.source)) throw new Error('expected native work');
  expect(entry.source.work.views?.map((v) => ({ tag: v.tag, placement: v.placement }))).toEqual([
    { tag: 'status-pin', placement: 'stage' },
    { tag: 'quest-card', placement: 'block' },
  ]);
  expect('htmlTemplate' in (entry.source.work.views?.[0] ?? {})).toBe(false);
  expect('pinSlot' in (entry.source.work.views?.[0] ?? {})).toBe(false);
  expect('storyUi' in (entry.source.work.presentation ?? {})).toBe(false);

  // Full JSON import into SQLite store
  const jsonStore = createTestStore();
  const preview = inspectBundle(legacyJson);
  expect(preview.warnings.length).toBeGreaterThanOrEqual(3);
  const receipt = importResourceBundle(jsonStore, {
    file: legacyJson,
    digest: preview.digest,
    idempotencyKey: 'legacy-v0631-json',
  });
  const savedId = receipt.items[0]!.id;
  const saved = jsonStore.product.stored('content', savedId);
  expect(saved && isNativeWorkContent(saved)).toBe(true);

  // Full .uimori ZIP archive round-trip (prepare -> apply -> read)
  const archiveStore = createTestStore();
  const manifest = {
    format: 'uimori-archive',
    version: 1,
    kind: 'resources',
    resources: buildLegacyV0631Transfer(true),
    images: [],
  };
  const archiveBytes = await streamToBuffer(
    nativeArchiveStream([
      { name: 'manifest.json', read: () => Buffer.from(JSON.stringify(manifest)) },
    ])
  );
  const uploadId = stageUpload(archiveStore, archiveBytes);
  const prepared = await prepareNativeArchive(archiveStore, uploadId, 'resources');
  expect(prepared.warnings.map((w) => w.code)).toContain(
    'NATIVE_WORK_LEGACY_HTML_TEMPLATE_DROPPED'
  );
  expect(prepared.warnings.map((w) => w.code)).toContain(
    'NATIVE_WORK_LEGACY_VIEW_PLACEMENT_MIGRATED'
  );

  const applied = applyNativeArchive(archiveStore, {
    preparedId: prepared.preparedId,
    digest: prepared.digest,
    idempotencyKey: 'legacy-v0631-archive',
  });
  const archivedContent = archiveStore.product.stored('content', applied.items[0]!.id);
  expect(archivedContent && isNativeWorkContent(archivedContent)).toBe(true);
  if (archivedContent && isNativeWorkContent(archivedContent)) {
    expect(archivedContent.work.views?.[0]?.placement).toBe('stage');
    expect(archivedContent.work.presentation?.reader?.prose?.surface).toBe('paper');
  }
});

test('imports v0.66.0 legacy native work transfer (startSetup, dock view, deprecated audio theme keys) across JSON and .uimori archive', async () => {
  const wav = createMinimalWav();
  const { payload: legacyJson } = buildLegacyV0660Transfer(wav, false);
  const validated = validateNativeTransfer(legacyJson);
  const warningCodes = validated.warnings.map((w) => w.code);
  expect(warningCodes).toContain('NATIVE_WORK_LEGACY_START_SETUP_DROPPED');
  expect(warningCodes).toContain('NATIVE_WORK_LEGACY_AUDIO_THEME_FIELDS_DROPPED');
  expect(warningCodes).toContain('NATIVE_WORK_LEGACY_VIEW_PLACEMENT_MIGRATED');

  const entry = validated.file.contents[0]!;
  if (!isNativeWorkContent(entry.source)) throw new Error('expected native work');
  expect('startSetup' in entry.source.work).toBe(false);
  expect(entry.source.work.views?.[0]?.placement).toBe('stage');
  expect('dock' in (entry.source.work.views?.[0] ?? {})).toBe(false);
  expect(entry.source.work.audio?.themes?.winter).toEqual({
    label: '겨울',
    trackIds: ['track-snow'],
  });

  // Full .uimori ZIP archive with embedded audio media blob
  const archiveStore = createTestStore();
  const { audioHash, payload: preparedResources } = buildLegacyV0660Transfer(wav, true);
  const manifest = {
    format: 'uimori-archive',
    version: 1,
    kind: 'resources',
    resources: preparedResources,
    images: [],
    media: [{ hash: audioHash, kind: 'audio', mime: 'audio/wav', bytes: wav.length }],
  };
  const archiveBytes = await streamToBuffer(
    nativeArchiveStream([
      { name: 'manifest.json', read: () => Buffer.from(JSON.stringify(manifest)) },
      { name: `media/${audioHash}.bin`, read: () => wav },
    ])
  );
  const uploadId = stageUpload(archiveStore, archiveBytes);
  const prepared = await prepareNativeArchive(archiveStore, uploadId, 'resources');
  expect(prepared.warnings.map((w) => w.code)).toContain('NATIVE_WORK_LEGACY_START_SETUP_DROPPED');
  expect(prepared.warnings.map((w) => w.code)).toContain(
    'NATIVE_WORK_LEGACY_VIEW_PLACEMENT_MIGRATED'
  );

  const applied = applyNativeArchive(archiveStore, {
    preparedId: prepared.preparedId,
    digest: prepared.digest,
    idempotencyKey: 'legacy-v0660-archive',
  });
  const archivedContent = archiveStore.product.stored('content', applied.items[0]!.id);
  expect(archivedContent && isNativeWorkContent(archivedContent)).toBe(true);
  if (archivedContent && isNativeWorkContent(archivedContent)) {
    expect(archivedContent.work.views?.[0]?.placement).toBe('stage');
    expect(archivedContent.work.controls?.[0]?.id).toBe('difficulty');
    expect(archivedContent.work.audio?.tracks?.[0]?.id).toBe('track-snow');
  }
});

test('keeps strict validation for direct validateNativeWork edits, unknown fields, and unmigrated v7 fields in v6 transfers', () => {
  const baseWork = createEmptyNativeWork();
  expect(() =>
    validateNativeWork({
      ...baseWork,
      startSetup: { enabled: true },
    })
  ).toThrow();
  expect(() =>
    validateNativeWork({
      ...baseWork,
      views: [{ tag: 'old', title: 'Old', placement: 'dock' }],
    })
  ).toThrow();

  const unknownFieldTransfer = buildLegacyV0631Transfer(true);
  (unknownFieldTransfer.contents[0]!.source.work as Record<string, unknown>).unknownBogusKey = 123;
  expect(() => validatePreparedNativeTransfer(unknownFieldTransfer)).toThrow(
    'NATIVE_TRANSFER_CONTENT'
  );

  // A v6 transfer that declares native stage placement directly (without legacy pin/overlay migration) still requires v7.
  const illegalV6Stage = {
    format: NATIVE_TRANSFER_FORMAT,
    version: 6,
    roots: [{ kind: 'content', key: 'content-1' }],
    contents: [
      {
        key: 'content-1',
        modules: [],
        source: {
          id: 'bad-v6-stage',
          revision: 1,
          kind: 'bot',
          format: NATIVE_WORK_FORMAT,
          title: 'Invalid v6 stage',
          description: '',
          work: {
            ...baseWork,
            views: [{ tag: 'hud', title: 'HUD', placement: 'stage' }],
          },
        },
      },
    ],
    prompts: [],
    images: [],
  };
  expect(() => validatePreparedNativeTransfer(illegalV6Stage)).toThrow('NATIVE_TRANSFER_FORMAT');
});
