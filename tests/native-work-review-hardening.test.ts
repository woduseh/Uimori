import { describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { compressImageNames } from '../core/image-names.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { generationWithDefaultAutomaticCache } from '../core/model-capabilities.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { PackageImage } from '../core/package-images.js';
import { DEFAULT_TRANSLATION_JUDGMENT } from '../core/translation-settings.js';
import type { RunSnapshot } from '../core/types.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { writeSceneCheckpointWorkStateInTransaction } from '../server/chat/scene-checkpoints.js';
import { runTranslationJob } from '../server/execution/translation-executor.js';
import { createTranslationJobBridge } from '../server/execution/translation-job-bridge.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import {
  frozenIllustrationReferences,
  illustrationReferenceCandidates,
} from '../server/illustration/illustration-settings.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { resolveLabeledReferences } from '../server/illustration/runner-context.js';
import {
  createEntity,
  createEpistemic,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { createAssetResolver } from '../server/risu/risu-native-render.js';
import { prepareLoreSelection } from '../server/story/lore-selection.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import {
  editorFieldChanges,
  normalizeRevertedEditorModel,
  revertEditorChange,
} from '../web/features/library/editor-values.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function putTestImg(
  store: ReturnType<typeof createTestStore>,
  id: string,
  allowedUse: PackageImage['allowedUse'] = 'both'
): PackageImage {
  const bytes = Buffer.concat([PNG_MAGIC, Buffer.from(`img:${id}`, 'utf8')]);
  const blob = putImageBlob(store.product, { mime: 'image/png', base64: bytes.toString('base64') });
  return {
    id,
    title: id,
    description: '',
    blobHash: blob.hash,
    mime: blob.mime,
    allowedUse,
  };
}

