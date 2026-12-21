import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from 'react';
import { toUiMessage } from '../../lib/api-errors.js';
import {
  adoptNonDirtyServerFields,
  type GraphConflictState,
  type GraphPatchDiff,
  parseGraphConflictError,
} from './graph-edit-diff.js';

export type GraphPendingSwitch<TItem> = { kind: 'item'; item: TItem } | { kind: 'new' } | null;

export function useGraphMasterDetailSelection<TItem extends { id: string }, TDraft>({
  items,
  draftFromItem,
  emptyDraft,
  busy,
  extraDirty = false,
  onDirtyChange,
  onDraftPatched,
  onSelectionReset,
}: {
  items: readonly TItem[];
  draftFromItem: (item: TItem) => TDraft;
  emptyDraft: () => TDraft;
  busy: boolean;
  extraDirty?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onDraftPatched?: () => void;
  onSelectionReset?: (target: 'item' | 'new') => void;
}) {
  const [selectedId, setSelectedId] = useState<string | '__new__' | null>(
    () => items[0]?.id ?? null
  );
  const [draft, setDraft] = useState<TDraft | null>(() =>
    items[0] ? draftFromItem(items[0]) : null
  );
  const [baseItem, setBaseItem] = useState<TItem | null>(() => items[0] ?? null);
  const [dirty, setDirty] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<GraphPendingSwitch<TItem>>(null);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const editGenRef = useRef(0);
  const clearConflictRef = useRef<(() => void) | null>(null);
  const draftFromItemRef = useRef(draftFromItem);
  draftFromItemRef.current = draftFromItem;

  const anyDirty = dirty || extraDirty;
  useEffect(() => {
    onDirtyChange?.(anyDirty);
    return () => onDirtyChange?.(false);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (selectedId === '__new__') return;
    if (!selectedId && items.length > 0) {
      const first = items[0]!;
      setSelectedId(first.id);
      setDraft(draftFromItemRef.current(first));
      setBaseItem(first);
      clearConflictRef.current?.();
      setDirty(false);
      return;
    }
    if (selectedId) {
      const match = items.find((item) => item.id === selectedId);
      if (!match) {
        const next = items[0] ?? null;
        setSelectedId(next?.id ?? null);
        setDraft(next ? draftFromItemRef.current(next) : null);
        setBaseItem(next);
        clearConflictRef.current?.();
        setDirty(false);
      } else if (!dirtyRef.current) {
        setDraft(draftFromItemRef.current(match));
        setBaseItem(match);
        clearConflictRef.current?.();
      }
    }
  }, [items, selectedId]);

  const currentItem =
    selectedId && selectedId !== '__new__'
      ? (items.find((item) => item.id === selectedId) ?? null)
      : null;

  function applySelectItem(item: TItem) {
    editGenRef.current += 1;
    setSelectedId(item.id);
    setDraft(draftFromItem(item));
    setBaseItem(item);
    clearConflictRef.current?.();
    setDirty(false);
    onSelectionReset?.('item');
  }

  function selectItem(item: TItem) {
    if (busy || selectedId === item.id) return;
    if (anyDirty) {
      setPendingSwitch({ kind: 'item', item });
      return;
    }
    applySelectItem(item);
  }

  function applyStartNew() {
    editGenRef.current += 1;
    setSelectedId('__new__');
    setDraft(emptyDraft());
    setBaseItem(null);
    clearConflictRef.current?.();
    setDirty(false);
    onSelectionReset?.('new');
  }

  function startNew() {
    if (busy || selectedId === '__new__') return;
    if (anyDirty) {
      setPendingSwitch({ kind: 'new' });
      return;
    }
    applyStartNew();
  }

  function confirmPendingSwitch() {
    const target = pendingSwitch;
    setPendingSwitch(null);
    if (target?.kind === 'item') applySelectItem(target.item);
    else if (target?.kind === 'new') applyStartNew();
  }

  function cancelPendingSwitch() {
    setPendingSwitch(null);
  }

  function patchDraft(updater: (current: TDraft) => TDraft) {
    editGenRef.current += 1;
    setDraft((current) => (current ? updater(current) : current));
    setDirty(true);
    onDraftPatched?.();
  }

  return {
    selectedId,
    setSelectedId,
    draft,
    setDraft,
    baseItem,
    setBaseItem,
    currentItem,
    dirty,
    setDirty,
    anyDirty,
    editGenRef,
    clearConflictRef,
    pendingSwitch,
    selectItem,
    startNew,
    applySelectItem,
    applyStartNew,
    confirmPendingSwitch,
    cancelPendingSwitch,
    patchDraft,
  };
}

