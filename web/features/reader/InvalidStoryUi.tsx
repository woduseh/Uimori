import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';

export function InvalidStoryUi({ text, allowRegex }: { text: string; allowRegex?: boolean }) {
  const [open, setOpen] = useState(false);
  const compilable = text.startsWith('<a2ui>');
  const key = allowRegex === undefined ? text : JSON.stringify([allowRegex, text]);
  const query = useQuery<string>({
    queryKey: queryKeys.storyUiPreview('failures', key),
    queryFn: async ({ signal }) => {
      const result = await callEndpoint(
        readerEndpoints.previewStoryUi,
        { text, ...(allowRegex === undefined ? {} : { allowRegex }) },
        signal
      );
      return result.failures[0] ?? '';
    },
    enabled: open && compilable,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 0,
    refetchOnWindowFocus: false,
  });
  const reason = query.data ?? null;
  const error = query.error ? toUiMessage(query.error) : null;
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
            loading={reason === null && !error}
            error={error}
            label={'원인을 확인하는 중이에요…'}
          />
        ))}
      <pre>{text}</pre>
    </details>
  );
}
