import { describe, expect, test } from 'vitest';
import type { NarrativeEntity, NarrativeEpistemic } from '../core/narrative-entities.js';
import { resolveEffectivePerspective } from '../core/narrative-ledger-validation.js';
import { detectPublicSecretOverlap } from '../core/narrative-overlap.js';
import {
  parsePendingCommand,
  planStorySubmission,
  type PlanStorySubmissionInput,
} from '../core/story-submission-machine.js';
import {
  buildPerspectivePatch,
  formatAdapterLabel,
  formatLedgerEventOpLabel,
  formatPerspectiveSummary,
  isNonFocalDistance,
} from '../web/features/story/narrative-labels.js';

function entityFixture(
  overrides: Partial<NarrativeEntity> & Pick<NarrativeEntity, 'id' | 'name'>
): NarrativeEntity {
  return {
    contentId: 'work-1',
    slug: overrides.id,
    kind: 'character',
    aliases: [],
    summaryMd: '',
    sceneBriefMd: '',
    canonDetailMd: '',
    voiceProfile: {},
    projection: {},
    sortOrder: 0,
    archived: false,
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function epistemicFixture(
  overrides: Partial<NarrativeEpistemic> & Pick<NarrativeEpistemic, 'id' | 'title' | 'truthMd'>
): NarrativeEpistemic {
  return {
    contentId: 'work-1',
    slug: overrides.id,
    subjectEntityId: null,
    revealConditionMd: '',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
    holders: [],
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('narrative UI helpers', () => {
  test('formatPerspectiveSummary formats Korean labels without middle dots', () => {
    const names = new Map([['e-seoha', '서하']]);
    expect(formatPerspectiveSummary(null, names)).toBe('시점 자동');
    expect(
      formatPerspectiveSummary(
        { person: 'third', distance: 'limited', focalEntityId: 'e-seoha' },
        names
      )
    ).toBe('3인칭 제한, 서하');
    expect(
      formatPerspectiveSummary(
        {
          person: 'first',
          distance: 'deep',
          focalEntityId: 'e-seoha',
          unreliableNarrator: true,
        },
        names
      )
    ).toBe('1인칭, 서하, 신뢰할 수 없는 서술자');
    expect(formatPerspectiveSummary({ person: 'third', distance: 'omniscient' }, names)).toBe(
      '전지적 시점'
    );

    for (const output of [
      formatPerspectiveSummary(
        { person: 'third', distance: 'limited', focalEntityId: 'e-seoha' },
        names
      ),
      formatAdapterLabel({ family: 'pheme', dialect: 'novel' }) ?? '',
      formatLedgerEventOpLabel({ kind: 'fact', op: 'supersede' }),
    ]) {
      expect(output).not.toContain('\u00b7');
    }
  });

  test('detectPublicSecretOverlap flags direct and multi-token leaks in browser-safe helper', () => {
    const warnings = detectPublicSecretOverlap(
      [
        entityFixture({
          id: 'e-1',
          name: '서하',
          summaryMd: '사실 서하는 유진의 친언니다.',
        }),
        entityFixture({
          id: 'e-2',
          name: '유진',
          summaryMd: '서점을 지키는 청년.',
        }),
      ],
      [
        epistemicFixture({
          id: 'ep-1',
          title: '친언니 비밀',
          truthMd: '서하는 유진의 친언니다.',
        }),
      ]
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      entityId: 'e-1',
      epistemicId: 'ep-1',
      field: 'summaryMd',
    });
  });

  test('planStorySubmission attaches expectedNarrativeFrameRevision whenever >= 0 (including 0)', () => {
    const baseInput: PlanStorySubmissionInput = {
      chatReady: true,
      submitLocked: false,
      hasActiveRun: false,
      reuseBlocked: false,
      decodingImages: false,
      chatId: 'chat-1',
      headRevision: 'src-1',
      settingsRevision: 2,
      profileRevision: 1,
      composerText: '다음 장면으로 진행한다.',
      draftRevision: 3,
      draftImageCount: 0,
      loreResetDraft: false,
      previous: null,
    };

    const unloadedFrame = planStorySubmission(baseInput);
    expect(unloadedFrame.ok).toBe(true);
    if (unloadedFrame.ok) {
      expect(unloadedFrame.payload.expectedNarrativeFrameRevision).toBeUndefined();
    }

    const zeroFrame = planStorySubmission({ ...baseInput, narrativeFrameRevision: 0 });
    expect(zeroFrame.ok).toBe(true);
    if (zeroFrame.ok) {
      expect(zeroFrame.payload.expectedNarrativeFrameRevision).toBe(0);
    }
    const parsedZero = parsePendingCommand(
      JSON.stringify({
        id: 'cmd-0',
        payload: JSON.stringify(zeroFrame.ok ? zeroFrame.payload : {}),
      })
    );
    expect(parsedZero?.payload.expectedNarrativeFrameRevision).toBe(0);

    const withFrame = planStorySubmission({ ...baseInput, narrativeFrameRevision: 4 });
    expect(withFrame.ok).toBe(true);
    if (withFrame.ok) {
      expect(withFrame.payload.expectedNarrativeFrameRevision).toBe(4);
    }

    const parsed = parsePendingCommand(
      JSON.stringify({
        id: 'cmd-1',
        payload: JSON.stringify(withFrame.ok ? withFrame.payload : {}),
      })
    );
    expect(parsed?.payload.expectedNarrativeFrameRevision).toBe(4);
  });

  test('buildPerspectivePatch preserves explicit one-turn clears over chat defaults and treats objective/omniscient as non-focal', () => {
    const defaults = {
      person: 'third' as const,
      distance: 'limited' as const,
      focalEntityId: 'e-seoha',
      unreliableNarrator: true,
    };

    expect(isNonFocalDistance('omniscient')).toBe(true);
    expect(isNonFocalDistance('objective')).toBe(true);
    expect(isNonFocalDistance('limited')).toBe(false);

    // Clearing focalEntityId for 1 turn over a chat default keeps explicit null
    const clearedFocal = buildPerspectivePatch('turn', defaults, defaults, {
      focalEntityId: null,
    });
    expect(clearedFocal).toEqual({ focalEntityId: null });
    expect(
      resolveEffectivePerspective({ defaultPerspective: defaults }, { perspective: clearedFocal })
    ).toMatchObject({
      person: 'third',
      distance: 'limited',
      focalEntityId: null,
      unreliableNarrator: true,
    });

    // Toggling off unreliableNarrator for 1 turn keeps explicit false
    const clearedUnreliable = buildPerspectivePatch('turn', defaults, defaults, {
      unreliableNarrator: false,
    });
    expect(clearedUnreliable).toEqual({ unreliableNarrator: false });
    expect(
      resolveEffectivePerspective(
        { defaultPerspective: defaults },
        { perspective: clearedUnreliable }
      )
    ).toMatchObject({ unreliableNarrator: false });

    // Resetting person & distance to 'auto' for 1 turn keeps explicit 'auto'
    const clearedPerson = buildPerspectivePatch('turn', defaults, defaults, { person: 'auto' });
    expect(clearedPerson).toEqual({ person: 'auto' });

    // Switching to objective clears focalEntityId over default
    const objectiveTurn = buildPerspectivePatch('turn', defaults, defaults, {
      distance: 'objective',
    });
    expect(objectiveTurn).toEqual({ distance: 'objective', focalEntityId: null });
    expect(
      formatPerspectiveSummary(
        resolveEffectivePerspective(
          { defaultPerspective: defaults },
          { perspective: objectiveTurn }
        ),
        new Map([['e-seoha', '서하']])
      )
    ).toBe('3인칭 관찰자, 신뢰할 수 없는 서술자');

    // Default scope strips focalEntityId on objective and strips default auto/false values
    expect(
      buildPerspectivePatch('default', undefined, defaults, { distance: 'objective' })
    ).toEqual({
      person: 'third',
      distance: 'objective',
      unreliableNarrator: true,
    });

    // Reverting 1-turn override back to match defaults clears direction.perspective
    expect(buildPerspectivePatch('turn', defaults, defaults, {})).toBeUndefined();

    // Picking a focal character when work baseline is omniscient or objective automatically switches distance to 'limited'
    const omniscientWork = { person: 'third' as const, distance: 'omniscient' as const };
    expect(
      buildPerspectivePatch(
        'turn',
        undefined,
        omniscientWork,
        { focalEntityId: 'e-yujin' },
        omniscientWork
      )
    ).toEqual({ distance: 'limited', focalEntityId: 'e-yujin' });

    const objectiveWork = { person: 'third' as const, distance: 'objective' as const };
    expect(
      buildPerspectivePatch(
        'default',
        undefined,
        objectiveWork,
        { focalEntityId: 'e-yujin' },
        objectiveWork
      )
    ).toEqual({ distance: 'limited', focalEntityId: 'e-yujin' });
  });
});
