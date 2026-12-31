import { describe, expect, test } from 'vitest';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { buildCanonEntityIndex, buildEntityResourceAliases } from '../core/entity-index.js';
import { selectActiveCast } from '../core/cast-selection.js';
import { selectVoicesForCast } from '../core/voice-selection.js';
import {
  projectVisibleEntityResources,
  renderNarrativeTurnFrame,
} from '../core/entity-projection.js';
import type { VisibleEntity, VisibleNarrativeContext } from '../core/narrative-visibility.js';
import { executeTool, KNOWLEDGE_SEARCH_TOKENS } from '../core/writer-tools.js';
import { countTextTokens } from '../core/text-tokens.js';
import type { Json, ProviderRequest, WireRecord } from '../core/transport.js';
import type { Resource, RunSnapshot, ToolEvent } from '../core/types.js';
import { requestLore } from '../server/execution/request-lore.js';

function makeEntity(
  overrides: Partial<VisibleEntity> & { id: string; name: string }
): VisibleEntity {
  return {
    slug: overrides.slug ?? '',
    kind: overrides.kind ?? 'character',
    aliases: overrides.aliases ?? [],
    summaryMd: overrides.summaryMd ?? '',
    sceneBriefMd: overrides.sceneBriefMd ?? '',
    canonDetailMd: overrides.canonDetailMd ?? '',
    voiceProfile: overrides.voiceProfile ?? {},
    projection: overrides.projection ?? {},
    sortOrder: overrides.sortOrder ?? 0,
    ...overrides,
  };
}

function makeVisible(entities: VisibleEntity[]): VisibleNarrativeContext {
  return {
    visibilityKey: 'v1',
    policyKey: 'p1',
    scope: {
      audience: 'writer',
      narration: 'limited',
      epistemicMode: 'dramatic_irony',
      authorizedSecretIds: [],
      branchHead: null,
    },
    entities,
    relations: [],
    disclosures: [],
    facts: [],
    openThreads: [],
    voiceSeeds: [],
    entityLocations: {},
    history: [],
    withheldSecretCount: 0,
    truthVisibleEpistemicIds: [],
  };
}

function makeSnapshot(
  resources: Resource[],
  entityResourceAliases?: Record<string, string>
): RunSnapshot {
  return {
    chatId: 'chat-test',
    parentRevision: null,
    request: '테스트 요청',
    settingsRevision: 1,
    settings: { maxCalls: 8, storyUi: false },
    history: [],
    resources,
    ...(entityResourceAliases
      ? {
          narrative: {
            workId: 'work-1',
            workRevision: 1,
            isNativeWork: true,
            graphDigest: 'g1',
            ledgerDigest: 'l1',
            visibilityKey: 'v1',
            policyKey: 'p1',
            effectivePolicy: defaultCreativePolicy('novel'),
            cast: [],
            canonEntityIndexMd: '',
            turnFrameMd: '',
            visibleResources: resources,
            entityResourceAliases,
            loadedResourceIds: [],
            visibleHistory: [],
            storyUiAssetUrls: {},
            inlineBotAssets: [],
            povLabel: '3인칭 제한',
            activeCastSummary: [],
            factCount: 0,
            openThreadCount: 0,
            hasStrictEpistemics: false,
          },
        }
      : {}),
  };
}

