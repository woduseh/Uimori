import { providerEndpoints } from '#contracts';
import { useState } from 'react';
import { JEV_PROVIDER_DEFINITION } from '../../../core/jev-provider.js';
import type { Library } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { DownIcon, DragHandleIcon, UpIcon } from '../../ui/ui-icons.js';
import { useReorderableList } from '../../ui/useReorderableList.js';

export const versionRef = (item: { id: string; revision: number }) => `${item.id}@${item.revision}`;

function parseReorderKey(key: string): { kind: 'connection' | 'model'; id: string } {
  const split = key.indexOf(':');
  return {
    kind: key.slice(0, split) as 'connection' | 'model',
    id: key.slice(split + 1),
  };
}

export function useProviderDisplayOrder({
  library,
  hasJev,
  busy,
  filter,
  perform,
  onMessage,
}: {
  library: Library;
  hasJev: boolean;
  busy: boolean;
  filter: string;
  perform: (
    work: () => Promise<void>,
    scope?: 'connection' | 'model' | 'status',
    saveAttempt?: boolean
  ) => Promise<boolean>;
  onMessage: (message: string | null) => void;
}) {
  const [jevPosition, setJevPosition] = useState(() =>
    Math.max(0, Number(readOptionalStorage('local', storageKeys.jevDisplayPosition)) || 0)
  );

  const providerIds = library.connections.map((item) => item.id);
  if (
    library.models.some(
      (item) => !library.connections.some((connection) => connection.id === item.connectionId)
    )
  )
    providerIds.push('missing-provider');
  if (hasJev)
    providerIds.splice(Math.min(jevPosition, providerIds.length), 0, JEV_PROVIDER_DEFINITION.id);

  function moveDisplay(
    kind: 'connection' | 'model',
    id: string,
    targetId: string,
    position: 'before' | 'after'
  ) {
    if (id === targetId || busy || filter) return;
    void perform(async () => {
      if (kind === 'connection') {
        const next = providerIds.filter((value) => value !== id);
        next.splice(next.indexOf(targetId) + (position === 'after' ? 1 : 0), 0, id);
        const regular = next.filter((value) =>
          library.connections.some((item) => item.id === value)
        );
        if (id !== JEV_PROVIDER_DEFINITION.id) {
          const index = regular.indexOf(id);
          const anchor = regular[index + 1] ?? regular[index - 1];
          if (anchor)
            await callEndpoint(providerEndpoints.moveConnection, {
              id,
              targetId: anchor,
              position: index < regular.length - 1 ? 'before' : 'after',
              expectedOrder: library.connections.map((item) => item.id),
            });
        }
        if (hasJev) {
          const index = next.indexOf(JEV_PROVIDER_DEFINITION.id);
          setJevPosition(index);
          writeOptionalStorage('local', storageKeys.jevDisplayPosition, String(index));
        }
      } else {
        const model = library.models.find((item) => item.id === id);
        const group = library.models.filter((item) => item.connectionId === model?.connectionId);
        if (!group.some((item) => item.id === targetId)) return;
        await callEndpoint(providerEndpoints.moveModel, {
          id,
          targetId,
          position,
          expectedOrder: group.map((item) => item.id),
        });
      }
      onMessage('표시 순서를 저장했어요.');
    });
  }

  function displayNeighbor(kind: 'connection' | 'model', id: string, offset: -1 | 1) {
    const group =
      kind === 'connection'
        ? providerIds.filter((item) => item !== 'missing-provider')
        : library.models
            .filter(
              (item) =>
                item.connectionId === library.models.find((item) => item.id === id)?.connectionId
            )
            .map((item) => item.id);
    return group[group.indexOf(id) + offset];
  }

  function moveBeside(kind: 'connection' | 'model', id: string, offset: -1 | 1) {
    const target = displayNeighbor(kind, id, offset);
    if (target) moveDisplay(kind, id, target, offset < 0 ? 'before' : 'after');
  }

  const displayReorder = useReorderableList<string>({
    enabled: !busy && !filter,
    canDrop: (sourceKey, targetKey) => {
      const source = parseReorderKey(sourceKey);
      const target = parseReorderKey(targetKey);
      if (source.kind !== target.kind) return false;
      if (source.kind === 'model') {
        return (
          library.models.find((item) => item.id === source.id)?.connectionId ===
          library.models.find((item) => item.id === target.id)?.connectionId
        );
      }
      return true;
    },
    onReorder: (sourceKey, targetKey, position) => {
      const source = parseReorderKey(sourceKey);
      const target = parseReorderKey(targetKey);
      if (source.kind !== target.kind) return;
      moveDisplay(source.kind, source.id, target.id, position);
    },
    onStep: (key, offset) => {
      const parsed = parseReorderKey(key);
      moveBeside(parsed.kind, parsed.id, offset);
    },
  });

  function dragAttributes(kind: 'connection' | 'model', id: string) {
    return {
      tabIndex: 0,
      'data-display-id': id,
      ...displayReorder.itemProps(`${kind}:${id}`),
    };
  }

  function dragHandle(kind: 'connection' | 'model', id: string, visible: boolean) {
    if (!visible || filter) return null;
    return (
      <span
        className="reorder-handle provider-drag-handle"
        aria-hidden="true"
        title={'드래그해서 순서 변경'}
        {...displayReorder.handleProps(`${kind}:${id}`)}
      >
        <DragHandleIcon size={16} />
      </span>
    );
  }

  function orderMenu(kind: 'connection' | 'model', id: string) {
    return (
      <>
        <button
          type="button"
          className="secondary"
          disabled={busy || !!filter || !displayNeighbor(kind, id, -1)}
          onClick={() => moveBeside(kind, id, -1)}
        >
          <UpIcon size={18} aria-hidden="true" />
          {'위로 이동'}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !!filter || !displayNeighbor(kind, id, 1)}
          onClick={() => moveBeside(kind, id, 1)}
        >
          <DownIcon size={18} aria-hidden="true" />
          {'아래로 이동'}
        </button>
      </>
    );
  }

  const canReorderConnections =
    providerIds.filter((item) => item !== 'missing-provider').length > 1;

  return {
    providerIds,
    canReorderConnections,
    dragAttributes,
    dragHandle,
    orderMenu,
  };
}

export type ProviderDisplayOrder = ReturnType<typeof useProviderDisplayOrder>;
