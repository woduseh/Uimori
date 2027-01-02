import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  NATIVE_WORK_FORMAT,
  type LegacyRisuContent,
  type NativeWorkContent,
} from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { PackageImage } from '../core/package-images.js';
import { translationInput } from '../core/translation-execution.js';
import { DEFAULT_TRANSLATION_JUDGMENT } from '../core/translation-settings.js';
import type { RunSnapshot } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { requestLore } from '../server/execution/request-lore.js';
import { runTranslationJob } from '../server/execution/translation-executor.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { nativeRisuContext } from '../server/risu/risu-native-context.js';
import { isSemanticIrSnapshot } from '../server/story/lore-context.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function putTestImg(
  store: ReturnType<typeof createTestStore>,
  id: string,
  allowedUse: PackageImage['allowedUse'] = 'inline'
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

const dirs: string[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Bundle C — Native Work translation, cache, diagnostics, and minimal Risu interop', () => {
  test('isSemanticIrSnapshot returns true for Native Work with no explicit main preset', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '기본 프리셋 네이티브',
      description: '',
      work: { ...createEmptyNativeWork(), premiseMd: '테스트' },
    }) as NativeWorkContent;
    const snapshot: RunSnapshot = {
      chatId: 'c-1',
      parentRevision: null,
      settingsRevision: 1,
      settings: store.createChat('기본 프리셋 채팅', { botId: work.id }).settings,
      request: '안녕',
      history: [],
      resources: [],
      profile: {
        chatId: 'c-1',
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: work,
      },
    };
    expect(isSemanticIrSnapshot(snapshot)).toBe(true);
    expect(
      isSemanticIrSnapshot({ ...snapshot, promptCompilerVersion: 'risu-native-prompt-2' })
    ).toBe(false);
  });

  test('translationInput recognizes Native Work images and source-only translation preserves customViews translatable schema', async () => {
    const store = createTestStore();
    const img = putTestImg(store, 'hana_smile', 'inline');
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '번역 테스트 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '테스트',
        images: [img],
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

    const chat = store.createChat('번역 테스트 채팅', { botId: work.id });
    const sourceText =
      '{{img::hana_smile}}\n<ui:status-card status="LOCKED" label="North Tower">RAW_ID_99</ui:status-card>\nHello world.';
    const source = completedSource(store, chat.id, sourceText);
    const fullSnapshot: RunSnapshot = {
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: chat.settingsRevision,
      settings: { ...chat.settings, botAssets: true },
      request: 'next',
      history: [],
      resources: [],
      profile: {
        chatId: chat.id,
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: work,
      },
    };

    // 1) packageHasImages recognizes Native Work inline images -> puts image rule in stable contract, not dynamicGuidance
    const fullInput = translationInput(
      source,
      {
        revision: '1',
        instructionRevision: '1',
        modelPresetRevision: '1',
        bot: null,
        persona: null,
        references: [],
        previousSources: [],
        scene: '',
      },
      fullSnapshot,
      'full'
    );
    expect(fullInput.contract).toContain('Preserve existing image tags');
    expect(fullInput.dynamicGuidance ?? '').not.toContain('Preserve existing image tags');

    // 2) source-only mode via runTranslationJob still respects customViews translatable:false on `status` and slot `default`
    let capturedInputSourceText: string | undefined;
    await runTranslationJob(
      {
        load: async () => ({
          source,
          job: {
            id: 'tj-1',
            chatId: chat.id,
            sourceRevision: source.id,
            sourceHash: source.hash,
            status: 'queued',
            generation: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            attempts: 0,
          },
          snapshot: fullSnapshot,
          context: {
            revision: '1',
            instructionRevision: '1',
            modelPresetRevision: '1',
            bot: null,
            persona: null,
            references: [],
            previousSources: [],
            scene: '',
          },
          translationPolicy: {
            judgment: DEFAULT_TRANSLATION_JUDGMENT,
            contextMode: 'source-only',
          },
        }),
        claim: async (
          _id: string,
          _owner: string,
          { input }: { input: { sourceText: string } }
        ) => {
          capturedInputSourceText = input.sourceText;
          // Return null to exit cleanly after verifying prepared translation input!
          return null;
        },
        persistProgress: async () => {},
        saveTranslation: async () => ({}) as never,
        finish: async () => {},
        recordUsage: async () => {},
      } as never,
      'tj-1',
      'worker-1',
      {
        signal: new AbortController().signal,
        authorize: () => {},
        onProgress: async () => {},
      } as never
    );

    expect(capturedInputSourceText).toBeDefined();
    // `label` ("North Tower") is extracted for translation, while `status="LOCKED"` and `RAW_ID_99` are NOT!
    expect(capturedInputSourceText).toContain('North Tower');
    expect(capturedInputSourceText).not.toContain('LOCKED');
    expect(capturedInputSourceText).not.toContain('RAW_ID_99');
  });

  test('requestLore retains Native Work narrative-entity entries read via knowledge.read', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '진단 작품',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;
    const chat = store.createChat('진단 채팅', { botId: work.id });
    const entityRes = {
      id: 'entity:w1:e1',
      chatId: chat.id,
      revision: 1,
      kind: 'lore' as const,
      sourceKind: 'narrative-entity' as const,
      title: '서하',
      description: '서점 점주',
      text: '서점 점주 서하의 상세 설정',
      loading: 'discoverable' as const,
    };
    const snapshot: RunSnapshot = {
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: '서하에게 말을 건다.',
      history: [],
      resources: [entityRes],
    };
    const lore = requestLore(
      snapshot,
      {
        role: 'main',
        modelId: 'claude-sonnet-4-5',
        stable: { contract: '', tools: [] },
        generation: { maxOutputTokens: 1024, temperature: 0.7 },
        input: {
          task: '서하에게 말을 건다.',
          controls: {},
          results: [
            {
              callId: 'c1',
              name: 'knowledge.read',
              args: { id: 'entity:w1:e1' },
              result: {
                items: [
                  {
                    read: {
                      source: {
                        id: 'entity:w1:e1',
                        title: '서하',
                        kind: 'lore',
                        sourceKind: 'narrative-entity',
                      },
                      text: entityRes.text,
                      range: { start: 0, end: entityRes.text.length },
                      totalChars: entityRes.text.length,
                    },
                  },
                ],
              },
            },
          ],
        },
      },
      {
        connectionId: 'conn-1',
        protocol: 'anthropic-messages-v1',
        role: 'main',
        modelId: 'claude-sonnet-4-5',
        url: 'https://example.invalid',
        method: 'POST',
        headers: {},
        body: entityRes.text,
        createdAt: new Date().toISOString(),
      } as never,
      { pinned: [] }
    );
    expect(
      lore.entries.some((entry) => entry.id === 'entity:w1:e1' && entry.via === 'tool-result')
    ).toBe(true);
  });

  test('resolvePackages summary includes Native Work documents and translation guide, and restored Native opening omits nativeRisuAuthored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-bundle-c-'));
    dirs.push(dir);
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-bundle-c',
      testMode: true,
    });
    apps.push(app);
    const store = app.store;

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '네이티브 요약 작품',
      description: '요약 테스트',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '항구의 밤.',
        openings: [{ id: 'op-1', title: '첫 장면', textMd: '항구에 안개가 깔렸다.' }],
        documents: [
          { id: 'doc-pub', title: '항구 지도', mode: 'canon', textMd: '북쪽 부두.' },
          {
            id: 'doc-sec',
            title: '작가 메모',
            mode: 'on-demand',
            visibility: { kind: 'author-only' },
            textMd: '비밀',
          },
        ],
        translationInstructionsMd: '담백한 문어체로 번역하세요.',
        extraTranslationTerms: [{ source: 'Harbor', target: '항구' }],
      },
    }) as NativeWorkContent;

    const res = await app.inject({
      method: 'POST',
      url: '/api/packages/resolve',
      payload: {
        attachments: [{ id: work.id, revision: work.revision, role: 'bot' }],
        view: 'summary',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      packages: {
        id: string;
        lore: { id: string; title: string }[];
        guide?: { termCount: number };
      }[];
    };
    const summary = body.packages.find((p) => p.id === work.id);
    expect(summary).toBeDefined();
    expect(summary!.lore.map((l) => l.title)).toEqual(['항구 지도']);
    expect(summary!.guide?.termCount).toBe(1);

    // Fork/backup restore of Native Work opening does NOT stamp nativeRisuAuthored
    const created = await createChatAsync(store, {
      title: '네이티브 오프닝 복사',
      botId: work.id,
      nativeStart: {
        packageRevision: work.revision,
        startId: 'op-1',
        idempotencyKey: 'op-copy-1',
      },
    });
    const copy = captureChatCopy(store, created.chat.id);
    const restored = restoreChatCopy(store, copy, 'op-restore-1');
    const headSrc = store.source(store.chat(restored.id).headRevision!);
    const run = store.run(headSrc.runId!);
    expect(run.snapshot.packageStart?.mode).toBe('authored');
    expect(run.snapshot.nativeRisuAuthored).toBeUndefined();
  });

  test('nativeRisuContext merges public Native Work assetUrls when a Risu module is attached', () => {
    const store = createTestStore();
    const pubImg = putTestImg(store, 'hana_smile', 'inline');
    const secretImg = putTestImg(store, 'secret_cg', 'inline');
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '혼용 방어 테스트',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        images: [pubImg, secretImg],
        visuals: {
          assets: {
            secret_cg: { role: 'cg', visibility: { kind: 'author-only' } },
          },
        },
      },
    }) as NativeWorkContent;

    const risuMod = store.product.content({
      kind: 'module',
      title: 'Risu Mod',
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'mod-1',
        revision: 1,
        title: 'Risu Mod',
        description: '',
        lore: [],
        nativeRisu: {
          version: 1,
          sourceHash: '0'.repeat(64),
          card: {},
          module: { name: 'Risu Mod' },
          assets: [],
        },
      },
    }) as LegacyRisuContent;
    const chat = store.createChat('혼용 채팅', { botId: work.id });
    const ctx = nativeRisuContext({
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: chat.settingsRevision,
      settings: { ...chat.settings, botAssets: true },
      request: 'hi',
      history: [],
      resources: [],
      profile: {
        chatId: chat.id,
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        packageAttachments: [
          { id: work.id, revision: work.revision, role: 'bot' },
          { id: risuMod.id, revision: risuMod.revision, role: 'module' },
        ],
        packages: [risuMod.package!],
        nativeWork: work,
      },
    });
    expect(ctx).toBeDefined();
    expect(ctx!.assetUrls.hana_smile).toBe(`/api/package-image-blobs/${pubImg.blobHash}`);
    expect(ctx!.assetUrls.secret_cg).toBeUndefined();
  });
});