export function useGraphConflictFlow<
  TItem extends { id: string; updatedAt: string },
  TDraft extends { id: string | null },
  TCandidate extends object,
  TField extends Extract<keyof TCandidate, string> = Extract<keyof TCandidate, string>,
>({
  kind,
  diffPatch,
  applyFieldToDraft,
  draftFromItem,
  setDraft,
  setBaseItem,
  setSelectedId,
  setDirty,
  setSaving,
  setError,
  setNotice,
  editGenRef,
  clearConflictRef,
  closeDraftOnSave = false,
  onMutated,
  createItem,
  updateItem,
  formatCreateNotice,
  formatUpdateNotice,
  saveErrorFallback,
  resolveConflictCandidate,
  mergeSpecialConflictField,
}: {
  kind: 'entity' | 'relation' | 'epistemic';
  diffPatch: (base: TItem, candidate: TCandidate) => GraphPatchDiff<TCandidate, TField>;
  applyFieldToDraft: (draft: TDraft, field: TField, source: TCandidate | TItem) => TDraft;
  draftFromItem: (item: TItem) => TDraft;
  setDraft: Dispatch<SetStateAction<TDraft | null>>;
  setBaseItem: Dispatch<SetStateAction<TItem | null>>;
  setSelectedId?: Dispatch<SetStateAction<string | '__new__' | null>>;
  setDirty?: Dispatch<SetStateAction<boolean>>;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  editGenRef?: MutableRefObject<number>;
  clearConflictRef?: MutableRefObject<(() => void) | null>;
  closeDraftOnSave?: boolean;
  onMutated: (contentRevision: number) => Promise<void>;
  createItem: (candidate: TCandidate) => Promise<{ item: TItem; contentRevision: number }>;
  updateItem: (
    targetId: string,
    diff: GraphPatchDiff<TCandidate, TField>,
    base: TItem | null
  ) => Promise<{ item: TItem; contentRevision: number }>;
  formatCreateNotice: (item: TItem) => string;
  formatUpdateNotice: (item: TItem) => string;
  saveErrorFallback: string;
  resolveConflictCandidate?: (params: {
    base: TItem | null;
    latest: TItem;
    localCandidate: TCandidate;
    dirtySet: ReadonlySet<string>;
    mergedFields?: Record<string, unknown>;
  }) => TCandidate;
  mergeSpecialConflictField?: (params: {
    draft: TDraft;
    currentDraft: TDraft;
    field: TField;
    dirtySet: ReadonlySet<string>;
    base: TItem | null;
    latest: TItem;
    resolvedLocalCandidate: TCandidate;
  }) => TDraft | undefined;
}) {
  const [conflict, setConflict] = useState<GraphConflictState<TItem, TCandidate, TField> | null>(
    null
  );

  if (clearConflictRef) {
    clearConflictRef.current = () => setConflict(null);
  }

  async function submitSave({
    targetId,
    candidate,
    base,
  }: {
    targetId: string | null;
    candidate: TCandidate;
    base: TItem | null;
  }) {
    const saveGen = editGenRef?.current ?? 0;
    setSaving(true);
    setError(null);
    if (!closeDraftOnSave) {
      setNotice(null);
    }
    try {
      if (targetId === null) {
        const res = await createItem(candidate);
        if (closeDraftOnSave) {
          setDraft(null);
          setBaseItem(null);
          setConflict(null);
        } else if (!editGenRef || editGenRef.current === saveGen) {
          setSelectedId?.(res.item.id);
          setDraft(draftFromItem(res.item));
          setBaseItem(res.item);
          setConflict(null);
          setDirty?.(false);
        } else {
          setSelectedId?.(res.item.id);
          setBaseItem(res.item);
          setDraft((cur) => (cur ? { ...cur, id: res.item.id } : cur));
        }
        await onMutated(res.contentRevision);
        setNotice(formatCreateNotice(res.item));
      } else {
        const diff: GraphPatchDiff<TCandidate, TField> = base
          ? diffPatch(base, candidate)
          : {
              patch: candidate,
              baseFields: {} as Partial<TCandidate>,
              dirtyKeys: Object.keys(candidate) as TField[],
            };
        if (diff.dirtyKeys.length === 0) {
          if (closeDraftOnSave) {
            setDraft(null);
            setBaseItem(null);
          }
          setConflict(null);
          setDirty?.(false);
          setNotice('변경된 내용이 없어요.');
          return;
        }
        const res = await updateItem(targetId, diff, base);
        if (closeDraftOnSave) {
          setDraft(null);
          setBaseItem(null);
          setConflict(null);
        } else if (!editGenRef || editGenRef.current === saveGen) {
          setDraft(draftFromItem(res.item));
          setBaseItem(res.item);
          setConflict(null);
          setDirty?.(false);
        } else {
          setBaseItem(res.item);
        }
        await onMutated(res.contentRevision);
        setNotice(formatUpdateNotice(res.item));
      }
    } catch (caught) {
      const conflictInfo = parseGraphConflictError<TItem>(caught, kind);
      if (conflictInfo && targetId !== null) {
        const latest = conflictInfo.latest;
        const dirtySet = new Set<string>(
          base ? diffPatch(base, candidate).dirtyKeys : Object.keys(candidate)
        );
        const resolvedLocalCandidate = resolveConflictCandidate
          ? resolveConflictCandidate({
              base,
              latest,
              localCandidate: candidate,
              dirtySet,
              mergedFields: conflictInfo.mergedFields,
            })
          : candidate;
        setDraft((cur) => {
          if (!cur || cur.id !== targetId) return cur;
          return adoptNonDirtyServerFields({
            currentDraft: cur,
            fields: Object.keys(candidate) as TField[],
            dirtyFields: dirtySet,
            latest,
            applyField: applyFieldToDraft,
            mergeSpecialField: mergeSpecialConflictField
              ? (mergedDraft, field, df, lat) =>
                  mergeSpecialConflictField({
                    draft: mergedDraft,
                    currentDraft: cur,
                    field,
                    dirtySet: df,
                    base,
                    latest: lat,
                    resolvedLocalCandidate,
                  })
              : undefined,
          });
        });
        setBaseItem(latest);
        const fields = conflictInfo.conflictingFields as TField[];
        setConflict({
          conflictingFields: fields,
          latest,
          localCandidate: resolvedLocalCandidate,
          choices: Object.fromEntries(fields.map((field) => [field, 'local' as const])),
        });
        setDirty?.(true);
        if (conflictInfo.contentRevision > 0) {
          void onMutated(conflictInfo.contentRevision);
        }
      } else {
        setError(toUiMessage(caught, saveErrorFallback));
      }
    } finally {
      setSaving(false);
    }
  }

  function handleChooseConflictField(field: string, choice: 'local' | 'server') {
    if (!conflict) return;
    const key = field as TField;
    const source = choice === 'local' ? conflict.localCandidate : conflict.latest;
    if (editGenRef) editGenRef.current += 1;
    setDraft((cur) => (cur ? applyFieldToDraft(cur, key, source) : cur));
    setConflict((cur) => (cur ? { ...cur, choices: { ...cur.choices, [field]: choice } } : cur));
    setDirty?.(true);
  }

  function handleAdoptServerAll() {
    if (!conflict) return;
    if (editGenRef) editGenRef.current += 1;
    setDraft(draftFromItem(conflict.latest));
    setBaseItem(conflict.latest);
    setConflict(null);
    setDirty?.(false);
    setError(null);
    setNotice('서버 최신본으로 불러왔어요.');
  }

  return {
    conflict,
    setConflict,
    dismissConflict: () => setConflict(null),
    submitSave,
    handleChooseConflictField,
    handleAdoptServerAll,
  };
}
