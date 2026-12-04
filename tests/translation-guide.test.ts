import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readerOperations } from '#contracts/operations';
import {
  compileTranslationPrompt,
  isTranslationContextDelivered,
  translationInput,
  translationPromptContext,
} from '../core/auxiliary.js';
import { inputTranslationTerms } from '../core/input-translation.js';
import type { Content } from '../core/product.js';
import {
  formatTranslationGuideForPrompt,
  mergeTranslationGuides,
  readNativeTranslationGuide,
  TRANSLATION_GUIDE_LIMITS,
  translationGuideValue,
  validateTranslationGuide,
  withNativeTranslationGuide,
  withTranslationGuide,
  type BotTranslationGuide,
  type TranslationGuide,
} from '../core/translation-guide.js';
import { createApp, type App } from '../server/app.js';
import { requestTranslation } from '../server/chat/source-editing.js';
import { readTranslationSelection } from '../server/execution/run-projections.js';
import { sanitizeGeneratedGuide } from '../server/execution/translation-guide-generator.js';
import { currentChatTranslationGuide } from '../server/execution/translation-guide.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { sourceTimeContext } from '../server/library/product-auxiliary.js';
import { projectNativeRisuPackage } from '../server/risu/risu-native-projection.js';
import { Store } from '../server/store.js';
import { contentSections, defaultContentSection } from '../web/features/library/studio-sections.js';
import { nativeContent } from './fixtures/native-content.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const owned: (ReturnType<typeof createTestDirectory> & { store?: Store; app?: App })[] = [];

afterEach(async () => {
  for (const item of owned.splice(0).reverse()) {
    await item.app?.close();
    item.store?.close();
    item.remove();
  }
});

function createStore() {
  const dir = createTestDirectory('uimori-translation-guide-');
  const store = new Store(join(dir.directory, 'test.sqlite'));
  owned.push({ ...dir, store });
  return store;
}

async function createTestApp() {
  const dir = createTestDirectory('uimori-translation-guide-app-');
  const app = await createApp({
    dbPath: join(dir.directory, 'app.sqlite'),
    buildId: 'translation-guide-test',
    instanceId: randomUUID(),
    testMode: true,
  });
  await app.ready();
  owned.push({ ...dir, app });
  return app;
}

function saveContent(
  store: Store,
  kind: 'bot' | 'persona' | 'module',
  title: string,
  guide?: TranslationGuide,
  options: { standaloneModule?: boolean; modules?: { id: string; revision: number }[] } = {}
): Content {
  if (options.standaloneModule) {
    const rawModule = guide
      ? withTranslationGuide({ name: title, description: `${title} description` }, guide)
      : { name: title, description: `${title} description` };
    const pkg = projectNativeRisuPackage(
      {
        version: 2,
        id: `mod-${randomUUID().slice(0, 8)}`,
        revision: 1,
        title,
        description: '',
        lore: [],
        ...(options.modules ? { modules: options.modules } : {}),
        nativeRisu: {
          version: 1,
          card: {},
          module: rawModule,
          assets: [],
          sourceHash: createHash('sha256').update(JSON.stringify(rawModule)).digest('hex'),
        },
      },
      kind
    ).pkg;
    return store.product.content({
      kind,
      title,
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    });
  }
  const card = guide
    ? withTranslationGuide({ name: title, description: `${title} description` }, guide)
    : { name: title, description: `${title} description` };
  return store.product.content({
    kind,
    title,
    description: '',
    text: `${title} description`,
    loading: 'pinned',
    relatedIds: [],
    package: nativeContent(card, options.modules ? { modules: options.modules } : {}, kind),
  });
}

function createScene(store: Store, chatId: string, text = 'Kafka drew Chekhov’s Gun near Rose.') {
  const chat = store.chat(chatId);
  const run = store.createRun(
    chatId,
    {
      request: 'Continue.',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: 'Continue.',
      history: store.history(current.headRevision),
      resources: [],
      profile: store.product.snapshot(chatId, 'main', current.headRevision),
    })
  ).run;
  store.startRun(run.id);
  return store.source(
    store.completeRun(run.id, text, {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    }).id
  );
}

