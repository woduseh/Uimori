import { describe, expect, test } from 'vitest';
import {
  parsePendingCommand,
  planStorySubmission,
  type PlanStorySubmissionInput,
} from '../core/story-submission-machine.js';
import {
  formatAdapterLabel,
  formatFlashbackBannerLabel,
  formatFlashbackPreviewLabel,
  formatLedgerEventOpLabel,
  formatPerspectiveSummary,
} from '../web/features/story/narrative-labels.js';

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

  test('formatFlashbackBannerLabel and formatFlashbackPreviewLabel unify opening and scene numbering', () => {
    expect(formatFlashbackBannerLabel({ opening: true, number: 0 })).toBe(
      '회상 시점 적용 중: 초기 설정 기준'
    );
    expect(formatFlashbackBannerLabel({ number: 0 })).toBe('회상 시점 적용 중: 초기 설정 기준');
    expect(formatFlashbackBannerLabel({ number: 1 })).toBe('회상 시점 적용 중: 1장 직후 기준');
    expect(formatFlashbackBannerLabel({ number: 1200 })).toBe(
      '회상 시점 적용 중: 1,200장 직후 기준'
    );
    expect(formatFlashbackBannerLabel(undefined)).toBe('회상 시점 적용 중: 선택한 과거 장면 기준');
    expect(formatFlashbackBannerLabel(null)).toBe('회상 시점 적용 중: 선택한 과거 장면 기준');

    expect(formatFlashbackPreviewLabel(0)).toBe('회상: 초기 설정 기준');
    expect(formatFlashbackPreviewLabel(1)).toBe('회상: 1장 직후');
    expect(formatFlashbackPreviewLabel(1200)).toBe('회상: 1,200장 직후');
    expect(formatFlashbackPreviewLabel(undefined)).toBeUndefined();
  });
});
