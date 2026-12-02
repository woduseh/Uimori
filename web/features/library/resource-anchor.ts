import { createContext, useContext, useEffect, useEffectEvent, useRef } from 'react';
import type { ResourceKind } from '../../../core/resource-editing.js';
import { markArrivalWhenShown } from '../reader/arrival-mark.js';

export type ResourceAnchor = {
  domain: 'resource';
  kind: ResourceKind;
  id: string;
  path: string | null;
  section: 'lore' | 'prompt' | 'terms' | 'field' | null;
  index: number | null;
  epoch: number;
};

export const ResourceAnchorContext = createContext<{
  anchor: ResourceAnchor | null;
  consume: (epoch: number) => void;
}>({ anchor: null, consume: () => {} });

export type ResourceAnchorRequest = ReturnType<typeof useResourceAnchor>;

export function useResourceAnchor(kind: ResourceKind, id: string | null | undefined) {
  const { anchor, consume } = useContext(ResourceAnchorContext);
  return {
    anchor: anchor && id && anchor.kind === kind && anchor.id === id ? anchor : null,
    consume,
  };
}

export function useAnchorArrival(
  target: ResourceAnchorRequest | null | undefined,
  find: (anchor: ResourceAnchor) => Element | null,
  apply: (anchor: ResourceAnchor) => void
) {
  const anchor = target?.anchor ?? null;
  const handled = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const applyAnchor = useEffectEvent(apply);
  const findAnchor = useEffectEvent(find);
  const consumeAnchor = useEffectEvent((epoch: number) => target?.consume(epoch));
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!anchor || handled.current === anchor.epoch) return;
    handled.current = anchor.epoch;
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    applyAnchor(anchor);
    markArrivalWhenShown(() => findAnchor(anchor), current.signal);
    consumeAnchor(anchor.epoch);
  }, [anchor]);
}