test('mergeTranslationGuides keeps bot-only guides byte-identical and returns null when all guides are empty', () => {
  const owner = { id: 'bot-1', title: '아카데미', revision: 3 };
  expect(
    mergeTranslationGuides(owner, [
      { ...owner, role: 'bot', guide: { instructions: '   ', terms: [] } },
      {
        id: 'persona-1',
        title: '카프카',
        revision: 1,
        role: 'persona',
        guide: { instructions: '', terms: [] },
      },
    ])
  ).toBeNull();

  const botGuide: TranslationGuide = {
    instructions: '미라는 차분한 해요체를 쓴다.',
    terms: [
      { source: 'Rose', target: '로즈', note: '인물 이름' },
      { source: 'Rose', target: '장미', note: '꽃' },
    ],
  };
  const merged = mergeTranslationGuides(owner, [
    { ...owner, role: 'bot', guide: botGuide },
    {
      id: 'persona-1',
      title: '카프카',
      revision: 1,
      role: 'persona',
      guide: { instructions: '', terms: [] },
    },
  ]);
  expect(merged).toEqual({
    botId: 'bot-1',
    botTitle: '아카데미',
    botRevision: 3,
    instructions: '미라는 차분한 해요체를 쓴다.',
    terms: [
      { source: 'Rose', target: '로즈', note: '인물 이름' },
      { source: 'Rose', target: '장미', note: '꽃' },
    ],
  });
  expect(merged).not.toHaveProperty('sources');
});

test('mergeTranslationGuides orders bot -> persona -> module, activates without bot guide, deduplicates pairs, and preserves cross-source conflicts losslessly', () => {
  const owner = { id: 'bot-1', title: '아카데미', revision: 2 };

  const personaOnly = mergeTranslationGuides(owner, [
    { ...owner, role: 'bot', guide: { instructions: '', terms: [] } },
    {
      id: 'persona-1',
      title: '카프카',
      revision: 4,
      role: 'persona',
      guide: {
        instructions: '카프카는 평소 해요체, 전투 시 반말을 쓴다.',
        terms: [{ source: 'Kafka', target: '카프카' }],
      },
    },
  ]);
  expect(personaOnly).toEqual({
    botId: 'bot-1',
    botTitle: '아카데미',
    botRevision: 2,
    sources: [{ role: 'persona', id: 'persona-1', title: '카프카', revision: 4 }],
    instructions: '[페르소나: 카프카]\n카프카는 평소 해요체, 전투 시 반말을 쓴다.',
    terms: [{ source: 'Kafka', target: '카프카' }],
  });

  const merged = mergeTranslationGuides(owner, [
    {
      id: 'mod-1',
      title: '상태창 모듈',
      revision: 1,
      role: 'module',
      guide: {
        instructions: '스탯 이름은 약어를 유지한다.',
        terms: [
          { source: 'Rose', target: '장미단', note: '비밀 결사' },
          { source: 'mira', target: '미라', note: '모듈 표시명' },
        ],
      },
    },
    {
      id: 'persona-1',
      title: '카프카',
      revision: 4,
      role: 'persona',
      guide: {
        instructions: '카프카는 서늘한 해요체를 쓴다.',
        terms: [
          { source: 'Kafka', target: '카프카' },
          { source: 'Rose', target: '로제' },
        ],
      },
    },
    {
      ...owner,
      role: 'bot',
      guide: {
        instructions: '미라는 담담하게 말한다.',
        terms: [
          { source: 'Mira', target: '미라', note: '주인공' },
          { source: 'Rose', target: '로즈', note: '인물 이름' },
        ],
      },
    },
    {
      id: 'mod-1',
      title: '상태창 모듈',
      revision: 1,
      role: 'module',
      guide: {
        instructions: '중복 ID는 무시된다.',
        terms: [{ source: 'Ignored', target: '무시' }],
      },
    },
  ]);

  expect(merged).toEqual({
    botId: 'bot-1',
    botTitle: '아카데미',
    botRevision: 2,
    sources: [
      { role: 'bot', id: 'bot-1', title: '아카데미', revision: 2 },
      { role: 'persona', id: 'persona-1', title: '카프카', revision: 4 },
      { role: 'module', id: 'mod-1', title: '상태창 모듈', revision: 1 },
    ],
    instructions: [
      '[봇: 아카데미]\n미라는 담담하게 말한다.',
      '[페르소나: 카프카]\n카프카는 서늘한 해요체를 쓴다.',
      '[모듈: 상태창 모듈]\n스탯 이름은 약어를 유지한다.',
    ].join('\n\n'),
    terms: [
      { source: 'Mira', target: '미라', note: '주인공 / 모듈 표시명' },
      { source: 'Rose', target: '로즈', note: '[봇: 아카데미] 인물 이름' },
      { source: 'Kafka', target: '카프카' },
      { source: 'Rose', target: '로제', note: '[페르소나: 카프카]' },
      { source: 'Rose', target: '장미단', note: '[모듈: 상태창 모듈] 비밀 결사' },
    ],
  });
});

