import { describe, expect, it } from 'vitest';
import type { Illustration } from '../core/illustration.js';
import { describeFallbackSupplement } from '../web/features/illustration/useIllustrationLayout.js';

function cut(status: Illustration['status']) {
  return {
    job: {
      status,
    } as Illustration,
  };
}

describe('describeFallbackSupplement', () => {
  it('keeps settled completed fallback cuts closed with a plain count summary', () => {
    expect(
      describeFallbackSupplement([cut('completed'), cut('completed')], {
        needsMapping: false,
        placementActive: false,
      })
    ).toEqual({
      hasActive: false,
      hasIssue: false,
      needsMapping: false,
      needsAttention: false,
      summary: '본문 밖 삽화 2컷',
    });
  });

  it('marks queued and running fallback cuts as active and needing attention', () => {
    for (const status of ['queued', 'running'] as const) {
      expect(
        describeFallbackSupplement([cut(status)], {
          needsMapping: false,
          placementActive: false,
        })
      ).toEqual({
        hasActive: true,
        hasIssue: false,
        needsMapping: false,
        needsAttention: true,
        summary: '본문 밖 삽화 1컷, 생성 중',
      });
    }
  });

  it('marks failed, interrupted, and cancelled fallback cuts as issues needing attention', () => {
    for (const status of ['failed', 'interrupted', 'cancelled'] as const) {
      expect(
        describeFallbackSupplement([cut(status)], {
          needsMapping: false,
          placementActive: false,
        })
      ).toEqual({
        hasActive: false,
        hasIssue: true,
        needsMapping: false,
        needsAttention: true,
        summary: '본문 밖 삽화 1컷, 확인할 작업 있음',
      });
    }
  });

  it('surfaces translation mapping cues for both idle and active placement states', () => {
    expect(
      describeFallbackSupplement([cut('completed')], {
        needsMapping: true,
        placementActive: false,
      })
    ).toEqual({
      hasActive: false,
      hasIssue: false,
      needsMapping: true,
      needsAttention: true,
      summary: '본문 밖 삽화 1컷, 번역 위치 연결 필요',
    });

    expect(
      describeFallbackSupplement([cut('completed')], {
        needsMapping: true,
        placementActive: true,
      })
    ).toEqual({
      hasActive: false,
      hasIssue: false,
      needsMapping: true,
      needsAttention: true,
      summary: '본문 밖 삽화 1컷, 번역 위치 연결 중',
    });
  });

  it('combines multiple attention cues in natural Korean order', () => {
    expect(
      describeFallbackSupplement([cut('running'), cut('cancelled'), cut('completed')], {
        needsMapping: true,
        placementActive: false,
      })
    ).toEqual({
      hasActive: true,
      hasIssue: true,
      needsMapping: true,
      needsAttention: true,
      summary: '본문 밖 삽화 3컷, 생성 중, 확인할 작업 있음, 번역 위치 연결 필요',
    });
  });
});
