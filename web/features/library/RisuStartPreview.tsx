import { useQuery } from '@tanstack/react-query';
import type { Content } from '../../../core/product.js';
import { api } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { RisuMessageSurface } from '../reader/RisuMessageSurface.js';
import { previewIssueMessage } from './risu-preview-issues.js';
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

  const previewQuery = useQuery<{ html: string; css: string; issues: string[] }>({
    queryKey: queryKeys.risuStartPreview(identity, viewportKey),
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({
        revision: String(content.revision),
        startId,
        ...(userName ? { userName } : {}),
        ...(viewport
          ? { viewportWidth: String(viewport.width), viewportHeight: String(viewport.height) }
          : {}),
      });
      return api<{ html: string; css: string; issues: string[] }>(
        `/content/${encodeURIComponent(content.id)}/risu-preview?${query}`,
        undefined,
        'GET',
        signal
      );
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

  const preview = previewQuery.data ?? null;
  const error = previewQuery.error ? toUiMessage(previewQuery.error) : null;

  if (!preview || error)
    return (
      <LoadingState
        presentation="placeholder"
        loading={previewQuery.isFetching}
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
