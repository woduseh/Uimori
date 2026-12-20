import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
} from '../core/content-model.js';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import { NATIVE_TRANSFER_VERSION_V7, NATIVE_TRANSFER_VERSION_V8 } from '../core/native-transfer.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { packageSlots } from '../core/package-context.js';
import type { RunSnapshot } from '../core/types.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { currentChatTranslationGuide } from '../server/execution/translation-guide.js';
import { diagnoseCode } from '../server/helper/helper-code-tools.js';
import {
  cloneHelperResource,
  commitHelperAssetUpload,
  deleteOrPruneHelperAsset,
  patchSingleResource,
  prepareHelperAssetUpload,
  readSingleResource,
  saveHelperResource,
  undoHelperResource,
  updateImageMetadata,
} from '../server/helper/helper-resource-tools.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { LEGACY_NATIVE_CONTENT_MIGRATION_KEY } from '../server/library/legacy-content-migration.js';
import {
  applyNativeArchive,
  exportNativeArchive,
  prepareNativeArchive,
} from '../server/library/native-transfer-archive.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { applyRisuImport, prepareRisuImport } from '../server/risu/risu-import.js';
import { projectNativeRisuPackage } from '../server/risu/risu-native-projection.js';
import { Store } from '../server/store.js';
import { isNativeWorkOnlySnapshot } from '../server/story/story-ui-assets.js';
import { nativeContent } from './fixtures/native-content.js';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-native-content-'));
  tempDirs.push(dir);
  return join(dir, 'uimori.sqlite');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function storeSampleImage(store: Store) {
  return putImageBlob(store.product, {
    mime: 'image/png',
    base64: ONE_PIXEL_PNG_BASE64,
  });
}

function buildStandaloneLegacyModule(
  id: string,
  moduleDoc: Record<string, unknown>,
  extras: {
    assets?: { name: string; uri: string; imageId: string }[];
    images?: {
      id: string;
      title: string;
      description: string;
      mime: 'image/png';
      blobHash: string;
      allowedUse: 'both' | 'profile' | 'inline';
    }[];
  } = {}
) {
  const nativeRisu = {
    version: 1 as const,
    card: {},
    module: moduleDoc,
    assets: extras.assets ?? [],
    sourceHash: createHash('sha256').update(JSON.stringify(moduleDoc)).digest('hex'),
  };
  return projectNativeRisuPackage(
    {
      version: 2,
      id,
      revision: 1,
      title: String(moduleDoc.name ?? 'Module'),
      description: String(moduleDoc.description ?? ''),
      lore: [],
      images: extras.images ?? [],
      nativeRisu,
    },
    'module'
  ).pkg;
}

