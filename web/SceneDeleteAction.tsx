import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { callEndpoint, definiteRejection } from './api.js';
import { Dialog } from './Dialog.js';
import { queryKeys } from './lib/query-client.js';
import { tryParseJson } from './json.js';
import { NoticeBanner } from './NoticeBanner.js';
import { UiError } from './ui-error.js';
import { toUiMessage } from './api-errors.js';

import type { SceneDeletionImpact, SceneDeletionResult } from '../core/scene-deletion.js';
import { storageKeys } from './storage-keys.js';

type Pending = { impact: SceneDeletionImpact; scope: 'only' | 'following'; idempotencyKey: string };

export function pendingSceneDeletions(chatId: string): string[] {
  if (!chatId) return [];
  const prefix = storageKeys.sceneDeletion(chatId, '');
  try {
    const sources: string[] = [];
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(prefix) && key.length > prefix.length)
        sources.push(key.slice(prefix.length));
    }
    return sources;
  } catch {
    return [];
  }
}

export function SceneDeleteDialog({
  chatId,
  sourceId,
  visible,
  onClose,
  onError,
  onPendingChange,
  onDeleted,
}: {
  chatId: string;
  sourceId: string;
  visible: boolean;
  onClose: () => void;
  onError: (error: string | null) => void;
  onPendingChange: () => void;
  onDeleted: (result: SceneDeletionResult) => Promise<void>;
}) {
  const storageKey = storageKeys.sceneDeletion(chatId, sourceId);
  const storedState = useMemo<
    | { kind: 'none' }
    | { kind: 'pending'; command: Pending; raw: string }
    | { kind: 'error'; error: unknown }
  >(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (raw === null) return { kind: 'none' };
      const previous = tryParseJson(raw, null) as Pending | null;
      if (
        !previous?.impact?.request ||
        previous.impact.sourceId !== sourceId ||
        (previous.scope !== 'only' && previous.scope !== 'following') ||
        typeof previous.idempotencyKey !== 'string' ||
        !previous.idempotencyKey
      )
        return { kind: 'error', error: new UiError('삭제 결과를 확인하지 못했어요.') };
      return { kind: 'pending', command: previous, raw };
    } catch (cause) {
      return { kind: 'error', error: cause };
    }
  }, [sourceId, storageKey]);
  const [scope, setScope] = useState<'only' | 'following'>(() =>
    storedState.kind === 'pending' ? storedState.command.scope : 'only'
  );
  const [pending, setPending] = useState<{ command: Pending; raw: string } | null>(() =>
    storedState.kind === 'pending' ? { command: storedState.command, raw: storedState.raw } : null
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const mounted = useRef(true);
  const callbacks = useRef({ onClose, onError, onPendingChange });
  callbacks.current = { onClose, onError, onPendingChange };

  const impactQuery = useQuery({
    queryKey: queryKeys.sceneDeletionImpact(chatId, sourceId),
    queryFn: ({ signal }) =>
      callEndpoint(readerEndpoints.readSceneDeletionImpact, { chatId, sourceId }, signal),
    enabled: storedState.kind === 'none',
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: 0,
  });
  const impact = pending?.command.impact ?? impactQuery.data ?? null;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (storedState.kind === 'pending') {
      setPending({ command: storedState.command, raw: storedState.raw });
      setScope(storedState.command.scope);
    } else if (storedState.kind === 'none') {
      setPending(null);
      setScope('only');
    } else {
      callbacks.current.onError(toUiMessage(storedState.error));
      callbacks.current.onClose();
    }
  }, [storedState]);
  useEffect(() => {
    if (!impactQuery.error) return;
    callbacks.current.onError(toUiMessage(impactQuery.error));
    callbacks.current.onClose();
  }, [impactQuery.error]);

  async function remove() {
    if (!impact || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    const command = pending?.command ?? { impact, scope, idempotencyKey: crypto.randomUUID() };
    const raw = pending?.raw ?? JSON.stringify(command);
    let sent = false;
    let accepted: SceneDeletionResult | undefined;
    const clearOwnRecord = () => {
      if (sessionStorage.getItem(storageKey) === raw) sessionStorage.removeItem(storageKey);
      callbacks.current.onPendingChange();
    };
    try {
      const stored = sessionStorage.getItem(storageKey);
      if (stored !== null && stored !== raw) {
        setError('삭제 결과를 확인하지 못했어요.');
        callbacks.current.onPendingChange();
        return;
      }
      sessionStorage.setItem(storageKey, raw);
      setPending({ command, raw });
      callbacks.current.onPendingChange();
      sent = true;
      accepted = await callEndpoint(readerEndpoints.deleteScenes, {
        chatId,
        sourceId,
        ...command.impact.request,
        scope: command.scope,
        idempotencyKey: command.idempotencyKey,
      });
    } catch (cause) {
      if (!sent) {
        if (mounted.current) setError(toUiMessage(cause));
      } else if (!pending && definiteRejection(cause)) {
        try {
          clearOwnRecord();
        } catch {}
        if (mounted.current) {
          callbacks.current.onError(toUiMessage(cause));
          callbacks.current.onClose();
        }
      } else if (mounted.current) setError('삭제 결과를 확인하지 못했어요.');
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
    if (!accepted) return;
    try {
      clearOwnRecord();
    } catch (cause) {
      if (mounted.current) callbacks.current.onError(toUiMessage(cause));
    }
    if (mounted.current) callbacks.current.onClose();
    await onDeleted(accepted);
  }

  const count = scope === 'only' ? 1 : (impact?.followingCount ?? 0);
  return (
    <Dialog
      open={visible && !!impact}
      title={'장면 삭제 범위'}
      role="alertdialog"
      variant="confirmation"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p>{'선택한 장면을 영구 삭제해요.'}</p>
      {!(impact && impact.followingCount <= 1) && (
        <fieldset disabled={busy || !!pending} className="scene-delete-scopes">
          <label>
            <input
              type="radio"
              name={`delete-${sourceId}`}
              checked={scope === 'only'}
              onChange={() => setScope('only')}
            />
            {'이 장면만'}
          </label>
          <label>
            <input
              type="radio"
              name={`delete-${sourceId}`}
              checked={scope === 'following'}
              onChange={() => setScope('following')}
            />
            {`이 장면부터 이후까지 (${impact?.followingCount ?? 0}개)`}
          </label>
        </fieldset>
      )}
      <p className="muted">
        {'연결된 기억은 삭제하지 않고 다음 생성에서만 제외해요. 기억과 메모에서 정리할 수 있어요.'}
      </p>
      {scope === 'only' && (impact?.followingCount ?? 0) > 1 && (
        <p className="muted">
          {'중간 장면 하나만 삭제하면 이후 장면과 현재 채팅 변수는 유지돼요.'}
        </p>
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {'취소'}
        </button>
        <button
          type="button"
          className="delete-button"
          disabled={busy}
          onClick={() => void remove()}
        >
          {busy ? '삭제 중…' : pending ? '삭제 결과 다시 확인' : `선택한 장면 ${count}개 삭제`}
        </button>
      </div>
    </Dialog>
  );
}
