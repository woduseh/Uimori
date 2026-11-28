import { useEffect, useState } from 'react';
import { api } from './api.js';

import { toUiMessage } from './api-errors.js';

import { LoadingState } from './LoadingState.js';

export function InvalidStoryUi({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const compilable = text.startsWith('<a2ui>');
  useEffect(() => {
    if (!open || !compilable || reason !== null) return;
    const controller = new AbortController();
    setError(null);
    void api<{ failures: string[] }>('/story-ui/preview', { text }, 'POST', controller.signal)
      .then((result) => setReason(result.failures[0] ?? ''))
      .catch((cause) => {
        if (!controller.signal.aborted) setError(toUiMessage(cause));
      });
    return () => controller.abort();
  }, [open, compilable, reason, text]);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{'이야기 화면을 표시할 수 없어요.'}</summary>
      {compilable &&
        (reason ? (
          <p className="story-ui-failure">
            <strong>{'변환 오류'}</strong> <code>{reason}</code>
          </p>
        ) : (
          <LoadingState
            presentation="inline"
            loading={reason === null}
            error={error}
            label={'원인을 확인하는 중이에요…'}
          />
        ))}
      <pre>{text}</pre>
    </details>
  );
}
