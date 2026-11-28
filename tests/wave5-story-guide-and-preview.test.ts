import { mkdtempSync, rmSync } from 'node:fs';
import { createFixtureChat } from './fixtures/chat.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelSnapshot } from '../core/product.js';
import {
  defaultStoryGuideConfig,
  matchCachedCharacterCards,
  normalizeStoryGuideCards,
  renderCharacterCardsBrief,
  type StoryGuideCharacterCard,
} from '../core/story-guide.js';
import type { RunSnapshot } from '../core/types.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { computeRequestPreviewDiff } from '../server/execution/request-preview.js';
import { Store } from '../server/store.js';
import {
  mergeStoryGuideCards,
  parseGeneratedCharacterCards,
} from '../server/story/story-guide-routes.js';
import { prepareStoryGuide, resolveStoryGuideModel } from '../server/story/story-guide-runtime.js';

const dirs: string[] = [];

function createTempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave5-'));
  dirs.push(dir);
  return new Store(join(dir, 'test.sqlite'));
}

function makeModel(
  id: string,
  title: string,
  protocol: ModelSnapshot['connection']['protocol'] = 'fixture-sse-v1'
): ModelSnapshot {
  return {
    id,
    revision: 1,
    title,
    connectionId: `conn-${id}`,
    modelId: `model-${id}`,
    maxOutputTokens: 2048,
    temperature: 0.7,
    connection: {
      id: `conn-${id}`,
      revision: 1,
      title: `Conn ${title}`,
      protocol,
      endpoint: 'https://example.invalid',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Wave 5: Cached Character-Voice StoryGuide & Request Preview Diff', () => {
  it('normalizes, matches, and renders character voice cards cleanly', () => {
    const cards = normalizeStoryGuideCards([
      {
        name: '히나',
        aliases: ['소라사키 히나', '선도부장'],
        speechRegister: '차분하고 나지막한 반말, 피곤함이 묻어나는 담백한 어조',
        catchphrases: ['…피곤하네', '선생님, 잠깐만'],
        relationships: '선생님을 전적으로 신뢰하며 기대려 함',
        coreTraits: '책임감이 강하고 말보다 행동이 앞섬',
      },
      { name: '   ' },
      { name: '히나', aliases: ['중복 무시'] },
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0].aliases).toEqual(['소라사키 히나', '선도부장']);

    const matched = matchCachedCharacterCards(cards, '선도부장이 복도 끝에서 걸어온다.');
    expect(matched).toHaveLength(1);
    expect(matchCachedCharacterCards(cards, '아무 관련 없는 장면')).toHaveLength(0);

    const brief = renderCharacterCardsBrief(matched, {
      ...defaultStoryGuideConfig(),
      enabled: true,
      work: '블루 아카이브',
      position: '에덴조약 직후',
    });
    expect(brief).toContain('[캐시된 캐릭터 캐해 카드]');
    expect(brief).toContain('블루 아카이브');
    expect(brief).toContain('차분하고 나지막한 반말');
  });

  it('persists character voice cards in StoryGuideStore and round-trips through chat backup', () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '벨라 캐해 테스트');
      const card: StoryGuideCharacterCard = {
        id: 'card-hina',
        name: '히나',
        aliases: ['선도부장'],
        speechRegister: '담백한 반말',
        catchphrases: ['…피곤하네'],
        relationships: '선생님과 깊은 신뢰',
        coreTraits: '과묵하지만 다정함',
        updatedAt: '2026-11-29T00:00:00.000Z',
      };
      store.storyGuide.update(chat.id, {
        expectedRevision: 0,
        config: { ...defaultStoryGuideConfig(), enabled: true, work: '블루 아카이브' },
      });
      const detail = store.storyGuide.saveCards(chat.id, [card]);
      expect(detail.cards).toHaveLength(1);
      expect(detail.cards[0].name).toBe('히나');
      expect(store.storyGuide.get(chat.id).cards[0].speechRegister).toBe('담백한 반말');

      const copy = captureChatCopy(store, chat.id);
      expect(copy.state.storyGuideCards).toHaveLength(1);
      const restored = restoreChatCopy(store, copy, 'restore-wave5-cards');
      expect(store.storyGuide.get(restored.id).cards).toHaveLength(1);
      expect(store.storyGuide.get(restored.id).cards[0].name).toBe('히나');
    } finally {
      store.close();
    }
  });

  it('prefers fast auxiliary model and serves cached character cards with 0 model calls', async () => {
    const mainModel = makeModel('main', 'Main Pro', 'google-gemini-v1');
    const scriptModel = makeModel('script', 'Flash Fast', 'fixture-sse-v1');
    const contextModel = makeModel('ctx', 'Context Mini', 'google-gemini-v1');

    const snapshotBase: RunSnapshot = {
      chatId: 'chat-1',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 4 },
      request: '선도부장이 복도에서 선생님에게 말을 건다.',
      history: [],
      resources: [],
      profile: {
        chatId: 'chat-1',
        revision: 1,
        image: false,
        routes: { main: null, translation: null },
        models: { main: mainModel },
        scriptModel,
        contextModel,
      },
      storyGuide: {
        revision: 1,
        config: {
          ...defaultStoryGuideConfig(),
          enabled: true,
          work: '블루 아카이브',
          followCanon: false,
          webSearch: false,
        },
        cards: normalizeStoryGuideCards([
          {
            name: '히나',
            aliases: ['선도부장'],
            speechRegister: '차분한 반말',
            catchphrases: ['선생님, 잠깐만'],
            relationships: '선생님 신뢰',
            coreTraits: '성실함',
          },
        ]),
      },
    };

    expect(resolveStoryGuideModel(snapshotBase)?.id).toBe('script');
    const webSearchSnapshot: RunSnapshot = {
      ...snapshotBase,
      storyGuide: {
        ...snapshotBase.storyGuide!,
        config: { ...snapshotBase.storyGuide!.config, webSearch: true },
      },
    };
    expect(resolveStoryGuideModel(webSearchSnapshot)?.id).toBe('ctx');

    let providerCalls = 0;
    const result = await prepareStoryGuide(snapshotBase, {
      signal: new AbortController().signal,
      authorize: async () => {
        providerCalls++;
        throw new Error('Should not call provider on cached character card hit');
      },
      resolveCredential: async () => undefined,
      onAttemptStart: async () => {
        providerCalls++;
        return 'att-1';
      },
      onAttemptFinish: async () => undefined,
    });
    expect(providerCalls).toBe(0);
    expect(result.error).toBeNull();
    expect(result.cached).toBe(true);
    expect(result.usage.modelCalls).toBe(0);
    expect(result.brief?.modelTitle).toBe('캐시된 캐해 카드');
    expect(result.brief?.text).toContain('히나');
    expect(result.brief?.text).toContain('차분한 반말');
  });

  it('parses and merges generated character cards safely', () => {
    const parsed = parseGeneratedCharacterCards(
      '```json\n{"cards":[{"name":"호시노","aliases":["아저씨"],"speechRegister":"느긋한 반말, 으헤~","catchphrases":["으헤~"],"relationships":"대책위원회 선배","coreTraits":"동료를 지킴"}]}\n```'
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe('호시노');

    const existing = normalizeStoryGuideCards([
      { id: 'orig-hina', name: '히나', speechRegister: '차분함' },
      { id: 'orig-hoshino', name: '호시노', speechRegister: '구버전' },
    ]);
    const merged = mergeStoryGuideCards(existing, parsed);
    expect(merged).toHaveLength(2);
    expect(merged.find((card) => card.name === '호시노')?.id).toBe('orig-hoshino');
    expect(merged.find((card) => card.name === '호시노')?.speechRegister).toContain('으헤');
  });

  it('computes turn-over-turn RequestPreviewDiff accurately', () => {
    const firstTurn = computeRequestPreviewDiff(null, {
      modelTitle: 'Gemini Pro',
      promptTitle: '기본',
      personaTitle: '재연',
      loreTitles: ['학원 설정'],
      compactedSources: 0,
      inputTokens: 1200,
    });
    expect(firstTurn.hasPreviousTurn).toBe(false);
    expect(firstTurn.inputTokensDelta).toBeNull();

    const changed = computeRequestPreviewDiff(
      {
        modelTitle: 'Gemini Flash',
        promptTitle: '기본',
        personaTitle: '재연',
        loreTitles: ['학원 설정', '구 사건'],
        compactedSources: 2,
        inputTokens: 1000,
      },
      {
        modelTitle: 'Gemini Pro',
        promptTitle: '기본',
        personaTitle: '재연',
        loreTitles: ['학원 설정', '새 로어'],
        compactedSources: 5,
        inputTokens: 1450,
      }
    );
    expect(changed.hasPreviousTurn).toBe(true);
    expect(changed.modelChanged).toEqual({ from: 'Gemini Flash', to: 'Gemini Pro' });
    expect(changed.promptChanged).toBeNull();
    expect(changed.personaChanged).toBeNull();
    expect(changed.addedLoreTitles).toEqual(['새 로어']);
    expect(changed.removedLoreTitles).toEqual(['구 사건']);
    expect(changed.compactedSourcesDelta).toBe(3);
    expect(changed.inputTokensDelta).toBe(450);
  });
});