describe('knowledge.search payload slimming while preserving KNOWLEDGE_SEARCH_TOKENS=12_000', () => {
  test('relevant defaults to limit=10, keeps explicit limit up to 100 and 12_000 token budget, slims match metadata, and snaps near-start hits to 0', () => {
    expect(KNOWLEDGE_SEARCH_TOKENS).toBe(12_000);

    const resources: Resource[] = Array.from({ length: 25 }, (_, i) => ({
      id: `entity:work-1:ent-${i}`,
      chatId: 'chat-test',
      kind: 'lore',
      revision: 3,
      title: i < 4 ? `방과후 디저트부 멤버 ${i}` : `트리니티 학교 동아리원 ${i}`,
      description: `Trinity Academy student #${i} in School Club.`,
      text:
        i < 4
          ? `별칭: 디저트부${i}, Sweets Club\n\n## 상세 설정\n방과후 디저트부 소속 학생 ${i}. ` +
            '달콤한 케이크와 홍차를 사랑한다. '.repeat(25)
          : `별칭: 학생${i}, School Club\n\n## 상세 설정\n트리니티 학교 동아리원 ${i}. ` +
            '평범한 학원 일상을 보낸다. '.repeat(25),
      loading: 'discoverable',
      sourceKind: 'narrative-entity',
    }));

    const snap = makeSnapshot(resources);

    // 1. mode: 'relevant' without explicit limit defaults to 10 (and preserves nextOffset)
    const relevantDefault = executeTool(snap, {
      callId: 'c-rel-default',
      name: 'knowledge.search',
      args: { mode: 'relevant', query: 'Sweets Club 방과후 디저트부 School' },
    });
    expect(relevantDefault.denied).toBe(false);
    expect(relevantDefault.args.limit).toBe(10);
    const relResult = relevantDefault.result as {
      items: Record<string, unknown>[];
      total: number;
      nextOffset: number | null;
    };
    expect(relResult.items).toHaveLength(10);
    expect(relResult.total).toBe(25);
    expect(relResult.nextOffset).toBe(10);

    // Verify slim match shape & near-start snap to offset 0 (no offset=1 chop, no redundant match.source/hash/nextRead)
    const first = relResult.items[0]!;
    expect(first.nextRead).toBeUndefined();
    const match = first.match as Record<string, unknown>;
    expect(match).toBeDefined();
    expect(match.source).toBeUndefined();
    expect(match.nextOffset).toBeUndefined();
    expect(match.range).toEqual({
      start: 0,
      end: String(match.text).length,
    });
    expect(String(match.text).startsWith('별칭:')).toBe(true);
    expect(countTextTokens(String(match.text))).toBeLessThanOrEqual(82);

    // 2. Explicit limit: 20 still returns 20 items within 12_000 tokens
    const relevantExplicit20 = executeTool(snap, {
      callId: 'c-rel-20',
      name: 'knowledge.search',
      args: { mode: 'relevant', query: 'Sweets Club 방과후 디저트부 School', limit: 20 },
    });
    expect(relevantExplicit20.denied).toBe(false);
    expect(relevantExplicit20.args.limit).toBe(20);
    expect((relevantExplicit20.result as { items: unknown[] }).items).toHaveLength(20);

    // 3. mode: 'search' (default) still defaults to limit=20
    const searchDefault = executeTool(snap, {
      callId: 'c-search-default',
      name: 'knowledge.search',
      args: { query: '' },
    });
    expect(searchDefault.denied).toBe(false);
    expect(searchDefault.args.limit).toBe(20);
    expect((searchDefault.result as { items: unknown[] }).items).toHaveLength(20);
  });

  test('mid-document body hits emit nextRead with jump offset, and requestLore recognizes slim match items', () => {
    const leadFiller = '일반 배경 서술이 아주 길게 이어지는 도입 문단이다. '.repeat(60);
    const body = `${leadFiller}\n\n여기에 비밀 열쇠 코드 X-9942가 숨겨져 있다.\n\n${'후속 설명 문단. '.repeat(40)}`;
    const resource: Resource = {
      id: 'package:pkg-1:bot:lore:lore-mid',
      chatId: 'chat-test',
      kind: 'lore',
      revision: 1,
      title: '금고 기록',
      description: '장문 참고 자료',
      text: body,
      loading: 'discoverable',
      sourceKind: 'lore',
    };
    const snap = makeSnapshot([resource]);

    const res = executeTool(snap, {
      callId: 'c-mid',
      name: 'knowledge.search',
      args: { mode: 'search', query: 'X-9942' },
    });
    expect(res.denied).toBe(false);
    const item = (res.result as { items: Record<string, unknown>[] }).items[0]!;
    const match = item.match as {
      range: { start: number; end: number };
      totalChars: number;
      text: string;
    };
    expect(match.range.start).toBeGreaterThan(0);
    expect(match.text).toContain('X-9942');
    expect(match.totalChars).toBe(body.length);
    expect(item.nextRead).toEqual({
      name: 'knowledge.read',
      arguments: {
        ids: [resource.id],
        offset: match.range.start,
        tokenLimit: 6_000,
      },
    });

    // requestLore should still record the slim knowledge.search match as a tool-result excerpt
    const wire: WireRecord = {
      connectionId: 'conn-1',
      protocol: 'vertex-gemini-v1',
      role: 'main',
      modelId: 'gemini-4-carbon',
      method: 'POST',
      url: 'https://example.test',
      headers: {},
      body: { toolResult: JSON.parse(JSON.stringify(res.result)) as Json },
      bodySha256: 'body-sha',
      stablePrefixSha256: 'prefix-sha',
    };
    const request: ProviderRequest = {
      role: 'main',
      modelId: 'gemini-4-carbon',
      stable: { contract: '', tools: [] },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: {
        task: '테스트',
        controls: {},
        results: [JSON.parse(JSON.stringify(res)) as Json],
      },
    };
    const lore = requestLore(snap, request, wire, { pinned: [] });
    expect(lore.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: resource.id,
          via: 'tool-result',
          delivery: 'excerpt',
        }),
      ])
    );

    // Backwards compatibility: legacy search match with match.source still works too
    const legacyEvent: ToolEvent = {
      ...res,
      result: {
        items: [
          {
            id: resource.id,
            kind: 'lore',
            revision: 1,
            title: resource.title,
            description: resource.description,
            match: {
              source: { id: resource.id, kind: 'lore', revision: 1, hash: 'h', reference: 'ref' },
              ...match,
            },
          },
        ],
        total: 1,
        nextOffset: null,
      },
    };
    const legacyLore = requestLore(
      snap,
      {
        ...request,
        input: { ...request.input, results: [JSON.parse(JSON.stringify(legacyEvent)) as Json] },
      },
      { ...wire, body: { toolResult: JSON.parse(JSON.stringify(legacyEvent.result)) as Json } },
      { pinned: [] }
    );
    expect(legacyLore.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: resource.id,
          via: 'tool-result',
          delivery: 'excerpt',
        }),
      ])
    );
  });
});

