import { useRef, useState } from 'react';

export type SelectionRevisionRequest = {
  expectedRevision: number;
  expectedSourceHash: string;
} & ({ target: 'source' } | { target: 'translation'; expectedTextHash: string });

export type SelectionRevisionTarget = SelectionRevisionRequest & {
  draft: string;
  start: number;
  end: number;
};

type Captured = { request: SelectionRevisionTarget; identity: string };

export function useSelectionRevision(identity: string | null) {
  const latest = useRef(identity);
  latest.current = identity;
  const [captured, setCaptured] = useState<Captured | null>(null);

  return {
    captured: captured?.request ?? null,
    stale: captured !== null && captured.identity !== identity,
    isCurrent: () => captured !== null && captured.identity === latest.current,
    open(request: SelectionRevisionTarget) {
      if (identity !== null) setCaptured({ request, identity });
    },
    close: () => setCaptured(null),
  };
}
