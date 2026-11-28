import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { useState } from 'react';
import type { Content } from '../core/product.js';
import { api } from './api.js';
import { RisuMessageSurface } from './RisuMessageSurface.js';
import { useWindowViewport } from './window-viewport.js';
import { useRetryableEffect } from './useRetryableEffect.js';
import { previewIssueMessage } from './risu-preview-issues.js';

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
  const [preview, setPreview] = useState<{
    identity: string;
    html: string;
    css: string;
    issues: string[];
  } | null>(null);
  const [failure, setFailure] = useState<{
    identity: string;
    error: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const error = failure?.identity === identity ? failure.error : null;
  const retryPreview = useRetryableEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const query = new URLSearchParams({
      revision: String(content.revision),
      startId,
      ...(userName ? { userName } : {}),
      ...(viewport
        ? { viewportWidth: String(viewport.width), viewportHeight: String(viewport.height) }
        : {}),
    });
    void api<{ html: string; css: string; issues: string[] }>(
      `/content/${encodeURIComponent(content.id)}/risu-preview?${query}`,
      undefined,
      'GET',
      controller.signal
    )
      .then((value) => {
        if (!controller.signal.aborted) {
          setPreview({ identity, ...value });
          setFailure(null);
        }
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setFailure({ identity, error: toUiMessage(caught) });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [content.id, content.revision, startId, userName, identity, viewport]);
  if (!preview || preview.identity !== identity || error)
    return (
      <LoadingState
        presentation="placeholder"
        loading={loading}
        error={error}
        errorLabel={'시작 화면을 미리 볼 수 없어요.'}
        label={'시작 화면을 불러오는 중이에요…'}
        onRetry={() => {
          setLoading(true);
          retryPreview();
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
