import { describe, expect, test } from 'vitest';
import type { NarrativeEntity, NarrativeEpistemic } from '../core/narrative-entities.js';
import { detectPublicSecretOverlap } from '../core/narrative-overlap.js';
import {
  parsePendingCommand,
  planStorySubmission,
  type PlanStorySubmissionInput,
} from '../core/story-submission-machine.js';
import {
  formatAdapterLabel,
  formatLedgerEventOpLabel,
  formatPerspectiveSummary,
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

  test('planStorySubmission attaches expectedNarrativeFrameRevision only when > 0', () => {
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

    const withoutFrame = planStorySubmission({ ...baseInput, narrativeFrameRevision: 0 });
    expect(withoutFrame.ok).toBe(true);
    if (withoutFrame.ok) {
      expect(withoutFrame.payload.expectedNarrativeFrameRevision).toBeUndefined();
    }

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
});