describe('<entity_index> short entity:<slug> references', () => {
  test('a name-only entry has a readable public key without exposing private voice notes', () => {
    const entity = makeEntity({
      id: 'uuid-pilot',
      slug: 'pilot',
      name: '항해사',
      voiceProfile: { interiorityMd: 'NEVER_INDEX_INTERIOR' },
    });
    const visible = makeVisible([entity]);
    expect(buildCanonEntityIndex(visible).markdown).toContain('entity:pilot');
    const resources = projectVisibleEntityResources(visible, 'work-1', 'chat-test', 1);
    const snap = makeSnapshot(resources, buildEntityResourceAliases(visible.entities, 'work-1'));
    const read = executeTool(snap, {
      callId: 'name-only',
      name: 'knowledge.read',
      args: { ids: ['entity:pilot'] },
    });
    expect(read.denied).toBe(false);
    expect(JSON.stringify(read.result)).toContain('항해사');
    expect(JSON.stringify(read.result)).not.toContain('NEVER_INDEX_INTERIOR');
  });

  test('oversized reference sets leave resolvable keys and only public voice material in lookup', () => {
    const entities = Array.from({ length: 24 }, (_, i) =>
      makeEntity({
        id: 'id-' + i,
        slug: 'crew-' + i,
        name: '항해사' + i,
        summaryMd: `CREW_SUMMARY_${i}`,
        sceneBriefMd:
          `CREW_BRIEF_${i}: ` + '빛바랜 해도 위의 섬과 등대 위치를 대조한다. '.repeat(68),
        voiceProfile: { baselineMd: `VOICE_${i}`, interiorityMd: 'NEVER_INDEX_INTERIOR' },
      })
    );
    const visible = makeVisible(entities);
    const baseline = {
      id: 'public',
      entityId: 'id-23',
      title: '인사',
      textMd: 'BASELINE_EXAMPLE',
      channel: 'dialogue',
      partnerIds: [],
      situationTags: [],
      intentTags: [],
      priority: 1,
    };
    visible.voiceSeeds = [
      { ...baseline, publicBaseline: true },
      { ...baseline, id: 'restricted', textMd: 'REVEAL_ONLY_EXAMPLE' },
      { ...baseline, id: 'thought', channel: 'interior', textMd: 'PRIVATE_THOUGHT' },
    ];
    const policy = defaultCreativePolicy('novel');
    const request = entities.map((e) => e.name).join(', ');
    const canon = buildCanonEntityIndex(visible);
    expect(canon.staticSheetEntityIds).toHaveLength(0);
    const cast = selectActiveCast(visible, { request });
    const voices = selectVoicesForCast(visible, cast.cast, { policy, request });
    const frame = renderNarrativeTurnFrame(visible, cast, voices, policy, 'work-1', {
      canon,
      request,
    });
    expect(frame.turnFrameMd).toContain('CREW_BRIEF_0:');
    expect(frame.turnFrameMd).not.toContain('CREW_BRIEF_23:');
    expect(frame.turnFrameMd).toContain('`entity:crew-23`');
    expect(frame.loadedResourceIds).not.toContain('entity:work-1:id-23');
    expect(frame.telemetry.sections.activeCast.tokens).toBeLessThanOrEqual(12_000);
    const read = (
      uncachedVoice: 'off' | 'compact' | 'situational',
      audience: 'writer' | 'reader' = 'writer'
    ) => {
      const resources = projectVisibleEntityResources(
        { ...visible, scope: { ...visible.scope, audience } },
        'work-1',
        'chat-test',
        1,
        { uncachedVoice }
      );
      const snap = makeSnapshot(resources, buildEntityResourceAliases(entities, 'work-1'));
      return JSON.stringify(
        executeTool(snap, {
          callId: 'overflow',
          name: 'knowledge.read',
          args: { ids: ['entity:crew-23'] },
        }).result
      );
    };
    const full = read('situational');
    expect(full).toContain('CREW_BRIEF_23:');
    expect(full).toContain('VOICE_23');
    expect(full).toContain('BASELINE_EXAMPLE');
    expect(full).not.toMatch(/NEVER_INDEX_INTERIOR|REVEAL_ONLY_EXAMPLE|PRIVATE_THOUGHT/u);
    expect(read('compact')).not.toContain('BASELINE_EXAMPLE');
    expect(read('off')).not.toContain('VOICE_23');
    expect(read('situational', 'reader')).not.toContain('VOICE_23');
  });

  test('emits entity:<slug> in full and abbreviated indexes, omits blank slugs, and resolves directly in knowledge.read', () => {
    const kazusa = makeEntity({
      id: 'uuid-kazusa',
      slug: 'kyouyama-kazusa',
      kind: 'character',
      name: 'Kyouyama Kazusa (쿄야마 카즈사)',
      aliases: ['카즈사', 'カズサ'],
      summaryMd: '1st-year Trinity student and After-School Sweets Club member.',
      sceneBriefMd: '1st-year Trinity student and After-School Sweets Club member.',
      canonDetailMd: '### Kazusa\n\nDeep background detail about Cath Palug.',
    });
    const noSlug = makeEntity({
      id: 'uuid-noslug',
      slug: '   ',
      kind: 'location',
      name: '이름 없는 골목',
      summaryMd: '슬러그가 비어 있는 테스트 장소.',
    });

    // 1. Static-sheet mode (small cast <= 16,000 tokens)
    const staticBuilt = buildCanonEntityIndex(makeVisible([kazusa, noSlug]));
    expect(staticBuilt.markdown).toContain('[인물 · entity:kyouyama-kazusa]');
    expect(staticBuilt.markdown).toContain('[장소]: 슬러그가 비어 있는 테스트 장소.');
    expect(staticBuilt.markdown).not.toContain('uuid-noslug');
    expect(staticBuilt.markdown).not.toContain('uuid-kazusa');

    // 2. Abbreviated index (large cast > 16,000 tokens)
    const largeCast: VisibleEntity[] = [
      kazusa,
      noSlug,
      ...Array.from({ length: 120 }, (_, i) =>
        makeEntity({
          id: `uuid-extra-${i}`,
          slug: `student-${i}`,
          kind: 'character',
          name: `Student ${i}`,
          summaryMd: `Summary for student ${i} at Trinity Academy.`,
          sceneBriefMd: `Detailed scene brief for student ${i}. `.repeat(24),
        })
      ),
    ];
    const adaptiveBuilt = buildCanonEntityIndex(makeVisible(largeCast));
    expect(adaptiveBuilt.staticSheetEntityIds).toEqual([]);
    expect(adaptiveBuilt.markdown).toContain('[인물 · entity:kyouyama-kazusa]');
    expect(adaptiveBuilt.markdown).toContain('[인물 · entity:student-0]');
    expect(adaptiveBuilt.markdown).toContain('[장소]: 슬러그가 비어 있는 테스트 장소.');
    expect(adaptiveBuilt.markdown).not.toContain('uuid-kazusa');

    // 3. Direct knowledge.read using the exact entity:<slug> shown in <entity_index> (0 search calls)
    const visible = makeVisible([kazusa]);
    const resources = projectVisibleEntityResources(visible, 'work-1', 'chat-test', 1);
    const aliases = buildEntityResourceAliases(visible.entities, 'work-1');
    const snap = makeSnapshot(resources, aliases);
    const readRes = executeTool(snap, {
      callId: 'c-direct-read',
      name: 'knowledge.read',
      args: { ids: ['entity:kyouyama-kazusa'] },
    });
    expect(readRes.denied).toBe(false);
    expect(JSON.stringify(readRes.result)).toContain('Deep background detail about Cath Palug.');
  });
});

