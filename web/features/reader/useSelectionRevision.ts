import { useLayoutEffect, useRef, useState } from 'react';
import { readerEndpoints, type SelectionRevisionInput } from '#contracts';
import type { RevisionContext } from '../../../core/selection-revision.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';

import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

const CONTEXT_KEY = storageKeys.selectionRevisionContext;
const storedContext = (): RevisionContext =>
  readOptionalStorage('local', CONTEXT_KEY) === 'nearby' ? 'nearby' : 'scene';

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type SelectionRevisionTarget =
  | (Omit<
      Extract<SelectionRevisionInput, { target: 'source' }>,
      'sourceId' | 'instruction' | 'context' | 'expectedRevision' | 'expectedSourceHash'
    > & {
      expectedRevision: number;
      expectedSourceHash: string;
    })
  | (Omit<
      Extract<SelectionRevisionInput, { target: 'translation' }>,
      | 'sourceId'
      | 'instruction'
      | 'context'
      | 'expectedRevision'
      | 'expectedSourceHash'
      | 'expectedTextHash'
    > & {
      expectedRevision: number;
      expectedSourceHash: string;
      expectedTextHash: string;
    });
export type SelectionRevisionRequest = Without<SelectionRevisionTarget, 'draft' | 'start' | 'end'>;
type Captured = { request: SelectionRevisionTarget; identity: string };

export function useSelectionRevision({
  sourceId,
  identity,
}: {
  chatId?: string;
  sourceId: string;
  identity: string | null;
}) {
  const latest = useRef(identity);
  latest.current = identity;
  const [captured, setCaptured] = useState<Captured | null>(null);
  const [proposal, setProposal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [context, setContext] = useState(storedContext);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    []
  );
  const current = (value: Captured) => latest.current !== null && latest.current === value.identity;
  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
  }
  function close() {
    cancel();
    setCaptured(null);
    setProposal(null);
    setError(null);
  }
  function open(request: SelectionRevisionTarget) {
    if (identity === null) return;
    cancel();
    setCaptured({ request, identity });
    setProposal(null);
    setError(null);
    setContext(storedContext());
  }
  function chooseContext(value: RevisionContext) {
    writeOptionalStorage('local', CONTEXT_KEY, value);
    setContext(value);
  }
  async function requestProposal(instruction: string) {
    if (!captured || !current(captured) || pending.current || !instruction.trim()) return;
    const { request } = captured;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    setProposal(null);
    try {
      const result = await callEndpoint(
        readerEndpoints.reviseSelection,
        { ...request, sourceId, instruction, ...(context === 'nearby' ? { context } : {}) },
        controller.signal
      );
      if (pending.current === controller && !controller.signal.aborted) setProposal(result.text);
    } catch (cause) {
      if (pending.current === controller && !controller.signal.aborted)
        setError(toUiMessage(cause, '퇴고 제안을 받지 못했어요.'));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return {
    captured: captured?.request ?? null,
    stale: captured !== null && !current(captured),
    isCurrent: () => captured !== null && current(captured),
    proposal,
    clearProposal: () => setProposal(null),
    busy,
    context,
    chooseContext,
    error,
    setError,
    open,
    close,
    cancel,
    requestProposal,
  };
}
