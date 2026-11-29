import {
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from 'react';
import './reorderable-list.css';

export type ReorderPosition = 'before' | 'after';

export function reorderIndex(from: number, targetIndex: number, position: ReorderPosition): number {
  let to = targetIndex + (position === 'after' ? 1 : 0);
  if (from < to) to -= 1;
  return to;
}

function positionForPointer(element: Element, clientY: number): ReorderPosition {
  const rect = element.getBoundingClientRect();
  return clientY < rect.top + rect.height / 2 ? 'before' : 'after';
}

function autoScrollContainer(target: Element, clientY: number, scrollContainerSelector?: string) {
  if (!scrollContainerSelector) return;
  const container = target.closest(scrollContainerSelector);
  if (!container) return;
  const bounds = container.getBoundingClientRect();
  if (clientY < bounds.top + 36) container.scrollTop -= 12;
  else if (clientY > bounds.bottom - 36) container.scrollTop += 12;
}

export function useReorderableList<TId extends string | number>({
  enabled,
  canDrop,
  onStart,
  onReorder,
  onStep,
  scrollContainerSelector,
  parseId,
}: {
  enabled: boolean;
  canDrop?: (sourceId: TId, targetId: TId) => boolean;
  onStart?: (sourceId: TId) => void;
  onReorder: (sourceId: TId, targetId: TId, position: ReorderPosition) => void;
  onStep?: (id: TId, offset: -1 | 1) => void;
  scrollContainerSelector?: string;
  parseId?: (raw: string) => TId;
}) {
  const [draggingId, setDraggingId] = useState<TId | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: TId; position: ReorderPosition } | null>(null);
  const draggedRef = useRef<TId | null>(null);
  const touchDragRef = useRef<{
    sourceId: TId;
    targetId: TId;
    position: ReorderPosition;
  } | null>(null);

  const decodeId = (raw: string): TId => (parseId ? parseId(raw) : (raw as TId));
  const allowed = (sourceId: TId, targetId: TId) =>
    sourceId !== targetId && (!canDrop || canDrop(sourceId, targetId));

  function clear() {
    draggedRef.current = null;
    touchDragRef.current = null;
    setDraggingId(null);
    setDropTarget(null);
  }

  function itemProps(id: TId) {
    return {
      draggable: enabled,
      'data-reorder-id': String(id),
      'data-dragging': draggingId === id ? ('true' as const) : undefined,
      'data-drop-position': dropTarget?.id === id ? dropTarget.position : undefined,
      onDragStart(event: DragEvent<HTMLElement>) {
        if (!enabled) return;
        event.stopPropagation();
        draggedRef.current = id;
        setDraggingId(id);
        onStart?.(id);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(id));
      },
      onDragOver(event: DragEvent<HTMLElement>) {
        const sourceId = draggedRef.current;
        if (sourceId === null || !enabled || !allowed(sourceId, id)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        const position = positionForPointer(event.currentTarget, event.clientY);
        setDropTarget((previous) =>
          previous?.id === id && previous.position === position ? previous : { id, position }
        );
        autoScrollContainer(event.currentTarget, event.clientY, scrollContainerSelector);
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropTarget((previous) => (previous?.id === id ? null : previous));
      },
      onDrop(event: DragEvent<HTMLElement>) {
        const sourceId = draggedRef.current;
        if (sourceId === null || !enabled || !allowed(sourceId, id)) return;
        event.preventDefault();
        event.stopPropagation();
        const position = positionForPointer(event.currentTarget, event.clientY);
        clear();
        onReorder(sourceId, id, position);
      },
      onDragEnd() {
        clear();
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (!enabled || !onStep || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key))
          return;
        event.preventDefault();
        event.stopPropagation();
        onStep(id, event.key === 'ArrowUp' ? -1 : 1);
      },
    };
  }

  function handleProps(id: TId) {
    return {
      onPointerDown(event: ReactPointerEvent<HTMLElement>) {
        if (!enabled || event.pointerType === 'mouse') return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        touchDragRef.current = { sourceId: id, targetId: id, position: 'before' };
        setDraggingId(id);
        onStart?.(id);
      },
      onPointerMove(event: ReactPointerEvent<HTMLElement>) {
        const active = touchDragRef.current;
        if (!active) return;
        const hit = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest<HTMLElement>('[data-reorder-id]');
        const rawTarget = hit?.dataset.reorderId;
        if (!hit || rawTarget === undefined) {
          setDropTarget(null);
          touchDragRef.current = { ...active, targetId: active.sourceId };
          return;
        }
        const targetId = decodeId(rawTarget);
        if (!allowed(active.sourceId, targetId)) {
          setDropTarget(null);
          touchDragRef.current = { ...active, targetId: active.sourceId };
          return;
        }
        const position = positionForPointer(hit, event.clientY);
        touchDragRef.current = { sourceId: active.sourceId, targetId, position };
        setDropTarget((previous) =>
          previous?.id === targetId && previous.position === position
            ? previous
            : { id: targetId, position }
        );
        autoScrollContainer(hit, event.clientY, scrollContainerSelector);
      },
      onPointerUp() {
        const active = touchDragRef.current;
        clear();
        if (active && active.targetId !== active.sourceId) {
          onReorder(active.sourceId, active.targetId, active.position);
        }
      },
      onPointerCancel() {
        clear();
      },
    };
  }

  return {
    draggingId,
    dropTarget,
    itemProps,
    handleProps,
    clear,
  };
}
