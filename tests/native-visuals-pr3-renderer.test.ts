import { describe, expect, it } from 'vitest';
import {
  parseStoryUi,
  prepareStoryUiTranslation,
  projectStoryUiText,
  storyUiImageKeys,
  storyUiNestedImageKeys,
  storyUiNestedTextKeys,
  storyUiTextKeys,
} from '#story-ui';
import {
  resolveWorkVisualPresentation,
  type PresentationVisualScene,
} from '../core/native-visual-scene.js';
import { compileReadingMarkdown } from '../core/reading-markdown.js';
import {
  normalizeStoryUiOutput,
  storyUiPrompt,
  storyUiReference,
} from '../server/story/story-ui.js';
import {
  classifyMediaSlotDisplay,
  computeStageStateAtBeat,
  framingImageScale,
  framingObjectPosition,
  hasRenderableStage,
  isSafeVisualImageUrl,
  matchMediaSlotsToBeats,
  mergeResolvedReaderPresentation,
  resolveEffectiveFigureScale,
  resolveEffectiveFigureStyle,
  resolveEffectiveStageStyle,
  resolveEffectiveVisualDensity,
  resolveWorkProseAttributes,
  shouldEnableWorkDialogue,
} from '../web/features/reader/visuals/visual-state.js';

const BLOB = (seed: string) => `/api/package-image-blobs/${seed.repeat(64).slice(0, 64)}`;