test('mergeTranslationGuides enforces instruction, term, and note limits fairly without starving concise persona/module guides or splitting surrogate pairs', () => {
  const owner = { id: 'bot-1', title: '거대 봇', revision: 1 };
  const hugeBotText = `${'가'.repeat(19_499)}😀${'나'.repeat(498)}`;
  const personaText = '카프카는 서늘한 해요체를 쓴다.';
  const moduleText = '상태창 수치는 아라비아 숫자로 표기한다.';

  const botTerms = Array.from({ length: 480 }, (_, index) => ({
    source: `BotTerm${index}`,
    target: `봇용어${index}`,
    ...(index === 0 ? { note: '설명'.repeat(999) } : {}),
  }));
  const personaTerms = Array.from({ length: 30 }, (_, index) => ({
    source: index === 0 ? 'BotTerm0' : `PersonaTerm${index}`,
    target: index === 0 ? '페르소나충돌표기' : `페르소나용어${index}`,
    ...(index === 0 ? { note: '보충'.repeat(999) } : {}),
  }));
  const moduleTerms = Array.from({ length: 20 }, (_, index) => ({
    source: `ModuleTerm${index}`,
    target: `모듈용어${index}`,
  }));

  const merged = mergeTranslationGuides(owner, [
    { ...owner, role: 'bot', guide: { instructions: hugeBotText, terms: botTerms } },
    {
      id: 'persona-1',
      title: '카프카',
      revision: 1,
      role: 'persona',
      guide: { instructions: personaText, terms: personaTerms },
    },
    {
      id: 'mod-1',
      title: '시스템 모듈',
      revision: 1,
      role: 'module',
      guide: { instructions: moduleText, terms: moduleTerms },
    },
  ])!;

  expect(merged.instructions.length).toBeLessThanOrEqual(TRANSLATION_GUIDE_LIMITS.instructions);
  expect(merged.instructions).toContain(`[페르소나: 카프카]\n${personaText}`);
  expect(merged.instructions).toContain(`[모듈: 시스템 모듈]\n${moduleText}`);
  expect(merged.instructions).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);

  expect(merged.terms.length).toBe(TRANSLATION_GUIDE_LIMITS.terms);
  expect(merged.terms.filter((term) => term.source.startsWith('PersonaTerm'))).toHaveLength(29);
  expect(merged.terms.filter((term) => term.source.startsWith('ModuleTerm'))).toHaveLength(20);
  const conflicting = merged.terms.filter((term) => term.source === 'BotTerm0');
  expect(conflicting).toHaveLength(2);
  for (const term of conflicting) {
    expect(term.note!.length).toBeLessThanOrEqual(TRANSLATION_GUIDE_LIMITS.note);
    expect(term.note).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  }
  expect(() =>
    validateTranslationGuide({ instructions: merged.instructions, terms: merged.terms })
  ).not.toThrow();
});

