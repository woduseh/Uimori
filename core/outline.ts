import {
  OUTLINE_INTENT_MAX,
  OUTLINE_LEVELS,
  OUTLINE_TITLE_MAX,
  OUTLINE_WRITING_ORIGINS,
  type OutlineDetail,
  type OutlineFocus,
  type OutlineLevel,
  type OutlineNode,
  type OutlineProgress,
  type OutlineWriting,
  type OutlineWritingOrigin,
} from '#contracts';

export {
  OUTLINE_INTENT_MAX,
  OUTLINE_LEVELS,
  OUTLINE_TITLE_MAX,
  OUTLINE_WRITING_ORIGINS,
  type OutlineDetail,
  type OutlineFocus,
  type OutlineLevel,
  type OutlineNode,
  type OutlineProgress,
  type OutlineWriting,
  type OutlineWritingOrigin,
};
export const OUTLINE_LEVEL_LABELS: Record<OutlineLevel, string> = {
  theme: '작품 방향과 주제',
  mainStory: '메인 스토리',
  arc: '큰 사건',
  episode: '회차',
  beat: '작은 사건',
};
export const OUTLINE_WRITABLE_LEVELS: readonly OutlineLevel[] = ['episode', 'beat'];
export const outlineLevelIndex = (level: OutlineLevel) => OUTLINE_LEVELS.indexOf(level);
export const outlineParentAllowed = (parent: OutlineLevel | null, child: OutlineLevel) =>
  parent === null || outlineLevelIndex(parent) < outlineLevelIndex(child);

export const outlineWritable = (level: OutlineLevel) => OUTLINE_WRITABLE_LEVELS.includes(level);

export type OutlineTarget = {
  nodeId: string | null;
  expectedRevision: number | null;
  purpose: 'compose' | 'review';
};
export type OutlineHelperContext = {
  target: OutlineTarget;
  brief: import('./transport.js').Json | null;
  sources: { id: string; hash: string; start: number; end: number; total: number; text: string }[];
  partial: boolean;
};

export type OutlineSnapshotNode = {
  id: string;
  level: OutlineLevel;
  title: string;
  intent: string;
  fixed: boolean;
  revision: number;
};
export type OutlineNeighbors = { previous?: OutlineSnapshotNode; next?: OutlineSnapshotNode };
export const OUTLINE_NEIGHBOR_INTENT_MAX = 600;

export type OutlineSnapshot = {
  version: 1;
  focus?: true;
  path: OutlineSnapshotNode[];
  children: OutlineSnapshotNode[];
  written: { id: string; level: OutlineLevel; title: string; sourceRevision: string }[];
  related?: OutlineSnapshotNode[];
  neighbors?: OutlineNeighbors;
  sources?: OutlineWriting[];
  hash: string;
};

export const OUTLINE_CONTRACT =
  'outline is author-side planning, not character knowledge or past canon. path gives upper intent ending at the target unit; children and related are planned sub-units/links, not extra targets; neighbors.previous/next bound where to continue and where to stop. Keep fixed conditions unless explicitly overridden, stay within the current request scope, and preserve RP agency and quiet pacing.';

export const OUTLINE_FOCUS_CONTRACT =
  'outline.focus is true: the target marks where the story currently sits for continuity and pacing; let the user request govern what happens without rushing into neighbors.next.';

export const outlineContract = (outline: Pick<OutlineSnapshot, 'focus'>) =>
  outline.focus ? `${OUTLINE_CONTRACT}\n${OUTLINE_FOCUS_CONTRACT}` : OUTLINE_CONTRACT;

export const outlineSnapshotNode = (
  node: OutlineNode,
  intentMax?: number
): OutlineSnapshotNode => ({
  id: node.id,
  level: node.level,
  title: node.title,
  intent:
    intentMax === undefined || node.intent.length <= intentMax
      ? node.intent
      : `${node.intent.slice(0, intentMax)}…`,
  fixed: node.fixed,
  revision: node.revision,
});

export function outlineTree(nodes: readonly OutlineNode[]): OutlineNode[] {
  const children = new Map<string | null, OutlineNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  for (const list of children.values())
    list.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const ordered: OutlineNode[] = [];
  const walk = (parentId: string | null) => {
    for (const node of children.get(parentId) ?? []) {
      ordered.push(node);
      walk(node.id);
    }
  };
  walk(null);
  return ordered;
}