describe('projectVisibleEntityResources lossless deduplication', () => {
  test('omits duplicate summaryMd and sceneBriefMd lines already verbatim in canonDetailMd without losing unique content', () => {
    const fullyDuplicated = makeEntity({
      id: 'e-dup',
      slug: 'airi',
      name: 'Kurimura Airi',
      aliases: ['아이리', 'Airi'],
      summaryMd: 'Kurimura Airi is a 1st-year Trinity student and band keyboardist.',
      sceneBriefMd: [
        'Kurimura Airi is a 1st-year Trinity student and band keyboardist.',
        '',
        '### Profile & Visuals',
        '- **Basics**: Birthday Jan 30, 160cm.',
        '- **Appearance**: Long black hair, mint eyes.',
      ].join('\n'),
      canonDetailMd: [
        '### Kurimura Airi — Trinity After-School Sweets Club',
        '',
        'Kurimura Airi is a 1st-year Trinity student and band keyboardist.',
        '',
        '### Profile & Visuals',
        '- **Basics**: Birthday Jan 30, 160cm.',
        '- **Appearance**: Long black hair, mint eyes.',
        '',
        '### Key Ties',
        '- Best friends with Kazusa, Yoshimi, and Natsu.',
      ].join('\n'),
    });

    const partiallyUnique = makeEntity({
      id: 'e-partial',
      slug: 'aru',
      name: 'Rikuhachima Aru',
      summaryMd: 'Aru is the self-styled outlaw president of Problem Solver 68.',
      sceneBriefMd: [
        '### Repeated Section',
        '- **Basics**: Birthday Mar 12, 160cm.',
        '',
        '### Unique Motivation',
        '- Wants a job worthy of her crew even when rent is overdue.',
        '- 나이: 16',
      ].join('\n'),
      canonDetailMd: [
        'Aru is the self-styled outlaw president of Problem Solver 68.',
        '- **Basics**: Birthday Mar 12, 160cm.',
        '- Profile note mentions 나이: 16 in passing along with other trivia.',
      ].join('\n'),
    });

    const complementary = makeEntity({
      id: 'e-comp',
      slug: 'saki',
      name: 'Hanami Saki',
      summaryMd: 'Hyper-competitive Class 1-1 idol prodigy.',
      sceneBriefMd: [
        'Saki arrives twenty minutes early with a home-blended nutrition shake.',
        '- **Visuals**: Coral-red side ponytail, fierce rose-red eyes.',
      ].join('\n'),
      canonDetailMd: [
        '### Hanami Saki — Re;IRIS',
        '- **Basics**: Birthday Apr 2, 152cm, blood type A.',
      ].join('\n'),
    });

    const resources = projectVisibleEntityResources(
      makeVisible([fullyDuplicated, partiallyUnique, complementary]),
      'work-1',
      'chat-test',
      1
    );
    const byId = new Map(resources.map((r) => [r.id, r]));

    // 1. Fully duplicated summary + brief -> both omitted, aliases + canon preserved
    const airiText = byId.get('entity:work-1:e-dup')!.text;
    expect(airiText).toContain('별칭: 아이리, Airi');
    expect(airiText).not.toContain('## 요약');
    expect(airiText).not.toContain('## 장면 브리프');
    expect(airiText).toContain('## 상세 설정');
    expect(airiText).toContain('Best friends with Kazusa');

    // 2. Partially unique brief -> orphaned heading pruned, unique line + short line preserved
    const aruText = byId.get('entity:work-1:e-partial')!.text;
    expect(aruText).not.toContain('## 요약');
    expect(aruText).toContain('## 장면 브리프');
    expect(aruText).not.toContain('### Repeated Section');
    expect(aruText).toContain('### Unique Motivation');
    expect(aruText).toContain('Wants a job worthy of her crew');
    expect(aruText).toContain('- 나이: 16');

    // 3. Complementary sections -> 100% preserved (0% loss)
    const sakiText = byId.get('entity:work-1:e-comp')!.text;
    expect(sakiText).toContain('## 요약');
    expect(sakiText).toContain('Hyper-competitive Class 1-1 idol prodigy.');
    expect(sakiText).toContain('## 장면 브리프');
    expect(sakiText).toContain('Coral-red side ponytail');
    expect(sakiText).toContain('## 상세 설정');
    expect(sakiText).toContain('Birthday Apr 2, 152cm');
  });
});