describe('Story UI Stage / Figure / Strip / Image extensions', () => {
  const imageMap: Record<string, string> = {
    bg_clubroom: BLOB('a'),
    bg_rooftop: BLOB('b'),
    alice_smile: BLOB('c'),
    bob_serious: BLOB('d'),
    carol_calm: BLOB('e'),
    cg_tea: BLOB('f'),
    cut_1: BLOB('1'),
    cut_2: BLOB('2'),
    cut_3: BLOB('3'),
  };
  const resolveImage = (name: string) => imageMap[name];

  it('registers Stage, Figure, Strip image and text keys in catalog metadata', () => {
    expect(storyUiImageKeys.Figure).toBe('image');
    expect(storyUiImageKeys.Stage).toBe('backdrop');
    expect(storyUiImageKeys.Image).toBe('url');
    expect(storyUiNestedImageKeys.actors).toBe('image');
    expect(storyUiNestedImageKeys.items).toBe('image');
    expect(storyUiTextKeys).toContain('caption');
    expect(storyUiNestedTextKeys.actors).toEqual(expect.arrayContaining(['label']));
    expect(storyUiNestedTextKeys.items).toEqual(expect.arrayContaining(['caption', 'label']));
  });

  it('compiles Stage, Figure, Strip and framed Image, pins all direct & nested images, and protects aliases/enums during translation', () => {
    const raw = `<a2ui>
$/dynamicActor = "{{img::carol_calm}}"
root = Column([
  Stage(
    backdrop="{{img::bg_clubroom}}",
    actors=[
      {image: "{{img::alice_smile}}", label: "앨리스", expression: "smile"},
      {image: "{{img::bob_serious}}", label: "밥", expression: "serious"},
      {image: $/dynamicActor, label: "캐롤", expression: "calm"}
    ],
    focus=1,
    atmosphere="dusk",
    aspect="16:9",
    framing="knee",
    caption="방과 후 문예부실"
  ),
  Figure(
    "{{img::cg_tea}}",
    caption="따뜻한 홍차 한 잔",
    subtitle="오후 네 시",
    frame="polaroid",
    scale="md",
    description="창가 테이블 위의 찻잔"
  ),
  Strip(
    [
      {image: "{{img::cut_1}}", caption: "첫 번째 컷", label: "01"},
      {image: "{{img::cut_2}}", caption: "두 번째 컷", label: "02"},
      {image: "{{img::cut_3}}", caption: "세 번째 컷", label: "03"}
    ],
    layout="contact-sheet",
    title="오후의 필름",
    caption="창밖 노을 기록"
  ),
  Image("{{img::cg_tea}}", description="보조 컷", frame="manga", caption="만화 패널 캡션")
])
</a2ui>`;

    const stored = normalizeStoryUiOutput(raw, resolveImage);
    const segments = parseStoryUi(stored);
    expect(segments).toHaveLength(1);
    const seg = segments[0]!;
    expect(seg.kind).toBe('ui');
    if (seg.kind !== 'ui') throw new Error('expected ui segment');

    expect(seg.imageUrls).toEqual({
      bg_clubroom: imageMap.bg_clubroom,
      alice_smile: imageMap.alice_smile,
      bob_serious: imageMap.bob_serious,
      carol_calm: imageMap.carol_calm,
      cg_tea: imageMap.cg_tea,
      cut_1: imageMap.cut_1,
      cut_2: imageMap.cut_2,
      cut_3: imageMap.cut_3,
    });

    const wording = projectStoryUiText(stored);
    for (const visible of [
      '방과 후 문예부실',
      '앨리스',
      '밥',
      '캐롤',
      '따뜻한 홍차 한 잔',
      '오후 네 시',
      '오후의 필름',
      '창밖 노을 기록',
      '첫 번째 컷',
      '만화 패널 캡션',
    ]) {
      expect(wording).toContain(visible);
    }
    for (const hidden of [
      'polaroid',
      'contact-sheet',
      'dusk',
      '16:9',
      'knee',
      'bg_clubroom',
      'cg_tea',
    ]) {
      expect(wording).not.toContain(hidden);
    }

    const prepared = prepareStoryUiTranslation(stored);
    const slots: string[] = JSON.parse(prepared.text.replace(/<\/?UIMORI_UI_TRANSLATION_0>/g, ''));
    expect(slots).toEqual(
      expect.arrayContaining([
        '방과 후 문예부실',
        '앨리스',
        '밥',
        '캐롤',
        '따뜻한 홍차 한 잔',
        '오후 네 시',
        '오후의 필름',
        '창밖 노을 기록',
        '첫 번째 컷',
        '두 번째 컷',
        '세 번째 컷',
        '만화 패널 캡션',
      ])
    );
    for (const forbidden of [
      '{{img::bg_clubroom}}',
      '{{img::alice_smile}}',
      '{{img::carol_calm}}',
      'polaroid',
      'contact-sheet',
      'dusk',
      'manga',
      'knee',
      '16:9',
      'smile',
      'serious',
      'calm',
    ]) {
      expect(slots).not.toContain(forbidden);
    }

    const translatedPayload = JSON.stringify(
      slots.map((entry) => (entry === '따뜻한 홍차 한 잔' ? 'A warm cup of tea' : entry))
    );
    const restored = prepared.restore(
      `<UIMORI_UI_TRANSLATION_0>${translatedPayload}</UIMORI_UI_TRANSLATION_0>`
    );
    const reparsed = parseStoryUi(restored)[0]!;
    expect(reparsed.kind).toBe('ui');
    if (reparsed.kind === 'ui') {
      expect(reparsed.imageUrls).toEqual(seg.imageUrls);
      expect(projectStoryUiText(restored)).toContain('A warm cup of tea');
    }
  });

  it('rejects invalid Stage actor counts, Strip item counts, and unknown frame/layout/atmosphere tokens', () => {
    const invalidCases = [
      `root = Figure("{{img::cg_tea}}", frame="neon-glow")`,
      `root = Stage(actors=[{image: "{{img::cut_1}}"}, {image: "{{img::cut_2}}"}, {image: "{{img::cut_3}}"}, {image: "{{img::cg_tea}}"}])`,
      `root = Stage(atmosphere="tornado")`,
      `root = Stage(aspect="21:9")`,
      `root = Stage(framing="macro")`,
      `root = Strip([])`,
      `root = Strip([{image: "{{img::cut_1}}"}], layout="carousel-3d")`,
      `root = Image("{{img::cg_tea}}", frame="invalid-frame")`,
    ];

    for (const body of invalidCases) {
      const normalized = normalizeStoryUiOutput(`<a2ui>\n${body}\n</a2ui>`, resolveImage);
      const parsed = parseStoryUi(normalized)[0]!;
      expect(parsed.kind, body).toBe('invalid');
    }
  });

  it('keeps Stage and Strip authored-only out of compact storyUiPrompt while documenting all 4 in storyUiReference', () => {
    const compact = storyUiPrompt();
    const full = storyUiReference();

    expect(compact).not.toMatch(/^Stage\(/m);
    expect(compact).not.toMatch(/^Strip\(/m);
    expect(compact).toMatch(/^Figure\(/m);
    expect(compact).toMatch(/^Image\(/m);
    expect(full.length - compact.length).toBeGreaterThan(250);
    expect(compact.length).toBeLessThan(8600);

    expect(full).toMatch(/^Stage\(/m);
    expect(full).toMatch(/^Strip\(/m);
    expect(full).toMatch(/^Figure\(/m);
    expect(full).toMatch(/^Image\(/m);
  });
});

describe('Reader visual state & presentation helpers', () => {
  const sampleScene: PresentationVisualScene = {
    version: 1,
    initial: {
      mode: 'stage',
      locationName: '문예부실',
      atmosphere: 'day',
      backdrop: {
        imageId: 'bg-club',
        url: BLOB('a'),
        role: 'background',
        alt: '문예부실',
      },
      actors: [
        {
          entityId: 'ent-alice',
          entitySlug: 'alice',
          imageId: 'alice-default',
          url: BLOB('1'),
          role: 'cutout',
          expression: 'default',
          alt: '앨리스',
        },
        {
          entityId: 'ent-bob',
          entitySlug: 'bob',
          imageId: 'bob-default',
          url: BLOB('2'),
          role: 'cutout',
          expression: 'default',
          alt: '밥',
        },
        {
          entityId: 'ent-carol',
          entitySlug: 'carol',
          imageId: 'carol-default',
          url: BLOB('3'),
          role: 'cutout',
          expression: 'default',
          alt: '캐롤',
        },
      ],
      focusEntityId: 'ent-alice',
    },
    beats: [
      {
        ordinal: 0,
        raw: '{{img::bob/angry}}',
        imageId: 'bob-angry',
        url: BLOB('4'),
        role: 'cutout',
        entityId: 'ent-bob',
        entitySlug: 'bob',
        expression: 'angry',
        alt: '밥',
        match: 'exact',
      },
      {
        ordinal: 1,
        raw: '{{img::cg/tea}}',
        imageId: 'cg-tea',
        url: BLOB('5'),
        role: 'cg',
        alt: '홍차 CG',
        match: 'exact',
      },
      {
        ordinal: 2,
        raw: '{{img::bg/rooftop}}',
        imageId: 'bg-rooftop',
        url: BLOB('b'),
        role: 'background',
        alt: '학교 옥상',
        match: 'exact',
      },
      {
        ordinal: 3,
        raw: '{{img::dana/smile}}',
        imageId: 'dana-smile',
        url: BLOB('6'),
        role: 'cutout',
        entityId: 'ent-dana',
        entitySlug: 'dana',
        expression: 'smile',
        alt: '다나',
        match: 'exact',
      },
    ],
    workVisualDefaults: {
      defaultDensity: 'vn',
      stage: { aspect: '16:9', framing: 'knee', atmosphere: 'day' },
      figure: { style: 'polaroid', defaultScale: 'md' },
    },
  };

  it('tracks scroll beats with fixed actor slots, shifts speaker spotlight, and restores initial state when scrolling back up', () => {
    expect(hasRenderableStage(sampleScene)).toBe(true);

    const initial = computeStageStateAtBeat(sampleScene, -1);
    expect(initial.backdrop?.url).toBe(BLOB('a'));
    expect(initial.actors.map((a) => a.entityId)).toEqual(['ent-alice', 'ent-bob', 'ent-carol']);
    expect(initial.focus).toBe(0);

    const afterBobBeat = computeStageStateAtBeat(sampleScene, 0);
    // Slot order stays locked — bob stays at index 1 while expression and spotlight update.
    expect(afterBobBeat.actors.map((a) => a.entityId)).toEqual([
      'ent-alice',
      'ent-bob',
      'ent-carol',
    ]);
    expect(afterBobBeat.actors[1]!.slotKey).toBe(initial.actors[1]!.slotKey);
    expect(afterBobBeat.actors[1]!.url).toBe(BLOB('4'));
    expect(afterBobBeat.actors[1]!.expression).toBe('angry');
    expect(afterBobBeat.focus).toBe(1);

    // CG beat does not alter stage actors or backdrop.
    const afterCgBeat = computeStageStateAtBeat(sampleScene, 1);
    expect(afterCgBeat.backdrop?.url).toBe(BLOB('a'));
    expect(afterCgBeat.actors[1]!.url).toBe(BLOB('4'));
    expect(afterCgBeat.focus).toBe(1);

    // Background beat updates backdrop & location while preserving all 3 actors.
    const afterBgBeat = computeStageStateAtBeat(sampleScene, 2);
    expect(afterBgBeat.backdrop?.url).toBe(BLOB('b'));
    expect(afterBgBeat.locationName).toBe('학교 옥상');
    expect(afterBgBeat.actors.map((a) => a.entityId)).toEqual([
      'ent-alice',
      'ent-bob',
      'ent-carol',
    ]);

    // 4th character replaces least-recently-touched non-focused actor (carol at slot 2).
    const afterFourthActor = computeStageStateAtBeat(sampleScene, 3);
    expect(afterFourthActor.actors).toHaveLength(3);
    expect(afterFourthActor.actors[0]!.entityId).toBe('ent-alice');
    expect(afterFourthActor.actors[1]!.entityId).toBe('ent-bob');
    expect(afterFourthActor.actors[2]!.entityId).toBe('ent-dana');
    expect(afterFourthActor.focus).toBe(2);

    // Scrolling back up restores earlier beat and initial state cleanly.
    const backToInitial = computeStageStateAtBeat(sampleScene, -1);
    expect(backToInitial.backdrop?.url).toBe(BLOB('a'));
    expect(backToInitial.actors[1]!.url).toBe(BLOB('2'));
    expect(backToInitial.focus).toBe(0);
  });

  it('classifies media slots across off, subtle, expressive, and vn densities', () => {
    expect(classifyMediaSlotDisplay({ density: 'off', role: 'cg', stageActive: true })).toBe(
      'hidden'
    );
    expect(classifyMediaSlotDisplay({ density: 'vn', role: 'cutout', stageActive: true })).toBe(
      'stage-anchor'
    );
    expect(classifyMediaSlotDisplay({ density: 'vn', role: 'background', stageActive: true })).toBe(
      'stage-anchor'
    );
    expect(classifyMediaSlotDisplay({ density: 'vn', role: 'cg', stageActive: true })).toBe(
      'figure'
    );
    expect(classifyMediaSlotDisplay({ density: 'vn', role: 'prop', stageActive: true })).toBe(
      'figure'
    );
    expect(
      classifyMediaSlotDisplay({ density: 'expressive', role: 'cutout', stageActive: false })
    ).toBe('inline-cut');
    expect(
      classifyMediaSlotDisplay({ density: 'subtle', role: 'background', stageActive: false })
    ).toBe('banner');
    expect(
      classifyMediaSlotDisplay({ density: 'expressive', role: 'illustration', stageActive: false })
    ).toBe('figure');
  });

  it('respects reader precedence for density, scale, work design toggle, and quote emphasis', () => {
    expect(resolveEffectiveVisualDensity('work', { defaultDensity: 'vn' })).toBe('vn');
    expect(resolveEffectiveVisualDensity('work', undefined)).toBe('expressive');
    expect(resolveEffectiveVisualDensity('off', { defaultDensity: 'vn' })).toBe('off');

    expect(
      resolveEffectiveFigureScale(
        { scale: 'md', hasExplicitScale: false },
        { figure: { defaultScale: 'lg' } }
      )
    ).toBe('lg');
    expect(
      resolveEffectiveFigureScale(
        { scale: 'sm', hasExplicitScale: true },
        { figure: { defaultScale: 'lg' } }
      )
    ).toBe('sm');

    expect(resolveEffectiveFigureStyle({ figure: { style: 'editorial' } })).toBe('editorial');
    expect(resolveEffectiveStageStyle({ stage: { aspect: '4:3', framing: 'bust' } })).toEqual({
      aspect: '4:3',
      framing: 'bust',
      atmosphere: 'clear',
    });

    const prose = {
      surface: 'stationery' as const,
      typeface: 'hand' as const,
      frame: 'letter' as const,
      dialogue: 'accent' as const,
      divider: 'camellia' as const,
      dropCap: true,
    };
    expect(resolveWorkProseAttributes(prose, false)).toEqual({});
    expect(resolveWorkProseAttributes(prose, true)).toEqual({
      'data-work-surface': 'stationery',
      'data-work-typeface': 'hand',
      'data-work-frame': 'letter',
      'data-work-dialogue': 'accent',
      'data-work-divider': 'camellia',
      'data-work-dropcap': 'true',
    });

    // Fresh reader gets work dialogue styling; explicit reader settings always win.
    expect(shouldEnableWorkDialogue(prose, true, 'off', false)).toBe(true);
    expect(shouldEnableWorkDialogue(prose, true, 'off', true)).toBe(false);
    expect(shouldEnableWorkDialogue(prose, true, 'subtle', true)).toBe(false);
    expect(shouldEnableWorkDialogue(prose, false, 'off', false)).toBe(false);
  });

  it('omits unresolved {{img::...}} in Native Work markdown while matching resolved media slots to beats', () => {
    const md = [
      '첫 문단입니다.',
      '',
      '{{img::bob/angry}}',
      '',
      '{{img::missing_expression}}',
      '',
      '{{img::cg/tea}}',
    ].join('\n');

    const compiled = compileReadingMarkdown(md, [], [BLOB('4'), BLOB('5')], [], {
      imageAliases: {
        'bob/angry': BLOB('4'),
        'cg/tea': BLOB('5'),
      },
      unresolvedImagePolicy: 'omit',
    });

    expect(compiled.html).not.toContain('missing_expression');
    expect(compiled.html).not.toContain('{{img::');
    expect(compiled.mediaSlots).toHaveLength(2);

    const matched = matchMediaSlotsToBeats(compiled.mediaSlots, sampleScene.beats);
    expect(matched.get(compiled.mediaSlots[0]!.id)?.imageId).toBe('bob-angry');
    expect(matched.get(compiled.mediaSlots[1]!.id)?.imageId).toBe('cg-tea');
  });

  it('resolves variants live and prioritizes chat-level variant presentation over static scene presentation', () => {
    const resolved = resolveWorkVisualPresentation({
      presentation: {
        reader: {
          prose: { surface: 'paper', frame: 'book', divider: 'line' },
          figure: { style: 'editorial' },
        },
      },
      visuals: {
        defaultDensity: 'subtle',
        variants: [
          {
            when: { field: 'genre', equals: 'noir' },
            defaultDensity: 'vn',
            reader: {
              prose: { surface: 'night', divider: 'stars' },
              stage: { atmosphere: 'rain' },
            },
          },
        ],
      },
      workValues: { genre: 'noir' },
    });

    expect(resolved.matchedVariantCount).toBe(1);
    expect(resolved.defaultDensity).toBe('vn');
    expect(resolved.resolvedReaderPresentation?.prose?.surface).toBe('night');
    expect(resolved.resolvedReaderPresentation?.prose?.frame).toBe('book');
    expect(resolved.resolvedReaderPresentation?.prose?.divider).toBe('stars');
    expect(resolved.resolvedReaderPresentation?.stage?.atmosphere).toBe('rain');

    const merged = mergeResolvedReaderPresentation(resolved.resolvedReaderPresentation, {
      prose: { surface: 'paper', frame: 'book', divider: 'line' },
      stage: { atmosphere: 'day' },
    });
    expect(merged?.prose?.surface).toBe('night');
    expect(merged?.stage?.atmosphere).toBe('rain');
  });

  it('validates image URLs and framing math safely', () => {
    expect(isSafeVisualImageUrl(BLOB('a'))).toBe(true);
    expect(isSafeVisualImageUrl('/api/assets/abc_123')).toBe(true);
    expect(isSafeVisualImageUrl('https://evil.example/x.png')).toBe(false);
    expect(isSafeVisualImageUrl('javascript:alert(1)')).toBe(false);

    expect(framingObjectPosition({ focalX: 0.35, focalY: 0.22 })).toBe('35% 22%');
    expect(framingObjectPosition(undefined, 0.18)).toBe('50% 18%');
    expect(framingImageScale({ scale: 1.4 })).toBe(1.4);
    expect(framingImageScale({ scale: 10 })).toBe(2.5);
  });
});
