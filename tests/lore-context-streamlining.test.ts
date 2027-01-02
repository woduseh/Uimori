import { describe, expect, test } from 'vitest';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { loreSelectionKey } from '../core/lore-selection.js';
import { createEmptyNativeCreativeProgram } from '../core/native-creative-program.js';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import type { ContextPlan } from '../core/context-plan.js';
import type { Run, RunSnapshot } from '../core/types.js';
import {
  DETACHED_LORE_CANON_HASH,
  freezeLoreContext,
  isSemanticIrSnapshot,
  loreDependencies,
  selectLoreContext,
  verifiedRunLoreReads,
} from '../server/story/lore-context.js';
import {
  compactionAdvanced,
  extractInheritedCompaction,
  retainCompletedLore,
} from '../server/story/lore-retention-state.js';
import { resolveChatNativeWorkState } from '../server/story/story-ui-assets.js';
import { nativeContent } from './fixtures/native-content.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { completedSource, createTestStore } from './fixtures/story.js';

function makeSnapshot(
  store: ReturnType<typeof createTestStore>,
  chatId: string,
  options: {
    semanticIr: boolean;
    loreText: string;
    selected?: boolean;
  }
): { snapshot: RunSnapshot; loreId: string } {
  const chat = store.chat(chatId);
  const profile = store.profiles.snapshot(chatId);
  const loreId = 'package:bot-1:bot:lore:lore-0';
  const pkgBody = nativeContent(
    {
      name: '등대',
      character_book: { entries: [{ content: options.loreText, name: '등대 규칙' }] },
    },
    {},
    'bot'
  );
  profile.packages = [
    {
      ...pkgBody,
      id: 'bot-1',
      revision: 1,
      title: '등대',
      description: '',
      loreActivation: { mode: 'model' },
    },
  ];
  profile.packageAttachments = [{ id: 'bot-1', revision: 1, role: 'bot' }];
  profile.promptPresets = {
    ...profile.promptPresets,
    main: {
      id: options.semanticIr ? 'preset-semantic' : 'preset-risu',
      revision: 1,
      title: options.semanticIr ? 'Semantic Preset' : 'Legacy Risu Preset',
      role: 'main',
      program: options.semanticIr
        ? createEmptyNativeCreativeProgram()
        : nativePrompt('Legacy Risu Preset'),
      values: {},
    },
  };
  const snapshot: RunSnapshot = {
    chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request: '등대 안으로 들어간다.',
    history: store.history(chat.headRevision),
    resources: [],
    profile,
    loreContext: {
      version: 1,
      policy: { ...DEFAULT_LORE_CONTEXT },
      canonHash: DETACHED_LORE_CANON_HASH,
      dependencies: store.history(chat.headRevision).map((h) => ({
        sourceRevision: h.revision,
        sourceHash: h.contentHash ?? sha256Hex(h.text),
      })),
      entries: [],
      stats: {
        retainedChars: 0,
        retainedTokens: 0,
        retainedEntries: 0,
        appendedChars: 0,
        droppedEntries: 0,
        reasons: [],
      },
    },
    ...(options.selected
      ? {
          loreSelection: {
            version: 1,
            entries: [
              {
                key: loreSelectionKey({ id: 'bot-1', revision: 1, role: 'bot' }),
                inputHash: 'hash-1',
                budget: 24_000,
                selected: ['lore-0'],
                omitted: [],
                coverage: { total: 1, evaluated: 1 },
              },
            ],
          },
        }
      : {}),
  };
  return { snapshot, loreId };
}

