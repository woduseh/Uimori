import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
} from '../core/content-model.js';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import {
  NATIVE_TRANSFER_VERSION_V7,
  NATIVE_TRANSFER_VERSION_V8,
  NATIVE_TRANSFER_VERSION_V9,
} from '../core/native-transfer.js';
import { validateNativeTransfer } from '../core/native-transfer-validation.js';
import {
  createEmptyNativeWork,
  usesNativeWorkV9Fields,
  validateNativeWork,
} from '../core/native-work.js';
import { packageSlots } from '../core/package-context.js';
import type { RunSnapshot } from '../core/types.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { currentChatTranslationGuide } from '../server/execution/translation-guide.js';
import { diagnoseCode } from '../server/helper/helper-code-tools.js';
import { commitHelperAssetUploads } from '../server/helper/helper-asset-tools.js';
import { prepareHelperAssetUpload } from '../server/helper/helper-asset-input.js';
import { deleteOrPruneHelperAsset } from '../server/helper/helper-asset-removal.js';
import {
  cloneHelperResource,
  patchSingleResource,
  readSingleResource,
  saveHelperResource,
  undoHelperResource,
  updateImageMetadata,
} from '../server/helper/helper-resource-tools.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { tryConvertRisuPersonaToNative } from '../server/risu/risu-persona-conversion.js';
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
      expect(commitHelperAssetUploads(store, [prepared]).items[0]).toMatchObject({
        imageId: 'soah-alt',
      });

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
      const initialProfile = store.profiles.get(chat.id);
      store.profiles.update(chat.id, {
        expectedRevision: initialProfile.revision,
        packageAttachments: [
          ...(initialProfile.packageAttachments ?? []),
          { id: storyUiModule.id, revision: storyUiModule.revision, role: 'module' },
        ],
      });

      // Pure NativeWork + NativePersona + NativeModule triggers ZERO Risu runtime
      expect(store.profiles.hasNativeRisuAttachments(chat.id)).toBe(false);
      const profileSnapshot = store.profiles.snapshotReadOnly(chat.id, 'inspect');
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
      const legacySnap = store.profiles.snapshotReadOnly(legacyChat.id, 'inspect');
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
      expect(store.profiles.hasNativeRisuAttachments(hybridChat.id)).toBe(true);
      const hybridProfileSnap = store.profiles.snapshotReadOnly(hybridChat.id, 'inspect');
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

  test('tryConvertRisuPersonaToNative upgrades eligible Risu persona cards with asset-stem reference resolution and transitive module refs', () => {
    const store = new Store(createTempDbPath(), { testMode: true });
    try {
      const blob = storeSampleImage(store);
      const risumThemeia = store.product.content({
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

      const convertedNayun = tryConvertRisuPersonaToNative({
        title: 'Lee Nayun',
        description: '레만 학원 유학생',
        pkg: leeNayunPkg,
      });
      expect(convertedNayun).not.toBeNull();
      expect(convertedNayun!.persona.profileMd).toBe('차분하고 단정한 15세 한국인 유학생.');
      expect(convertedNayun!.persona.portraitImageId).toBe('img-nayun');
      expect(convertedNayun!.persona.appearanceProfiles?.[0]?.referenceImageId).toBe('img-nayun');

      const aranyaPkg = nativeContent(
        {
          name: 'Aranya',
          description: '아라냐 설정 본문',
          creator_notes: '모듈 연결 페르소나',
        },
        { modules: [{ id: risumThemeia.id, revision: risumThemeia.revision }] },
        'persona'
      );
      const convertedAranya = tryConvertRisuPersonaToNative({
        title: 'Aranya',
        description: '모듈 연결 페르소나',
        pkg: aranyaPkg,
      });
      expect(convertedAranya).not.toBeNull();
      expect(convertedAranya!.persona.modules).toEqual([{ id: risumThemeia.id, revision: 1 }]);
    } finally {
      store.close();
    }
  });

  test('NativeWork work.modules validates, resolves transitively, merges translation guides, emits profile events, and round-trips via .uimori v9', async () => {
    const sourceStore = new Store(createTempDbPath(), { testMode: true });
    const targetStore = new Store(createTempDbPath(), { testMode: true });
    try {
      const emptyValidated = validateNativeWork({ ...createEmptyNativeWork(), modules: [] });
      expect(emptyValidated.modules).toBeUndefined();
      expect(usesNativeWorkV9Fields(emptyValidated)).toBe(false);
      expect(() =>
        validateNativeWork({
          ...createEmptyNativeWork(),
          modules: [
            { id: 'dup-mod', revision: 1 },
            { id: 'dup-mod', revision: 2 },
          ],
        })
      ).toThrow();

      const legacyChild = sourceStore.product.content({
        kind: 'module',
        title: '레거시 자식 모듈',
        description: '전이 레거시 모듈',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: projectNativeRisuPackage(
          {
            version: 2,
            id: 'legacy-child',
            revision: 1,
            title: '레거시 자식 모듈',
            description: '전이 레거시 모듈',
            body: '',
            lore: [],
            nativeRisu: {
              version: 1,
              card: {},
              module: {
                name: '레거시 자식 모듈',
                description: '전이 레거시 모듈',
                regex: [],
                trigger: [],
                lorebook: [],
                extensions: {
                  uimori: {
                    translationGuide: {
                      instructions: '레거시 자식 번역 지침',
                      terms: [{ source: 'Aster', target: '아스터' }],
                    },
                  },
                },
              },
              assets: [],
              sourceHash: 'b'.repeat(64),
            },
          },
          'module'
        ).pkg,
      });

      const nativeParent = sourceStore.product.content({
        format: NATIVE_MODULE_FORMAT,
        kind: 'module',
        title: '네이티브 부모 모듈',
        description: '자식 레거시 모듈을 참조',
        module: {
          ...createEmptyNativeModule(),
          documents: [{ id: 'doc-1', title: '공통 설정', mode: 'always', textMd: '모듈 본문' }],
          translationGuide: {
            instructions: '네이티브 부모 번역 지침',
            terms: [{ source: 'Sol', target: '솔' }],
          },
          modules: [{ id: legacyChild.id, revision: legacyChild.revision }],
        },
      });

      const nativeOnlyMod = sourceStore.product.content({
        format: NATIVE_MODULE_FORMAT,
        kind: 'module',
        title: '순수 네이티브 모듈',
        description: 'Risu 없음',
        module: {
          ...createEmptyNativeModule(),
          documents: [{ id: 'pure-1', title: '규칙', mode: 'always', textMd: '순수 규칙' }],
        },
      });

      const pureWork = sourceStore.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '순수 모듈 작품',
        description: '',
        work: {
          ...createEmptyNativeWork(),
          modules: [{ id: nativeOnlyMod.id, revision: nativeOnlyMod.revision }],
        },
      });
      const pureChat = sourceStore.createChat('순수 채팅', { botId: pureWork.id });
      expect(sourceStore.profiles.hasNativeRisuAttachments(pureChat.id)).toBe(false);

      const work = sourceStore.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '모듈 연결 작품',
        description: '공통 모듈을 품은 작품',
        work: {
          ...createEmptyNativeWork(),
          premiseMd: '모듈 연결 테스트',
          modules: [{ id: nativeParent.id, revision: nativeParent.revision }],
        },
      });
      expect(isNativeWorkContent(work)).toBe(true);
      expect(isNativeWorkContent(work) && usesNativeWorkV9Fields(work.work)).toBe(true);

      const chat = sourceStore.createChat('모듈 연결 채팅', { botId: work.id });
      expect(sourceStore.profiles.hasNativeRisuAttachments(chat.id)).toBe(true);

      const snapshot = sourceStore.profiles.snapshotReadOnly(chat.id, 'inspect');
      expect(snapshot.packageAttachments?.map((ref) => ref.id)).toEqual([
        work.id,
        nativeParent.id,
        legacyChild.id,
      ]);

      const guide = currentChatTranslationGuide(sourceStore, chat.id);
      expect(guide?.instructions).toContain('네이티브 부모 번역 지침');
      expect(guide?.instructions).toContain('레거시 자식 번역 지침');
      expect(guide?.terms.map((t) => `${t.source}->${t.target}`)).toEqual(
        expect.arrayContaining(['Sol->솔', 'Aster->아스터'])
      );

      const beforeSeq = (
        sourceStore.db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM events').get() as {
          s: number;
        }
      ).s;
      const latestChild = sourceStore.product.stored('content', legacyChild.id);
      if (latestChild.format === undefined) {
        sourceStore.product.content(
          {
            kind: latestChild.kind,
            title: latestChild.title,
            description: latestChild.description,
            text: latestChild.text,
            loading: latestChild.loading,
            relatedIds: latestChild.relatedIds,
            expectedRevision: latestChild.revision,
            package: { ...latestChild.package, description: '수정됨' },
          },
          latestChild.id
        );
      }
      const events = sourceStore.db
        .prepare("SELECT chat_id FROM events WHERE seq>? AND kind='profile.updated'")
        .all(beforeSeq) as { chat_id: string }[];
      expect(events.map((e) => e.chat_id)).toContain(chat.id);

      const v9Bundle = captureResourceBundle(
        sourceStore,
        [{ kind: 'content', id: work.id }],
        'library'
      );
      expect(v9Bundle.version).toBe(NATIVE_TRANSFER_VERSION_V9);
      expect(() =>
        validateNativeTransfer({ ...v9Bundle, version: NATIVE_TRANSFER_VERSION_V8 })
      ).toThrow(/NATIVE_TRANSFER_FORMAT/u);
      expect(() =>
        validateNativeTransfer({
          ...v9Bundle,
          contents: v9Bundle.contents.map((entry) =>
            isNativeWorkContent(entry.source) ? { ...entry, modules: [] } : entry
          ),
        })
      ).toThrow(/NATIVE_TRANSFER_MODULE_BINDINGS/u);

      const exported = exportNativeArchive(sourceStore, v9Bundle);
      const chunks: Buffer[] = [];
      for await (const chunk of exported) {
        chunks.push(Buffer.from(chunk));
      }
      const uploadId = randomBytes(16).toString('hex');
      const uploadDir = uploadDirectory(targetStore.path);
      mkdirSync(uploadDir, { recursive: true });
      writeFileSync(join(uploadDir, `${uploadId}.bin`), Buffer.concat(chunks));
      const prepared = await prepareNativeArchive(targetStore, uploadId, 'resources');
      const imported = applyNativeArchive(targetStore, {
        preparedId: prepared.preparedId,
        digest: prepared.digest,
        idempotencyKey: 'v9-import-1',
      });
      const importedWorkItem = imported.items.find(
        (i: { title: string }) => i.title === '모듈 연결 작품'
      )!;
      const importedParentItem = imported.items.find(
        (i: { title: string }) => i.title === '네이티브 부모 모듈'
      )!;
      const importedChildItem = imported.items.find(
        (i: { title: string }) => i.title === '레거시 자식 모듈'
      )!;
      const storedWork = targetStore.product.stored('content', importedWorkItem.id);
      const storedParent = targetStore.product.stored('content', importedParentItem.id);
      expect(isNativeWorkContent(storedWork)).toBe(true);
      expect(isNativeModuleContent(storedParent)).toBe(true);
      if (isNativeWorkContent(storedWork)) {
        expect(storedWork.work.modules?.[0]?.id).toBe(importedParentItem.id);
      }
      if (isNativeModuleContent(storedParent)) {
        expect(storedParent.module.modules?.[0]?.id).toBe(importedChildItem.id);
      }

      // Helper resource_read / resource_patch expose and mutate /work/modules and /package/modules
      const workRead = readSingleResource(sourceStore, {
        kind: 'content',
        id: work.id,
      }) as { readyPaths: string[] };
      expect(workRead.readyPaths).toEqual(
        expect.arrayContaining([
          '/work/modules',
          '/work/policy',
          '/work/defaultLocationId',
          '/work/portraitImageId',
        ])
      );
      expect(workRead.readyPaths).not.toContain('/work/defaultPolicy');
      expect(workRead.readyPaths).not.toContain('/work/policyInheritance');
      const pureWorkFresh = sourceStore.product.stored('content', pureWork.id);
      const workPatched = patchSingleResource(sourceStore, {
        kind: 'content',
        id: pureWork.id,
        expectedRevision: pureWorkFresh.revision,
        changes: [
          {
            op: 'set',
            path: '/modules',
            value: [{ id: nativeParent.id, revision: nativeParent.revision }],
          },
          {
            op: 'set',
            path: '/work/presentation/reader/colors/light/bg',
            value: '#faf9f6',
          },
        ],
      }) as { revision: number; changedPaths: string[] };
      expect(workPatched.revision).toBe(pureWorkFresh.revision + 1);
      expect(workPatched.changedPaths).toEqual([
        '/work/modules',
        '/work/presentation/reader/colors/light/bg',
      ]);
      const pureWorkAfterKeyed = patchSingleResource(sourceStore, {
        kind: 'content',
        id: pureWork.id,
        changes: [
          {
            op: 'set',
            path: `/work/modules/${nativeParent.id}/revision`,
            value: nativeParent.revision + 1,
          },
        ],
      }) as { changedPaths: string[] };
      expect(pureWorkAfterKeyed.changedPaths).toEqual([
        `/work/modules/${nativeParent.id}/revision`,
      ]);

      const legacyRead = readSingleResource(sourceStore, {
        kind: 'content',
        id: legacyChild.id,
      }) as { readyPaths: string[] };
      expect(legacyRead.readyPaths).toContain('/package/modules');
      const legacyFresh = sourceStore.product.stored('content', legacyChild.id);
      const legacyPatched = patchSingleResource(sourceStore, {
        kind: 'content',
        id: legacyChild.id,
        expectedRevision: legacyFresh.revision,
        changes: [
          {
            op: 'set',
            path: '/package/modules',
            value: [{ id: nativeOnlyMod.id, revision: nativeOnlyMod.revision }],
          },
        ],
      }) as { revision: number; changedPaths: string[] };
      expect(legacyPatched.revision).toBe(legacyFresh.revision + 1);
      expect(legacyPatched.changedPaths).toEqual(['/package/modules']);
      const legacyAfter = sourceStore.product.stored('content', legacyChild.id);
      expect(legacyAfter.format).toBeUndefined();
      if (legacyAfter.format === undefined) {
        expect(legacyAfter.package.modules?.[0]?.id).toBe(nativeOnlyMod.id);
      }

      // Reject circular module dependency (nativeOnlyMod -> nativeParent -> legacyChild -> nativeOnlyMod)
      expect(() =>
        patchSingleResource(sourceStore, {
          kind: 'content',
          id: nativeOnlyMod.id,
          expectedRevision: sourceStore.product.stored('content', nativeOnlyMod.id).revision,
          changes: [
            {
              op: 'set',
              path: '/module/modules',
              value: [{ id: nativeParent.id, revision: nativeParent.revision }],
            },
          ],
        })
      ).toThrow();

      // Reject non-module target (native-work) in work.modules
      expect(() =>
        patchSingleResource(sourceStore, {
          kind: 'content',
          id: pureWork.id,
          expectedRevision: sourceStore.product.stored('content', pureWork.id).revision,
          changes: [{ op: 'set', path: '/work/modules', value: [{ id: work.id, revision: 1 }] }],
        })
      ).toThrow();
    } finally {
      sourceStore.close();
      targetStore.close();
    }
  });
});
