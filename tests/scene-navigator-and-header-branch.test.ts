import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { ReaderDetail, ReaderNavigationItem, SceneBranchInfo } from '../core/types.js';
import { SceneHeader } from '../web/features/reader/SceneHeader.js';
import { SceneNavigator, selectRailMarkIndices } from '../web/features/reader/SceneNavigator.js';

function makeNavigation(count: number): ReaderNavigationItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `s${idx + 1}`,
    number: idx + 1,
    label: `장면 ${idx + 1} 내용`,
  }));
}

function makeReaderDetail(
  navigation: ReaderNavigationItem[],
  branchTree?: Record<string, SceneBranchInfo>,
  order?: string[]
): ReaderDetail {
  const head = navigation.at(-1)?.id ?? null;
  return {
    chat: {
      id: 'chat-1',
      title: '테스트 채팅',
      botId: 'bot-1',
      personaId: null,
      headRevision: head,
      settingsRevision: 1,
      settings: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    sources: [],
    jobs: [],
    runs: [],
    reader: {
      navigation,
      presentationRevisions: {},
      ...(branchTree ? { branchTree } : {}),
      activeJobs: 0,
      cursor: 0,
      order: order ?? navigation.slice(-5).map((item) => item.id),
      start: Math.max(0, navigation.length - 5),
      total: navigation.length,
      previous: navigation.length > 5 ? navigation[0].id : null,
      next: null,
      latest: navigation.at(-1)?.id ?? null,
      projection: true,
    },
  } as unknown as ReaderDetail;
}

describe('SceneNavigator in-chat branch surfacing', () => {
  test('selectRailMarkIndices prioritizes branched scenes over evenly spaced non-branched scenes', () => {
    const entries = makeNavigation(40);
    const branchTree: Record<string, SceneBranchInfo> = {
      s4: {
        index: 2,
        total: 3,
        prevHeadRevision: 's4a',
        nextHeadRevision: 's4c',
        prevSiblingId: 's4a',
        nextSiblingId: 's4c',
        branchLeafRevision: 's40',
      },
      s17: {
        index: 1,
        total: 2,
        prevHeadRevision: null,
        nextHeadRevision: 's17b',
        prevSiblingId: null,
        nextSiblingId: 's17b',
        branchLeafRevision: 's40',
      },
    };
    const marks = selectRailMarkIndices(entries, 39, 6, branchTree);
    expect(marks).toContain(3); // s4
    expect(marks).toContain(16); // s17
    expect(marks).toContain(39); // active
    expect(marks.length).toBeLessThanOrEqual(6);
  });

  test('selectRailMarkIndices preserves linear spacing when branchTree is empty', () => {
    const entries = makeNavigation(10);
    expect(selectRailMarkIndices(entries, 9, 4, {})).toEqual([0, 3, 6, 9]);
  });

  test('renders linear chat identically without branch filter, badges, or rail branch markers', () => {
    const detail = makeReaderDetail(makeNavigation(3), {});
    const html = renderToStaticMarkup(
      createElement(SceneNavigator, {
        detail,
        reader: { current: null },
        target: 's3',
        onSelect: vi.fn(),
        onSelectBranch: vi.fn(async () => {}),
        onLatest: vi.fn(),
        progressEnabled: false,
        listOpen: true,
        onListOpenChange: vi.fn(),
      })
    );
    expect(html).not.toContain('갈림길만 보기');
    expect(html).not.toContain('scene-list-branch');
    expect(html).not.toContain('scene-mark-branch');
    expect(html).not.toContain('scene-list-continuations');
  });

  test('renders branch filter, inline branch badge/buttons, and rail marker for branched scenes', () => {
    const nav = makeNavigation(8);
    const branchTree: Record<string, SceneBranchInfo> = {
      s2: {
        index: 2,
        total: 3,
        prevHeadRevision: 's2a-leaf',
        nextHeadRevision: 's2c-leaf',
        prevSiblingId: 's2a',
        nextSiblingId: 's2c',
        branchLeafRevision: 's8',
      },
    };
    const detail = makeReaderDetail(nav, branchTree, ['s4', 's5', 's6', 's7', 's8']);
    const html = renderToStaticMarkup(
      createElement(SceneNavigator, {
        detail,
        reader: { current: null },
        target: 's2',
        onSelect: vi.fn(),
        onSelectBranch: vi.fn(async () => {}),
        onLatest: vi.fn(),
        progressEnabled: false,
        listOpen: true,
        onListOpenChange: vi.fn(),
      })
    );
    expect(html).toContain('갈림길만 보기');
    expect(html).toContain('갈림길 2/3');
    expect(html).toContain('2번째 장면 이전 갈림길');
    expect(html).toContain('2번째 장면 다음 갈림길');
    expect(html).toContain('scene-mark-branch');
    expect(html).toContain('2번째 장면, 장면 2 내용, 갈림길 2/3');
  });

  test('disables inline branch controls when branchDisabled is true', () => {
    const nav = makeNavigation(3);
    const branchTree: Record<string, SceneBranchInfo> = {
      s2: {
        index: 2,
        total: 2,
        prevHeadRevision: 's2a',
        nextHeadRevision: null,
        prevSiblingId: 's2a',
        nextSiblingId: null,
        branchLeafRevision: 's3',
      },
    };
    const detail = makeReaderDetail(nav, branchTree);
    const html = renderToStaticMarkup(
      createElement(SceneNavigator, {
        detail,
        reader: { current: null },
        target: 's3',
        onSelect: vi.fn(),
        onSelectBranch: vi.fn(async () => {}),
        branchDisabled: true,
        onLatest: vi.fn(),
        progressEnabled: false,
        listOpen: true,
        onListOpenChange: vi.fn(),
      })
    );
    expect(html).toMatch(/<button[^>]*aria-label="2번째 장면 이전 갈림길"[^>]*disabled=""/u);
  });

  test('surfaces single and multiple hidden continuations on the rewound head row in 장면 목록', () => {
    const nav = makeNavigation(2);
    const singleDetail = makeReaderDetail(nav, {
      s2: {
        index: 1,
        total: 1,
        prevHeadRevision: null,
        nextHeadRevision: null,
        prevSiblingId: null,
        nextSiblingId: null,
        branchLeafRevision: 's3a',
        hiddenChildCount: 1,
        latestChildHeadRevision: 's3a',
        latestChildId: 's3a',
        hiddenChildren: [
          {
            childId: 's3a',
            headRevision: 's3a',
            label: '항구 등대 길',
            createdAt: '2026-01-01T00:00:03Z',
          },
        ],
      },
    });
    const singleHtml = renderToStaticMarkup(
      createElement(SceneNavigator, {
        detail: singleDetail,
        reader: { current: null },
        target: 's2',
        onSelect: vi.fn(),
        onSelectBranch: vi.fn(async () => {}),
        onLatest: vi.fn(),
        progressEnabled: false,
        listOpen: true,
        onListOpenChange: vi.fn(),
      })
    );
    expect(singleHtml).toContain('원래 전개로 돌아가기');
    expect(singleHtml).not.toContain('이전 전개 선택');

    const multiDetail = makeReaderDetail(nav, {
      s2: {
        index: 1,
        total: 1,
        prevHeadRevision: null,
        nextHeadRevision: null,
        prevSiblingId: null,
        nextSiblingId: null,
        branchLeafRevision: 's3b-leaf',
        hiddenChildCount: 2,
        latestChildHeadRevision: 's3b-leaf',
        latestChildId: 's3b',
        hiddenChildren: [
          {
            childId: 's3a',
            headRevision: 's3a-leaf',
            label: '항구 등대 길',
            createdAt: '2026-01-01T00:00:03Z',
          },
          {
            childId: 's3b',
            headRevision: 's3b-leaf',
            label: '주점 안으로 들어가기',
            createdAt: '2026-01-01T00:00:04Z',
          },
        ],
      },
    });
    const multiHtml = renderToStaticMarkup(
      createElement(SceneNavigator, {
        detail: multiDetail,
        reader: { current: null },
        target: 's2',
        onSelect: vi.fn(),
        onSelectBranch: vi.fn(async () => {}),
        onLatest: vi.fn(),
        progressEnabled: false,
        listOpen: true,
        onListOpenChange: vi.fn(),
      })
    );
    expect(multiHtml).toContain('이전 전개 선택 (2)');
    expect(multiHtml).toContain('항구 등대 길');
    expect(multiHtml).toContain('주점 안으로 들어가기');
    expect(multiHtml).toContain('최근');
  });
});

describe('SceneHeader rewound hidden continuation controls', () => {
  const baseProps = {
    leading: createElement('span', null, '장면 1'),
    badges: null,
    representationControl: {
      kind: 'generate' as const,
      label: '번역 생성' as const,
      disabled: true,
    },
    latest: true,
    editorOpen: false,
    pending: '',
    onSelectBranch: vi.fn(async () => {}),
    onAction: vi.fn(async (_name: string, op: () => Promise<unknown>) => {
      await op();
    }),
    onViewTranslation: vi.fn(),
    onSwitchMode: vi.fn(),
  };

  test('keeps single 원래 전개로 돌아가기 button when hiddenChildCount === 1', () => {
    const html = renderToStaticMarkup(
      createElement(SceneHeader, {
        ...baseProps,
        branchInfo: {
          index: 1,
          total: 1,
          prevHeadRevision: null,
          nextHeadRevision: null,
          prevSiblingId: null,
          nextSiblingId: null,
          branchLeafRevision: 's2a',
          hiddenChildCount: 1,
          latestChildHeadRevision: 's2a',
          latestChildId: 's2a',
          hiddenChildren: [
            {
              childId: 's2a',
              headRevision: 's2a',
              label: '등대 경로',
              createdAt: '2026-01-01T00:00:02Z',
            },
          ],
        },
      })
    );
    expect(html).toContain('data-testid="scene-branch-restore"');
    expect(html).toContain('원래 전개로 돌아가기');
    expect(html).not.toContain('이전 전개 선택');
  });

  test('renders ActionMenu continuation picker listing every hidden child when hiddenChildCount > 1', () => {
    const html = renderToStaticMarkup(
      createElement(SceneHeader, {
        ...baseProps,
        branchInfo: {
          index: 1,
          total: 1,
          prevHeadRevision: null,
          nextHeadRevision: null,
          prevSiblingId: null,
          nextSiblingId: null,
          branchLeafRevision: 's2b-leaf',
          hiddenChildCount: 2,
          latestChildHeadRevision: 's2b-leaf',
          latestChildId: 's2b',
          hiddenChildren: [
            {
              childId: 's2a',
              headRevision: 's2a-leaf',
              label: '등대 경로',
              createdAt: '2026-01-01T00:00:02Z',
            },
            {
              childId: 's2b',
              headRevision: 's2b-leaf',
              label: '주점 경로',
              createdAt: '2026-01-01T00:00:03Z',
            },
          ],
        },
      })
    );
    expect(html).toContain('data-testid="scene-branch-restore-picker"');
    expect(html).toContain('이전 전개 선택 (2)');
    expect(html).toContain('등대 경로');
    expect(html).toContain('주점 경로');
    expect(html).toContain('action-menu');
    expect(html).not.toContain('data-testid="scene-branch-restore"');
  });

  test('disables continuation picker when editorOpen is true', () => {
    const html = renderToStaticMarkup(
      createElement(SceneHeader, {
        ...baseProps,
        editorOpen: true,
        branchInfo: {
          index: 1,
          total: 1,
          prevHeadRevision: null,
          nextHeadRevision: null,
          prevSiblingId: null,
          nextSiblingId: null,
          branchLeafRevision: 's2b-leaf',
          hiddenChildCount: 2,
          latestChildHeadRevision: 's2b-leaf',
          latestChildId: 's2b',
          hiddenChildren: [
            {
              childId: 's2a',
              headRevision: 's2a-leaf',
              label: '등대 경로',
              createdAt: '2026-01-01T00:00:02Z',
            },
            {
              childId: 's2b',
              headRevision: 's2b-leaf',
              label: '주점 경로',
              createdAt: '2026-01-01T00:00:03Z',
            },
          ],
        },
      })
    );
    expect(html).toContain('data-testid="scene-branch-restore-picker"');
    expect(html).toMatch(/<button[^>]*data-testid="scene-branch-restore-picker"[^>]*disabled=""/u);
    expect(html).not.toContain('action-menu-body');
  });
});
