import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { toUiMessage } from './api-errors.js';
import { Dialog } from './Dialog.js';
import { queryKeys } from './lib/query-client.js';
import { nativeInteractionRetryDelay } from './poll-delays.js';

type Interaction = {
  id: string;
  kind: 'input' | 'select' | 'confirm';
  prompt: string;
  choices?: string[];
};

export function RisuInteractionDialog({
  chatId,
  refreshKey = 0,
  onError,
}: {
  chatId: string;
  refreshKey?: number;
  onError: (error: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const priorRefresh = useRef(refreshKey);

  const interactionsQuery = useQuery({
    queryKey: queryKeys.risuInteractions(chatId),
    queryFn: ({ signal }) =>
      api<{ interactions: Interaction[] }>(
        `/chats/${encodeURIComponent(chatId)}/risu-interactions`,
        undefined,
        'GET',
        AbortSignal.any([signal, AbortSignal.timeout(5000)])
      ),
    staleTime: 0,
    retry: () => typeof document === 'undefined' || !document.hidden,
    retryDelay: (attempt) =>
      Math.min(
        nativeInteractionRetryDelay.longest,
        nativeInteractionRetryDelay.first * 2 ** Math.max(0, attempt - 1)
      ),
  });

  const item = interactionsQuery.data?.interactions[0];

  useEffect(() => {
    if (priorRefresh.current === refreshKey) return;
    priorRefresh.current = refreshKey;
    void queryClient.invalidateQueries({ queryKey: queryKeys.risuInteractions(chatId) });
  }, [chatId, queryClient, refreshKey]);

  useEffect(() => {
    if (item?.id) setValue('');
  }, [item?.id]);

  const answer = async (answer: string | boolean) => {
    if (!item || busy) return;
    const answeredId = item.id;
    setBusy(true);
    try {
      await api(`/chats/${chatId}/risu-interactions/${answeredId}`, { answer });
      await queryClient.cancelQueries({ queryKey: queryKeys.risuInteractions(chatId) });
      queryClient.setQueryData<{ interactions: Interaction[] }>(
        queryKeys.risuInteractions(chatId),
        (current) =>
          current
            ? { interactions: current.interactions.filter((entry) => entry.id !== answeredId) }
            : current
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.risuInteractions(chatId) });
    } catch (error) {
      onError(toUiMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={!!item}
      title={'카드 입력'}
      onClose={() => void answer(item?.kind === 'confirm' ? false : '')}
    >
      <p style={{ whiteSpace: 'pre-wrap' }}>{item?.prompt}</p>
      {item?.kind === 'input' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void answer(value);
          }}
        >
          <input
            aria-label={'입력 내용'}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            maxLength={10000}
            autoFocus
          />
          <button disabled={busy} type="submit">
            {'확인'}
          </button>
        </form>
      )}
      {item?.kind === 'select' &&
        item.choices?.map((choice, index) => (
          <button
            key={`${index}:${choice}`}
            disabled={busy}
            onClick={() => void answer(String(index))}
          >
            {choice}
          </button>
        ))}
      {item?.kind === 'confirm' && (
        <button disabled={busy} onClick={() => void answer(true)}>
          {'확인'}
        </button>
      )}
      <button disabled={busy} onClick={() => void answer(item?.kind === 'confirm' ? false : '')}>
        {'취소'}
      </button>
    </Dialog>
  );
}