test('currentChatTranslationGuide merges bot, persona, attached standalone module, and required transitive module across scene translation, source-only mode, input translation, and preview', async () => {
  const app = await createTestApp();
  const { store } = app;

  const requiredModule = saveContent(
    store,
    'module',
    '필수 세계관 모듈',
    {
      instructions: '고유 마법 학파 이름은 음차한다.',
      terms: [{ source: 'Akasha', target: '아카샤' }],
    },
    { standaloneModule: true }
  );
  const bot = saveContent(
    store,
    'bot',
    '아카데미 봇',
    {
      instructions: '',
      terms: [{ source: 'Rose', target: '로즈', note: '등장인물' }],
    },
    { modules: [{ id: requiredModule.id, revision: requiredModule.revision }] }
  );
  const persona = saveContent(store, 'persona', '카프카', {
    instructions: '카프카는 차분한 해요체를 쓴다.',
    terms: [
      { source: 'Chekhov’s Gun', target: '체호프의 총' },
      { source: 'Rose', target: '로제', note: '암호명' },
    ],
  });
  const attachedModule = saveContent(
    store,
    'module',
    '전투 UI 모듈',
    {
      instructions: '전투 로그는 간결하게 옮긴다.',
      terms: [{ source: 'HP', target: '체력' }],
    },
    { standaloneModule: true }
  );

  const chat = store.createChat('병합 테스트 채팅', { botId: bot.id });
  const initialProfile = store.product.profile(chat.id);
  store.product.updateProfile(chat.id, {
    expectedRevision: initialProfile.revision,
    image: initialProfile.image,
    packageAttachments: [
      { id: bot.id, revision: bot.revision, role: 'bot' },
      { id: attachedModule.id, revision: attachedModule.revision, role: 'module' },
      { id: persona.id, revision: persona.revision, role: 'persona' },
    ],
  });

  const merged = currentChatTranslationGuide(store, chat.id)!;
  expect(merged.sources).toEqual([
    { role: 'bot', id: bot.id, title: '아카데미 봇', revision: bot.revision },
    { role: 'persona', id: persona.id, title: '카프카', revision: persona.revision },
    {
      role: 'module',
      id: requiredModule.id,
      title: '필수 세계관 모듈',
      revision: requiredModule.revision,
    },
    {
      role: 'module',
      id: attachedModule.id,
      title: '전투 UI 모듈',
      revision: attachedModule.revision,
    },
  ]);
  expect(merged.instructions).toBe(
    [
      '[페르소나: 카프카]\n카프카는 차분한 해요체를 쓴다.',
      '[모듈: 필수 세계관 모듈]\n고유 마법 학파 이름은 음차한다.',
      '[모듈: 전투 UI 모듈]\n전투 로그는 간결하게 옮긴다.',
    ].join('\n\n')
  );
  expect(merged.terms).toEqual([
    { source: 'Rose', target: '로즈', note: '[봇: 아카데미 봇] 등장인물' },
    { source: 'Chekhov’s Gun', target: '체호프의 총' },
    { source: 'Rose', target: '로제', note: '[페르소나: 카프카] 암호명' },
    { source: 'Akasha', target: '아카샤' },
    { source: 'HP', target: '체력' },
  ]);

  expect(
    inputTranslationTerms('카프카가 체호프의 총으로 Rose와 아카샤 HP를 겨눴다.', merged.terms)
  ).toEqual([
    { source: 'Rose', target: '로즈', note: '[봇: 아카데미 봇] 등장인물' },
    { source: 'Chekhov’s Gun', target: '체호프의 총' },
    { source: 'Rose', target: '로제', note: '[페르소나: 카프카] 암호명' },
    { source: 'Akasha', target: '아카샤' },
    { source: 'HP', target: '체력' },
  ]);

  const source = createScene(store, chat.id);
  const job = requestTranslation(store, source.id);
  const frozenGuide = (job.input as { translationGuide: BotTranslationGuide }).translationGuide;
  expect(frozenGuide).toEqual(merged);

  store.product.content(
    {
      kind: 'persona',
      title: persona.title,
      description: persona.description,
      text: persona.text,
      loading: persona.loading,
      relatedIds: persona.relatedIds,
      expectedRevision: persona.revision,
      package: nativeContent(
        withTranslationGuide(persona.package.nativeRisu.card, {
          instructions: '나중에 바꾼 페르소나 지침',
          terms: [],
        }),
        { id: persona.id, revision: persona.revision },
        'persona'
      ),
    },
    persona.id
  );
  expect(
    (store.job(job.id).input as { translationGuide: BotTranslationGuide }).translationGuide
  ).toEqual(merged);

  const sourceOnlySnapshot = readTranslationSelection(store, source.runId, job.input);
  const sourceOnlyInput = translationInput(
    source,
    sourceTimeContext(sourceOnlySnapshot, 'translation'),
    sourceOnlySnapshot,
    'source-only'
  );
  const compiled = compileTranslationPrompt(sourceOnlyInput, sourceOnlySnapshot, 'Translate.')!;
  const compiledText = compiled.messages
    .flatMap((message) => message.content)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  expect(compiledText).toContain('## Translation Guide');
  expect(compiledText).toContain('[페르소나: 카프카]');
  expect(compiledText).toContain('[모듈: 필수 세계관 모듈]');
  expect(compiledText).toContain('[모듈: 전투 UI 모듈]');
  expect(compiledText).toContain('- Rose → 로즈 ([봇: 아카데미 봇] 등장인물)');
  expect(compiledText).toContain('- Rose → 로제 ([페르소나: 카프카] 암호명)');
  expect(compiledText).not.toContain(bot.id);
  expect(compiledText).not.toContain(persona.id);
  expect(compiledText).not.toContain('context:\n{}');
  expect(isTranslationContextDelivered(compiled, translationPromptContext(sourceOnlyInput))).toBe(
    true
  );

  const preview = await app.inject({
    method: 'POST',
    url: `/api/chats/${chat.id}/prompt-preview`,
    headers: { host: '127.0.0.1' },
    payload: { role: 'translation', request: 'Preview source.' },
  });
  expect(preview.statusCode).toBe(200);
  const previewBody = preview.json() as {
    translationGuide: BotTranslationGuide;
    compilation: { messages: { content: { type: string; text?: string }[] }[] };
  };
  expect(previewBody.translationGuide.instructions).toContain('나중에 바꾼 페르소나 지침');
  expect(previewBody.translationGuide.instructions).toContain('[모듈: 필수 세계관 모듈]');
  expect(previewBody.translationGuide.instructions).toContain('[모듈: 전투 UI 모듈]');
  const previewPromptText = previewBody.compilation.messages
    .flatMap((message) => message.content)
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('\n');
  expect(previewPromptText).toContain('나중에 바꾼 페르소나 지침');
  expect(previewPromptText).toContain('[모듈: 필수 세계관 모듈]');
});

