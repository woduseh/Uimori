import {
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CurrentPrompt, PromptRole, SavedPromptCombination } from '../core/product.js';
import {
  combinationOwner,
  comparePromptCombinationDisplayOrder,
  matchesPromptCombination,
  ownsPromptCombination,
  repairPromptCombinationValues,
} from '../core/prompt-combinations.js';
import { resolvePromptValues, type PromptValue } from '../core/risu-prompt.js';
import { deletionEndpoints, promptEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { DeleteButton } from './DeleteButton.js';
import { SettingsDetail } from './SettingsDetail.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveButton } from './SaveButton.js';
import { TransientNotice } from './TransientNotice.js';
import { PromptControlFields } from './PromptControlFields.js';
import { Dialog } from './Dialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { CloseIcon, DragHandleIcon, EditIcon } from './ui-icons.js';
import { useAction } from './useAction.js';

export function CombinationLeaveDialog({
  proceed,
  onContinue,
}: {
  proceed: (() => void) | null;
  onContinue: () => void;
}) {
  return (
    <Dialog
      open={!!proceed}
      title={'옵션 프리셋 편집 닫기'}
      variant="confirmation"
      role="alertdialog"
      onClose={onContinue}
    >
      <p>{'저장하지 않은 옵션 프리셋 입력이 사라져요.'}</p>
      <DraftDiscardActions
        open={!!proceed}
        onContinue={onContinue}
        onDiscard={() => {
          onContinue();
          proceed?.();
        }}
        discardLabel={'입력 버리고 닫기'}
      />
    </Dialog>
  );
}

export function PromptCombinationManager({
  open,
  sectionLabel,
  returnFocus,
  onClose,
  current,
  role,
  workspaceRevision,
  combinations,
  reload,
  onDirtyChange,
}: {
  open: boolean;
  sectionLabel: string;
  returnFocus: () => HTMLElement | null | undefined;
  onClose: () => void;
  current: CurrentPrompt;
  role: PromptRole;
  workspaceRevision: number;
  combinations: SavedPromptCombination[];
  reload?: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [editing, setEditing] = useState<{
    item: SavedPromptCombination;
    sourceRevision: number;
  } | null>(null);
  const [title, setTitle] = useState('');
  const [values, setValues] = useState<Record<string, PromptValue>>({});
  const [repaired, setRepaired] = useState(false);
  const saveAction = useAction();
  const moveAction = useAction();
  const { busy, error } = saveAction;
  const reordering = moveAction.busy;
  const [opened, setOpened] = useState({ title: '', values: '' });
  const [leave, setLeave] = useState<(() => void) | null>(null);
  const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'after' } | null>(
    null
  );
  const [notice, setNotice] = useState<string | null>(null);
  const draggedId = useRef<string | null>(null);
  const touchDrag = useRef<{
    sourceId: string;
    targetId: string;
    position: 'before' | 'after';
  } | null>(null);
  const changed = !!editing && (title !== opened.title || JSON.stringify(values) !== opened.values);
  useEffect(() => {
    onDirtyChange?.(changed);
  }, [changed, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const closeEditor = () => {
    setEditing(null);
    saveAction.reset();
  };
  const guard = (proceed: () => void) => {
    if (changed) setLeave(() => proceed);
    else proceed();
  };
  const list = useRef<HTMLDivElement>(null);
  const baseItems = useMemo(
    () =>
      combinations
        .filter((item) => ownsPromptCombination(item, combinationOwner(current, role), role))
        .sort(comparePromptCombinationDisplayOrder),
    [combinations, current, role]
  );
  const items = useMemo(() => {
    if (!optimisticOrder) return baseItems;
    const rank = new Map(optimisticOrder.map((id, index) => [id, index]));
    return [...baseItems].sort(
      (a, b) =>
        (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    );
  }, [baseItems, optimisticOrder]);
  const canReorder = items.length > 1 && !busy && !reordering;

  function reorderCombination(sourceId: string, targetId: string, position: 'before' | 'after') {
    if (sourceId === targetId || busy || reordering) return;
    const ids = items.map((item) => item.id);
    const from = ids.indexOf(sourceId);
    if (from < 0) return;
    const next = [...ids];
    const [picked] = next.splice(from, 1);
    const target = next.indexOf(targetId);
    if (target < 0) return;
    next.splice(target + (position === 'after' ? 1 : 0), 0, picked!);
    if (next.every((id, index) => id === ids[index])) return;
    setNotice(null);
    setOptimisticOrder(next);
    void moveAction.run(
      async () => {
        await callEndpoint(promptEndpoints.moveCombination, {
          id: sourceId,
          targetId,
          position,
        });
        await reload?.();
        setOptimisticOrder(null);
        setNotice('옵션 프리셋 순서를 저장했어요.');
      },
      {
        onError: () => {
          setOptimisticOrder(null);
        },
      }
    );
  }

  function handleTouchPointerDown(item: SavedPromptCombination) {
    return (event: ReactPointerEvent<HTMLSpanElement>) => {
      if (!canReorder || event.pointerType === 'mouse') return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      touchDrag.current = { sourceId: item.id, targetId: item.id, position: 'before' };
      setDraggingId(item.id);
    };
  }

  function handleTouchPointerMove(event: ReactPointerEvent<HTMLSpanElement>) {
    const active = touchDrag.current;
    if (!active) return;
    const hit = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('.prompt-combination-row[data-combination-id]');
    const targetId = hit?.dataset.combinationId;
    if (!hit || !targetId || targetId === active.sourceId) {
      setDropTarget(null);
      touchDrag.current = { ...active, targetId: active.sourceId };
      return;
    }
    const rect = hit.getBoundingClientRect();
    const position: 'before' | 'after' =
      event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    touchDrag.current = { sourceId: active.sourceId, targetId, position };
    setDropTarget((previous) =>
      previous?.id === targetId && previous.position === position
        ? previous
        : { id: targetId, position }
    );
  }

  function handleTouchPointerEnd(cancel = false) {
    const active = touchDrag.current;
    touchDrag.current = null;
    setDraggingId(null);
    setDropTarget(null);
    if (!cancel && active && active.targetId !== active.sourceId) {
      reorderCombination(active.sourceId, active.targetId, active.position);
    }
  }

  function rowDragProps(item: SavedPromptCombination, index: number) {
    return {
      draggable: canReorder,
      tabIndex: canReorder ? 0 : undefined,
      'data-combination-id': item.id,
      'data-dragging': draggingId === item.id || undefined,
      'data-drop-position': dropTarget?.id === item.id ? dropTarget.position : undefined,
      onDragStart(event: DragEvent<HTMLDivElement>) {
        if (!canReorder) return;
        draggedId.current = item.id;
        setDraggingId(item.id);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.id);
      },
      onDragOver(event: DragEvent<HTMLDivElement>) {
        const sourceId = draggedId.current;
        if (!sourceId || sourceId === item.id || !canReorder) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const rect = event.currentTarget.getBoundingClientRect();
        const position: 'before' | 'after' =
          event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        setDropTarget((previous) =>
          previous?.id === item.id && previous.position === position
            ? previous
            : { id: item.id, position }
        );
      },
      onDragLeave(event: DragEvent<HTMLDivElement>) {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropTarget((previous) => (previous?.id === item.id ? null : previous));
      },
      onDrop(event: DragEvent<HTMLDivElement>) {
        const sourceId = draggedId.current;
        if (!sourceId || !canReorder) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const position: 'before' | 'after' =
          event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        draggedId.current = null;
        setDraggingId(null);
        setDropTarget(null);
        reorderCombination(sourceId, item.id, position);
      },
      onDragEnd() {
        draggedId.current = null;
        setDraggingId(null);
        setDropTarget(null);
      },
      onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (!canReorder || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        const offset = event.key === 'ArrowUp' ? -1 : 1;
        const neighbor = items[index + offset];
        if (!neighbor) return;
        event.preventDefault();
        event.stopPropagation();
        reorderCombination(item.id, neighbor.id, offset < 0 ? 'before' : 'after');
      },
    };
  }
  return (
    <SettingsDetail
      open={open}
      location={[sectionLabel, '옵션 프리셋 관리']}
      backDisabled={busy}
      returnFocus={returnFocus}
      onBack={() =>
        guard(() => {
          closeEditor();
          onClose();
        })
      }
    >
      <SettingsDetail
        open={!!editing}
        location={[sectionLabel, '옵션 프리셋 관리', editing?.item.title ?? '']}
        backDisabled={busy}
        onBack={() => guard(closeEditor)}
      >
        {editing && (
          <>
            <label>
              {'옵션 프리셋 이름'}
              <input
                aria-label={'옵션 프리셋 이름'}
                value={title}
                disabled={busy}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            {repaired && (
              <p className="muted">
                {'유지할 수 있는 값은 보존했어요. 현재 옵션을 확인한 뒤 저장해 주세요.'}
              </p>
            )}
            <fieldset disabled={busy}>
              <PromptControlFields
                program={current.program}
                values={values}
                onChange={(id, value) => setValues((previous) => ({ ...previous, [id]: value }))}
              />
            </fieldset>
            <div className="form-actions">
              <button type="button" className="secondary" disabled={busy} onClick={closeEditor}>
                <CloseIcon size={18} aria-hidden="true" />
                {'취소'}
              </button>
              <SaveButton
                type="button"
                className="primary"
                label={'옵션 프리셋 저장'}
                aria-busy={busy}
                disabled={busy || !title.trim()}
                onClick={() => {
                  void saveAction.run(async () => {
                    await callEndpoint(promptEndpoints.updateCombination, {
                      id: editing.item.id,
                      expectedRevision: editing.item.revision,
                      sourceRevision: editing.sourceRevision,
                      title: title.trim(),
                      values,
                    });
                    await reload?.();
                    setEditing(null);
                  });
                }}
              />
            </div>
          </>
        )}
      </SettingsDetail>
      <div className="prompt-combination-manager" ref={list} hidden={!!editing}>
        {items.length > 1 && (
          <p className="prompt-combination-hint muted">
            {'항목을 드래그해서 표시 순서를 바꿀 수 있어요.'}
          </p>
        )}
        {items.length ? (
          <div className="prompt-combination-list" role="list" aria-label={'옵션 프리셋 목록'}>
            {items.map((item, index) => {
              const compatible = matchesPromptCombination(
                item,
                combinationOwner(current, role),
                role,
                current.program
              );
              return (
                <div
                  key={item.id}
                  role="listitem"
                  className="prompt-combination-row"
                  {...rowDragProps(item, index)}
                >
                  {items.length > 1 && (
                    <span
                      className="prompt-combination-handle"
                      aria-hidden="true"
                      title={'드래그해서 순서 변경'}
                      onPointerDown={handleTouchPointerDown(item)}
                      onPointerMove={handleTouchPointerMove}
                      onPointerUp={() => handleTouchPointerEnd(false)}
                      onPointerCancel={() => handleTouchPointerEnd(true)}
                    >
                      <DragHandleIcon size={16} />
                    </span>
                  )}
                  <div className="prompt-combination-meta">
                    <span className="prompt-combination-title">{item.title}</span>
                    {!compatible && (
                      <small className="prompt-combination-status">{'적용 불가'}</small>
                    )}
                  </div>
                  <div className="prompt-combination-actions">
                    <button
                      type="button"
                      className="secondary prompt-combination-edit"
                      disabled={busy || reordering}
                      onClick={() => {
                        setEditing({
                          item,
                          sourceRevision: current.presetRevision ?? workspaceRevision,
                        });
                        setTitle(item.title);
                        saveAction.reset();
                        const repairedValues = repairPromptCombinationValues(item, current.program);
                        setRepaired(
                          Object.entries(item.values).some(
                            ([id, value]) => repairedValues[id] !== value
                          )
                        );
                        const initialValues = {
                          ...resolvePromptValues(current.program, current.defaultValues ?? {}),
                          ...repairedValues,
                        };
                        setValues(initialValues);
                        setOpened({ title: item.title, values: JSON.stringify(initialValues) });
                      }}
                    >
                      <EditIcon size={16} aria-hidden="true" />
                      <span>{compatible ? '수정' : '옵션 수정'}</span>
                    </button>
                    <DeleteButton
                      endpoint={deletionEndpoints.deletePromptCombination}
                      params={{ id: item.id }}
                      revision={item.revision}
                      title={item.title}
                      disabled={busy || reordering}
                      onDeleted={async () => {
                        await reload?.();
                        list.current?.closest<HTMLElement>('[data-settings-detail]')?.focus();
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="muted">{'저장한 옵션 프리셋이 없어요.'}</p>
        )}
      </div>
      {(error || moveAction.error) && (
        <NoticeBanner tone="error">{error || moveAction.error}</NoticeBanner>
      )}
      <TransientNotice content={notice} />
      <CombinationLeaveDialog proceed={leave} onContinue={() => setLeave(null)} />
    </SettingsDetail>
  );
}
