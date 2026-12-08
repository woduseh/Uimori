import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { formatNumber } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';

import { LoadingState } from '../../ui/LoadingState.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAction } from '../../lib/useAction.js';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileText,
  Flag,
  GitBranch,
  LoaderCircle,
  Search,
  ListTree,
  Plus,
  Sparkles,
  PenLine,
  ScanText,
  Link2,
  Maximize2,
  X,
  Pin,
  Trash2,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import { outlineEndpoints, type OutlineOperation } from '#contracts';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { tryParseJson } from '../../lib/json.js';
import { queryKeys } from '../../lib/query-client.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon, EditIcon } from '../../ui/ui-icons.js';
import { Dialog } from '../../ui/Dialog.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { Prose } from '../reader/Prose.js';
import { type OutlineHelperRequest } from '../helper/outline-helper.js';
import {
  OUTLINE_LEVELS,
  OUTLINE_INTENT_MAX,
  OUTLINE_TITLE_MAX,
  outlineLevelIndex,
  outlineParentAllowed,
  outlineWritable,
  type OutlineDetail,
  type OutlineLevel,
  type OutlineNode,
  type OutlineSnapshot,
  type OutlineWriting,
} from '../../../core/outline.js';
import type { StoryState } from './useStory.js';
import './outline.css';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import {
  readPersistentDraft,
  removePersistentDraft,
  storageKeys,
  writePersistentDraft,
} from '../../lib/storage-keys.js';
import { EmptyState } from '../../ui/EmptyState.js';
const _ko_prompts_level: Record<string, string> = {
  theme: '작품 방향과 주제',
  mainStory: '메인 스토리',
  arc: '큰 사건',
  episode: '회차',
  beat: '작은 사건',
};
const _ko_reader_outlineContent: Record<string, string> = {
  theme: '작품의 정서와 방향',
  mainStory: '이야기 전체의 흐름',
  arc: '주요 전환과 결과',
  episode: '이번 회차의 사건과 목적',
  beat: '이어질 행동과 반응',
};

type Draft = {
  title: string;
  intent: string;
  revision?: number;
  level: OutlineLevel;
  parentId: string | null;
  relatedIds: string[];
  fixed: boolean;
};
type Brief = { expectedRevision: number; planHash: string; outline: OutlineSnapshot };
type Pending =
  | { kind: 'apply'; body: { idempotencyKey: string; operations: OutlineOperation[] } }
  | {
      kind: 'write';
      nodeId: string;
      commandKey: string;
      commandId?: string;
      commandRequest: {
        request?: string;
        additionalInstruction?: string;
        expectedRevision: number;
        expectedPlanHash: string;
      };
      body: {
        expectedRevision: string | null;
        expectedSettingsRevision: number;
        expectedProfileRevision?: number;
        idempotencyKey: string;
      };
    };
function isPersistentOutlineKey(key: string): boolean {
  return key.includes(':draft:') || key.endsWith(':new');
}
function stored<T>(key: string, fallback: T): T {
  if (isPersistentOutlineKey(key)) {
    const raw = readPersistentDraft(key);
    return (raw ? tryParseJson(raw, fallback) : fallback) as T;
  }
  return (readOptionalJson('session', key, null) ?? fallback) as T;
}
function retain(key: string, value: unknown): boolean {
  if (isPersistentOutlineKey(key)) {
    if (value === null) {
      removePersistentDraft(key);
      return true;
    }
    const serialized = JSON.stringify(value);
    return writePersistentDraft(key, serialized) || readPersistentDraft(key) === serialized;
  }
  if (value === null) {
    removeOptionalStorage('session', key);
    return true;
  }
  return writeOptionalStorage('session', key, JSON.stringify(value));
}
const fromNode = (node: OutlineNode): Draft => ({
  title: node.title,
  intent: node.intent,
  revision: node.revision,
  level: node.level,
  parentId: node.parentId,
  relatedIds: node.relatedIds ?? [],
  fixed: node.fixed,
});
const currentWritings = (node: OutlineNode) =>
  (node.writings ?? []).filter((source) => source.current);
const uniqueSources = (list: OutlineNode[]): OutlineWriting[] => [
  ...new Map(
    list.flatMap((node) => node.writings ?? []).map((source) => [source.sourceRevision, source])
  ).values(),
];
const rejected = (error: unknown) =>
  error instanceof ApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![408, 429].includes(error.status);

