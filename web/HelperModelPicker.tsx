import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { promptEndpoints } from '#contracts';
import type { Library, ModelWorkspace } from '../core/product.js';
import { callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { ChatModelPicker } from './ChatModelPicker.js';
import { queryKeys } from './lib/query-client.js';
import { NoticeBanner } from './NoticeBanner.js';
import { TransientNotice } from './TransientNotice.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';

export function HelperModelPicker({
  open,
  library,
  onClose,
  onManage,
  onSaved,
}: {
  open: boolean;
  library: Library;
  onClose: () => void;
  onManage: () => void;
  onSaved: (workspace: ModelWorkspace) => void;
}) {
  const queryClient = useQueryClient();
  const shared = usePromptWorkspace();
  const [writeError, setWriteError] = useState<string | null>(null);
  const [needsFreshRead, setNeedsFreshRead] = useState(false);
  const [pending, setPending] = useState(false);
  const [accepted, setAccepted] = useState<ModelWorkspace | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const epoch = useRef(0);
  const locked = useRef(false);
  const updateLabel = useRef(onSaved);
  updateLabel.current = onSaved;
  const latestRevision = useRef(0);
  latestRevision.current = Math.max(latestRevision.current, shared.workspace?.revision ?? 0);

  const query = useQuery<ModelWorkspace>({
    queryKey: queryKeys.modelWorkspace,
    queryFn: ({ signal }) =>
      callEndpoint(promptEndpoints.readModelWorkspace, {}, signal) as Promise<ModelWorkspace>,
    enabled: open,
    staleTime: 0,
  });

  const syncedAt = useRef(0);
  useEffect(() => {
    if (!open) {
      syncedAt.current = 0;
      epoch.current++;
      return;
    }
    setWriteError(null);
    setNeedsFreshRead(false);
  }, [open]);

  useEffect(() => {
    const value = query.data;
    if (!open || !value || query.dataUpdatedAt === syncedAt.current) return;
    syncedAt.current = query.dataUpdatedAt;
    setNeedsFreshRead(false);
    if (value.revision >= latestRevision.current) {
      latestRevision.current = value.revision;
      updateLabel.current(value);
    }
  }, [open, query.data, query.dataUpdatedAt]);

  const workspace = query.data ?? null;
  const current =
    shared.workspace && shared.workspace.revision > (workspace?.revision ?? -1)
      ? {
          revision: shared.workspace.revision,
          helperModel: shared.workspace.helperModel,
          routes: shared.workspace.modelRoutes,
          translationPolicy: shared.workspace.translationPolicy,
        }
      : workspace;
  const reading = open && query.isFetching;
  const readError = open && query.error ? toUiMessage(query.error) : null;
  const needsRead = needsFreshRead || query.isError || !workspace;

  async function select(modelId: string | undefined) {
    if (!current || needsRead || reading || locked.current) return;
    if (current.helperModel?.id === modelId) {
      onClose();
      return;
    }
    const owner = epoch.current;
    locked.current = true;
    setPending(true);
    setWriteError(null);
    setNotice(null);
    try {
      const value = (await callEndpoint(promptEndpoints.updateModelWorkspace, {
        expectedRevision: current.revision,
        routes: current.routes,
        translationPolicy: current.translationPolicy,
        helperModel: modelId ? { id: modelId } : null,
      })) as ModelWorkspace;
      setAccepted((old) => (old && old.revision > value.revision ? old : value));
      queryClient.setQueryData<ModelWorkspace>(queryKeys.modelWorkspace, (old) =>
        old && old.revision > value.revision ? old : value
      );
      if (value.revision >= latestRevision.current) {
        latestRevision.current = value.revision;
        updateLabel.current(value);
      }
      setNotice('도우미 모델을 변경했어요.');
      if (epoch.current === owner) onClose();
    } catch (cause) {
      if (epoch.current === owner) {
        setWriteError(toUiMessage(cause));
        setNeedsFreshRead(true);
      }
    } finally {
      locked.current = false;
      setPending(false);
    }
  }
  const refreshFailed =
    accepted && shared.error && (shared.workspace?.revision ?? 0) < accepted.revision;
  return (
    <>
      <ChatModelPicker
        open={open}
        scopeKey="global-helper"
        purpose="helper"
        library={library}
        selectedModelId={current?.helperModel?.id}
        disabled={!current || needsRead}
        loading={reading}
        pending={pending}
        error={writeError ?? readError}
        errorLabel={writeError ? '모델 설정을 다시 불러와 변경 결과를 확인해 주세요.' : undefined}
        onRetry={() => {
          setWriteError(null);
          void query.refetch();
          void shared.refresh();
        }}
        onSelect={(modelId) => void select(modelId)}
        onClose={onClose}
        onManage={onManage}
      />
      {refreshFailed && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" onClick={() => void shared.refresh()}>
              {'다시 불러오기'}
            </button>
          }
        >
          {shared.error && `도우미 모델은 변경했지만 설정을 다시 읽지 못했어요: ${shared.error}`}
        </NoticeBanner>
      )}
      <TransientNotice content={notice} />
    </>
  );
}