describe('NativePersonaContent & NativeModuleContent independence', () => {
  test('CRUD, validation, format immutability, db_query agent_resources, and helper tools', async () => {
    const store = new Store(createTempDbPath(), { testMode: true });
    try {
      const blob = storeSampleImage(store);

      const savedModule = store.product.content({
        format: NATIVE_MODULE_FORMAT,
        kind: 'module',
        title: '캠퍼스 로어 모듈',
        description: '레만 학원 배경 설정',
        module: {
          version: 1,
          documents: [
            {
              id: 'doc-campus',
              title: '레만 학원 규율',
              mode: 'always',
              textMd: '학생회실은 동관 3층에 위치한다.',
            },
          ],
          images: [],
          translationGuide: {
            instructions: '격식 있는 학원 어투를 유지한다.',
            terms: [{ source: 'Léman', target: '레만' }],
          },
        },
      });
      expect(isNativeModuleContent(savedModule)).toBe(true);

      const savedPersona = store.product.content({
        format: NATIVE_PERSONA_FORMAT,
        kind: 'persona',
        title: '유소아',
        description: '도쿄 거주 엔지니어 출신 소녀',
        persona: {
          version: 1,
          profileMd: '장난기 많고 눈치가 빠른 공학도.',
          documents: [
            {
              id: 'doc-past',
              title: '과거 경력',
              mode: 'on-demand',
              keywords: ['서버', '엔지니어'],
              textMd: '백엔드 시스템 설계 경험이 풍부하다.',
            },
          ],
          loreActivationMode: 'risu-keyword',
          images: [
            {
              id: 'soah-main',
              title: '소아 프로필',
              description: '기본 초상화',
              mime: 'image/png',
              blobHash: blob.hash,
              allowedUse: 'both',
            },
          ],
          portraitImageId: 'soah-main',
          appearanceProfiles: [
            {
              id: 'soah',
              name: 'Yoo So-ah',
              gender: 'girl',
              appearance: ' bright eyes, short dark hair, casual cardigan',
              referenceImageId: 'soah-main',
            },
          ],
          translationGuide: {
            instructions: '카노에게는 장난스러운 해요체를 쓴다.',
            terms: [{ source: 'So-ah', target: '소아' }],
          },
          modules: [{ id: savedModule.id, revision: savedModule.revision }],
        },
      });
      expect(isNativePersonaContent(savedPersona)).toBe(true);

      // Cross-format overwrite is rejected
      expect(() =>
        store.product.content(
          {
            kind: 'persona',
            title: '유소아',
            description: '',
            text: '',
            loading: 'pinned',
            relatedIds: [],
            expectedRevision: savedPersona.revision,
            package: nativeContent({ name: '유소아', description: 'legacy' }, {}, 'persona'),
          },
          savedPersona.id
        )
      ).toThrow();

      // db_query agent_resources exposes clean native documents
      const queryResult = executeDbQuery(store.path, {
        sql: `SELECT id, category, json_extract(document, '$.format') AS fmt FROM agent_resources WHERE id IN ('${savedPersona.id}', '${savedModule.id}') ORDER BY category`,
      });
      if (!('rows' in queryResult)) throw new Error('Expected rows in db_query result');
      expect(queryResult.rows).toEqual([
        { id: savedModule.id, category: 'module', fmt: 'native-module-v1' },
        { id: savedPersona.id, category: 'persona', fmt: 'native-persona-v1' },
      ]);

      // resource_read overview & shorthand paths
      const overview = readSingleResource(store, {
        kind: 'content',
        id: savedPersona.id,
      }) as { readyPaths: string[] };
      expect(overview.readyPaths).toContain('/persona/profileMd');
      expect(overview.readyPaths).toContain('/persona/documents');

      const readProfile = readSingleResource(store, {
        kind: 'content',
        id: savedPersona.id,
        path: '/profileMd',
      }) as { text: string };
      expect(readProfile.text).toBe('장난기 많고 눈치가 빠른 공학도.');

      // resource_patch keyed document upsert + protected binary path guard
      const patched = patchSingleResource(store, {
        kind: 'content',
        id: savedPersona.id,
        changes: [
          {
            op: 'set',
            path: '/documents/doc-hobby',
            value: {
              title: '취미',
              mode: 'always',
              textMd: '아키하바라 디저트 카페 탐방.',
            },
          },
        ],
      }) as { revision: number; changedPaths: string[] };
      expect(patched.revision).toBe(savedPersona.revision + 1);
      expect(patched.changedPaths).toEqual(['/persona/documents/doc-hobby']);

      expect(() =>
        patchSingleResource(store, {
          kind: 'content',
          id: savedPersona.id,
          changes: [{ op: 'set', path: '/persona/images', value: [] }],
        })
      ).toThrow(/protected/iu);

      // resource_save asset_upload, image_metadata rename, asset_delete, clone, undo, and drop-assets guard
      await expect(async () =>
        saveHelperResource(store, {
          kind: 'content',
          id: savedPersona.id,
          model: {
            format: NATIVE_PERSONA_FORMAT,
            kind: 'persona',
            title: '유소아',
            description: '',
            persona: createEmptyNativePersona(),
          },
        })
      ).rejects.toThrow(/RESOURCE_SAVE_WOULD_DROP_ASSETS|drop/iu);

      const prepared = await prepareHelperAssetUpload(store, {
        assetKind: 'work-image',
        contentId: savedPersona.id,
        assetId: 'soah-alt',
        title: '소아 사복',
        base64: ONE_PIXEL_PNG_BASE64,
      });
      const uploaded = commitHelperAssetUpload(store, prepared) as { imageId: string };
      expect(uploaded.imageId).toBe('soah-alt');

      updateImageMetadata(store, {
        contentId: savedPersona.id,
        updates: [{ imageId: 'soah-main', newImageId: 'soah-portrait' }],
      });
      const afterRename = store.product.stored('content', savedPersona.id);
      if (!isNativePersonaContent(afterRename)) throw new Error('expected native persona');
      expect(afterRename.persona.portraitImageId).toBe('soah-portrait');
      expect(afterRename.persona.appearanceProfiles?.[0]?.referenceImageId).toBe('soah-portrait');

      deleteOrPruneHelperAsset(store, {
        contentId: savedPersona.id,
        imageId: 'soah-portrait',
      });
      const afterDelete = store.product.stored('content', savedPersona.id);
      if (!isNativePersonaContent(afterDelete)) throw new Error('expected native persona');
      expect(afterDelete.persona.portraitImageId).toBeUndefined();
      expect(afterDelete.persona.appearanceProfiles?.[0]?.referenceImageId).toBeUndefined();

      const cloned = cloneHelperResource(store, {
        kind: 'content',
        sourceId: savedPersona.id,
        title: '유소아 (사본)',
      });
      expect(cloned.created).toBe(true);
      const clonedStored = store.product.stored('content', cloned.id);
      expect(isNativePersonaContent(clonedStored)).toBe(true);
      expect(clonedStored.title).toBe('유소아 (사본)');

      const undone = undoHelperResource(store, {
        kind: 'content',
        id: savedPersona.id,
      });
      const restored = store.product.stored('content', savedPersona.id);
      if (!isNativePersonaContent(restored)) throw new Error('expected native persona');
      expect(restored.revision).toBe(undone.revision);
      expect(restored.persona.portraitImageId).toBe('soah-portrait');

      // code_check diagnoseCode handles native persona & module cleanly
      const diagnosis = await diagnoseCode(
        store,
        { kind: 'content', id: savedPersona.id },
        () => true
      );
      expect(diagnosis).toMatchObject({
        kind: 'content',
        format: 'native-persona-v1',
        total: 0,
        findings: [],
      });
    } finally {
      store.close();
    }
  });

  test('runtime attachment projection, zero-Risu execution, and cross-format transitive modules', () => {
    const store = new Store(createTempDbPath(), { testMode: true });
    try {
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '긴자의 밤',
        description: '네이티브 작품',
        work: {
          ...createEmptyNativeWork(),
          premiseMd: '긴자 사거리에서 시작되는 이야기.',
          openings: [{ id: 'op-1', title: '첫 만남', textMd: '비가 내린다.' }],
        },
      });

      const storyUiModule = store.product.content({
        format: NATIVE_MODULE_FORMAT,
        kind: 'module',
        title: '인연 로어 및 Story UI',
        description: '네이티브 모듈',
        module: {
          version: 1,
          documents: [
            {
              id: 'lore-0',
              title: '인연 연대기',
              mode: 'always',
              textMd: '카노와 {{user}}의 비밀 약속.',
            },
            {
              id: 'lore-1',
              title: '비공개 일기장',
              mode: 'on-demand',
              keywords: ['일기장'],
              textMd: '서랍 속 비공개 기록.',
            },
          ],
          loreActivationMode: 'model',
          images: [],
          translationGuide: {
            instructions: '모듈 번역 지침',
            terms: [{ source: 'Kano', target: '카노' }],
          },
        },
      });

      const persona = store.product.content({
        format: NATIVE_PERSONA_FORMAT,
        kind: 'persona',
        title: 'Yoo So-ah',
        description: '네이티브 페르소나',
        persona: {
          version: 1,
          profileMd: '유소아의 프로필 본문.',
          images: [],
          appearanceProfiles: [
            {
              id: 'soah',
              name: 'Yoo So-ah',
              appearance: 'long dark hair, warm smile',
            },
          ],
          translationGuide: {
            instructions: '페르소나 번역 지침',
            terms: [{ source: 'So-ah', target: '유소아' }],
          },
        },
      });

      const chat = store.createChat('네이티브 조합 세션', {
        botId: work.id,
        persona: { id: persona.id, revision: persona.revision },
      });
      const initialProfile = store.product.profile(chat.id);
      store.product.updateProfile(chat.id, {
        expectedRevision: initialProfile.revision,
        packageAttachments: [
          ...(initialProfile.packageAttachments ?? []),
          { id: storyUiModule.id, revision: storyUiModule.revision, role: 'module' },
        ],
      });

      // Pure NativeWork + NativePersona + NativeModule triggers ZERO Risu runtime
      expect(store.product.hasNativeRisuAttachments(chat.id)).toBe(false);
      const profileSnapshot = store.product.snapshotReadOnly(chat.id, 'inspect');
      const runSnap: RunSnapshot = {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '안녕',
        resources: [],
        history: [],
        profile: profileSnapshot,
      };
      expect(isNativeWorkOnlySnapshot(runSnap)).toBe(true);

      const slots = packageSlots(runSnap, 'main');
      expect(slots.persona).toBe('유소아의 프로필 본문.');
      expect(slots.lore).toContain('카노와 Yoo So-ah의 비밀 약속.');
      expect(slots.lore).not.toContain('서랍 속 비공개 기록.');

      const guide = currentChatTranslationGuide(store, chat.id);
      expect(guide).not.toBeNull();
      expect(guide!.instructions).toContain('페르소나 번역 지침');
      expect(guide!.instructions).toContain('모듈 번역 지침');
      expect(guide!.terms.map((t) => t.target)).toEqual(expect.arrayContaining(['유소아', '카노']));

      const profiles = defaultIllustrationProfiles(store, chat.id);
      expect(profiles.some((p) => p.name === 'Yoo So-ah')).toBe(true);

      // Cross-format 1: LegacyRisuContent bot -> transitive NativeModuleContent
      const legacyBot = store.product.content({
        kind: 'bot',
        title: '레거시 카노 봇',
        description: '',
        text: '카노 설명',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent(
          { name: '레거시 카노 봇', description: '카노 설명' },
          { modules: [{ id: storyUiModule.id, revision: storyUiModule.revision }] },
          'bot'
        ),
      });
      const legacyChat = store.createChat('교차 포맷 봇 세션', { botId: legacyBot.id });
      const legacySnap = store.product.snapshotReadOnly(legacyChat.id, 'inspect');
      expect(legacySnap.packageAttachments?.map((a) => a.id)).toEqual([
        legacyBot.id,
        storyUiModule.id,
      ]);

      // Cross-format 2: NativePersonaContent (Aranya pattern) -> transitive LegacyRisuContent .risum module
      const risumModule = store.product.content({
        kind: 'module',
        title: '테마이아 & 살미아',
        description: 'Risu 런타임 모듈',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: buildStandaloneLegacyModule('risum-mod', {
          name: '테마이아 & 살미아',
          description: 'Risu 런타임 모듈',
          lorebook: [],
          regex: [{ comment: 'hud', in: 'foo', out: 'bar', type: 'editdisplay' }],
        }),
      });
      const aranyaPersona = store.product.content({
        format: NATIVE_PERSONA_FORMAT,
        kind: 'persona',
        title: 'Aranya',
        description: '모듈 연결 페르소나',
        persona: {
          version: 1,
          profileMd: '아라냐 프로필',
          images: [],
          modules: [{ id: risumModule.id, revision: risumModule.revision }],
        },
      });
      const hybridChat = store.createChat('아라냐 하이브리드 세션', {
        botId: work.id,
        persona: { id: aranyaPersona.id, revision: aranyaPersona.revision },
      });
      expect(store.product.hasNativeRisuAttachments(hybridChat.id)).toBe(true);
      const hybridProfileSnap = store.product.snapshotReadOnly(hybridChat.id, 'inspect');
      expect(
        isNativeWorkOnlySnapshot({
          ...runSnap,
          chatId: hybridChat.id,
          profile: hybridProfileSnap,
        })
      ).toBe(false);
    } finally {
      store.close();
    }
  });

  test('.uimori v8 archive round-trip preserves v7 for NativeWork-only bundles and remaps transitive native modules', async () => {
    const sourceStore = new Store(createTempDbPath(), { testMode: true });
    const targetStore = new Store(createTempDbPath(), { testMode: true });
    try {
      const blob = storeSampleImage(sourceStore);

      const workOnly = sourceStore.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '스크립트 작품',
        description: '',
        work: {
          ...createEmptyNativeWork(),
          openings: [{ id: 'op-hidden', title: '숨김 오프닝', textMd: '비공개', hidden: true }],
        },
      });
      const v7Bundle = captureResourceBundle(
        sourceStore,
        [{ kind: 'content', id: workOnly.id }],
        'library'
      );
      expect(v7Bundle.version).toBe(NATIVE_TRANSFER_VERSION_V7);

      const childMod = sourceStore.product.content({
        format: NATIVE_MODULE_FORMAT,
        kind: 'module',
        title: '전이 네이티브 모듈',
        description: '자식 모듈',
        module: {
          ...createEmptyNativeModule(),
          documents: [{ id: 'm-1', title: '배경', mode: 'always', textMd: '전이 모듈 본문' }],
        },
      });
      const persona = sourceStore.product.content({
        format: NATIVE_PERSONA_FORMAT,
        kind: 'persona',
        title: '전이 네이티브 페르소나',
        description: '루트 페르소나',
        persona: {
          version: 1,
          profileMd: '페르소나 본문',
          images: [
            {
              id: 'p-img',
              title: '초상화',
              description: '',
              mime: 'image/png',
              blobHash: blob.hash,
              allowedUse: 'profile',
            },
          ],
          portraitImageId: 'p-img',
          modules: [{ id: childMod.id, revision: childMod.revision }],
        },
      });

      const v8Bundle = captureResourceBundle(
        sourceStore,
        [{ kind: 'content', id: persona.id }],
        'library'
      );
      expect(v8Bundle.version).toBe(NATIVE_TRANSFER_VERSION_V8);
      const exported = exportNativeArchive(sourceStore, v8Bundle);
      const chunks: Buffer[] = [];
      for await (const chunk of exported) {
        chunks.push(Buffer.from(chunk));
      }
      const archiveBytes = Buffer.concat(chunks);
      const uploadId = randomBytes(16).toString('hex');
      const uploadDir = uploadDirectory(targetStore.path);
      mkdirSync(uploadDir, { recursive: true });
      writeFileSync(join(uploadDir, `${uploadId}.bin`), archiveBytes);
      const prepared = await prepareNativeArchive(targetStore, uploadId, 'resources');
      const imported = applyNativeArchive(targetStore, {
        preparedId: prepared.preparedId,
        digest: prepared.digest,
        idempotencyKey: 'v8-import-1',
      });
      expect(imported.created).toBe(true);
      const importedPersonaItem = imported.items.find(
        (i: { title: string }) => i.title === '전이 네이티브 페르소나'
      )!;
      const importedModuleItem = imported.items.find(
        (i: { title: string }) => i.title === '전이 네이티브 모듈'
      )!;
      const storedPersona = targetStore.product.stored('content', importedPersonaItem.id);
      const storedMod = targetStore.product.stored('content', importedModuleItem.id);
      expect(isNativePersonaContent(storedPersona)).toBe(true);
      expect(isNativeModuleContent(storedMod)).toBe(true);
      if (isNativePersonaContent(storedPersona)) {
        expect(storedPersona.persona.modules?.[0]?.id).toBe(storedMod.id);
        expect(storedPersona.persona.portraitImageId).toBe('p-img');
      }
    } finally {
      sourceStore.close();
      targetStore.close();
    }
  });

  test('hook-free persona card import converts directly to NativePersonaContent', async () => {
    const store = new Store(createTempDbPath(), { testMode: true });
    try {
      const card = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
          name: 'Celestine',
          description: '황실 천문학자 페르소나 프로필.',
          creator_notes: '별을 읽는 학자',
          first_mes: '',
          character_book: {
            entries: [
              {
                name: '천문대 열쇠',
                keys: ['천문대'],
                content: '북쪽 탑의 열쇠를 지니고 있다.',
                enabled: true,
                constant: false,
                insertion_order: 10,
              },
            ],
          },
          extensions: { risuai: {} },
        },
      };
      const source = {
        name: 'celestine.json',
        base64: Buffer.from(JSON.stringify(card), 'utf8').toString('base64'),
      };
      const preview = prepareRisuImport({ source, kind: 'persona' });
      const applied = await applyRisuImport(store, {
        source,
        kind: 'persona',
        digest: preview.digest,
        allowPartial: true,
        idempotencyKey: 'hook-free-persona',
      });
      const saved = store.product.stored('content', applied.receipt.items[0]!.id);
      expect(isNativePersonaContent(saved)).toBe(true);
      if (isNativePersonaContent(saved)) {
        expect(saved.persona.profileMd).toBe('황실 천문학자 페르소나 프로필.');
        expect(saved.persona.documents).toEqual([
          {
            id: 'lore-0',
            title: '천문대 열쇠',
            mode: 'on-demand',
            keywords: ['천문대'],
            order: 10,
            textMd: '북쪽 탑의 열쇠를 지니고 있다.',
          },
        ]);
      }
    } finally {
      store.close();
    }
  });

  test('startup migration losslessly upgrades eligible personas & modules while preserving genuine .risum modules', () => {
    const dbPath = createTempDbPath();
    let seedStore: Store | null = new Store(dbPath, { testMode: true });
    let risumClockId = '';
    let risumAssetsId = '';
    let risumThemeiaId = '';
    let risumPositionedId = '';
    let pureStoryUiModId = '';
    let leeNayunId = '';
    let aranyaId = '';

    try {
      const blob = storeSampleImage(seedStore);

      // 1. Genuine .risum modules that MUST stay LegacyRisuContent
      const risumClock = seedStore.product.content({
        kind: 'module',
        title: '[범용] 세계 시계',
        description: '오프스크린 압박 엔진',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: buildStandaloneLegacyModule('mod-clock', {
          name: '[범용] 세계 시계',
          description: '오프스크린 압박 엔진',
          customModuleToggle: 'clock=시계=select=끔,켬',
          lorebook: [
            {
              comment: '시계 지침',
              content: '{{getglobalvar::toggle_clock}} 활성화 시 작동',
              alwaysActive: true,
              insertorder: 10,
            },
          ],
        }),
      });
      risumClockId = risumClock.id;

      const risumAssets = seedStore.product.content({
        kind: 'module',
        title: '키보토스 에셋 모듈',
        description: '스프라이트 팩',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: buildStandaloneLegacyModule(
          'mod-assets',
          {
            name: '키보토스 에셋 모듈',
            description: '스프라이트 팩',
            lorebook: [{ comment: '에셋 목록', content: '에셋 가이드', alwaysActive: true }],
          },
          {
            images: [
              {
                id: 'sprite-1',
                title: 'aru_smile',
                description: '',
                mime: 'image/png',
                blobHash: blob.hash,
                allowedUse: 'inline',
              },
            ],
            assets: [
              {
                name: 'aru_smile',
                uri: 'embeded://assets/aru_smile.png',
                imageId: 'sprite-1',
              },
            ],
          }
        ),
      });
      risumAssetsId = risumAssets.id;

      const risumThemeia = seedStore.product.content({
        kind: 'module',
        title: '테마이아 & 살미아',
        description: 'CBS와 배경 임베딩 모듈',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: buildStandaloneLegacyModule('mod-themeia', {
          name: '테마이아 & 살미아',
          description: 'CBS와 배경 임베딩 모듈',
          backgroundEmbedding: '<style>.hud { color: red; }</style>',
          lorebook: [
            {
              comment: '상태창',
              content: '{{#when::1::is::1}}HUD{{/when}}',
              alwaysActive: true,
            },
          ],
        }),
      });
      risumThemeiaId = risumThemeia.id;

      const risumPositioned = seedStore.product.content({
        kind: 'module',
        title: '깊이 지정 로어 모듈',
        description: '@@depth 데코레이터 사용',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: buildStandaloneLegacyModule('mod-depth', {
          name: '깊이 지정 로어 모듈',
          description: '@@depth 데코레이터 사용',
          lorebook: [
            {
              comment: '깊이 0 주입',
              content: '@@depth 0\n@@role system\n시스템 하단 고정 지침',
              alwaysActive: true,
            },
          ],
        }),
      });
      risumPositionedId = risumPositioned.id;

      // 2. Pure Uimori Story UI / lore module (with module.extensions.uimori.translationGuide) -> MUST migrate!
      const pureMod = seedStore.product.content({
        kind: 'module',
        title: 'Nakamura Kano · 유소아 인연 로어',
        description: '카노와 소아의 인연 설정',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: buildStandaloneLegacyModule('mod-pure-lore', {
          name: 'Nakamura Kano · 유소아 인연 로어',
          description: '카노와 소아의 인연 설정',
          lorebook: [
            {
              comment: '인연 연대기',
              content: '긴자 전광판 아래에서 시작된 {{user}}와의 인연.',
              alwaysActive: true,
              insertorder: 100,
              enabled: true,
            },
            {
              comment: '츠키지 산책로',
              key: '츠키지, 강변',
              content: '평일 저녁마다 함께 걷는 산책로 (`{{img::guide}}`).',
              alwaysActive: false,
              insertorder: 90,
              enabled: true,
            },
          ],
          extensions: {
            uimori: {
              translationGuide: {
                instructions: '소아 씨 호칭을 유지한다.',
                terms: [{ source: 'Utama', target: '우타마' }],
              },
            },
          },
        }),
      });
      pureStoryUiModId = pureMod.id;

      // 3. Personas: Lee Nayun (with 3 portrait/reference images + nativeRisu.assets) & Aranya (with package.modules -> risumThemeia)
      const leeNayunPkg = projectNativeRisuPackage(
        {
          version: 2,
          id: 'lee-nayun',
          revision: 1,
          title: 'Lee Nayun',
          description: '레만 학원 유학생',
          lore: [],
          portraitImageId: 'img-nayun',
          images: [
            {
              id: 'img-nayun',
              title: 'Nayun',
              description: '',
              mime: 'image/png',
              blobHash: blob.hash,
              allowedUse: 'profile',
            },
          ],
          nativeRisu: {
            version: 1,
            card: {
              name: 'Lee Nayun',
              description: '차분하고 단정한 15세 한국인 유학생.',
              creator_notes: '레만 학원 유학생',
              character_book: { entries: [] },
              extensions: {
                risuai: {},
                uimori: {
                  illustrationProfiles: [
                    {
                      id: 'lee-nayun',
                      name: 'Lee Nayun',
                      appearance: 'midnight-blue hime cut hair, sapphire eyes',
                      referenceImageId: 'Nayun',
                    },
                  ],
                },
              },
            },
            assets: [
              {
                name: 'Nayun',
                uri: 'embeded://assets/uimori/img-nayun.png',
                imageId: 'img-nayun',
              },
            ],
            sourceHash: 'a'.repeat(64),
          },
        },
        'persona'
      ).pkg;
      const leeNayun = seedStore.product.content({
        kind: 'persona',
        title: 'Lee Nayun',
        description: '레만 학원 유학생',
        text: leeNayunPkg.body ?? '',
        loading: 'pinned',
        relatedIds: [],
        package: leeNayunPkg,
      });
      leeNayunId = leeNayun.id;

      const aranya = seedStore.product.content({
        kind: 'persona',
        title: 'Aranya',
        description: '모듈 연결 페르소나',
        text: '아라냐 설정 본문',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent(
          {
            name: 'Aranya',
            description: '아라냐 설정 본문',
            creator_notes: '모듈 연결 페르소나',
          },
          { modules: [{ id: risumThemeia.id, revision: risumThemeia.revision }] },
          'persona'
        ),
      });
      aranyaId = aranya.id;

      // Simulate a pre-upgrade database that has not yet recorded the one-time content migration key.
      seedStore.db
        .prepare('DELETE FROM app_metadata WHERE key = ?')
        .run(LEGACY_NATIVE_CONTENT_MIGRATION_KEY);
    } finally {
      seedStore.close();
      seedStore = null;
    }

    // Reopen Store -> triggers migrateLegacyNativeContents automatically!
    const migratedStore = new Store(dbPath, { testMode: true });
    let nayunRevAfterFirstBoot = 0;
    try {
      // Eligible module migrated cleanly with lore-0 / lore-1 IDs & module translationGuide
      const pureMod = migratedStore.product.stored('content', pureStoryUiModId);
      expect(isNativeModuleContent(pureMod)).toBe(true);
      if (isNativeModuleContent(pureMod)) {
        expect(pureMod.revision).toBe(2);
        expect(pureMod.description).toBe('카노와 소아의 인연 설정');
        expect(pureMod.module.documents.map((d) => ({ id: d.id, mode: d.mode }))).toEqual([
          { id: 'lore-0', mode: 'always' },
          { id: 'lore-1', mode: 'on-demand' },
        ]);
        expect(pureMod.module.documents[1]?.keywords).toEqual(['츠키지', '강변']);
        expect(pureMod.module.translationGuide).toEqual({
          instructions: '소아 씨 호칭을 유지한다.',
          terms: [{ source: 'Utama', target: '우타마' }],
        });
      }

      // Lee Nayun migrated cleanly and asset-stem referenceImageId ("Nayun") resolved to "img-nayun"!
      const nayun = migratedStore.product.stored('content', leeNayunId);
      expect(isNativePersonaContent(nayun)).toBe(true);
      if (isNativePersonaContent(nayun)) {
        nayunRevAfterFirstBoot = nayun.revision;
        expect(nayun.persona.profileMd).toBe('차분하고 단정한 15세 한국인 유학생.');
        expect(nayun.persona.portraitImageId).toBe('img-nayun');
        expect(nayun.persona.appearanceProfiles?.[0]?.referenceImageId).toBe('img-nayun');
      }

      // Aranya migrated cleanly with transitive .risum module reference preserved!
      const aranya = migratedStore.product.stored('content', aranyaId);
      expect(isNativePersonaContent(aranya)).toBe(true);
      if (isNativePersonaContent(aranya)) {
        expect(aranya.persona.modules).toEqual([{ id: risumThemeiaId, revision: 1 }]);
      }

      // All 4 genuine .risum modules remained LegacyRisuContent untouched at revision 1!
      for (const id of [risumClockId, risumAssetsId, risumThemeiaId, risumPositionedId]) {
        const legacyMod = migratedStore.product.stored('content', id);
        expect(isLegacyRisuContent(legacyMod)).toBe(true);
        expect(legacyMod.revision).toBe(1);
      }
    } finally {
      migratedStore.close();
    }

    // Second boot is 100% idempotent
    const secondBootStore = new Store(dbPath, { testMode: true });
    try {
      const nayunAgain = secondBootStore.product.stored('content', leeNayunId);
      expect(nayunAgain.revision).toBe(nayunRevAfterFirstBoot);
    } finally {
      secondBootStore.close();
    }
  });
});