test('legacy BotTranslationGuide snapshots without sources remain compatible during translation prompt compilation', () => {
  const store = createStore();
  const bot = saveContent(store, 'bot', '구형 봇');
  const chat = store.createChat('하위 호환 채팅', { botId: bot.id });
  const source = createScene(store, chat.id, 'Legacy source line.');
  const legacyGuide: BotTranslationGuide = {
    botId: bot.id,
    botTitle: bot.title,
    botRevision: bot.revision,
    instructions: '기존 저장 지침',
    terms: [{ source: 'Mira', target: '미라' }],
  };
  const resolved = store.product.resolveJobPrompt(
    readTranslationSelection(store, source.runId, {}),
    { translationGuide: legacyGuide }
  );
  const input = translationInput(
    source,
    sourceTimeContext(resolved, 'translation'),
    resolved,
    'source-only'
  );
  expect(input.context.translationGuide).toEqual(legacyGuide);
  const compiled = compileTranslationPrompt(input, resolved, 'Translate.')!;
  expect(
    compiled.messages
      .flatMap((message) => message.content)
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
  ).toContain('기존 저장 지침');
});

test('studio sections expose translation guide by default for bot, persona, and module, and appearances for bot and persona', () => {
  const emptyPersona = nativeContent({ name: '빈 페르소나', description: '' }, {}, 'persona');
  const personaSections = contentSections(emptyPersona, 'persona', 'basic');
  expect(defaultContentSection(emptyPersona, 'persona')).toBe('basic');
  expect(personaSections.filter((section) => !section.more).map((section) => section.id)).toEqual([
    'basic',
    'assets',
    'appearances',
    'translation',
  ]);

  const emptyModule = projectNativeRisuPackage(
    {
      version: 2,
      id: 'empty-mod',
      revision: 1,
      title: '빈 모듈',
      description: '',
      lore: [],
      nativeRisu: {
        version: 1,
        card: {},
        module: { name: '빈 모듈', description: '' },
        assets: [],
        sourceHash: createHash('sha256').update('{}').digest('hex'),
      },
    },
    'module'
  ).pkg;
  const moduleSections = contentSections(emptyModule, 'module', 'lore');
  expect(defaultContentSection(emptyModule, 'module')).toBe('lore');
  expect(moduleSections.filter((section) => !section.more).map((section) => section.id)).toEqual([
    'lore',
    'basic',
    'triggers',
    'regex',
    'variables',
    'display',
    'assets',
    'translation',
  ]);
});

