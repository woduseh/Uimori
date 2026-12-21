import {
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from 'react';
import './reorderable-list.css';

export type ReorderPosition = 'before' | 'after';
export type ReorderAxis = 'vertical' | 'horizontal';

export function reorderIndex(from: number, targetIndex: number, position: ReorderPosition): number {
  let to = targetIndex + (position === 'after' ? 1 : 0);
  if (from < to) to -= 1;
  return to;
}

export function reorderStepForKey(key: string, axis: ReorderAxis = 'vertical'): -1 | 1 | null {
  if (axis === 'horizontal') {
    if (key === 'ArrowLeft') return -1;
    if (key === 'ArrowRight') return 1;
    return null;
  }
  if (key === 'ArrowUp') return -1;
  if (key === 'ArrowDown') return 1;
  return null;
}

function positionForPointer(
  element: Element,
  clientX: number,
  clientY: number,
  axis: ReorderAxis
): ReorderPosition {
  const rect = element.getBoundingClientRect();
  return axis === 'horizontal'
    ? clientX < rect.left + rect.width / 2
      ? 'before'
      : 'after'
    : clientY < rect.top + rect.height / 2
      ? 'before'
      : 'after';
}

function autoScrollContainer(
  target: Element,
  clientX: number,
  clientY: number,
  axis: ReorderAxis,
  scrollContainerSelector?: string
) {
  if (!scrollContainerSelector) return;
  const container = target.closest(scrollContainerSelector);
  if (!container) return;
  const bounds = container.getBoundingClientRect();
  if (axis === 'horizontal') {
    if (clientX < bounds.left + 36) container.scrollLeft -= 12;
    else if (clientX > bounds.right - 36) container.scrollLeft += 12;
  } else {
    if (clientY < bounds.top + 36) container.scrollTop -= 12;
    else if (clientY > bounds.bottom - 36) container.scrollTop += 12;
  }
}

function captureSiblingOffsets(anchor: Element | null, axis: ReorderAxis) {
  const parent = anchor?.parentElement;
  if (
    !parent ||
    typeof window === 'undefined' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
    return null;
  const offsets = new Map<string, number>();
  for (const el of parent.querySelectorAll<HTMLElement>(':scope > [data-reorder-id]')) {
    const id = el.dataset.reorderId;
    if (id !== undefined) {
      const rect = el.getBoundingClientRect();
      offsets.set(id, axis === 'horizontal' ? rect.left : rect.top);
    }
  }
  return { parent, offsets, axis };
}

function playSiblingFlip(
  snapshot: { parent: Element; offsets: Map<string, number>; axis: ReorderAxis } | null
) {
  if (!snapshot) return;
  requestAnimationFrame(() => {
    for (const el of snapshot.parent.querySelectorAll<HTMLElement>(':scope > [data-reorder-id]')) {
      const id = el.dataset.reorderId;
      const previous = id !== undefined ? snapshot.offsets.get(id) : undefined;
      if (previous === undefined || typeof el.animate !== 'function') continue;
      const rect = el.getBoundingClientRect();
      const delta = previous - (snapshot.axis === 'horizontal' ? rect.left : rect.top);
      if (Math.abs(delta) < 1) continue;
      const translate =
        snapshot.axis === 'horizontal' ? `translateX(${delta}px)` : `translateY(${delta}px)`;
      const zero = snapshot.axis === 'horizontal' ? 'translateX(0)' : 'translateY(0)';
      el.animate([{ transform: translate }, { transform: zero }], {
        duration: 180,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
  });
}

export function useReorderableList<TId extends string | number>({
  enabled,
  axis = 'vertical',
  canDrop,
  onStart,
  onReorder,
  onStep,
  scrollContainerSelector,
  parseId,
}: {
  enabled: boolean;
  axis?: ReorderAxis;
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
    pointerId: number;
    startX: number;
    startY: number;
    threshold: number;
    active: boolean;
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
      'data-reorder-axis': axis === 'horizontal' ? ('horizontal' as const) : undefined,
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
        const position = positionForPointer(
          event.currentTarget,
          event.clientX,
          event.clientY,
          axis
        );
        setDropTarget((previous) =>
          previous?.id === id && previous.position === position ? previous : { id, position }
        );
        autoScrollContainer(
          event.currentTarget,
          event.clientX,
          event.clientY,
          axis,
          scrollContainerSelector
        );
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
        const position = positionForPointer(
          event.currentTarget,
          event.clientX,
          event.clientY,
          axis
        );
        const snapshot = captureSiblingOffsets(event.currentTarget, axis);
        clear();
        onReorder(sourceId, id, position);
        playSiblingFlip(snapshot);
      },
      onDragEnd() {
        clear();
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (!enabled || !onStep || !event.altKey) return;
        const offset = reorderStepForKey(event.key, axis);
        if (offset === null) return;
        event.preventDefault();
        event.stopPropagation();
        const snapshot = captureSiblingOffsets(event.currentTarget, axis);
        onStep(id, offset);
        playSiblingFlip(snapshot);
      },
    };
  }

  function handleProps(id: TId, options?: { threshold?: number }) {
    const threshold = options?.threshold ?? 0;
    return {
      onPointerDown(event: ReactPointerEvent<HTMLElement>) {
        if (!enabled || event.pointerType === 'mouse') return;
        if (threshold === 0) {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          setDraggingId(id);
          onStart?.(id);
        }
        touchDragRef.current = {
          sourceId: id,
          targetId: id,
          position: 'before',
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          threshold,
          active: threshold === 0,
        };
      },
      onPointerMove(event: ReactPointerEvent<HTMLElement>) {
        const current = touchDragRef.current;
        if (!current || current.pointerId !== event.pointerId) return;
        if (!current.active) {
          const moved = Math.hypot(event.clientX - current.startX, event.clientY - current.startY);
          if (moved < current.threshold) return;
          current.active = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDraggingId(current.sourceId);
          onStart?.(current.sourceId);
        }
        const hit = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest<HTMLElement>('[data-reorder-id]');
        const rawTarget = hit?.dataset.reorderId;
        if (!hit || rawTarget === undefined) {
          setDropTarget(null);
          touchDragRef.current = { ...current, targetId: current.sourceId };
          return;
        }
        const targetId = decodeId(rawTarget);
        if (!allowed(current.sourceId, targetId)) {
          setDropTarget(null);
          touchDragRef.current = { ...current, targetId: current.sourceId };
          return;
        }
        const position = positionForPointer(hit, event.clientX, event.clientY, axis);
        touchDragRef.current = { ...current, targetId, position };
        setDropTarget((previous) =>
          previous?.id === targetId && previous.position === position
            ? previous
            : { id: targetId, position }
        );
        autoScrollContainer(hit, event.clientX, event.clientY, axis, scrollContainerSelector);
      },
      onPointerUp(event: ReactPointerEvent<HTMLElement>) {
        const current = touchDragRef.current;
        if (!current) return;
        const anchor = event.currentTarget.closest<HTMLElement>('[data-reorder-id]');
        const snapshot =
          current.active && current.targetId !== current.sourceId
            ? captureSiblingOffsets(anchor, axis)
            : null;
        clear();
        if (current.active && current.targetId !== current.sourceId) {
          onReorder(current.sourceId, current.targetId, current.position);
          playSiblingFlip(snapshot);
        }
      },
      onPointerCancel() {
        if (!touchDragRef.current) return;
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