describe('lore context streamlining and Semantic IR cache hygiene', () => {
  test('legacy Risu presets keep JEV selection lore retained while Semantic IR skips stale selection retention', () => {
    const store = createTestStore();
    const work = createEmptyNativeWork();
    work.premiseMd = '안개 낀 항구';
    const bot = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '등대',
      description: '',
      work,
    });
    const chat = store.createChat('항구', { botId: bot.id });
    const loreText = '안개 낀 밤에는 등대 꼭대기의 붉은 불을 절대 끄면 안 된다.';

    // 1. Legacy Risu preset run: retains JEV-selected lore (`retention: 'selection'`)
    const risuSetup = makeSnapshot(store, chat.id, {
      semanticIr: false,
      loreText,
      selected: true,
    });
    expect(isSemanticIrSnapshot(risuSetup.snapshot)).toBe(false);
    const s1 = completedSource(store, chat.id, '첫 번째 장면');
    const risuRun = store.db.prepare('SELECT id FROM runs WHERE source_revision=?').get(s1.id) as {
      id: string;
    };
    const risuReads = verifiedRunLoreReads(store, {
      id: risuRun.id,
      chatId: chat.id,
      status: 'completed',
      parentRevision: null,
      sourceRevision: s1.id,
      snapshot: risuSetup.snapshot,
      toolEvents: [],
      usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
      error: null,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    } as unknown as Run);
    expect(risuReads).toHaveLength(1);
    expect(risuReads[0]).toMatchObject({
      id: risuSetup.loreId,
      retention: 'selection',
      text: loreText,
    });

    // 2. Semantic IR run: skips JEV-selected lore retention, but still retains explicit knowledge.read
    const semanticSetup = makeSnapshot(store, chat.id, {
      semanticIr: true,
      loreText,
      selected: true,
    });
    expect(isSemanticIrSnapshot(semanticSetup.snapshot)).toBe(true);
    const readSlice = loreText.slice(0, 18);
    const semanticReads = verifiedRunLoreReads(store, {
      id: risuRun.id,
      chatId: chat.id,
      status: 'completed',
      parentRevision: null,
      sourceRevision: s1.id,
      snapshot: { ...semanticSetup.snapshot, parentRevision: null, history: [] },
      toolEvents: [
        {
          callId: 'call-read-1',
          name: 'knowledge.read',
          args: { ids: [semanticSetup.loreId] },
          denied: false,
          result: {
            items: [
              {
                denied: false,
                read: {
                  source: {
                    id: semanticSetup.loreId,
                    revision: 1,
                    hash: sha256Hex(loreText),
                  },
                  range: { start: 0, end: readSlice.length },
                  text: readSlice,
                },
              },
            ],
          },
        },
        // Tampered slice must be ignored without re-executing executeTool
        {
          callId: 'call-tampered',
          name: 'knowledge.read',
          args: { ids: [semanticSetup.loreId] },
          denied: false,
          result: {
            items: [
              {
                denied: false,
                read: {
                  source: {
                    id: semanticSetup.loreId,
                    revision: 1,
                    hash: sha256Hex(loreText),
                  },
                  range: { start: 0, end: 5 },
                  text: 'FAKE!',
                },
              },
            ],
          },
        },
      ],
      usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
      error: null,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    } as unknown as Run);
    expect(semanticReads).toHaveLength(1);
    expect(semanticReads[0]).toMatchObject({
      id: semanticSetup.loreId,
      text: readSlice,
    });
    expect(semanticReads[0]?.retention).toBeUndefined();

    // 3. Switching from legacy Risu to Semantic IR drops carried-over `selection` entries
    const nextSemantic = makeSnapshot(store, chat.id, {
      semanticIr: true,
      loreText,
      selected: false,
    });
    const frozenSemantic = selectLoreContext(nextSemantic.snapshot, {
      canonHash: DETACHED_LORE_CANON_HASH,
      parent: { canonHash: 'legacy-sha256', entries: risuReads },
      parentEligible: true,
      parentReads: [],
    });
    expect(frozenSemantic.loreContext?.entries).toEqual([]);

    // While staying on legacy Risu preserves carried-over `selection` entries
    const nextRisu = makeSnapshot(store, chat.id, {
      semanticIr: false,
      loreText,
      selected: false,
    });
    const frozenRisu = selectLoreContext(nextRisu.snapshot, {
      canonHash: DETACHED_LORE_CANON_HASH,
      parent: { canonHash: 'legacy-sha256', entries: risuReads },
      parentEligible: true,
      parentReads: [],
    });
    expect(frozenRisu.loreContext?.entries).toHaveLength(1);
    expect(frozenRisu.loreContext?.entries[0]?.retention).toBe('selection');
  });

  test('editing deprecated userNotes does not invalidate retained lore or compaction inheritance', () => {
    const store = createTestStore();
    const work = createEmptyNativeWork();
    work.premiseMd = '안개 낀 항구';
    const bot = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '등대',
      description: '',
      work,
    });
    const chat = store.createChat('메모 분리', { botId: bot.id });
    const s1 = completedSource(store, chat.id, '장면 1');
    const loreText = '등대의 비밀 지하실 문은 만조 때만 열린다.';
    const setup = makeSnapshot(store, chat.id, { semanticIr: false, loreText });
    const deps = loreDependencies(setup.snapshot).slice(0, -1);

    retainCompletedLore(
      store,
      {
        id: 'run-1',
        chatId: chat.id,
        status: 'completed',
        parentRevision: null,
        sourceRevision: s1.id,
        snapshot: {
          ...setup.snapshot,
          loreContext: {
            ...setup.snapshot.loreContext!,
            canonHash: 'old-user-notes-sha256',
            dependencies: deps,
          },
          contextPlan: {
            version: 1,
            status: 'ready',
            dependencyKey: 'dep-key',
            budget: {
              contextWindow: 16_000,
              maxOutputTokens: 2_000,
              inputTokenLimit: 14_000,
              targetInputTokens: 11_900,
              reservedTokens: 0,
            },
            compacted: [{ revision: s1.id, hash: s1.hash }],
          } as unknown as ContextPlan,
        },
        toolEvents: [],
        usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
        error: null,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      } as unknown as Run,
      s1,
      [
        {
          id: setup.loreId,
          revision: 1,
          hash: sha256Hex(loreText),
          title: '등대 규칙',
          start: 0,
          end: loreText.length,
          text: loreText,
          retention: 'selection',
          origin: {
            sourceRevision: s1.id,
            sourceHash: s1.hash,
            runId: 'run-1',
            callId: 'lore-selection',
          },
          lastUsed: s1.id,
        },
      ]
    );

    // Mutate deprecated userNotes after the run completes
    store.userNotes.write(chat.id, {
      expectedHeadRevision: s1.id,
      author: '작가',
      text: '이 메모 수정이 로어 캐시를 깨면 안 된다.',
    });

    const frozen = freezeLoreContext(store, setup.snapshot);
    expect(frozen.loreContext?.stats.reasons).not.toContain('source-or-canon-changed');
    expect(frozen.loreContext?.entries).toHaveLength(1);
    expect(frozen.inheritedCompaction?.compacted).toHaveLength(1);

    // Direct helper unit check for compaction inheritance module boundary
    expect(
      compactionAdvanced(
        {
          contextPlan: {
            compacted: [
              { revision: 'a', hash: 'h1' },
              { revision: 'b', hash: 'h2' },
            ],
          } as unknown as ContextPlan,
        },
        { compacted: [{ revision: 'a', hash: 'h1' }] }
      )
    ).toBe(true);
    expect(
      extractInheritedCompaction(
        {
          readScope: {
            mode: 'flashback',
            writeParentRevision: s1.id,
            readThroughRevision: s1.id,
          },
        },
        { compacted: [{ revision: 'a', hash: 'h1' }] },
        true
      )
    ).toBeUndefined();
  });

  test('resolveChatNativeWorkState detects lore documents and legacy Risu modules linked from work.modules even when packageAttachments is empty', () => {
    const store = createTestStore();
    const emptyWork = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '순수 네이티브',
      description: '',
      work: createEmptyNativeWork(),
    });
    const emptyChat = store.createChat('순수 채팅', { botId: emptyWork.id });
    const emptyState = resolveChatNativeWorkState(store, emptyChat.id);
    expect(emptyState.isNativeWorkOnly).toBe(true);
    expect(emptyState.hasLoreDocuments).toBe(false);

    const nativeModule = store.product.content({
      kind: 'module',
      format: 'native-module-v1',
      title: '세계관 문서 모듈',
      description: '',
      module: {
        ...createEmptyNativeModule(),
        documents: [
          {
            id: 'world-rules',
            title: '항구 규약',
            mode: 'on-demand',
            textMd: '해가 지면 등대를 켠다.',
          },
        ],
      },
    });
    const workWithNativeModule = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '모듈 연결 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        modules: [{ id: nativeModule.id, revision: nativeModule.revision }],
      },
    });
    const moduleChat = store.createChat('모듈 채팅', { botId: workWithNativeModule.id });
    const moduleProfile = { ...store.profiles.get(moduleChat.id), packageAttachments: [] };
    const moduleState = resolveChatNativeWorkState(store, moduleChat.id, moduleChat, moduleProfile);
    expect(moduleState.isNativeWorkOnly).toBe(true);
    expect(moduleState.hasLoreDocuments).toBe(true);

    const risuModulePkg = nativeContent(
      {
        name: '레거시 Risu 모듈',
        character_book: {
          entries: [{ content: '안개가 낀 밤에만 열린다.', name: '옛 규약' }],
        },
      },
      {},
      'module'
    );
    const risuModule = store.product.content({
      kind: 'module',
      title: '레거시 Risu 모듈',
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: risuModulePkg,
    });
    const workWithRisuModule = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: 'Risu 모듈 연결 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        modules: [{ id: risuModule.id, revision: risuModule.revision }],
      },
    });
    const risuChat = store.createChat('하이브리드 채팅', { botId: workWithRisuModule.id });
    const risuProfile = { ...store.profiles.get(risuChat.id), packageAttachments: [] };
    const risuState = resolveChatNativeWorkState(store, risuChat.id, risuChat, risuProfile);
    expect(risuState.hasLegacyRisuAttachment).toBe(true);
    expect(risuState.isNativeWorkOnly).toBe(false);
    expect(risuState.hasLoreDocuments).toBe(true);
  });
});
