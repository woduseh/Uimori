import { risuEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { queryKeys } from '../../lib/query-client.js';
import { nativeInteractionRetryDelay } from '../../lib/poll-delays.js';
import { useAction } from '../../lib/useAction.js';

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
  const answerAction = useAction({ onError });
  const busy = answerAction.busy;
  const priorRefresh = useRef(refreshKey);

  const interactionsQuery = useQuery({
    queryKey: queryKeys.risuInteractions(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        risuEndpoints.listInteractions,
        { id: chatId },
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
    if (!item) return;
    const answeredId = item.id;
    await answerAction.run(async () => {
      await callEndpoint(risuEndpoints.answerInteraction, {
        id: chatId,
        interactionId: answeredId,
        answer,
      });
      await queryClient.cancelQueries({ queryKey: queryKeys.risuInteractions(chatId) });
      queryClient.setQueryData<{ interactions: Interaction[] }>(
        queryKeys.risuInteractions(chatId),
        (current) =>
          current
            ? { interactions: current.interactions.filter((entry) => entry.id !== answeredId) }
            : current
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.risuInteractions(chatId) });
    });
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
            type="button"
            disabled={busy}
            onClick={() => void answer(String(index))}
          >
            {choice}
          </button>
        ))}
      {item?.kind === 'confirm' && (
        <button type="button" disabled={busy} onClick={() => void answer(true)}>
          {'확인'}
        </button>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void answer(item?.kind === 'confirm' ? false : '')}
      >
        {'취소'}
      </button>
    </Dialog>
  );
}
