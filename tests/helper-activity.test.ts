import { describe, expect, test } from 'vitest';
import type { AcpToolCallState } from '../core/acp.js';
import {
  displayToolTitle,
  extractThoughtPreview,
  groupToolCalls,
  summarizeToolActivity,
} from '../web/features/helper/acp-activity.js';
import { followAfterScroll, isAwayFromBottom } from '../web/ui/useBottomFollow.js';

function toolCall(
  id: string,
  title: string,
  status: AcpToolCallState['status'] = 'completed',
  extra: Partial<AcpToolCallState> = {}
): AcpToolCallState {
  return {
    toolCallId: id,
    name: extra.name ?? title,
    title,
    status,
    ...extra,
  };
}

describe('helper activity formatting and grouping', () => {
  test('normalizes built-in tool names and splits parenthesized action details', () => {
    expect(displayToolTitle({ name: 'update_steps', title: 'update_steps' })).toEqual({
      label: '진행 단계 정리',
      base: '진행 단계 정리',
    });
    expect(displayToolTitle({ name: 'update_focus', title: 'update_focus' })).toEqual({
      label: '작업 상태 갱신',
      base: '작업 상태 갱신',
    });
    expect(
      displayToolTitle({ name: 'mcp_uimori_chat_manage', title: '채팅 관리 (organize)' })
    ).toEqual({
      label: '채팅 관리 (organize)',
      base: '채팅 관리',
      detail: 'organize',
    });
  });

  test('groups consecutive silent completed tool calls without merging active, failed, or detailed ones', () => {
    const grouped = groupToolCalls([
      toolCall('1', '서재 자료 읽기'),
      toolCall('2', '서재 자료 읽기'),
      toolCall('3', '서재 자료 읽기', 'completed', { summary: '카노 캐릭터 카드' }),
      toolCall('4', '서재 자료 읽기'),
      toolCall('5', '서재 자료 읽기', 'failed', { error: '충돌이 발생했어요.' }),
      toolCall('6', '서재 자료 읽기', 'in_progress'),
    ]);

    expect(grouped.map((entry) => [entry.label, entry.call.status, entry.count])).toEqual([
      ['서재 자료 읽기', 'completed', 2],
      ['서재 자료 읽기', 'completed', 1],
      ['서재 자료 읽기', 'completed', 1],
      ['서재 자료 읽기', 'failed', 1],
      ['서재 자료 읽기', 'in_progress', 1],
    ]);
  });

  test('summarizes running, interrupted, homogeneous, and mixed tool activity concisely', () => {
    const running = summarizeToolActivity(
      [
        toolCall('1', '가이드 읽기'),
        toolCall('2', '서재 자료 읽기', 'failed', { error: '실패' }),
        toolCall('3', '서재 자료 저장 (clone)', 'in_progress'),
      ],
      true
    );
    expect(running).toEqual({
      tone: 'running',
      headline: '서재 자료 저장 (clone) 실행 중',
      countLabel: '3건',
      failedCount: 1,
      expandable: true,
    });

    const multiRunning = summarizeToolActivity(
      [toolCall('1', '서재 자료 읽기', 'in_progress'), toolCall('2', '가이드 읽기', 'pending')],
      true
    );
    expect(multiRunning.headline).toBe('서재 자료 읽기 외 1건 실행 중');

    const interrupted = summarizeToolActivity(
      [toolCall('1', '서재 자료 읽기', 'in_progress')],
      false
    );
    expect(interrupted).toEqual({
      tone: 'stopped',
      headline: '서재 자료 읽기 중단됨',
      countLabel: null,
      failedCount: 0,
      expandable: false,
    });

    const singlePlain = summarizeToolActivity([toolCall('1', '가이드 읽기')], false);
    expect(singlePlain).toEqual({
      tone: 'completed',
      headline: '가이드 읽기',
      countLabel: null,
      failedCount: 0,
      expandable: false,
    });

    const singleWithError = summarizeToolActivity(
      [toolCall('1', '채팅 관리 (organize)', 'failed', { error: '권한 오류' })],
      false
    );
    expect(singleWithError).toEqual({
      tone: 'failed',
      headline: '채팅 관리 (organize) 실패',
      countLabel: null,
      failedCount: 0,
      expandable: true,
    });

    const repeated = summarizeToolActivity(
      [toolCall('1', '서재 자료 읽기'), toolCall('2', '서재 자료 읽기')],
      false
    );
    expect(repeated).toEqual({
      tone: 'completed',
      headline: '서재 자료 읽기 2회',
      countLabel: null,
      failedCount: 0,
      expandable: true,
    });

    const mixed = summarizeToolActivity(
      [
        toolCall('1', '가이드 읽기'),
        toolCall('2', '서재 자료 읽기'),
        toolCall('3', '채팅 관리 (organize)', 'failed', { error: '실패' }),
      ],
      false
    );
    expect(mixed).toEqual({
      tone: 'failed',
      headline: '도구 3건 실행',
      countLabel: null,
      failedCount: 1,
      expandable: true,
    });
  });

  test('extracts thought previews favoring latest heading while streaming and first heading once settled', () => {
    const thought = [
      '**로어북 누락 원인 파악**',
      '이전 백업과 현재 서재 항목을 대조해 본다.',
      '',
      '### 복구 패치 순서 결정',
      '카노와 소아의 엔트리를 먼저 복원한다.',
    ].join('\n');

    expect(extractThoughtPreview(thought, true)).toBe('복구 패치 순서 결정');
    expect(extractThoughtPreview(thought, false)).toBe('로어북 누락 원인 파악');

    const plain = '- 첫 번째 후보를 검토한다.\n- 두 번째 후보로 확정한다.';
    expect(extractThoughtPreview(plain, false)).toBe('첫 번째 후보를 검토한다.');
    expect(extractThoughtPreview(plain, true)).toBe('두 번째 후보로 확정한다.');
  });
});

describe('bottom follow scroll behavior', () => {
  test('unpins on upward scroll and does not re-pin when scrolling settles slightly above bottom', () => {
    const unpinned = followAfterScroll(
      true,
      { top: 1000, height: 1600 },
      { top: 960, height: 1600, clientHeight: 600 }
    );
    expect(unpinned).toBe(false);

    // Subsequent settle event at the same scroll position (40px above bottom) stays unpinned.
    const settled = followAfterScroll(
      false,
      { top: 960, height: 1600 },
      { top: 960, height: 1600, clientHeight: 600 }
    );
    expect(settled).toBe(false);

    // Scrolling back down near the bottom re-engages bottom following.
    const resumed = followAfterScroll(
      false,
      { top: 960, height: 1600 },
      { top: 975, height: 1600, clientHeight: 600 }
    );
    expect(resumed).toBe(true);
  });

  test('stays unpinned when content shrinks while user is reading higher up', () => {
    const next = followAfterScroll(
      false,
      { top: 300, height: 1800 },
      { top: 280, height: 1400, clientHeight: 600 }
    );
    expect(next).toBe(false);
  });

  test('reports away-from-bottom only when container meaningfully overflows and user is scrolled up', () => {
    expect(isAwayFromBottom({ top: 0, height: 620, clientHeight: 600 })).toBe(false);
    expect(isAwayFromBottom({ top: 960, height: 1600, clientHeight: 600 })).toBe(false);
    expect(isAwayFromBottom({ top: 820, height: 1600, clientHeight: 600 })).toBe(true);
  });
});
