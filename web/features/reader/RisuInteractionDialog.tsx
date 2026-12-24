import { risuEndpoints, type RisuNativeInteraction } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { nativeInteractionRetryDelay } from '../../lib/poll-delays.js';
import { queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';
import { Dialog } from '../../ui/Dialog.js';
import './risu-interaction-dialog.css';

function interactionTitle(kind?: RisuNativeInteraction['kind']): string {
  if (kind === 'select') return '카드 선택';
  if (kind === 'confirm') return '카드 확인';
  return '카드 입력';
}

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
  const inputRef = useRef<HTMLInputElement>(null);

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
    if (!item?.id) return;
    setValue(item.kind === 'input' ? (item.defaultValue ?? '') : '');
    if (item.kind === 'input') {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [item?.id, item?.kind, item?.defaultValue]);

  const answer = async (answerValue: string | boolean) => {
    if (!item) return;
    const answeredId = item.id;
    await answerAction.run(async () => {
      await callEndpoint(risuEndpoints.answerInteraction, {
        id: chatId,
        interactionId: answeredId,
        answer: answerValue,
      });
      await queryClient.cancelQueries({ queryKey: queryKeys.risuInteractions(chatId) });
      queryClient.setQueryData<{ interactions: RisuNativeInteraction[] }>(
        queryKeys.risuInteractions(chatId),
        (current) =>
          current
            ? { interactions: current.interactions.filter((entry) => entry.id !== answeredId) }
            : current
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.risuInteractions(chatId) });
    });
  };

  const dismiss = () => {
    if (busy) return;
    void answer(item?.kind === 'confirm' ? false : '');
  };

  return (
    <Dialog
      open={!!item}
      title={interactionTitle(item?.kind)}
      className="risu-interaction-dialog"
      onClose={dismiss}
    >
      {item?.prompt && <p className="risu-interaction-prompt">{item.prompt}</p>}
      {item?.kind === 'input' && (
        <form
          className="risu-interaction-form"
          onSubmit={(event) => {
            event.preventDefault();
            void answer(value);
          }}
        >
          <input
            ref={inputRef}
            className="risu-interaction-input"
            aria-label={'입력 내용'}
            placeholder={'내용을 입력하세요'}
            value={value}
            disabled={busy}
            onChange={(event) => setValue(event.target.value)}
            maxLength={10000}
          />
          <div className="form-actions">
            <button type="button" className="secondary" disabled={busy} onClick={dismiss}>
              {'취소'}
            </button>
            <button className="primary" disabled={busy} type="submit">
              {'확인'}
            </button>
          </div>
        </form>
      )}
      {item?.kind === 'select' && (
        <>
          <div className="risu-interaction-choices" role="group" aria-label={'선택지'}>
            {item.choices?.map((choice, index) => (
              <button
                key={`${index}:${choice}`}
                type="button"
                className="risu-interaction-choice"
                disabled={busy}
                onClick={() => void answer(String(index))}
              >
                <span className="risu-interaction-choice-index" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="risu-interaction-choice-label">{choice}</span>
              </button>
            ))}
          </div>
          <div className="form-actions">
            <button type="button" className="secondary" disabled={busy} onClick={dismiss}>
              {'취소'}
            </button>
          </div>
        </>
      )}
      {item?.kind === 'confirm' && (
        <div className="form-actions">
          <button type="button" className="secondary" disabled={busy} onClick={dismiss}>
            {'취소'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void answer(true)}
          >
            {'확인'}
          </button>
        </div>
      )}
    </Dialog>
  );
}
