import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { StoryUiStyleSetting, WorkStoryUiStyleInput } from '#story-ui/scan';
import { callEndpoint } from '../../lib/api.js';
import { StoryUi } from './LazyStoryUi.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useStoryUiSegments } from './story-ui-parser.js';

export function StoryUiPreviewBlock({
  text,
  style,
  workStoryUi,
  disableVariableSync,
  allowRegex,
  allowedImageUrls,
  disableBotAssets,
  runId,
  failed = null,
  actionNote,
}: {
  text: string;
  style?: StoryUiStyleSetting;
  workStoryUi?: WorkStoryUiStyleInput;
  disableVariableSync?: boolean;
  allowRegex?: boolean;
  allowedImageUrls?: readonly string[];
  disableBotAssets?: boolean;
  runId?: string;
  failed?: ReactNode;
  actionNote?: string;
}) {
  const compilable = text.startsWith('<a2ui>') && text.endsWith('</a2ui>');
  const key = JSON.stringify([runId ?? '', allowRegex ?? '', text]);
  const query = useQuery<string>({
    queryKey: queryKeys.storyUiPreview('render', key),
    queryFn: async ({ signal }) => {
      try {
        const result = await callEndpoint(
          readerEndpoints.previewStoryUi,
          {
            text,
            ...(runId === undefined ? {} : { runId }),
            ...(allowRegex === undefined ? {} : { allowRegex }),
          },
          signal
        );
        return result.text;
      } catch (cause) {
        if (signal.aborted) throw cause;
        return '';
      }
    },
    enabled: compilable,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 0,
    refetchOnWindowFocus: false,
  });
  const preview = compilable ? query.data : undefined;
  const part = useStoryUiSegments(preview ?? '')?.find((entry) => entry.kind === 'ui');
  if (preview === undefined)
    return <LoadingState presentation="placeholder" label={'이야기 화면을 구성하는 중이에요…'} />;
  return part?.kind === 'ui' ? (
    <StoryUi
      segment={part}
      style={style}
      workStoryUi={workStoryUi}
      disableVariableSync={disableVariableSync}
      allowRegex={allowRegex}
      allowedImageUrls={allowedImageUrls}
      disableBotAssets={disableBotAssets}
      actionNote={actionNote}
    />
  ) : (
    failed
  );
}