test('module-only translation guide activates when bot guide is empty, and generateTranslationGuide accepts bot, persona, and module kinds', () => {
  const store = createStore();
  const bot = saveContent(store, 'bot', '지침 없는 봇');
  const mod = saveContent(
    store,
    'module',
    '단독 용어 모듈',
    {
      instructions: '능력 이름은 음차한다.',
      terms: [{ source: 'Aether', target: '에테르' }],
    },
    { standaloneModule: true }
  );
  const chat = store.createChat('모듈 단독 지침 채팅', { botId: bot.id });
  const initial = store.product.profile(chat.id);
  store.product.updateProfile(chat.id, {
    expectedRevision: initial.revision,
    image: initial.image,
    packageAttachments: [
      { id: bot.id, revision: bot.revision, role: 'bot' },
      { id: mod.id, revision: mod.revision, role: 'module' },
    ],
  });

  const guide = currentChatTranslationGuide(store, chat.id);
  expect(guide).toEqual({
    botId: bot.id,
    botTitle: '지침 없는 봇',
    botRevision: bot.revision,
    sources: [{ role: 'module', id: mod.id, title: '단독 용어 모듈', revision: mod.revision }],
    instructions: '[모듈: 단독 용어 모듈]\n능력 이름은 음차한다.',
    terms: [{ source: 'Aether', target: '에테르' }],
  });

  expect(readerOperations.generateTranslationGuide.input.parse({ title: '기본' }).kind).toBe('bot');
  expect(
    readerOperations.generateTranslationGuide.input.parse({ kind: 'persona', title: '카프카' }).kind
  ).toBe('persona');
  expect(
    readerOperations.generateTranslationGuide.input.parse({ kind: 'module', title: '모듈' }).kind
  ).toBe('module');
});

