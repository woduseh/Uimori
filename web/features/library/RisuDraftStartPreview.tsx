import { libraryEndpoints } from '#contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import type { RisuContentSource } from '../../../core/risu-native.js';
import { callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { previewIssueMessage } from './risu-preview-issues.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { RisuMessageSurface } from '../reader/LazyRisuMessageSurface.js';
import { usePreviewStoryUi } from './usePreviewStoryUi.js';
import { RunningIcon } from '../../ui/ui-icons.js';
import { useWindowViewport } from '../../ui/window-viewport.js';
import './risu-draft-preview.css';
import { SegmentedControl } from '../../ui/SegmentedControl.js';

const DRAFT_PREVIEW_DELAY_MS = 500;
const ignoreAction = async () => {};
let previewShownThisSession = true;

type Rendered = { html: string; css: string; issues: string[]; storyUiText?: string };

export function useDraftPreviewShown() {
  const [shown, setShown] = useState(previewShownThisSession);
  const toggle = () => {
    previewShownThisSession = !shown;
    setShown(!shown);
  };
  return [shown, toggle] as const;
}

export function FirstMessageWorkspace({
  field,
  preview,
  shown,
}: {
  field: ReactNode;
  preview: ReactNode;
  shown: boolean;
}) {
  const compact = useCompactLayout();
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  if (!compact)
    return (
      <div className="native-greeting">
        {field}
        {shown && preview}
      </div>
    );
  return (
    <div className="native-greeting">
      <SegmentedControl
        label={'첫 메시지 보기 방식'}
        size="compact"
        value={mode}
        options={[
          { value: 'edit', label: '편집' },
          { value: 'preview', label: '미리보기' },
        ]}
        onChange={setMode}
      />
      {mode === 'edit' ? field : preview}
    </div>
  );
}

export function RisuDraftStartPreview({
  contentId,
  revision,
  native,
  text,
  surfaceKey,
}: {
  contentId: string;
  revision: number;
  native: RisuContentSource;
  text: string;
  surfaceKey: string;
}) {
  const viewport = useWindowViewport();
  const requestPayload = {
    contentId,
    revision,
    native,
    text,
    viewportWidth: viewport?.width,
    viewportHeight: viewport?.height,
  };
  const payloadKey = JSON.stringify(requestPayload);
  const readPayload = useEffectEvent(() => requestPayload);
  const [debounced, setDebounced] = useState(() => ({ key: payloadKey, payload: requestPayload }));
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      setDebounced({ key: payloadKey, payload: readPayload() });
      return;
    }
    const timer = setTimeout(
      () => setDebounced({ key: payloadKey, payload: readPayload() }),
      DRAFT_PREVIEW_DELAY_MS
    );
    return () => clearTimeout(timer);
  }, [payloadKey]);

  const query = useQuery<Rendered>({
    queryKey: queryKeys.risuDraftStartPreview(debounced.key),
    queryFn: async ({ signal }) => {
      const value = await callEndpoint(
        libraryEndpoints.previewContentDraft,
        {
          id: debounced.payload.contentId,
          revision: debounced.payload.revision,
          nativeRisu: debounced.payload.native,
          text: debounced.payload.text,
          ...(debounced.payload.viewportWidth !== undefined &&
          debounced.payload.viewportHeight !== undefined
            ? {
                viewportWidth: debounced.payload.viewportWidth,
                viewportHeight: debounced.payload.viewportHeight,
              }
            : {}),
        },
        signal
      );
      if ('failure' in value) throw new Error(value.failure);
      return value;
    },
    placeholderData: keepPreviousData,
    retry: 0,
    refetchOnWindowFocus: false,
  });

  const rendered = query.data ?? null;
  const error = query.error ? toUiMessage(query.error) : null;
  const storyUi = usePreviewStoryUi(rendered?.storyUiText);
  const updating = debounced.key !== payloadKey || query.isFetching || storyUi.loading;
  const retry = () => {
    setDebounced({ key: payloadKey, payload: requestPayload });
    void query.refetch();
  };
  if (!rendered)
    return (
      <section className="risu-draft-preview" aria-label={'저장 전 미리보기'}>
        <LoadingState
          presentation="placeholder"
          loading={updating}
          error={error}
          errorLabel={'시작 화면을 미리 볼 수 없어요.'}
          label={'시작 화면을 불러오는 중이에요…'}
          onRetry={retry}
        />
      </section>
    );
  return (
    <section className="risu-draft-preview" aria-label={'저장 전 미리보기'} aria-busy={updating}>
      <div className="risu-draft-preview-status">
        <strong>{'저장 전 미리보기'}</strong>
        {updating && (
          <span role="status">
            <RunningIcon size={14} className="activity-spinner" aria-hidden="true" />
            {'갱신 중'}
          </span>
        )}
      </div>
      {error && (
        <div className="risu-draft-preview-error" role="alert">
          <p>{'시작 화면을 미리 볼 수 없어요.'}</p>
          <p className="muted">{error}</p>
        </div>
      )}
      <div className="risu-draft-preview-surface" data-stale={!!error || undefined}>
        <RisuMessageSurface
          html={rendered.html}
          css={rendered.css}
          revisionKey={surfaceKey}
          renderStoryUi={storyUi.renderStoryUi}
          disabled
          onAction={ignoreAction}
        />
      </div>
      {rendered.issues.length > 0 && (
        <details className="risu-draft-preview-issues">
          <summary>{`미리보기에서 확인이 필요한 항목 (${formatNumber(Number(rendered.issues.length))})`}</summary>
          <ul>
            {rendered.issues.map((issue) => (
              <li key={issue}>{previewIssueMessage(issue)}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
