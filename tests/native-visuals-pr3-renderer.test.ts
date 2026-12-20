import { describe, expect, it } from 'vitest';
import { parseStoryUi, prepareStoryUiTranslation, projectStoryUiText } from '#story-ui';
import { BUILTIN_THEMES } from '../core/builtin-themes.js';
import { DEFAULT_BUILTIN_THEME, themeWrapsBody } from '../core/themes.js';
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

describe('Story UI v2 Image / Post / Message / Canvas media & translation', () => {
  const imageMap: Record<string, string> = {
    bg_clubroom: BLOB('a'),
    alice_smile: BLOB('c'),
    cg_tea: BLOB('f'),
    cut_1: BLOB('1'),
  };
  const resolveImage = (name: string) => imageMap[name];

  it('pins all {{img::...}} aliases across Image, Post, Message, and Canvas while protecting aliases and CSS during translation', () => {
    const raw = `<story-ui>
  <Image src="{{img::cg_tea}}" frame="polaroid" caption="따뜻한 홍차 한 잔" alt="창가 테이블 위의 찻잔" />
  <Post author="앨리스" avatar="{{img::alice_smile}}" image="{{img::bg_clubroom}}">방과 후 문예부실</Post>
  <Canvas>
    <style>.card { color: red; }</style>
    <figure class="card"><img src="{{img::cut_1}}" alt="첫 번째 컷" /><figcaption>오후의 필름</figcaption></figure>
  </Canvas>
</story-ui>`;

    const stored = normalizeStoryUiOutput(raw, resolveImage);
    const segments = parseStoryUi(stored);
    expect(segments).toHaveLength(1);
    const seg = segments[0]!;
    expect(seg.kind).toBe('ui');
    if (seg.kind !== 'ui') throw new Error('expected ui segment');

    expect(seg.imageUrls).toEqual({
      cg_tea: imageMap.cg_tea,
      alice_smile: imageMap.alice_smile,
      bg_clubroom: imageMap.bg_clubroom,
      cut_1: imageMap.cut_1,
    });

    const wording = projectStoryUiText(stored);
    for (const visible of ['따뜻한 홍차 한 잔', '앨리스', '방과 후 문예부실', '오후의 필름']) {
      expect(wording).toContain(visible);
    }
    for (const hidden of ['polaroid', 'bg_clubroom', 'cg_tea', 'color: red']) {
      expect(wording).not.toContain(hidden);
    }

    const prepared = prepareStoryUiTranslation(stored);
    const slots: string[] = JSON.parse(prepared.text.replace(/<\/?UIMORI_UI_TRANSLATION_0>/g, ''));
    expect(slots).toEqual(
      expect.arrayContaining(['따뜻한 홍차 한 잔', '앨리스', '방과 후 문예부실', '오후의 필름'])
    );
    for (const forbidden of ['{{img::bg_clubroom}}', '{{img::cg_tea}}', 'polaroid', 'color: red']) {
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

  it('keeps storyUiPrompt compact and documents Canvas + core primitives cleanly in storyUiReference', () => {
    const compact = storyUiPrompt();
    const full = storyUiReference();

    expect(compact).toContain('<story-ui');
    expect(compact).toContain('<Canvas>');
    expect(compact.length).toBeLessThan(4500);
    expect(full).toContain('<story-ui');
    expect(full).toContain('<Canvas>');
    expect(full).toContain('uimori.prefillComposer');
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

  it('detects whether a theme wraps the body slot inside its own styled container', () => {
    expect(themeWrapsBody(DEFAULT_BUILTIN_THEME)).toBe(false);
    for (const theme of BUILTIN_THEMES) {
      expect(themeWrapsBody(theme), theme.id).toBe(theme.id !== DEFAULT_BUILTIN_THEME.id);
    }
    expect(
      themeWrapsBody({
        templateHtml:
          '<style>.x{content:"<section>"}</style><div class="req"><slot name="request"></slot></div><hr><slot name="body"></slot>',
        templateCss: '.req { display: flex; }',
      })
    ).toBe(false);
    expect(
      themeWrapsBody({
        templateHtml: '<section class="bunko-sheet"><slot name=\'body\'></slot></section>',
        templateCss: '.bunko-sheet { border: 1px solid var(--line); }',
      })
    ).toBe(true);
    expect(
      themeWrapsBody({
        templateHtml: '<section class="plain"><slot name=body></slot></section>',
        templateCss: '   ',
      })
    ).toBe(false);
    expect(
      themeWrapsBody({
        templateHtml: '',
        templateCss: '.story-ui { color: red; }',
      })
    ).toBe(false);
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

  it('applies numeric visual conditions without treating zero, false or missing values as interchangeable', () => {
    const resolve = (workValues: Record<string, number | boolean>) =>
      resolveWorkVisualPresentation({
        visuals: {
          defaultDensity: 'off',
          variants: [
            { when: { field: 'season', equals: '0' }, defaultDensity: 'subtle' },
            { when: { field: 'season', equals: '2.50' }, defaultDensity: 'vn' },
          ],
        },
        workValues,
      }).defaultDensity;
    expect(resolve({ season: 0 })).toBe('subtle');
    expect(resolve({ season: 2.5 })).toBe('vn');
    expect(resolve({ season: false })).toBe('off');
    expect(resolve({})).toBe('off');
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
