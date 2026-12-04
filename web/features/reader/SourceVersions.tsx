import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { SourceVersions as Versions } from '../../../core/source-versions.js';
import { storyUiEditableText } from '#story-ui/scan';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';

export function SourceVersions({
  sourceId,
  role = 'original',
  revision,
  draft,
  disabled,
  onApply,
}: {
  sourceId: string;
  role?: 'original' | 'translation';
  revision: number;
  draft: string;
  disabled: boolean;
  onApply: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(0);
  const [priorDraft, setPriorDraft] = useState<string | null>(null);
  const query = useQuery<Versions>({
    queryKey: [...queryKeys.sourceVersions(sourceId), role],
    queryFn: ({ signal }) =>
      callEndpoint(
        role === 'translation'
          ? readerEndpoints.readTranslationVersions
          : readerEndpoints.readSourceVersions,
        { sourceId },
        signal
      ),
    enabled: open,
    staleTime: 0,
  });
  const versions = open ? (query.data ?? null) : null;
  const error = open && query.error ? toUiMessage(query.error) : null;
  useEffect(() => {
    if (versions)
      setSelected(versions.versions[1]?.revision ?? versions.versions[0]?.revision ?? 0);
  }, [versions]);
  const version = versions?.versions.find((item) => item.revision === selected);
  const versionText = version ? storyUiEditableText(version.text) : '';
  const label = (value: number) => {
    if (value === versions?.currentRevision) return '현재 저장본';
    if (role === 'original' && value === 0) return '최초 원문';
    if (versions?.versions[1]?.revision === value) return '직전 저장본';
    return role === 'translation' ? `번역 버전 ${value}` : `원문 버전 ${value}`;
  };
  return (
    <details className="source-versions" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{'저장본 비교'}</summary>
      {open && (
        <>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          {!versions && !error && (
            <LoadingState presentation="inline" label={'저장본을 불러오는 중이에요…'} />
          )}
          {versions && version && (
            <>
              <label>
                {'비교할 저장본'}
                <select
                  value={selected}
                  onChange={(event) => setSelected(Number(event.target.value))}
                >
                  {versions.versions.map((item) => (
                    <option key={item.revision} value={item.revision}>
                      {label(item.revision)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="source-versions-comparison">
                <div>
                  <strong>{label(selected)}</strong>
                  <pre>{versionText}</pre>
                </div>
                <div>
                  <strong>{'편집 중인 초안'}</strong>
                  <pre>{draft}</pre>
                </div>
              </div>
              <div className="form-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={
                    disabled || versions.currentRevision !== revision || draft === versionText
                  }
                  onClick={() => {
                    setPriorDraft(draft);
                    onApply(versionText);
                  }}
                >
                  {'선택한 저장본 불러오기'}
                </button>
                {priorDraft !== null && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled}
                    onClick={() => {
                      onApply(priorDraft);
                      setPriorDraft(null);
                    }}
                  >
                    {'불러오기 전 초안으로 돌아가기'}
                  </button>
                )}
              </div>
              {versions.currentRevision !== revision && (
                <p role="alert">{'저장본이 바뀌었어요. 편집기를 다시 열어 확인해 주세요.'}</p>
              )}
            </>
          )}
        </>
      )}
    </details>
  );
}