test('formatTranslationGuideForPrompt renders clean markdown without UUID noise, and source-only without guide omits empty Additional_Information', () => {
  const store = createStore();
  const bot = saveContent(store, 'bot', '빈 지침 봇');
  const chat = store.createChat('지침 없음 채팅', { botId: bot.id });
  const source = createScene(store, chat.id, 'A plain scene.');
  const snapshot = readTranslationSelection(store, source.runId, { translationGuide: null });
  const input = translationInput(
    source,
    sourceTimeContext(snapshot, 'translation'),
    snapshot,
    'source-only'
  );
  const compiled = compileTranslationPrompt(input, snapshot, 'Translate.')!;
  const currentMessage = compiled.messages.find(
    (message) => message.provenance.origin === 'current'
  )!;
  const text = currentMessage.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  expect(text).toBe('Translate.\n\n<Sample_Text>\nA plain scene.\n</Sample_Text>');
  expect(text).not.toContain('<Additional_Information>');
  expect(text).not.toContain('context:\n{}');
  expect(isTranslationContextDelivered(compiled, translationPromptContext(input))).toBe(true);

  const formatted = formatTranslationGuideForPrompt({
    botId: 'uuid-bot-ignored',
    botTitle: '키보토스 라이프 3',
    botRevision: 2,
    sources: [{ role: 'persona', id: 'uuid-persona-ignored', title: 'Seo Yuhan', revision: 8 }],
    instructions: '[페르소나: Seo Yuhan]\n1. 첫 줄\n2. 둘째 줄',
    terms: [{ source: 'Noona', target: '누나', note: '기본 호칭' }],
  });
  expect(formatted).toBe(
    [
      '## Translation Guide',
      'Sources: 페르소나: Seo Yuhan',
      '',
      '### Instructions',
      '[페르소나: Seo Yuhan]',
      '1. 첫 줄',
      '2. 둘째 줄',
      '',
      '### Terms',
      '- Noona → 누나 (기본 호칭)',
    ].join('\n')
  );
  expect(formatted).not.toContain('uuid-');
  expect(formatted).not.toContain('키보토스 라이프 3');
});

test('inputTranslationTerms avoids ASCII substring false positives while matching curly apostrophes, Latin accents, plurals, and Korean postpositions', () => {
  const terms: TranslationGuide['terms'] = [
    { source: 'MT', target: 'MT' },
    { source: 'EoS', target: '섭종' },
    { source: 'Kat', target: '캣' },
    { source: 'HP', target: '체력' },
    { source: "Chekhov's Gun", target: '체호프의 총' },
    { source: 'Éclair', target: '에클레르' },
    { source: 'sunbae', target: '선배' },
    { source: 'Kafka', target: '카프카' },
  ];

  expect(
    inputTranslationTerms(
      'I felt warmth watching videos while riding a skate with a sophomore.',
      terms
    )
  ).toEqual([]);

  expect(
    inputTranslationTerms(
      'MT를 다녀온 뒤 HP가 깎였고 EoS 소식에 Kat’s 눈빛이 흔들렸다. Chekhov’s Gun과 Eclair가 sunbaes에게 말했다.',
      terms
    ).map((term) => term.source)
  ).toEqual(['MT', 'EoS', 'Kat', 'HP', "Chekhov's Gun", 'Éclair', 'sunbae']);

  expect(
    inputTranslationTerms('카프카가 에클레르에게 체호프의 총을 건넸다.', terms).map(
      (term) => term.source
    )
  ).toEqual(["Chekhov's Gun", 'Éclair', 'Kafka']);

  expect(
    inputTranslationTerms('채은언니와 낙원도서관에서 체호프의총을 꺼냈다.', [
      ...terms,
      { source: 'Chaeeun-unnie', target: '채은 언니' },
      { source: 'Paradise Library', target: '낙원 도서관' },
    ]).map((term) => term.source)
  ).toEqual(["Chekhov's Gun", 'Chaeeun-unnie', 'Paradise Library']);

  const merged = mergeTranslationGuides({ id: 'bot-1', title: '봇', revision: 1 }, [
    {
      role: 'bot',
      id: 'bot-1',
      title: '봇',
      revision: 1,
      guide: {
        instructions: '',
        terms: [
          { source: "Chekhov's Gun", target: '체호프의 총', note: '봇 기준' },
          { source: 'Éclair', target: '에클레르' },
        ],
      },
    },
    {
      role: 'persona',
      id: 'persona-1',
      title: '카프카',
      revision: 1,
      guide: {
        instructions: '',
        terms: [
          { source: 'Chekhov’s Gun', target: '체호프의 총', note: '페르소나 보충' },
          { source: 'Eclair', target: '이클레어' },
        ],
      },
    },
  ])!;
  expect(merged.terms).toEqual([
    { source: "Chekhov's Gun", target: '체호프의 총', note: '봇 기준 / 페르소나 보충' },
    { source: 'Éclair', target: '에클레르', note: '[봇: 봇]' },
    { source: 'Eclair', target: '이클레어', note: '[페르소나: 카프카]' },
  ]);
});

