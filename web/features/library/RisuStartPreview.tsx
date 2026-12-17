import { libraryEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { isNativeWorkContent, type Content } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { RisuMessageSurface } from '../reader/RisuMessageSurface.js';
import { previewIssueMessage } from './risu-preview-issues.js';
import { usePreviewStoryUi } from './usePreviewStoryUi.js';
import { useWindowViewport } from '../../ui/window-viewport.js';

export function RisuStartPreview({
  content,
  startId,
  userName,
}: {
  content: Content;
  startId: string;
  userName?: string;
}) {
  const viewport = useWindowViewport();
  const identity = `${content.id}:${content.revision}:${startId}:${userName ?? ''}`;
  const viewportKey = viewport ? `${viewport.width}x${viewport.height}` : '';

  const previewQuery = useQuery<{
    html: string;
    css: string;
    issues: string[];
    storyUiText?: string;
  }>({
    queryKey: queryKeys.risuStartPreview(identity, viewportKey),
    queryFn: ({ signal }) =>
      callEndpoint(
        libraryEndpoints.previewContent,
        {
          id: content.id,
          revision: content.revision,
          startId,
          ...(userName ? { userName } : {}),
          ...(viewport ? { viewportWidth: viewport.width, viewportHeight: viewport.height } : {}),
        },
        signal
      ),
    staleTime: Number.POSITIVE_INFINITY,
  });

  const preview = previewQuery.data ?? null;
  const error = previewQuery.error ? toUiMessage(previewQuery.error) : null;
  const isNativeWork = isNativeWorkContent(content);
  const workStoryUi = isNativeWork ? content.work?.presentation?.storyUi : undefined;
  const storyUi = usePreviewStoryUi(preview?.storyUiText, { workStoryUi, isNativeWork });

  if (!preview || error || storyUi.loading)
    return (
      <LoadingState
        presentation="placeholder"
        loading={previewQuery.isFetching || storyUi.loading}
        error={error}
        errorLabel={'시작 화면을 미리 볼 수 없어요.'}
        label={'시작 화면을 불러오는 중이에요…'}
        onRetry={() => {
          void previewQuery.refetch();
        }}
      />
    );
  return (
    <>
      <RisuMessageSurface
        html={preview.html}
        css={preview.css}
        revisionKey={identity}
        renderStoryUi={storyUi.renderStoryUi}
        disabled
        onAction={async () => {}}
      />
      {preview.issues.length > 0 && (
        <details>
          <summary>{`미리보기에서 확인이 필요한 항목 (${formatNumber(Number(preview.issues.length))})`}</summary>
          <ul>
            {preview.issues.map((issue) => (
              <li key={issue}>{previewIssueMessage(issue)}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
