import { QueryClient } from '@tanstack/react-query';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { parseStoryUi } from '#story-ui';
import { CHAT_TRANSCRIPT_FORMAT, CHAT_TRANSCRIPT_VERSION } from '../core/chat-transcript.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeWork, validateNativeWork, type NativeWork } from '../core/native-work.js';
import { packageSlots } from '../core/package-context.js';
import { sha256Hex } from '../core/sha256.js';
import { defaultWorkValues, type WorkField } from '../core/work-fields.js';
import { createChat } from '../server/chat/chat-creation.js';
import {
  saveChatGenerationDefaults,
  chatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { importChatTranscript } from '../server/chat/chat-transcript.js';
import { readerDetail } from '../server/chat/reader.js';
import {
  readSceneCheckpoint,
  rewindChatBranch,
  ROOT_SCENE_CHECKPOINT_ID,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
import {
  readChatWorkControls,
  resolveRunWorkDirection,
  updateChatWorkControls,
} from '../server/chat/work-controls.js';
import { executionRoutes } from '../server/execution/execution-routes.js';
import { createHelperChat } from '../server/helper/helper-chat-lifecycle-tools.js';
import { createEntity } from '../server/library/narrative-graph-store.js';
import { buildPackagePresentation } from '../server/library/package-presentation.js';
import { createPackageStart } from '../server/library/package-start.js';
import {
  compileAuthoredOpeningStoryUi,
  isNativeWorkOnlySnapshot,
  resolveChatNativeWorkState,
} from '../server/story/story-ui-assets.js';
import { storyUiRoutes } from '../server/story/story-ui-routes.js';
import { compileStoryUiBlocks, normalizeStoryUiOutput } from '../server/story/story-ui.js';
import type { Store } from '../server/store.js';
import {
  cascadeControlUpdateToStartSetup,
  cleanOptionalText,
  normalizeNativeWorkControlsForSave,
  rawOptionalText,
} from '../web/features/library/native-work-controls-helpers.js';
import { buildStoryBoardPinsRevision } from '../web/features/story/useStoryBoard.js';
import { attachSseInvalidationBridge, queryKeys } from '../web/lib/query-client.js';
import { createTestStore } from './fixtures/story.js';

const ZERO_USAGE = {
  modelCalls: 0,
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
};

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function sampleControls(): WorkField[] {
  return [
    {
      id: 'genre',
      type: 'select',
      label: '장르 · 시대',
      group: '세계 설정',
      allowCustomText: true,
      customPlaceholder: '직접 장르 입력',
      default: 'open',
      options: [
        { id: 'open', label: '완전 백지' },
        { id: 'urban', label: '어반 판타지', intent: '현대 도시에 오컬트가 스며든다.' },
      ],
    },
    {
      id: 'tone',
      type: 'select',
      label: '분위기',
      default: 'warm',
      options: [
        { id: 'warm', label: '느긋 · 일상', intent: '따뜻하고 여유로운 호흡.' },
        { id: 'black-comic', label: '블랙코미디', intent: '건조한 유머.' },
      ],
    },
    {
      id: 'motifs',
      type: 'multi',
      label: '강조 소재',
      maxSelected: 2,
      options: [
        { id: 'rain', label: '비 오는 밤', intent: '젖은 네온 불빛.' },
        { id: 'coffee', label: '심야 카페', intent: '늦은 밤 카페.' },
        { id: 'letters', label: '오래된 편지', intent: '손글씨 단서.' },
      ],
    },
  ];
}

function createNativeWorkBot(
  store: Store,
  options: {
    title?: string;
    controls?: WorkField[];
    openings?: NativeWork['openings'];
    presentation?: NativeWork['presentation'];
    images?: NativeWork['images'];
  } = {}
): NativeWorkContent {
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '검증용 네이티브 작품.';
  work.worldMd = '안개 낀 항구 도시.';
  work.openings = options.openings ?? [
    { id: 'op-1', title: '도입', textMd: '안녕 {{user}}, 첫 장면에 도착했다.' },
  ];
  work.defaultOpeningId = work.openings[0]?.id ?? null;
  if (options.controls) work.controls = options.controls;
  if (options.presentation) work.presentation = options.presentation;
  if (options.images) work.images = options.images;
  const saved = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: options.title ?? '네이티브 검증 작품',
    description: '회귀 테스트용',
    work,
  });
  if (saved.format !== NATIVE_WORK_FORMAT) throw new Error('expected native work');
  return saved;
}