describe('Review hardening — Sia & self-audit fixes across #837-#844', () => {
  test('Sia #1 & Audit #3/#6: past illustration freezes scene-cutoff references/profiles (no future leak) and group photo crops stay distinct', () => {
    const store = createTestStore();
    const casualImg = putTestImg(store, 'casual');
    const maidImg = putTestImg(store, 'maid');
    const hiddenImg = putTestImg(store, 'hidden_portrait');
    const groupImg = putTestImg(store, 'group_photo');

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '시간 경계 삽화 테스트',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        images: [casualImg, maidImg, hiddenImg, groupImg],
      },
    }) as NativeWorkContent;

    const secret = createEpistemic(store, work.id, {
      slug: 'maid-identity',
      title: '메이드 정체',
      truthMd: '사실 메이드이다.',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }).epistemic;

    const hana = createEntity(store, work.id, {
      kind: 'character',
      slug: 'hana',
      name: '하나',
      summaryMd: '주인공',
      projection: {
        illustration: {
          appearanceMd: '검은 단발',
          referenceImageId: 'group_photo',
          referenceCrop: { x: 0, y: 0, w: 0.5, h: 1 },
          outfits: [
            { id: 'casual', name: '사복', promptMd: 'casual dress', referenceImageId: 'casual' },
            { id: 'maid', name: '메이드복', promptMd: 'maid outfit', referenceImageId: 'maid' },
          ],
        },
      },
    }).entity;

    createEntity(store, work.id, {
      kind: 'character',
      slug: 'mina',
      name: '미나',
      summaryMd: '동료',
      projection: {
        illustration: {
          appearanceMd: '은발',
          referenceImageId: 'group_photo',
          referenceCrop: { x: 0.5, y: 0, w: 0.5, h: 1 },
        },
      },
    });

    createEntity(store, work.id, {
      kind: 'character',
      slug: 'ghost',
      name: '숨은 인물',
      summaryMd: '숨김 이미지 참조',
      projection: {
        illustration: {
          appearanceMd: '그림자',
          referenceImageId: 'hidden_portrait',
        },
      },
    });

    store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: work.title,
        description: '',
        work: {
          ...work.work,
          policy: {
            perspective: { person: 'third', distance: 'limited', focalEntityId: hana.id },
          },
          visuals: {
            assets: {
              maid: {
                role: 'cutout',
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
              hidden_portrait: { role: 'cutout', use: 'hidden' },
            },
          },
        },
      },
      work.id
    );

    const chat = store.createChat('과거 삽화 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '1장: 사복 차림의 하나.');
    store.transaction(() => {
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chat.id,
        s1.id,
        { outfits: { [hana.id]: 'casual' } },
        1
      );
    });

    const s2 = completedSource(store, chat.id, '2장: 메이드 정체가 드러났다.');
    store.transaction(() => {
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chat.id,
        s2.id,
        { outfits: { [hana.id]: 'maid' } },
        2
      );
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'epistemic',
      op: 'assert',
      claimId: `reveal:${secret.id}:${hana.id}`,
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: hana.id,
        state: 'knows',
      },
      origin: 'author',
      status: 'confirmed',
    });

    // At S1 cutoff: secret NOT revealed, outfit is casual -> NO maid image in candidates, defaults, or frozen refs!
    const s1Candidates = illustrationReferenceCandidates(store, chat.id, {
      throughSourceId: s1.id,
    });
    expect(s1Candidates.some((c) => c.packageOwner?.imageId === 'maid')).toBe(false);
    expect(s1Candidates.some((c) => c.packageOwner?.imageId === 'hidden_portrait')).toBe(false);

    const s1Profiles = defaultIllustrationProfiles(store, chat.id, s1.id);
    expect(s1Profiles.find((p) => p.name === '숨은 인물')?.referenceRef).toBeUndefined();
    const s1Frozen = frozenIllustrationReferences(store, chat.id, { throughSourceId: s1.id });
    expect(s1Frozen.some((r) => r.ref.endsWith(':maid'))).toBe(false);
    expect(s1Frozen.some((r) => r.ref.endsWith(':casual'))).toBe(true);

    // Group photo left & right crops BOTH preserved and labeled separately
    const groupRefs = s1Frozen.filter((r) => r.ref.endsWith(':group_photo'));
    expect(groupRefs).toHaveLength(2);
    const labeled = resolveLabeledReferences({
      version: 1,
      task: 'scene',
      generator: 'novelai',
      settingsRevision: 1,
      styleGuidance: '',
      maxAutoRetries: 0,
      characterProfiles: s1Profiles,
      novelai: {
        model: 'nai-diffusion-4-5-full',
        width: 832,
        height: 1216,
        steps: 23,
        scale: 5,
        sampler: 'k_euler_ancestral',
        noiseSchedule: 'karras',
        sm: false,
        smDyn: false,
        cfgRescale: 0,
        ucPreset: 0,
        qualityToggle: true,
        negativeGuidance: '',
        aspectMode: 'portrait',
        allowedAspects: ['portrait'],
        references: groupRefs,
      },
    } as never);
    expect(labeled.map((item) => item.label)).toEqual(['하나 (group_photo)', '미나 (group_photo)']);

    // At S2 cutoff: maid is unlocked and active outfit
    const s2Frozen = frozenIllustrationReferences(store, chat.id, { throughSourceId: s2.id });
    expect(s2Frozen.some((r) => r.ref.endsWith(':maid'))).toBe(true);
  });

  test('Sia #2: real createTranslationJobBridge preserves Native Work customViews translatable:false in source-only mode', async () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '브리지 원문전용 번역',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '테스트',
        views: [
          {
            tag: 'status-card',
            title: '상태 카드',
            placement: 'block',
            props: [
              { name: 'status', type: 'string', translatable: false },
              { name: 'label', type: 'string', translatable: true },
            ],
            slots: [{ name: 'default', translatable: false }],
          },
        ],
      },
    }) as NativeWorkContent;

    const chat = store.createChat('원문전용 채팅', { botId: work.id });
    const src = completedSource(
      store,
      chat.id,
      '<ui:status-card status="LOCKED" label="North Tower">RAW_ID_99</ui:status-card>\nHello world.'
    );
    const job = store.requestTranslation(src.id);
    const existingInput = JSON.parse(
      String(
        (store.db.prepare('SELECT input FROM jobs WHERE id=?').get(job.id) as { input: string })
          .input
      )
    );
    store.db.prepare('UPDATE jobs SET input=? WHERE id=?').run(
      JSON.stringify({
        ...existingInput,
        translationPolicy: {
          judgment: DEFAULT_TRANSLATION_JUDGMENT,
          contextMode: 'source-only',
        },
      }),
      job.id
    );
    const bridge = createTranslationJobBridge(store, {} as never, new AbortController().signal);
    let capturedSourceText: string | undefined;
    await runTranslationJob(
      {
        ...bridge,
        claim: async (_id, _owner, { input }) => {
          capturedSourceText = input.sourceText;
          return null;
        },
      },
      job.id,
      'worker-1',
      {
        signal: new AbortController().signal,
        authorize: () => {},
        onProgress: async () => {},
      } as never
    );
    expect(capturedSourceText).toBeDefined();
    expect(capturedSourceText).toContain('North Tower');
    expect(capturedSourceText).not.toContain('LOCKED');
    expect(capturedSourceText).not.toContain('RAW_ID_99');
  });

  test('Sia #3: restored Native Work opening preserves messageChanges.order mapping to source:<newId>', async () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '순서 보존 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        openings: [{ id: 'op-1', title: '도입', textMd: '첫 장면.' }],
      },
    }) as NativeWorkContent;
    const created = await createChatAsync(store, {
      title: '순서 채팅',
      botId: work.id,
      nativeStart: {
        packageRevision: work.revision,
        startId: 'op-1',
        idempotencyKey: 'ord-1',
      },
    });
    const openingId = store.chat(created.chat.id).headRevision!;
    const turn1 = completedSource(store, created.chat.id, '두 번째 장면.');
    const run = store.run(turn1.runId!);
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
      JSON.stringify({
        ...run.snapshot,
        messageChanges: {
          removed: [],
          updated: [],
          order: [`source:${openingId}`, 'custom:mid', `request:${turn1.id}`, `source:${turn1.id}`],
        },
      }),
      run.id
    );

    const copy = captureChatCopy(store, created.chat.id);
    const restored = restoreChatCopy(store, copy, 'ord-restore-1');
    const history = store.history(store.chat(restored.id).headRevision!);
    const newOpeningId = history[0]!.revision;
    const newTurn1 = store.source(history[1]!.revision);
    const restoredOrder = store.run(newTurn1.runId!).snapshot.messageChanges?.order;
    expect(restoredOrder).toEqual([
      `source:${newOpeningId}`,
      'custom:mid',
      `request:${newTurn1.id}`,
      `source:${newTurn1.id}`,
    ]);
  });

  test('Sia + Audit #2 (#837): modelSnapshot sets executionMode=realtime on realtime roles so Anthropic batch model does not get 1h cache TTL', () => {
    const store = createTestStore();
    const conn = store.product.connection({
      title: 'Anthropic',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test-key',
    });
    const batchModel = store.product.model({
      title: 'Claude Batch',
      connectionId: conn.id,
      modelId: 'claude-fable-5-2',
      executionMode: 'batch',
      maxOutputTokens: 1024,
      temperature: null,
    });
    const suggestionSnap = store.product.modelSnapshot(batchModel.id, 'input-suggestion');
    expect(suggestionSnap.executionMode).toBe('realtime');
    const realtimeGen = generationWithDefaultAutomaticCache(
      suggestionSnap,
      suggestionSnap.connection.protocol
    );
    expect(realtimeGen.cacheTtl).toBeUndefined();

    const batchMainSnap = store.product.modelSnapshot(batchModel.id, 'main');
    expect(batchMainSnap.executionMode).toBe('batch');
    const batchGen = generationWithDefaultAutomaticCache(
      batchMainSnap,
      batchMainSnap.connection.protocol
    );
    expect(batchGen.cacheTtl).toBe('1h');
  });

  test('Sia + Audit #1/#4/#7/#9 & UI Revert: JEV skips silently without key, mode-omitted doc preloads without ASCII false positives or Zone 5 duplication, slash compression, crop clear, Risu zero-asset resolver, script revert normalize', async () => {
    const store = createTestStore();
    const imgA = putTestImg(store, 'img_a');
    const imgB = putTestImg(store, 'img_b');
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '종합 검증 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        images: [imgA, imgB],
        documents: [
          {
            id: 'doc-no-mode',
            title: '기본 모드 문서',
            tags: ['항구'],
            textMd: '항구 기본 규칙.',
          },
          {
            id: 'doc-short-ascii',
            title: '짧은 영문 태그',
            mode: 'on-demand',
            tags: ['in'],
            textMd: '단어 경계 밖에서는 걸리면 안 됨.',
          },
          {
            id: 'doc-jev-only',
            title: '나머지 문서',
            mode: 'on-demand',
            tags: ['별개'],
            textMd: 'JEV 후보 문서.',
          },
        ],
      },
    }) as NativeWorkContent;

    // 1) mergePartialProjectionInput clears stale referenceCrop when referenceImageId changes via REST/MCP
    const ent = createEntity(store, work.id, {
      kind: 'character',
      slug: 'sera',
      name: '세라',
      projection: {
        illustration: {
          referenceImageId: 'img_a',
          referenceCrop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
        },
      },
    }).entity;
    const swapped = updateEntity(store, work.id, ent.id, {
      projection: { illustration: { referenceImageId: 'img_b' } },
    }).entity;
    expect(swapped.projection.illustration?.referenceImageId).toBe('img_b');
    expect(swapped.projection.illustration?.referenceCrop).toBeUndefined();

    // 2) Stage 1: omitted mode preloads; short ASCII 'in' does NOT match 'walking'; retained doc is not duplicated
    const chat = store.createChat('문서 검증', { botId: work.id });
    const baseSnap: RunSnapshot = {
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: '항구에서 walking 한다.',
      history: [],
      resources: [],
      profile: {
        chatId: chat.id,
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: work,
      },
      loreContext: {
        version: 1,
        policy: DEFAULT_LORE_CONTEXT,
        canonHash: 'canon-1',
        dependencies: [],
        stats: {
          retainedChars: 0,
          retainedTokens: 0,
          retainedEntries: 0,
          appendedChars: 0,
          droppedEntries: 0,
          reasons: [],
        },
        entries: [
          {
            id: `doc:${work.id}:doc-no-mode`,
            revision: work.revision,
            hash: 'h1',
            title: '기본 모드 문서',
            start: 0,
            end: 9,
            text: '항구 기본 규칙.',
            origin: { sourceRevision: 's0', sourceHash: 'h0', runId: 'r0', callId: 'c0' },
            lastUsed: 's0',
          },
        ],
      },
    };
    const { narrative } = resolveNarrativeContext(store, baseSnap, { consumeDirection: false })!;
    expect(narrative.turnFrameMd).toContain('항구 기본 규칙.');
    expect(narrative.turnFrameMd).not.toContain('단어 경계 밖에서는 걸리면 안 됨.');

    const compiled = compileSnapshotPrompt({
      ...baseSnap,
      narrative,
      resources: [...narrative.visibleResources],
    });
    const dynamicLoreMsg = compiled.promptCompilation?.messages.find(
      (m) => m.provenance.blockId === 'semantic.turn.dynamic-lore'
    );
    expect(dynamicLoreMsg).toBeUndefined();

    // 3) prepareLoreSelection without JEV credential skips synthetic Native Work target silently (0 errors)
    const prevKey = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    try {
      const jevRes = await prepareLoreSelection(
        { ...baseSnap, narrative, resources: [...narrative.visibleResources] },
        { signal: new AbortController().signal } as never,
        { reserveCalls: 0, judgment: { credential: () => undefined } }
      );
      expect(jevRes.snapshot.loreSelection?.entries).toEqual([]);
    } finally {
      if (prevKey !== undefined) process.env.TYPESAFE_API_KEY = prevKey;
    }

    // 4) Slash-delimited image names compress cleanly
    const slashNames = ['mina', 'hana', 'sora', 'yuna'].flatMap((c) =>
      ['default', 'smile', 'angry', 'blush'].map((e) => `${c}/school/${e}`)
    );
    expect(compressImageNames(slashNames).kind).toBe('factored');

    // 5) Zero-asset Risu module resolves allowlisted nativeWorkAssetUrls while still blocking unlisted assetUrls
    const resolve = createAssetResolver({
      native: { version: 1, sourceHash: '0'.repeat(64), card: {}, assets: [] },
      context: {
        assetUrls: {
          unlisted_blob: `/api/package-image-blobs/${imgA.blobHash}`,
        },
        nativeWorkAssetUrls: {
          hana_smile: `/api/package-image-blobs/${imgA.blobHash}`,
          evil_external: 'https://evil.example/a.png',
        },
      },
    });
    expect(resolve('hana_smile')).toBe(`/api/package-image-blobs/${imgA.blobHash}`);
    expect(resolve('unlisted_blob')).toBeUndefined();
    expect(resolve('evil_external')).toBeUndefined();

    // 6) normalizeRevertedEditorModel cleans broken scripts & dangling defaultOpeningId after single-item revert
    const baseModel = {
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '작품',
      description: '',
      work: createEmptyNativeWork(),
    };
    const editedModel = {
      ...baseModel,
      work: {
        ...baseModel.work,
        openings: [{ id: 'op-new', title: '새 장면', textMd: 'hi' }],
        defaultOpeningId: 'op-new',
        scripts: {
          entry: 'main.ts',
          modules: [{ id: 'main.ts', language: 'ts', source: 'export const a = 1;' }],
        },
      },
    };
    const scriptAddChange = editorFieldChanges(baseModel, editedModel).find(
      (c) => c.item?.kind === 'scripts' && c.kind === 'added'
    )!;
    const revertedScripts = normalizeRevertedEditorModel(
      revertEditorChange(editedModel, baseModel, scriptAddChange)
    );
    expect(revertedScripts.work.scripts).toBeUndefined();

    const openingAddChange = editorFieldChanges(baseModel, editedModel).find(
      (c) => c.item?.kind === 'greetings' && c.kind === 'added'
    )!;
    const revertedOpening = normalizeRevertedEditorModel(
      revertEditorChange(editedModel, baseModel, openingAddChange)
    );
    expect(revertedOpening.work.defaultOpeningId).toBeUndefined();
  });
});