const isRevisionConflict = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && error.code === 'REVISION_CONFLICT';

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined) {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function operationsAlreadyApplied(
  operations: readonly OutlineOperation[],
  detail: OutlineDetail
): boolean {
  if (!operations.length) return false;
  const byId = new Map(detail.nodes.map((node) => [node.id, node]));
  return operations.every((op) => {
    if (op.op === 'create') return false;
    const node = byId.get(op.id);
    if (op.op === 'remove') return !node;
    if (!node || node.revision <= op.expectedRevision) return false;
    if (op.op === 'move') return node.position === op.position;
    if (op.title !== undefined && node.title !== op.title) return false;
    if (op.intent !== undefined && node.intent !== op.intent) return false;
    if (op.level !== undefined && node.level !== op.level) return false;
    if (op.fixed !== undefined && node.fixed !== op.fixed) return false;
    if (op.relatedIds !== undefined && !sameStringList(node.relatedIds, op.relatedIds))
      return false;
    return true;
  });
}

export function OutlinePanel({
  state,
  target,
  layout,
  visible,
  onClose,
  onExpand,
  onHelp,
  helperVisible,
  onToggleHelper,
}: {
  state: StoryState;
  target: { nodeId: string; epoch: number } | null;
  layout: 'workspace' | 'sidecar';
  visible: boolean;
  onClose: () => void;
  onExpand: () => void;
  onHelp: (request: OutlineHelperRequest) => void;
  helperVisible: boolean;
  onToggleHelper: () => void;
}) {
  const queryClient = useQueryClient();
  const chatId = state.detail?.chat.id ?? '';
  const prefix = storageKeys.outlineWorkspace(chatId);
  const pendingKey = storageKeys.outlinePending(chatId);
  const outlineQuery = useQuery({
    queryKey: queryKeys.outline(chatId),
    queryFn: ({ signal }) => callEndpoint(outlineEndpoints.readOutline, { chatId }, signal),
    enabled: Boolean(chatId),
    refetchOnWindowFocus: 'always',
  });
  const outline = outlineQuery.data ?? null;
  const loading = outlineQuery.isFetching;
  const loadError = outlineQuery.error ? toUiMessage(outlineQuery.error) : null;
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    stored(`${prefix}:selected`, null)
  );
  const [folded, setFolded] = useState<string[]>(() => stored(`${prefix}:folded`, []));
  const [editing, setEditing] = useState(false);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const writeAction = useAction();
  const busy = writeAction.busy;
  const [pending, setPending] = useState<Pending | null>(() => stored(pendingKey, null));
  const [error, setError] = useState<string | null>(null);
  const [brief, setBrief] = useState<Brief | null>(null);
  const [writing, setWriting] = useState(false);
  const [requestText, setRequestText] = useState('');
  const [previousRequest, setPreviousRequest] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [deleting, setDeleting] = useState<OutlineNode | null>(null);
  const [relatedQuery, setRelatedQuery] = useState('');
  const mounted = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const detailScroll = useRef<HTMLDivElement>(null);
  const nodes = outline?.nodes ?? [];
  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const editingNode =
    editing && editingNodeId ? (nodes.find((node) => node.id === editingNodeId) ?? null) : null;
  const editedNodeDeleted = Boolean(editing && editingNodeId && outline && !editingNode);
  const briefGeneration = useRef(0);
  const currentSelection = useRef(selectedId);
  currentSelection.current = selectedId;
  const disabled = busy || !!pending;
  const draftKey = adding ? `${prefix}:new` : `${prefix}:draft:${editingNodeId ?? selectedId}`;
  const draftDirty = Boolean(
    draft &&
      (adding
        ? draft.title.trim() || draft.intent.trim() || draft.relatedIds.length > 0
        : !editingNode ||
          draft.title !== editingNode.title ||
          draft.intent !== editingNode.intent ||
          draft.level !== editingNode.level ||
          draft.parentId !== editingNode.parentId ||
          draft.fixed !== editingNode.fixed ||
          !sameStringList(draft.relatedIds, editingNode.relatedIds))
  );
  useDirtyGuard(`outline:${chatId}`, (adding || editing) && draftDirty);
  const refetchOutline = outlineQuery.refetch;
  const load = useCallback(async () => {
    if (!chatId) return;
    await refetchOutline();
  }, [chatId, refetchOutline]);
  useEffect(() => {
    heading.current?.focus({ preventScroll: layout === 'sidecar' });
  }, [layout]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const cursor = state.detail?.reader.cursor;
  const previousCursor = useRef(cursor);
  useEffect(() => {
    if (cursor === undefined || !visible || helperVisible) return;
    if (previousCursor.current === cursor) return;
    previousCursor.current = cursor;
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.outline(chatId) },
      { cancelRefetch: false }
    );
  }, [chatId, cursor, visible, helperVisible, queryClient]);
  useEffect(() => {
    if (!outline || (selectedId && outline.nodes.some((node) => node.id === selectedId))) return;
    if (editing && editingNodeId) return;
    setSelectedId(
      outline.nodes.find((node) => node.level === 'episode' || node.level === 'beat')?.id ??
        outline.nodes[0]?.id ??
        null
    );
  }, [outline, selectedId, editing, editingNodeId]);
  useEffect(() => {
    if (!adding && !editing && !helperVisible) heading.current?.focus({ preventScroll: true });
  }, [adding, editing, helperVisible]);
  const choose = useCallback(
    (id: string) => {
      briefGeneration.current++;
      setSelectedId(id);
      retain(`${prefix}:selected`, id);
      setEditing(false);
      setEditingNodeId(null);
      setAdding(false);
      setDraft(null);
      setWriting(false);
      setPreviewing(false);
      setBrief(null);
      setError(null);
      detailScroll.current?.scrollTo({ top: 0 });
    },
    [prefix]
  );
  const handledTarget = useRef(0);
  useEffect(() => {
    if (!outline || !target || handledTarget.current === target.epoch) return;
    const node = outline.nodes.find((item) => item.id === target.nodeId);
    if (!node) return;
    handledTarget.current = target.epoch;
    const ancestors: string[] = [];
    for (let parent = node.parentId; parent; ) {
      ancestors.push(parent);
      parent = outline.nodes.find((item) => item.id === parent)?.parentId ?? null;
    }
    if (ancestors.some((id) => folded.includes(id))) {
      const next = folded.filter((id) => !ancestors.includes(id));
      setFolded(next);
      retain(`${prefix}:folded`, next);
    }
    if (selectedId !== node.id) choose(node.id);
  }, [outline, target, folded, prefix, selectedId, choose]);
  function changeDraft(next: Draft) {
    setDraft(next);
    if (!retain(draftKey, next)) {
      setError('초안은 이 화면에 유지돼요. 브라우저 저장 공간을 확인해 주세요.');
    }
  }
  function edit() {
    if (!selected) return;
    briefGeneration.current++;
    setEditingNodeId(selected.id);
    setDraft(stored(`${prefix}:draft:${selected.id}`, fromNode(selected)));
    setAdding(false);
    setEditing(true);
    setWriting(false);
  }
  function add(parent: OutlineNode | null = null) {
    briefGeneration.current++;
    const level = parent ? OUTLINE_LEVELS[OUTLINE_LEVELS.indexOf(parent.level) + 1] : 'episode';
    if (!level) return;
    const fresh: Draft = {
      title: '',
      intent: '',
      level,
      parentId: parent?.id ?? null,
      relatedIds: [],
      fixed: false,
    };
    const saved = stored<Draft>(`${prefix}:new`, fresh);
    setEditingNodeId(null);
    setDraft(saved.parentId === fresh.parentId && saved.level === fresh.level ? saved : fresh);
    setAdding(true);
    setEditing(false);
    setWriting(false);
    setError(null);
  }
  function remember(value: Pending | null, key: string, initial = false) {
    const existing = stored<Pending | null>(pendingKey, null);
    if (existing ? existing.body.idempotencyKey !== key : !initial) return false;
    retain(pendingKey, value);
    if (mounted.current) setPending(value);
    return true;
  }
  async function send(operation: Pending) {
    await writeAction.run(async () => {
      setError(null);
      let recovered = false;
      try {
        const saved = stored<Pending | null>(pendingKey, null);
        if (saved?.body.idempotencyKey === operation.body.idempotencyKey) {
          operation = saved;
          recovered = true;
        }
        if (!remember(operation, operation.body.idempotencyKey, true)) return;
        if (operation.kind === 'apply') {
          const result = await callEndpoint(outlineEndpoints.apply, {
            chatId,
            ...operation.body,
          });
          if (
            stored<Pending | null>(pendingKey, null)?.body.idempotencyKey !==
            operation.body.idempotencyKey
          )
            return;
          if (mounted.current) {
            await queryClient.cancelQueries({ queryKey: queryKeys.outline(chatId) });
            queryClient.setQueryData(queryKeys.outline(chatId), result.detail);
            for (const item of operation.body.operations)
              if (
                item.op === 'remove' ||
                (item.op === 'update' && (item.title !== undefined || item.intent !== undefined))
              )
                retain(`${prefix}:draft:${item.id}`, null);
            if (result.created.length) {
              retain(`${prefix}:new`, null);
              if (editingNodeId) retain(`${prefix}:draft:${editingNodeId}`, null);
              choose(result.created[0].id);
            } else {
              setEditing(false);
              setEditingNodeId(null);
              setAdding(false);
              setDraft(null);
              setBrief(null);
            }
          }
        } else {
          let commandId = operation.commandId;
          if (!commandId) {
            const command = await callEndpoint(outlineEndpoints.createSceneCommand, {
              nodeId: operation.nodeId,
              idempotencyKey: operation.commandKey,
              ...operation.commandRequest,
            });
            commandId = command.id;
            operation = { ...operation, commandId };
            if (!remember(operation, operation.body.idempotencyKey)) return;
          }
          await callEndpoint(outlineEndpoints.runSceneCommand, {
            commandId,
            ...operation.body,
          });
        }
        if (!remember(null, operation.body.idempotencyKey)) return;
        if (operation.kind === 'write' && mounted.current) {
          retain(`${prefix}:additional-instruction:${operation.nodeId}`, null);
          void queryClient.invalidateQueries({ queryKey: queryKeys.outlinePrefix });
          void queryClient.invalidateQueries({ queryKey: queryKeys.outlineFocusPrefix });
          await state.refresh(chatId);
          if (mounted.current && layout === 'workspace') onClose();
          else if (mounted.current) {
            setWriting(false);
            setBrief(null);
            setRequestText('');
          }
        }
      } catch (cause) {
        if (operation.kind === 'apply' && recovered && isRevisionConflict(cause)) {
          try {
            const latest = await callEndpoint(outlineEndpoints.readOutline, { chatId });
            if (
              stored<Pending | null>(pendingKey, null)?.body.idempotencyKey !==
              operation.body.idempotencyKey
            )
              return;
            if (mounted.current) {
              await queryClient.cancelQueries({ queryKey: queryKeys.outline(chatId) });
              queryClient.setQueryData(queryKeys.outline(chatId), latest);
            }
            remember(null, operation.body.idempotencyKey);
            if (operationsAlreadyApplied(operation.body.operations, latest)) {
              for (const item of operation.body.operations)
                if (
                  item.op === 'remove' ||
                  (item.op === 'update' && (item.title !== undefined || item.intent !== undefined))
                )
                  retain(`${prefix}:draft:${item.id}`, null);
              if (mounted.current) {
                setEditing(false);
                setEditingNodeId(null);
                setAdding(false);
                setDraft(null);
                setBrief(null);
              }
              return;
            }
            if (mounted.current) setError(toUiMessage(cause));
            return;
          } catch {}
        }
        if (!recovered && rejected(cause)) {
          remember(null, operation.body.idempotencyKey);
          if (mounted.current) await load();
        }
        if (mounted.current) setError(toUiMessage(cause));
      }
    });
  }
  const apply = (operations: OutlineOperation[]) => {
    if (disabled) return;
    void send({
      kind: 'apply',
      body: { idempotencyKey: crypto.randomUUID(), operations },
    });
  };
  async function prepareWriting(previewOnly = false) {
    if (!selected) return;
    setError(null);
    const generation = ++briefGeneration.current;
    try {
      const next = (await callEndpoint(outlineEndpoints.readBrief, {
        nodeId: selected.id,
      })) as unknown as Brief;
      if (
        !mounted.current ||
        currentSelection.current !== selected.id ||
        generation !== briefGeneration.current
      )
        return;
      setBrief(next);
      setPreviewing(previewOnly);
      setWriting(!previewOnly);
      setEditing(false);
      setEditingNodeId(null);
      setAdding(false);
      setRequestText(stored(`${prefix}:additional-instruction:${selected.id}`, ''));
      setPreviousRequest(stored(`${prefix}:request:${selected.id}`, ''));
    } catch (cause) {
      if (mounted.current) setError(toUiMessage(cause));
    }
  }
  function writeUnit() {
    if (!selected || !brief || !state.detail || disabled) return;
    void send({
      kind: 'write',
      nodeId: selected.id,
      commandKey: crypto.randomUUID(),
      commandRequest: {
        additionalInstruction: requestText,
        expectedRevision: brief.expectedRevision,
        expectedPlanHash: brief.planHash,
      },
      body: {
        expectedRevision: state.detail.chat.headRevision,
        expectedSettingsRevision: state.detail.chat.settingsRevision,
        ...(state.detail.profile ? { expectedProfileRevision: state.detail.profile.revision } : {}),
        idempotencyKey: crypto.randomUUID(),
      },
    });
  }
  function moveSelected(direction: -1 | 1) {
    if (!selected) return;
    const siblings = nodes.filter((node) => node.parentId === selected.parentId);
    const index = siblings.findIndex((node) => node.id === selected.id),
      next = index + direction;
    if (next < 0 || next >= siblings.length) return;
    [siblings[index], siblings[next]] = [siblings[next], siblings[index]];
    apply(
      siblings.flatMap((node, position) =>
        position === node.position
          ? []
          : [{ op: 'move', id: node.id, expectedRevision: node.revision, position }]
      )
    );
  }
  async function changeFocus(nodeId: string | null) {
    if (disabled) return;
    await writeAction.run(async () => {
      setError(null);
      try {
        await callEndpoint(outlineEndpoints.setFocus, { chatId, nodeId });
        void queryClient.invalidateQueries({ queryKey: queryKeys.outlinePrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.outlineFocusPrefix });
      } catch (cause) {
        if (mounted.current) setError(toUiMessage(cause));
      }
    });
  }
  function saveDraft(current: Draft) {
    if (adding || editedNodeDeleted) {
      const parentExists =
        current.parentId === null || nodes.some((node) => node.id === current.parentId);
      apply([
        {
          op: 'create',
          level: current.level,
          parentId: parentExists ? current.parentId : null,
          title: current.title,
          intent: current.intent,
          relatedIds: current.relatedIds.filter((id) => nodes.some((node) => node.id === id)),
        },
      ]);
      return;
    }
    const targetNode = editingNode ?? selected;
    if (!targetNode || (editingNodeId && targetNode.id !== editingNodeId)) {
      setError('편집하던 플롯 항목을 찾을 수 없어요. 새 플롯으로 저장하거나 창을 닫아 주세요.');
      return;
    }
    const expectedRevision = current.revision ?? targetNode.revision;
    const update: Extract<OutlineOperation, { op: 'update' }> = {
      op: 'update',
      id: targetNode.id,
      expectedRevision,
      title: current.title,
      intent: current.intent,
      relatedIds: current.relatedIds,
      fixed: current.fixed,
      ...(current.level !== targetNode.level ? { level: current.level } : {}),
    };
    if (current.parentId === targetNode.parentId) {
      apply([update]);
      return;
    }
    const position =
      Math.max(
        -1,
        ...nodes.filter((node) => node.parentId === current.parentId).map((node) => node.position)
      ) + 1;
    const move = { op: 'move' as const, id: targetNode.id, parentId: current.parentId, position };
    const moveFirst = outlineLevelIndex(current.level) < outlineLevelIndex(targetNode.level);
    apply(
      moveFirst
        ? [
            { ...move, expectedRevision },
            { ...update, expectedRevision: expectedRevision + 1 },
          ]
        : [update, { ...move, expectedRevision: expectedRevision + 1 }]
    );
  }
  function help(purpose: 'compose' | 'review', node: OutlineNode | null = selected) {
    onHelp({
      key: crypto.randomUUID(),
      scope: { kind: 'chat', chatId },
      target: { nodeId: node?.id ?? null, expectedRevision: node?.revision ?? null, purpose },
      title: node?.title ?? '새 이야기 플롯',
      text:
        purpose === 'review'
          ? '선택한 현재 플롯과 연결된 원문을 비교해 주세요. 반영된 내용, 근거가 약한 부분, 차이와 수정 방향을 원문 근거로 알려 주세요. 아직 수정하지 마세요.'
          : node
            ? '선택한 플롯의 방향과 유지할 조건을 보존하면서 필요한 하위 사건을 상세화해 주세요. 기존 원문은 바꾸지 말고 플롯만 저장해 주세요.'
            : '이 채팅의 작품과 현재 요청에 맞게 플롯을 시작해 주세요. 먼 부분은 큰 방향을 정하고 가까운 회차부터 상세화해 주세요. 본문은 아직 쓰지 마세요.',
    });
  }
  const treeIndex = useMemo(() => {
    const childrenByParent = new Map<string | null, OutlineNode[]>();
    for (const node of nodes) {
      const list = childrenByParent.get(node.parentId);
      if (list) list.push(node);
      else childrenByParent.set(node.parentId, [node]);
    }
    const descendantsById = new Map<string, OutlineNode[]>();
    const collectDescendants = (id: string): OutlineNode[] => {
      const cached = descendantsById.get(id);
      if (cached) return cached;
      const list: OutlineNode[] = [];
      for (const child of childrenByParent.get(id) ?? []) {
        list.push(child, ...collectDescendants(child.id));
      }
      descendantsById.set(id, list);
      return list;
    };
    const writtenIds = new Set<string>();
    const computeWritten = (node: OutlineNode): boolean => {
      if (currentWritings(node).length > 0) {
        writtenIds.add(node.id);
        return true;
      }
      let any = false;
      for (const child of childrenByParent.get(node.id) ?? []) {
        if (computeWritten(child)) any = true;
      }
      if (any) writtenIds.add(node.id);
      return any;
    };
    for (const node of nodes) {
      collectDescendants(node.id);
      computeWritten(node);
    }
    const progress = new Map<string, { count: number; total: number }>();
    const isWritingUnit = (level: OutlineLevel) => level === 'episode' || level === 'beat';
    for (const node of nodes) {
      if (isWritingUnit(node.level)) continue;
      const units = (childrenByParent.get(node.id) ?? []).filter((item) =>
        isWritingUnit(item.level)
      );
      if (units.length) {
        progress.set(node.id, {
          count: units.filter((item) => writtenIds.has(item.id)).length,
          total: units.length,
        });
      }
    }
    return { childrenByParent, descendantsById, writtenIds, progress };
  }, [nodes]);

  function tree(parentId: string | null, depth = 0): React.ReactNode {
    const childrenList = treeIndex.childrenByParent.get(parentId) ?? [];
    return (
      <ul className={depth ? 'outline-children' : 'outline-tree'}>
        {childrenList.map((node) => {
          const children = (treeIndex.childrenByParent.get(node.id)?.length ?? 0) > 0,
            collapsed = folded.includes(node.id);
          return (
            <li
              key={node.id}
              className={`outline-entry ${selectedId === node.id ? 'is-selected' : ''}`}
              data-node-id={node.id}
            >
              <div className="outline-row">
                {children ? (
                  <button
                    type="button"
                    className="outline-fold"
                    aria-label={`${node.title} ${String(collapsed) === 'true' ? '펼치기' : '접기'}`}
                    aria-expanded={!collapsed}
                    onClick={() => {
                      const next = collapsed
                        ? folded.filter((id) => id !== node.id)
                        : [...folded, node.id];
                      setFolded(next);
                      retain(`${prefix}:folded`, next);
                    }}
                  >
                    {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </button>
                ) : (
                  <span className="outline-leaf" />
                )}
                <button
                  type="button"
                  className="outline-node-button"
                  aria-current={selectedId === node.id ? 'true' : undefined}
                  onClick={() => choose(node.id)}
                >
                  <span className="outline-node-head">
                    <span className="outline-node-kind">
                      {_ko_prompts_level[node.level] ?? node.level}
                    </span>
                    <span className="outline-node-mark">
                      {treeIndex.progress.has(node.id) && (
                        <small
                          className="outline-node-progress"
                          aria-label={`${treeIndex.progress.get(node.id)!?.['total'] ?? ''}개 중 ${treeIndex.progress.get(node.id)!?.['count'] ?? ''}개 작성`}
                        >
                          {formatNumber(treeIndex.progress.get(node.id)!.count)}/
                          {formatNumber(treeIndex.progress.get(node.id)!.total)}
                        </small>
                      )}
                      {outline?.focusId === node.id && <Flag size={12} aria-label={'진행 중'} />}
                      {node.fixed && <Pin size={12} aria-label={'유지할 조건'} />}
                      {node.progress.state === 'writing' ? (
                        <LoaderCircle
                          size={12}
                          className="activity-spinner"
                          aria-label={'집필 중'}
                        />
                      ) : node.progress.state === 'failed' ? (
                        <CircleAlert
                          size={12}
                          className="outline-node-alert"
                          aria-label={'마지막 집필 실패'}
                        />
                      ) : (
                        !!currentWritings(node).length && (
                          <FileText size={12} aria-label={'원문 있음'} />
                        )
                      )}
                    </span>
                  </span>
                  <span className="outline-title">{node.title}</span>
                </button>
              </div>
              {children && !collapsed && tree(node.id, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }
  const ownSources = selected ? currentWritings(selected) : [];
  const descendants = (id: string): OutlineNode[] => treeIndex.descendantsById.get(id) ?? [];
  const lower = selected ? descendants(selected.id) : [];
  const allSources = uniqueSources([...(selected ? [selected] : []), ...lower]);
  const sources = allSources.filter((source) => source.current);
  const writtenHere = (node: OutlineNode) => treeIndex.writtenIds.has(node.id);
  const nextUnit =
    selected && outlineWritable(selected.level) && sources.length
      ? nodes
          .slice(nodes.findIndex((node) => node.id === selected.id) + 1)
          .find((node) => node.level === selected.level && !writtenHere(node))
      : undefined;
  const editingDescendants = editing && selected ? new Set(lower.map((node) => node.id)) : null;
  const editingChildLevels =
    editing && selected
      ? nodes.filter((node) => node.parentId === selected.id).map((node) => node.level)
      : [];
  const relatedChoices = nodes
    .filter((node) => node.id !== selectedId || adding)
    .filter((node) => node.title.toLowerCase().includes(relatedQuery.trim().toLowerCase()));
  return (
    <section className={`outline-panel outline-panel-${layout}`} aria-label={'플롯'}>
      <header className="outline-workspace-header">
        <div className="outline-workspace-title">
          <ListTree size={20} />
          <div>
            <h2 ref={heading} tabIndex={-1}>
              {'플롯'}
            </h2>
            {layout === 'workspace' && <p>{state.detail?.chat.title}</p>}
          </div>
        </div>
        <div className="outline-header-actions">
          {layout === 'sidecar' ? (
            <IconButton label={'플롯 크게 보기'} icon={Maximize2} onClick={onExpand} />
          ) : (
            <>
              <IconButton
                icon={Sparkles}
                size={18}
                label={'도우미'}
                className={`secondary outline-helper-toggle ${helperVisible ? 'is-active' : ''}`}
                onClick={onToggleHelper}
              />
              <IconButton label={'플롯 닫기'} icon={X} onClick={onClose} />
            </>
          )}
        </div>
      </header>
      {outline && <DismissibleError error={error} onDismiss={() => setError(null)} />}
      {outline && loadError && (
        <LoadingState
          presentation="inline"
          loading={loading}
          error={loadError}
          label={'플롯을 불러오는 중이에요…'}
          onRetry={() => void load()}
        />
      )}
      {pending && !busy && (
        <div className="outline-pending" role="status">
          <p>{'접수 결과를 아직 확인하지 못했어요. 입력은 보관했어요.'}</p>
          <button type="button" onClick={() => void send(pending)}>
            {'요청 결과 확인'}
          </button>
        </div>
      )}
      {!outline && (
        <LoadingState
          presentation="region"
          loading={loading || !loadError}
          error={loadError}
          label={'플롯을 불러오는 중이에요…'}
          onRetry={() => void load()}
        />
      )}
      {outline && !nodes.length && !adding ? (
        <EmptyState
          size="page"
          className="outline-welcome"
          icon={GitBranch}
          headingLevel={3}
          title={'아직 플롯이 없어요.'}
          actions={
            <>
              <button type="button" className="primary" onClick={() => help('compose', null)}>
                <Sparkles size={18} aria-hidden="true" />
                {'도우미와 플롯 시작'}
              </button>
              <button type="button" className="secondary" onClick={() => add()}>
                <Plus size={18} aria-hidden="true" />
                {'직접 추가'}
              </button>
            </>
          }
        />
      ) : (
        outline && (
          <div className="outline-workspace-body">
            <nav className="outline-navigation" aria-label={'플롯 목록'}>
              <div className="outline-navigation-head">
                <span>
                  {'플롯'}
                  <small>{formatNumber(nodes.length)}</small>
                </span>
                <IconButton
                  label={'플롯 추가'}
                  icon={Plus}
                  disabled={disabled}
                  onClick={() => add()}
                />
              </div>
              <div className="outline-tree-scroll">{tree(null)}</div>
            </nav>
            <div className="outline-detail" ref={detailScroll}>
              <div className="outline-mobile-select">
                <label>
                  {'현재 플롯'}
                  <select value={selectedId ?? ''} onChange={(event) => choose(event.target.value)}>
                    <option value="" disabled>
                      {'플롯 선택'}
                    </option>
                    {nodes.map((node) => (
                      <option key={node.id} value={node.id}>
                        {_ko_prompts_level[node.level] ?? node.level}: {node.title}
                      </option>
                    ))}
                  </select>
                </label>
                <IconButton
                  label={'플롯 추가'}
                  icon={Plus}
                  disabled={disabled}
                  onClick={() => add()}
                />
              </div>
              {(adding || editing) && draft ? (
                <form
                  className="outline-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!draft.title.trim()) return;
                    saveDraft(draft);
                  }}
                >
                  <div className="outline-section-heading">
                    <h3>{adding ? '새로운 플롯' : selected?.title}</h3>
                  </div>
                  {(adding || editing) && (
                    <div className="outline-form-pair">
                      <label>
                        {'수준'}
                        <select
                          disabled={disabled}
                          value={draft.level}
                          onChange={(event) =>
                            changeDraft({ ...draft, level: event.target.value as OutlineLevel })
                          }
                        >
                          {OUTLINE_LEVELS.filter(
                            (level) =>
                              outlineParentAllowed(
                                nodes.find((node) => node.id === draft.parentId)?.level ?? null,
                                level
                              ) &&
                              editingChildLevels.every((child) =>
                                outlineParentAllowed(level, child)
                              )
                          ).map((level) => (
                            <option key={level} value={level}>
                              {_ko_prompts_level[level] ?? level}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {'상위 플롯'}
                        <select
                          disabled={disabled}
                          value={draft.parentId ?? ''}
                          onChange={(event) => {
                            const parent = nodes.find((node) => node.id === event.target.value);
                            changeDraft({
                              ...draft,
                              parentId: parent?.id ?? null,
                              level: outlineParentAllowed(parent?.level ?? null, draft.level)
                                ? draft.level
                                : OUTLINE_LEVELS[OUTLINE_LEVELS.indexOf(parent!.level) + 1],
                            });
                          }}
                        >
                          <option value="">{'연결된 플롯 없음'}</option>
                          {nodes
                            .filter((node) =>
                              editingDescendants
                                ? node.id !== selectedId &&
                                  !editingDescendants.has(node.id) &&
                                  outlineParentAllowed(node.level, draft.level)
                                : node.level !== 'beat'
                            )
                            .map((node) => (
                              <option key={node.id} value={node.id}>
                                {node.title}
                              </option>
                            ))}
                        </select>
                      </label>
                    </div>
                  )}
                  <label>
                    {'이름'}
                    <input
                      autoComplete="off"
                      required
                      maxLength={OUTLINE_TITLE_MAX}
                      value={draft.title}
                      disabled={disabled}
                      onChange={(event) => changeDraft({ ...draft, title: event.target.value })}
                    />
                  </label>
                  <label>
                    {_ko_reader_outlineContent[draft.level] ?? draft.level}
                    <textarea
                      rows={9}
                      maxLength={OUTLINE_INTENT_MAX}
                      value={draft.intent}
                      disabled={disabled}
                      onChange={(event) => changeDraft({ ...draft, intent: event.target.value })}
                    />
                  </label>
                  <details className="outline-reference-picker">
                    <summary>
                      <Link2 size={16} />
                      {'함께 참고할 플롯'}
                      <small>{formatNumber(draft.relatedIds.length)}</small>
                    </summary>
                    <label className="outline-related-search">
                      <Search size={16} aria-hidden="true" />
                      <input
                        type="search"
                        aria-label={'플롯 검색'}
                        placeholder={'플롯 검색'}
                        value={relatedQuery}
                        onChange={(event) => setRelatedQuery(event.target.value)}
                      />
                    </label>
                    {!relatedChoices.length && <p>{'검색 결과가 없어요.'}</p>}
                    {relatedChoices.map((node) => (
                      <label key={node.id}>
                        <SelectionCheckbox
                          disabled={disabled}
                          checked={draft.relatedIds.includes(node.id)}
                          onChange={(event) =>
                            changeDraft({
                              ...draft,
                              relatedIds: event.target.checked
                                ? [...draft.relatedIds, node.id]
                                : draft.relatedIds.filter((id) => id !== node.id),
                            })
                          }
                        />
                        <span>
                          {node.title}
                          <small>{_ko_prompts_level[node.level] ?? node.level}</small>
                        </span>
                      </label>
                    ))}
                  </details>
                  {!adding && (
                    <label className="outline-keep">
                      <SelectionCheckbox
                        checked={draft.fixed}
                        disabled={disabled}
                        onChange={(event) => changeDraft({ ...draft, fixed: event.target.checked })}
                      />
                      <span>{'상세화할 때 유지하도록 요청'}</span>
                    </label>
                  )}
                  {editedNodeDeleted && (
                    <div className="outline-conflict" role="alert">
                      <p>
                        {
                          '편집 중이던 플롯 항목이 외부에서 삭제됐어요. 작성 중인 내용을 새 플롯으로 저장하거나 초안을 닫을 수 있어요.'
                        }
                      </p>
                    </div>
                  )}
                  {editing && editingNode && draft.revision !== editingNode.revision && (
                    <div className="outline-conflict" role="status">
                      <p>{'플롯이 바뀌었어요.'}</p>
                      <details>
                        <summary>{'현재 저장된 플롯 보기'}</summary>
                        <p>{editingNode.intent}</p>
                      </details>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => changeDraft(fromNode(editingNode))}
                      >
                        {'최신 내용 불러오기'}
                      </button>
                    </div>
                  )}
                  <div className="outline-form-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => {
                        if (draftDirty) {
                          setConfirmDiscardOpen(true);
                          return;
                        }
                        if (adding) retain(`${prefix}:new`, null);
                        setAdding(false);
                        setEditing(false);
                        setEditingNodeId(null);
                        setDraft(null);
                      }}
                    >
                      {'닫기'}
                    </button>
                    <button
                      type="submit"
                      className="primary"
                      disabled={disabled || !draft.title.trim()}
                    >
                      {' '}
                      {adding ? '추가' : editedNodeDeleted ? '새 플롯으로 저장' : '저장'}
                    </button>
                  </div>
                </form>
              ) : selected ? (
                <>
                  <div className="outline-detail-heading">
                    <div>
                      <span className="outline-eyebrow">
                        {_ko_prompts_level[selected.level] ?? selected.level}
                      </span>
                      <h3>{selected.title}</h3>
                    </div>
                    <ActionMenu label={'플롯 관리'}>
                      <div className="action-menu-group">
                        <button type="button" disabled={disabled} onClick={edit}>
                          <EditIcon size={16} />
                          {'플롯 수정'}
                        </button>
                        {selected.level !== 'beat' && (
                          <button type="button" disabled={disabled} onClick={() => add(selected)}>
                            <Plus size={16} />
                            {'하위 플롯 추가'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() =>
                            apply([
                              {
                                op: 'update',
                                id: selected.id,
                                expectedRevision: selected.revision,
                                fixed: !selected.fixed,
                              },
                            ])
                          }
                        >
                          <Pin size={16} />
                          {selected.fixed ? '유지 조건 해제' : '유지할 조건으로 지정'}
                        </button>
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() =>
                            void changeFocus(outline.focusId === selected.id ? null : selected.id)
                          }
                        >
                          <Flag size={16} />
                          {outline.focusId === selected.id ? '진행 중 해제' : '진행 중으로 지정'}
                        </button>
                      </div>
                      <div className="action-menu-group">
                        <button type="button" disabled={disabled} onClick={() => moveSelected(-1)}>
                          <ArrowUp size={16} />
                          {'위로 이동'}
                        </button>
                        <button type="button" disabled={disabled} onClick={() => moveSelected(1)}>
                          <ArrowDown size={16} />
                          {'아래로 이동'}
                        </button>
                      </div>
                      <div className="action-menu-group">
                        <button
                          className="danger"
                          type="button"
                          aria-haspopup="dialog"
                          disabled={disabled || allSources.length > 0}
                          onClick={() => setDeleting(selected)}
                        >
                          <Trash2 size={16} />
                          {'플롯 삭제'}
                        </button>
                      </div>
                    </ActionMenu>
                  </div>
                  <div className="outline-status-line">
                    {outline.focusId === selected.id && (
                      <span>
                        <Flag size={14} />
                        {'진행 중'}
                      </span>
                    )}
                    {selected.fixed && (
                      <span>
                        <Pin size={14} />
                        {'유지할 조건'}
                      </span>
                    )}
                    <span>
                      <FileText size={14} />
                      {ownSources.length
                        ? `원문 ${`${formatNumber(Number(ownSources.length))}개 연결`}`
                        : selected.progress.state === 'writing'
                          ? '집필 중'
                          : selected.progress.state === 'scheduled'
                            ? '집필 예약'
                            : '아직 원문이 없어요'}
                    </span>
                    {(selected.progress.state === 'failed' ||
                      selected.progress.state === 'cancelled') && (
                      <span className="outline-status-alert">
                        <CircleAlert size={14} />
                        {selected.progress.state === 'failed'
                          ? '마지막 집필 실패'
                          : '집필 예약 취소됨'}
                      </span>
                    )}
                    {allSources.length > sources.length && (
                      <span>
                        <GitBranch size={14} />
                        {`다른 분기 원문 ${`${formatNumber(Number(allSources.length - sources.length))}개`}`}
                      </span>
                    )}
                    {lower.length > 0 && (
                      <span>
                        {`하위 ${formatNumber(Number(lower.length))}개 중 ${formatNumber(Number(lower.filter((node) => currentWritings(node).length).length))}개에 원문 연결`}
                      </span>
                    )}
                  </div>
                  <div className="outline-primary-actions">
                    <button type="button" className="secondary" disabled={disabled} onClick={edit}>
                      <EditIcon size={18} />
                      {'편집'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={disabled}
                      onClick={() => help('compose')}
                    >
                      <Sparkles size={18} />
                      {'상세화'}
                    </button>
                    {outlineWritable(selected.level) && (
                      <button
                        type="button"
                        className="primary"
                        disabled={disabled || !!state.active}
                        onClick={() => void prepareWriting()}
                      >
                        <PenLine size={18} />
                        {sources.length ? '이어 쓰기' : '집필하기'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary"
                      disabled={disabled || !sources.length}
                      onClick={() => help('review')}
                    >
                      <ScanText size={18} />
                      {'원문과 점검'}
                    </button>
                    {nextUnit && (
                      <button
                        type="button"
                        className="secondary outline-next-unit"
                        onClick={() => choose(nextUnit.id)}
                      >
                        {`다음: ${nextUnit.title}`}
                        <ChevronRight size={18} />
                      </button>
                    )}
                  </div>
                  <article className="outline-intent-card">
                    {selected.intent ? (
                      <Prose text={selected.intent} />
                    ) : (
                      <p className="muted">{'아직 내용이 없어요.'}</p>
                    )}
                  </article>
                  {!!selected.relatedIds?.length && (
                    <details className="outline-related-list">
                      <summary>
                        <Link2 size={16} />
                        {'함께 참고할 플롯'}
                      </summary>
                      {selected.relatedIds.map((id) => {
                        const node = nodes.find((item) => item.id === id);
                        return node ? (
                          <button
                            type="button"
                            key={id}
                            className="secondary"
                            onClick={() => choose(id)}
                          >
                            {node.title}
                            <ChevronRight size={14} />
                          </button>
                        ) : null;
                      })}
                    </details>
                  )}
                  {writing && brief && (
                    <form
                      className="outline-writing-card"
                      onSubmit={(event) => {
                        event.preventDefault();
                        writeUnit();
                      }}
                    >
                      <div className="outline-card-heading">
                        <strong>
                          <PenLine size={16} />
                          {'이번 집필'}
                        </strong>
                        <IconButton
                          label={'집필 준비 닫기'}
                          icon={X}
                          onClick={() => setWriting(false)}
                        />
                      </div>
                      <label>
                        {'이번 추가 지시와 멈출 지점 (선택)'}
                        <textarea
                          rows={5}
                          maxLength={OUTLINE_INTENT_MAX}
                          value={requestText}
                          disabled={disabled}
                          onChange={(event) => {
                            setRequestText(event.target.value);
                            retain(
                              `${prefix}:additional-instruction:${selected.id}`,
                              event.target.value
                            );
                          }}
                        />
                      </label>
                      {previousRequest && (
                        <details className="outline-reference-picker">
                          <summary>{'이전 집필 요청'}</summary>
                          <textarea
                            aria-label={'이전 집필 요청 초안'}
                            rows={5}
                            value={previousRequest}
                            readOnly
                          />
                          <button
                            type="button"
                            className="secondary"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(previousRequest);
                              } catch {
                                setError(
                                  '초안을 복사하지 못했어요. 초안 내용을 선택해 복사해 주세요.'
                                );
                              }
                            }}
                          >
                            {'이전 초안 복사'}
                          </button>
                        </details>
                      )}
                      <div className="outline-form-actions">
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setPreviewing(!previewing)}
                        >
                          {`입력 컨텍스트 ${String(previewing) === 'true' ? '접기' : '미리보기'}`}
                        </button>
                        <button
                          type="submit"
                          className="primary"
                          disabled={disabled || !!state.active}
                        >
                          {'집필 시작'}
                        </button>
                      </div>
                    </form>
                  )}
                  {!writing && (
                    <button
                      type="button"
                      className="outline-preview-link"
                      aria-expanded={previewing}
                      onClick={() =>
                        previewing ? setPreviewing(false) : void prepareWriting(true)
                      }
                    >
                      <BookOpen size={16} />
                      {previewing
                        ? `입력 컨텍스트 ${String(true) === 'true' ? '접기' : '미리보기'}`
                        : '이번 플롯의 입력 컨텍스트 보기'}
                    </button>
                  )}
                  {previewing && brief && (
                    <section className="outline-brief">
                      <h4>{'이번 집필에 함께 들어가는 플롯'}</h4>
                      {(
                        [
                          ['상위 플롯과 현재 항목', brief.outline.path],
                          ['하위 사건', brief.outline.children],
                          ['관련 계획', brief.outline.related ?? []],
                          [
                            '앞뒤 단위',
                            [
                              brief.outline.neighbors?.previous && {
                                ...brief.outline.neighbors.previous,
                                title: `이전: ${brief.outline.neighbors.previous.title}`,
                              },
                              brief.outline.neighbors?.next && {
                                ...brief.outline.neighbors.next,
                                title: `다음: ${brief.outline.neighbors.next.title}`,
                              },
                            ].filter((node) => !!node),
                          ],
                        ] as [string, OutlineSnapshot['path']][]
                      )
                        .filter(([, items]) => items.length > 0)
                        .map(([title, items]) => (
                          <div key={title}>
                            <h5>{title}</h5>
                            {items.map((node) => (
                              <details key={node.id}>
                                <summary>
                                  {node.title}
                                  {node.fixed ? ', 유지 조건' : ''}
                                </summary>
                                <p>{node.intent || '아직 내용이 없어요.'}</p>
                              </details>
                            ))}
                          </div>
                        ))}
                      <p>
                        {`연결된 원문 ${formatNumber(brief.outline.sources?.length ?? 0)}개, 아직 쓰지 않은 플롯은 예정된 계획으로만 전달해요.`}
                      </p>
                    </section>
                  )}
                  {!!sources.length && (
                    <section className="outline-source-list">
                      <div className="outline-card-heading">
                        <h4>
                          {'연결된 원문'}
                          <small>{formatNumber(sources.length)}</small>
                        </h4>
                      </div>
                      {sources.map((source, index) => (
                        <button
                          type="button"
                          key={source.sourceRevision}
                          className="outline-source"
                          onClick={() => {
                            state.chooseSource(source.sourceRevision);
                            if (layout === 'workspace') onClose();
                          }}
                        >
                          <FileText size={16} />
                          <span>
                            {index + 1}.{' '}
                            {nodes.find((node) => node.id === source.nodeId)?.title ??
                              selected.title}
                          </span>
                          <ChevronRight size={16} />
                        </button>
                      ))}
                    </section>
                  )}
                </>
              ) : null}
            </div>
          </div>
        )
      )}
      <ConfirmDialog
        open={confirmDiscardOpen}
        title={'작성 중인 플롯 초안을 닫을까요?'}
        body={'저장하지 않은 변경 내용은 사라져요.'}
        action={'초안 버리고 닫기'}
        onCancel={() => setConfirmDiscardOpen(false)}
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          retain(draftKey, null);
          setAdding(false);
          setEditing(false);
          setEditingNodeId(null);
          setDraft(null);
        }}
      />
      <Dialog
        open={!!deleting}
        title={'삭제 확인'}
        variant="confirmation"
        role="alertdialog"
        className="delete-dialog"
        onClose={() => setDeleting(null)}
      >
        <p>{`${deleting?.title ?? ''} 항목을 삭제할까요?`}</p>
        <p className="muted">
          {deleting && descendants(deleting.id).length
            ? `하위 항목 ${`${formatNumber(Number(descendants(deleting.id).length))}개`}도 함께 삭제돼요. 되돌릴 수 없어요.`
            : '삭제한 플롯은 되돌릴 수 없어요.'}
        </p>
        <div className="form-actions">
          <button type="button" className="secondary" onClick={() => setDeleting(null)}>
            <CloseIcon size={18} aria-hidden="true" />
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={disabled}
            onClick={() => {
              if (!deleting) return;
              apply([{ op: 'remove', id: deleting.id, expectedRevision: deleting.revision }]);
              setDeleting(null);
            }}
          >
            {'플롯 삭제'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