function commitScene(store: Store, chatId: string, request: string, text: string) {
  const created = store.transaction(() =>
    store.createRunInTransaction(
      chatId,
      {
        request,
        expectedRevision: store.chat(chatId).headRevision,
        expectedSettingsRevision: store.chat(chatId).settingsRevision,
        idempotencyKey: randomUUID(),
      },
      (current) => ({
        chatId,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request,
        history: store.history(current.headRevision),
        resources: [],
        profile: store.product.snapshot(chatId),
      })
    )
  );
  store.startRun(created.run.id);
  const source = store.transaction(() =>
    store.completeRunInTransaction(created.run.id, text, ZERO_USAGE)
  );
  return { run: store.run(created.run.id), source };
}

describe('v0.59.0 pre-release polish regressions', () => {
  test('P0-1: attaching an ordinary Persona preserves Native Work ?regex, variable-sync, and CBS protection while keeping persona description/lore working', async () => {
    const store = createTestStore();
    const regexOpening = [
      '안녕 {{user}}!',
      '<a2ui>',
      '$/code = "1234"',
      'root = Column([TextField("암호", $/code, checks=[?regex("^[0-9]+$", "숫자만")])])',
      '</a2ui>',
    ].join('\n');
    const cbsOpening = [
      '인사 {{user}}',
      '<a2ui>',
      'root = Text("환영해요 {{user}}")',
      '</a2ui>',
    ].join('\n');
    const bot = createNativeWorkBot(store, {
      title: '페르소나 보호 검증 작품',
      openings: [
        { id: 'op-regex', title: '정규식 오프닝', textMd: regexOpening },
        { id: 'op-cbs', title: 'CBS 오프닝', textMd: cbsOpening },
      ],
    });

    // Ordinary Uimori persona (synthesizes empty nativeRisu in product-store)
    const plainPersona = store.product.content({
      kind: 'persona',
      title: '재연 페르소나',
      description: '여행자',
      text: '은빛 외투를 입은 기록자.',
      loading: 'pinned',
      relatedIds: [],
    });

    const { chat } = createChat(store, {
      title: '네이티브+일반페르소나',
      botId: bot.id,
      persona: { id: plainPersona.id, revision: plainPersona.revision },
      nativeStart: {
        packageRevision: bot.revision,
        startId: 'op-cbs',
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });

    // 1. State helpers & reader projection keep Native Work protection active
    const state = resolveChatNativeWorkState(store, chat.id);
    expect(state.hasLegacyRisuAttachment).toBe(false);
    expect(state.isNativeWorkOnly).toBe(true);
    expect(readerDetail(store, chat.id, {}).reader.isNativeWork).toBe(true);

    const snapshot = {
      chatId: chat.id,
      parentRevision: chat.headRevision,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: '테스트',
      history: [],
      resources: [],
      profile: store.product.snapshot(chat.id),
    };
    expect(isNativeWorkOnlySnapshot(snapshot)).toBe(true);

    // 2. Persona description still projects normally
    expect(packageSlots(snapshot, 'main').persona).toContain('은빛 외투를 입은 기록자.');

    // 3. Opening Story UI blocks ?regex AND preserves {{user}} inside <a2ui> while expanding prose {{user}}
    const regexCompiled = compileAuthoredOpeningStoryUi(regexOpening, snapshot);
    expect(parseStoryUi(regexCompiled).some((s) => s.kind === 'ui')).toBe(false);

    const openingSource = store.source(chat.headRevision!);
    expect(openingSource.text).toContain('인사 재연 페르소나');
    expect(openingSource.text).toContain('환영해요 {{user}}');

    // 4. Opening presentation stays plain-text (CBS-free, no Risu HTML substitution)
    const pres = await buildPackagePresentation(snapshot, {
      id: openingSource.id,
      chatId: chat.id,
      hash: openingSource.hash,
      text: openingSource.text,
    });
    expect(pres.format).toBe('plain-text');
    expect(pres.original.text).toContain('인사 재연 페르소나');
    expect(pres.original.text).toContain('환영해요 {{user}}');

    // 5. Root-pointer variable sync remains blocked (HTTP 400) even with plain Persona attached
    const formBlock = `<a2ui>
$/note = "초안"
root = Column([
  TextField("메모", $/note),
  Button(Text("제출"), action=Event("submit", {ok: true}))
])
</a2ui>`;
    const compiledFormText = normalizeStoryUiOutput(formBlock, undefined, { allowRegex: false });
    const formSegment = parseStoryUi(compiledFormText).find((s) => s.kind === 'ui');
    if (formSegment?.kind !== 'ui') throw new Error('expected ui segment');
    const { source: formSource } = commitScene(store, chat.id, '폼 장면', compiledFormText);

    const app = Fastify();
    storyUiRoutes(app, store, {
      publish: () => {},
      execute: () => {},
      requireRequestModel: () => {},
    });
    const saveRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/story-ui/inputs`,
      payload: {
        sourceRevision: formSource.id,
        sourceHash: formSource.hash,
        blockId: formSegment.id,
        values: { note: '변조 시도' },
      },
    });
    expect(saveRes.statusCode).toBe(400);
    expect(saveRes.json().code).toBe('STORY_UI_INVALID_ACTION');

    const actionRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/story-ui/actions`,
      payload: {
        sourceRevision: formSource.id,
        sourceHash: formSource.hash,
        blockId: formSegment.id,
        eventName: 'submit',
        context: { ok: true },
        mode: 'short',
        idempotencyKey: randomUUID(),
        inputValues: { note: '변조 시도' },
      },
    });
    expect(actionRes.statusCode).toBe(400);
    expect(actionRes.json().code).toBe('STORY_UI_INVALID_ACTION');

    // 6. Contrast: attaching a legacy Risu module flips isNativeWorkOnly to false
    const legacyModule = store.product.content({
      kind: 'module',
      title: '레거시 모듈',
      description: 'Risu 모듈',
      text: '레거시 모듈 본문',
      loading: 'pinned',
      relatedIds: [],
    });
    const { chat: hybridChat } = createChat(store, {
      title: '하이브리드',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        modules: [{ id: legacyModule.id, revision: legacyModule.revision }],
        idempotencyKey: randomUUID(),
      },
    });
    expect(resolveChatNativeWorkState(store, hybridChat.id).isNativeWorkOnly).toBe(false);
    expect(readerDetail(store, hybridChat.id, {}).reader.isNativeWork).toBeUndefined();

    // 7. Contrast: a persona WITH actual legacy Risu runtime hooks (regex) flips isNativeWorkOnly to false
    const hookedCard = {
      name: '훅 페르소나',
      description: '레거시 훅 보유',
      creator_notes: '',
      first_mes: '',
      character_book: { entries: [] },
      extensions: {
        risuai: {
          customScripts: [{ comment: 'r', in: 'a', out: 'b', type: 'editdisplay' }],
        },
      },
    };
    const hookedPersona = store.product.content({
      kind: 'persona',
      title: '훅 페르소나',
      description: '',
      text: '레거시 훅 보유',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: randomUUID(),
        revision: 1,
        title: '훅 페르소나',
        description: '',
        body: '레거시 훅 보유',
        lore: [],
        nativeRisu: {
          version: 1,
          card: hookedCard,
          assets: [],
          sourceHash: sha256Hex(JSON.stringify(hookedCard)),
        },
      },
    });
    const { chat: hookedChat } = createChat(store, {
      title: '훅 페르소나 채팅',
      botId: bot.id,
      persona: { id: hookedPersona.id, revision: hookedPersona.revision },
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        idempotencyKey: randomUUID(),
      },
    });
    expect(resolveChatNativeWorkState(store, hookedChat.id).isNativeWorkOnly).toBe(false);

    await app.close();
  });

  test('P1-1: optional Studio text helpers preserve raw spaces during typing and clean on blur/save', () => {
    expect(rawOptionalText('스팀펑크 ')).toBe('스팀펑크 ');
    expect(rawOptionalText(' ')).toBe(' ');
    expect(rawOptionalText('')).toBeUndefined();

    expect(cleanOptionalText('  스팀펑크 조선  ')).toBe('스팀펑크 조선');
    expect(cleanOptionalText('   ')).toBeUndefined();
    expect(cleanOptionalText(undefined)).toBeUndefined();

    const work = createEmptyNativeWork('roleplay');
    work.premiseMd = '세계';
    work.controls = [
      {
        id: 'genre',
        type: 'select',
        label: '장르',
        group: '   ',
        description: '  안내 문구  ',
        allowCustomText: true,
        customPlaceholder: '  직접 입력  ',
        default: 'open',
        options: [
          { id: 'open', label: '기본', intent: '   ' },
          { id: 'sf', label: 'SF', intent: '  우주 활극  ' },
        ],
      },
      {
        id: 'rule',
        type: 'text',
        label: '규칙',
        placeholder: '   ',
      },
    ];
    work.startSetup = {
      title: '  시작 설정  ',
      description: '   ',
      controlIds: ['genre', 'rule'],
      presets: [
        {
          id: 'seed_1',
          title: '시드 1',
          summary: '   ',
          values: { genre: { customText: '  스팀펑크 조선  ' } },
        },
      ],
    };

    const normalized = normalizeNativeWorkControlsForSave(work);
    const validated = validateNativeWork(normalized);
    expect(validated.controls?.[0]?.group).toBeUndefined();
    expect(validated.controls?.[0]?.description).toBe('안내 문구');
    const genre = validated.controls?.[0];
    if (genre?.type !== 'select') throw new Error('expected select');
    expect(genre.options[0]?.intent).toBeUndefined();
    expect(genre.options[1]?.intent).toBe('우주 활극');
    expect(genre.customPlaceholder).toBe('직접 입력');
    expect(validated.startSetup?.title).toBe('시작 설정');
    expect(validated.startSetup?.description).toBeUndefined();
    expect(validated.startSetup?.presets?.[0]?.summary).toBeUndefined();
    expect(validated.startSetup?.presets?.[0]?.values.genre).toEqual({
      customText: '스팀펑크 조선',
    });
  });

  test('P1-3: Helper/MCP create_chat, plain createChat, and importChatTranscript initialize workSession and __root__ checkpoint', () => {
    const store = createTestStore();
    const controls = sampleControls();
    const bot = createNativeWorkBot(store, { title: '헬퍼 컨트롤 작품', controls });
    const expectedDefaults = defaultWorkValues(controls);

    // 1. Helper create_chat WITH opening
    const helperWithOpening = createHelperChat(store, 'receipt-1', { botId: bot.id });
    const chatId1 = String(helperWithOpening.result.chatId);
    const ctrl1 = readChatWorkControls(store, chatId1);
    expect(ctrl1.workSession?.fields).toHaveLength(controls.length);
    expect(ctrl1.values).toEqual(expectedDefaults);
    expect(readSceneCheckpoint(store, chatId1, ROOT_SCENE_CHECKPOINT_ID)?.workControls).toEqual(
      expectedDefaults
    );

    // 2. Helper / MCP create_chat WITHOUT opening (startId: null)
    const mcpBlank = createHelperChat(
      store,
      'receipt-2',
      { botId: bot.id, startId: null },
      { mcp: true }
    );
    const chatId2 = String(mcpBlank.result.chatId);
    const ctrl2 = readChatWorkControls(store, chatId2);
    expect(ctrl2.workSession?.fields).toHaveLength(controls.length);
    expect(ctrl2.values).toEqual(expectedDefaults);
    const dir2 = resolveRunWorkDirection(store, {
      chatId: chatId2,
      parentRevision: null,
      profile: store.product.snapshot(chatId2),
    });
    expect(dir2?.values).toEqual(expectedDefaults);

    // 3. Plain createChat without nativeStart
    const plain = createChat(store, { title: '일반 생성', botId: bot.id });
    const ctrl3 = readChatWorkControls(store, plain.chat.id);
    expect(ctrl3.workSession?.fields).toHaveLength(controls.length);
    expect(ctrl3.values).toEqual(expectedDefaults);

    // 4. importChatTranscript on a Native Work with controls
    const imported = importChatTranscript(
      store,
      {
        idempotencyKey: 'transcript-controls-1',
        transcript: {
          format: CHAT_TRANSCRIPT_FORMAT,
          version: CHAT_TRANSCRIPT_VERSION,
          title: '대화록 가져오기',
          exportedAt: new Date().toISOString(),
          packageAttachments: [{ id: bot.id, revision: bot.revision, role: 'bot' }],
          notes: [],
          entries: [
            {
              request: '첫 요청',
              text: '첫 장면 본문',
              translation: null,
            },
          ],
        },
      },
      'library'
    );
    const ctrl4 = readChatWorkControls(store, imported.chat.id);
    expect(ctrl4.workSession?.fields).toHaveLength(controls.length);
    expect(ctrl4.values).toEqual(expectedDefaults);
    expect(
      readSceneCheckpoint(store, imported.chat.id, ROOT_SCENE_CHECKPOINT_ID)?.workControls
    ).toEqual(expectedDefaults);
    expect(
      readSceneCheckpoint(store, imported.chat.id, imported.chat.headRevision!)?.workControls
    ).toEqual(expectedDefaults);
  });

  test('P1-4: SSE bridge invalidates workControls on all run terminal/start events and source.updated, and clearing opening allows clean root update', () => {
    const qc = new QueryClient();
    const invalidated: string[] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((filters?: { queryKey?: unknown[] }) => {
      if (filters?.queryKey) invalidated.push(JSON.stringify(filters.queryKey));
      return origInvalidate(filters as Parameters<typeof origInvalidate>[0]);
    }) as typeof qc.invalidateQueries;

    const listeners: Array<(signal: unknown) => void> = [];
    const emit = (signal: unknown) => {
      for (const cb of listeners) cb(signal);
    };
    const detach = attachSseInvalidationBridge(qc, {
      stream: {
        state: () => 'open',
        subscribe: (_filter, cb) => {
          const fn = cb as (signal: unknown) => void;
          listeners.push(fn);
          return () => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
      },
      hidden: () => false,
      target: { addEventListener: () => {}, removeEventListener: () => {} },
      spacingMs: 0,
    });

    const chatId = 'chat-work-sse-1';
    const workKey = JSON.stringify(queryKeys.workControls(chatId));
    const pinsPrefixKey = JSON.stringify(queryKeys.storyBoardPinsPrefix);
    try {
      for (const kind of [
        'run.queued',
        'run.running',
        'run.started',
        'run.completed',
        'run.cancelled',
        'run.failed',
        'run.partial',
        'run.interrupted',
        'source.updated',
        'source.deleted',
        'chat.branch-switched',
        'chat.branch-rewound',
        'profile.updated',
        'work-controls.updated',
      ]) {
        invalidated.length = 0;
        emit({ event: 'chats', chatId, kind });
        expect(invalidated, `expected workControls invalidation on ${kind}`).toContain(workKey);
      }

      // P1-6 cache invalidation on settings & resource frames
      invalidated.length = 0;
      emit({ event: 'invalidate', name: 'settings' });
      expect(invalidated).toContain(pinsPrefixKey);

      invalidated.length = 0;
      emit({ event: 'invalidate', name: 'resources' });
      expect(invalidated).toContain(pinsPrefixKey);
    } finally {
      detach();
    }

    // Clearing opening moves headRevision to null; fresh readChatWorkControls allows clean update without 409
    const store = createTestStore();
    const bot = createNativeWorkBot(store, {
      title: '오프닝 제거 테스트',
      controls: sampleControls(),
    });
    const { chat } = createChat(store, {
      title: '오프닝 제거 채팅',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: 'op-1',
        idempotencyKey: randomUUID(),
      },
    });
    const openingSource = store.source(chat.headRevision!);
    createPackageStart(store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: null,
      expectedRevision: openingSource.id,
      expectedSourceHash: openingSource.hash,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: store.product.profile(chat.id).revision,
      idempotencyKey: randomUUID(),
    });
    const afterClear = readChatWorkControls(store, chat.id);
    expect(afterClear.headRevision).toBeNull();
    const updated = updateChatWorkControls(store, chat.id, {
      values: { ...afterClear.values, tone: 'black-comic' },
      expectedHeadRevision: afterClear.headRevision,
      expectedRevision: afterClear.revision,
    });
    expect(updated.values.tone).toBe('black-comic');
  });

  test('P1-5: cascadeControlUpdateToStartSetup updates startSetup.presets on option ID rename, option delete, allowCustomText disable, and maxSelected clamp', () => {
    const work = createEmptyNativeWork('roleplay');
    work.premiseMd = '프리셋 연쇄 검증';
    work.controls = sampleControls();
    work.startSetup = {
      controlIds: ['genre', 'tone', 'motifs'],
      presets: [
        {
          id: 'seed_1',
          title: '시드 1',
          values: {
            genre: { customText: '스팀펑크 조선' },
            tone: 'warm',
            motifs: ['rain', 'coffee'],
          },
        },
        {
          id: 'seed_2',
          title: '시드 2',
          values: {
            genre: 'urban',
            tone: 'black-comic',
            motifs: ['letters'],
          },
        },
      ],
    };

    // 1. Rename select option ID `warm` -> `warm_2`
    const prevTone = work.controls[1]!;
    if (prevTone.type !== 'select') throw new Error('expected select');
    const renamedTone: WorkField = {
      ...prevTone,
      default: 'warm_2',
      options: prevTone.options.map((o) => (o.id === 'warm' ? { ...o, id: 'warm_2' } : o)),
    };
    let setup = cascadeControlUpdateToStartSetup(work.startSetup, prevTone, renamedTone, {
      renamedOption: { from: 'warm', to: 'warm_2' },
    })!;
    expect(setup.presets?.[0]?.values.tone).toBe('warm_2');
    expect(setup.presets?.[1]?.values.tone).toBe('black-comic');

    // 2. Delete select option `black-comic` -> drops broken reference from seed_2
    const deletedTone: WorkField = {
      ...renamedTone,
      options: renamedTone.options.filter((o) => o.id !== 'black-comic'),
    };
    setup = cascadeControlUpdateToStartSetup(setup, renamedTone, deletedTone)!;
    expect(setup.presets?.[0]?.values.tone).toBe('warm_2');
    expect('tone' in setup.presets![1]!.values).toBe(false);

    // 3. Disable `allowCustomText` on `genre` -> drops customText value from seed_1, keeps standard 'urban' on seed_2
    const prevGenre = work.controls[0]!;
    if (prevGenre.type !== 'select') throw new Error('expected select');
    const { allowCustomText: _a, customPlaceholder: _p, ...noCustomGenre } = prevGenre;
    setup = cascadeControlUpdateToStartSetup(setup, prevGenre, noCustomGenre)!;
    expect('genre' in setup.presets![0]!.values).toBe(false);
    expect(setup.presets?.[1]?.values.genre).toBe('urban');

    // 4. Rename multi option `rain` -> `storm`, delete `letters`, clamp maxSelected to 1
    const prevMotifs = work.controls[2]!;
    if (prevMotifs.type !== 'multi') throw new Error('expected multi');
    const updatedMotifs: WorkField = {
      ...prevMotifs,
      maxSelected: 1,
      options: [
        { id: 'storm', label: '폭풍우', intent: '폭풍.' },
        { id: 'coffee', label: '심야 카페', intent: '카페.' },
      ],
    };
    setup = cascadeControlUpdateToStartSetup(setup, prevMotifs, updatedMotifs, {
      renamedOption: { from: 'rain', to: 'storm' },
    })!;
    expect(setup.presets?.[0]?.values.motifs).toEqual(['storm']);
    expect('motifs' in setup.presets![1]!.values).toBe(false);

    // Full work passes validateNativeWork cleanly!
    expect(() =>
      validateNativeWork({
        ...work,
        controls: [noCustomGenre, deletedTone, updatedMotifs],
        startSetup: setup,
      })
    ).not.toThrow();
  });

  test('P1-6: scene pins respect global botAssets: false and storyBoardPins revision tracks botAssets and workRevision', async () => {
    const store = createTestStore();
    const blobHash = sha256Hex(TINY_PNG);
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(blobHash, 'image/png', TINY_PNG);

    const bot = createNativeWorkBot(store, {
      title: '핀 에셋 작품',
      images: [
        {
          id: 'hero_img',
          title: '히로인',
          description: '스탠딩',
          blobHash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
      ],
    });

    createEntity(store, bot.id, {
      slug: 'hero',
      kind: 'character',
      name: '히로인',
      aliases: [],
      summaryMd: '주인공',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {
        storyUi: {
          assetAliases: [{ alias: 'hero_cg', imageId: 'hero_img' }],
        },
      },
    });

    // Global botAssets: false while chat inherits (chat.settings.botAssets === undefined)
    const defaults = chatGenerationDefaults(store.db);
    saveChatGenerationDefaults(store, {
      ...defaults,
      expectedRevision: defaults.revision,
      botAssets: false,
    });

    const refreshedBot = store.product.available('content', bot.id);
    const { chat } = createChat(store, {
      title: '에셋 비활성 테스트',
      botId: bot.id,
      nativeStart: {
        packageRevision: refreshedBot.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });
    expect(chat.settings.botAssets).toBeUndefined();

    const compiledPinText = normalizeStoryUiOutput(
      `<a2ui>\n$/_uimori/pin = "status"\nroot = Column([Text("상태"), Image(url="/api/package-image-blobs/${blobHash}", description="히로인")])\n</a2ui>`,
      undefined,
      { allowRegex: false }
    );
    store.transaction(() => {
      store.sources.createStandaloneInTransaction(chat.id, {
        text: compiledPinText,
        parentRevision: null,
      });
    });

    const app = Fastify();
    storyUiRoutes(app, store, {
      publish: () => {},
      execute: () => {},
      requireRequestModel: () => {},
    });

    const disabledRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins`,
    });
    expect(disabledRes.statusCode).toBe(200);
    const disabledPins = disabledRes.json().pins as Array<{
      slot: string;
      original: { messages: unknown };
    }>;
    expect(disabledPins).toHaveLength(1);
    expect(JSON.stringify(disabledPins[0]!.original.messages)).not.toContain(blobHash);

    // Re-enable global botAssets -> scene pin keeps allowed blob image URL
    const defaults2 = chatGenerationDefaults(store.db);
    saveChatGenerationDefaults(store, {
      ...defaults2,
      expectedRevision: defaults2.revision,
      botAssets: true,
    });
    const enabledRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins`,
    });
    expect(enabledRes.statusCode).toBe(200);
    const enabledPins = enabledRes.json().pins as Array<{
      slot: string;
      original: { messages: unknown };
    }>;
    expect(JSON.stringify(enabledPins[0]!.original.messages)).toContain(
      `/api/package-image-blobs/${blobHash}`
    );

    // Frontend query-key revision helper changes when botAssets or workRevision changes
    const revOff = buildStoryBoardPinsRevision(true, [], [], { botAssets: false, workRevision: 1 });
    const revOn = buildStoryBoardPinsRevision(true, [], [], { botAssets: true, workRevision: 1 });
    const revWork2 = buildStoryBoardPinsRevision(true, [], [], {
      botAssets: true,
      workRevision: 2,
    });
    expect(revOff).not.toBe(revOn);
    expect(revOn).not.toBe(revWork2);

    await app.close();
  });

  test('P1-7: previewStoryUi respects allowRegex: false and compileStoryUiBlocks rejects non-reused pre-compiled regex fences while keeping reused ones', async () => {
    const regexBlock = `<a2ui>
$/code = "1234"
root = Column([
  TextField("암호", $/code, checks=[?regex("^[0-9]+$", "숫자만 입력하세요")])
])
</a2ui>`;

    // Pre-compile a legacy uimori-ui fence containing regex
    const legacyCompiled = compileStoryUiBlocks(regexBlock, { allowRegex: true });
    expect(legacyCompiled.failures).toEqual([]);
    expect(legacyCompiled.text).toContain('```uimori-ui');

    // Non-reused pre-compiled fence rejected when allowRegex: false
    const nativeFromPrecompiled = compileStoryUiBlocks(legacyCompiled.text, { allowRegex: false });
    expect(nativeFromPrecompiled.failures.length).toBeGreaterThan(0);
    expect(nativeFromPrecompiled.failures[0]).toMatch(/regex/i);
    expect(parseStoryUi(nativeFromPrecompiled.text).some((s) => s.kind === 'ui')).toBe(false);

    // Reused pre-compiled fence from previousText is preserved
    const reused = compileStoryUiBlocks(legacyCompiled.text, {
      allowRegex: false,
      previousText: legacyCompiled.text,
    });
    expect(reused.failures).toEqual([]);
    expect(reused.text).toBe(legacyCompiled.text);

    // HTTP /api/story-ui/preview respects explicit allowRegex: false AND enforces Native runId even if allowRegex: true
    const store = createTestStore();
    const bot = createNativeWorkBot(store);
    const { chat } = createChat(store, {
      title: '미리보기 정규식 검증',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });
    const { run } = commitScene(store, chat.id, '장면', '본문');

    const app = Fastify();
    executionRoutes(app, store, {
      queue: {} as never,
      titles: { enroll: () => {}, cancel: () => {} },
      publish: () => {},
      afterSource: () => {},
      requireRequestModel: () => {},
      requireJobModel: () => {},
      resolveCredential: () => undefined,
      executeCodex: undefined,
    });

    // Studio preview (no runId, allowRegex: false) rejects ?regex
    const studioRes = await app.inject({
      method: 'POST',
      url: '/api/story-ui/preview',
      payload: { text: regexBlock, allowRegex: false },
    });
    expect(studioRes.statusCode).toBe(200);
    expect(studioRes.json().failures.length).toBeGreaterThan(0);
    expect(parseStoryUi(studioRes.json().text).some((s) => s.kind === 'ui')).toBe(false);

    // Native run preview ignores client allowRegex: true
    const nativeRunRes = await app.inject({
      method: 'POST',
      url: '/api/story-ui/preview',
      payload: { text: regexBlock, runId: run.id, allowRegex: true },
    });
    expect(nativeRunRes.statusCode).toBe(200);
    expect(nativeRunRes.json().failures.length).toBeGreaterThan(0);

    // Legacy preview (no runId, no allowRegex) still compiles
    const legacyRes = await app.inject({
      method: 'POST',
      url: '/api/story-ui/preview',
      payload: { text: regexBlock },
    });
    expect(legacyRes.statusCode).toBe(200);
    expect(legacyRes.json().failures).toEqual([]);
    expect(parseStoryUi(legacyRes.json().text).some((s) => s.kind === 'ui')).toBe(true);

    await app.close();
  });

  test('P1-8: deleted flashback anchor (readThroughRevision === null) uses frozen workSession.initialValues instead of mutated __root__', () => {
    const store = createTestStore();
    const bot = createNativeWorkBot(store, {
      title: '회상 삭제 앵커 작품',
      controls: sampleControls(),
    });
    const { chat } = createChat(store, {
      title: '회상 테스트',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        values: { tone: 'warm' },
        idempotencyKey: randomUUID(),
      },
    });

    // Commit Scene 1 and Scene 2 under initial tone 'warm'
    const s1 = commitScene(store, chat.id, '장면 1', '첫 장면');
    const s2 = commitScene(store, chat.id, '장면 2', '둘째 장면');

    // Rewind to root and mutate __root__ to 'black-comic'
    rewindChatBranch(store, chat.id, {
      toSourceId: null,
      expectedHeadRevision: s2.source.id,
    });
    const rootState = readChatWorkControls(store, chat.id);
    updateChatWorkControls(store, chat.id, {
      values: { ...rootState.values, tone: 'black-comic' },
      expectedHeadRevision: null,
      expectedRevision: rootState.revision,
    });
    expect(readChatWorkControls(store, chat.id).values.tone).toBe('black-comic');

    // Return to Scene 2 branch
    selectChatBranch(store, chat.id, {
      targetHeadRevision: s2.source.id,
      expectedHeadRevision: null,
    });

    // Flashback whose anchor was deleted -> readThroughRevision falls back to null
    const direction = resolveRunWorkDirection(store, {
      chatId: chat.id,
      parentRevision: s2.source.id,
      profile: store.product.snapshot(chat.id),
      readScope: {
        mode: 'flashback',
        writeParentRevision: s2.source.id,
        readThroughRevision: 'deleted-scene-1',
      },
      capturedSources: ['deleted-scene-1'],
    });
    expect(direction?.values.tone).toBe('warm'); // initialValues, NOT mutated __root__ ('black-comic')!
    expect(s1.source.id).toBeTruthy();
  });
});