test('patchHelperResource inserts translationGuide terms onto empty persona and standalone module cleanly and validates direct set', () => {
  const store = createStore();
  const persona = saveContent(store, 'persona', '빈 페르소나');
  const patchedPersona = patchHelperResource(store, 'content', persona.id, persona.revision, [
    {
      op: 'insert',
      path: '/package/nativeRisu/card/extensions/uimori/translationGuide/terms/0',
      value: { source: 'Kafka', target: '카프카' },
    },
  ]);
  expect(patchedPersona.changedPaths).toEqual([
    '/package/nativeRisu/card/extensions/uimori/translationGuide/terms/0',
  ]);
  const storedPersona = store.product.stored('content', persona.id);
  expect(readNativeTranslationGuide(storedPersona.package.nativeRisu)).toEqual({
    instructions: '',
    terms: [{ source: 'Kafka', target: '카프카' }],
  });

  const standaloneModule = saveContent(store, 'module', '빈 독립 모듈', undefined, {
    standaloneModule: true,
  });
  const patchedModule = patchHelperResource(
    store,
    'content',
    standaloneModule.id,
    standaloneModule.revision,
    [
      {
        op: 'insert',
        path: '/package/nativeRisu/module/extensions/uimori/translationGuide/terms/0',
        value: { source: 'Aether', target: '에테르' },
      },
    ]
  );
  expect(patchedModule.changedPaths).toEqual([
    '/package/nativeRisu/module/extensions/uimori/translationGuide/terms/0',
  ]);
  const storedModule = store.product.stored('content', standaloneModule.id);
  expect(readNativeTranslationGuide(storedModule.package.nativeRisu)).toEqual({
    instructions: '',
    terms: [{ source: 'Aether', target: '에테르' }],
  });

  expect(() =>
    patchHelperResource(store, 'content', storedPersona.id, storedPersona.revision, [
      {
        op: 'set',
        path: '/package/nativeRisu/card/extensions/uimori/translationGuide',
        value: { instructions: '', terms: [{ source: '', target: '빈원문' }] },
      },
    ])
  ).toThrow();
});

test('withNativeTranslationGuide clears shadow module guide on hybrid cards and sanitizeGeneratedGuide normalizes duplicate terms', () => {
  const hybrid = {
    card: { name: '하이브리드 봇', description: '' },
    module: {
      name: '내장 모듈',
      extensions: {
        uimori: {
          translationGuide: { instructions: '옛 모듈 지침', terms: [] },
          illustrationProfiles: [],
        },
      },
    },
  };
  expect(readNativeTranslationGuide(hybrid)).toEqual({ instructions: '옛 모듈 지침', terms: [] });
  const updated = withNativeTranslationGuide(hybrid, {
    instructions: '새 카드 지침',
    terms: [{ source: 'Mira', target: '미라' }],
  });
  expect(readNativeTranslationGuide(updated)).toEqual({
    instructions: '새 카드 지침',
    terms: [{ source: 'Mira', target: '미라' }],
  });
  expect(translationGuideValue(updated.module!)).toBeUndefined();
  expect((updated.module!.extensions as { uimori: Record<string, unknown> }).uimori).toEqual({
    illustrationProfiles: [],
  });

  const generated = sanitizeGeneratedGuide(
    JSON.stringify({
      instructions: '지침',
      terms: [
        { source: "Chekhov's Gun", target: '체호프의 총' },
        { source: 'Chekhov’s Gun', target: '체호프의 총' },
        { source: 'Éclair', target: '에클레르' },
        { source: 'Eclair', target: '에클레르' },
      ],
    })
  );
  expect(generated.terms).toEqual([
    { source: "Chekhov's Gun", target: '체호프의 총' },
    { source: 'Éclair', target: '에클레르' },
  ]);
});
