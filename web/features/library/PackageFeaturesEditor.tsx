import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { libraryEndpoints } from '#contracts';
import type { PackageModuleRef } from '../../../core/package-features.js';
import { isLegacyRisuContent, type Content, type Library } from '../../../core/product.js';
import { type RisuContent, validateRisuContent } from '../../../core/risu-content.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ContentAvatar } from './ContentAvatar.js';
import { ContentPicker } from './ContentPicker.js';
import { IconButton } from '../../ui/IconButton.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { UiError } from '../../lib/ui-error.js';
import { CloseIcon, RefreshIcon } from '../../ui/ui-icons.js';
import './package-authoring.css';

const referenceKey = (ref: PackageModuleRef | null | undefined) =>
  ref ? `${ref.id}@${ref.revision}` : '';

export function PackageFeaturesEditor({
  value,
  onChange,
  onDirtyChange,
}: {
  value: RisuContent;
  onChange: (value: RisuContent) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const actionVersion = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      actionVersion.current++;
    };
  }, []);
  const scope = `${value.id}@${value.revision}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Switching packages invalidates actions and clears only the previous package's local drafts.
  useEffect(() => {
    actionVersion.current++;
    setBusy(false);
  }, [scope]);
  useEffect(() => {
    onDirtyChange?.(busy);
  }, [busy, onDirtyChange]);

  const libraryQuery = useQuery<Library>({
    queryKey: queryKeys.library,
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>,
  });
  const library = libraryQuery.data ?? null;
  const loading = libraryQuery.isFetching;
  const listError = libraryQuery.error
    ? '자료 목록을 불러오지 못했어요. 다시 조회해 주세요.'
    : null;

  const refs = value.modules ?? [];
  const moduleQueries = useQueries({
    queries: refs.map((ref) => ({
      queryKey: queryKeys.content(ref.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        callEndpoint(libraryEndpoints.readContent, { id: ref.id }, signal) as Promise<Content>,
    })),
  });

  const currentAction = (request: number, id: string) =>
    alive.current &&
    actionVersion.current === request &&
    `${latest.current.value.id}@${latest.current.value.revision}` === id;
  async function act(work: (request: number, id: string) => Promise<void>) {
    if (busy) return;
    const request = ++actionVersion.current;
    const id = scope;
    setBusy(true);
    setError(null);
    try {
      await work(request, id);
    } catch (caught) {
      if (currentAction(request, id)) setError(toUiMessage(caught));
    } finally {
      if (currentAction(request, id)) setBusy(false);
    }
  }
  function update(part: Partial<RisuContent>): boolean {
    try {
      latest.current.onChange(validateRisuContent({ ...latest.current.value, ...part }));
      setError(null);
      return true;
    } catch (caught) {
      setError(toUiMessage(caught));
      return false;
    }
  }
  async function addModule(reference: string) {
    const item = library?.contents.find((content) => referenceKey(content) === reference);
    if (!item) return;
    await act(async (request, id) => {
      const content = (await callEndpoint(libraryEndpoints.readContent, {
        id: item.id,
      })) as Content;
      if (!currentAction(request, id)) return;
      if (!isLegacyRisuContent(content) || !content.package)
        throw new UiError('공통 모듈만 연결할 수 있어요.');
      const current = latest.current.value;
      if (content.id === current.id || current.modules?.some((ref) => ref.id === content.id))
        throw new UiError('자기 자신이나 이미 연결한 자료는 추가할 수 없어요.');
      queryClient.setQueryData(queryKeys.content(content.id), content);
      update({
        modules: [...(current.modules ?? []), { id: content.id, revision: content.revision }],
      });
    });
  }
  const reloadAll = () => {
    void libraryQuery.refetch();
    for (const query of moduleQueries) void query.refetch();
  };
  const retryRead = (
    <button type="button" className="secondary" disabled={busy || loading} onClick={reloadAll}>
      <RefreshIcon size={16} aria-hidden="true" />
      {'다시 불러오기'}
    </button>
  );
  return (
    <div className="package-authoring-editor" aria-label={'패키지 모듈과 기능 편집'}>
      <section className="package-module-section">
        {refs.map((ref, index) => {
          const query = moduleQueries[index];
          const content = query?.data;
          const hasRisuPackage = Boolean(
            content && isLegacyRisuContent(content) && content.package
          );
          const statusError = query?.error
            ? '연결한 자료를 찾거나 읽을 수 없어요.'
            : content && !hasRisuPackage
              ? '연결한 자료가 공통 모듈이 아니에요.'
              : undefined;
          const validContent = hasRisuPackage ? content : undefined;
          return (
            <div className="package-module-row" key={ref.id}>
              <div className="package-module-identity">
                <ContentAvatar content={validContent} title={validContent?.title ?? ref.id} />
                <strong>{validContent?.title ?? ref.id}</strong>
                <IconButton
                  className="ghost"
                  label={`${validContent?.title ?? ref.id} 연결 해제`}
                  icon={CloseIcon}
                  disabled={busy}
                  onClick={() => {
                    update({ modules: value.modules?.filter((item) => item.id !== ref.id) });
                  }}
                />
              </div>
              {statusError && (
                <NoticeBanner tone="error" actions={retryRead}>
                  {`${statusError} 자료를 다시 확인하거나 연결을 해제해 주세요.`}
                </NoticeBanner>
              )}
            </div>
          );
        })}
        <div className="package-module-connect">
          <ContentPicker
            library={library ?? { contents: [], connections: [], models: [], assets: [] }}
            value=""
            onChange={(reference) => void addModule(reference)}
            role="module"
            label={'연결할 공통 모듈'}
            disabled={busy || loading || !library}
            excludeIds={[value.id, ...refs.map((ref) => ref.id)]}
          />
        </div>
      </section>
      <div className="package-module-status" aria-live="polite">
        {loading && (
          <LoadingState presentation="inline" label={'자료와 기능 목록을 불러오는 중이에요…'} />
        )}
        {busy && <LoadingState presentation="inline" label={'선택한 자료를 불러오는 중이에요…'} />}
      </div>
      {listError && (
        <NoticeBanner tone="error" actions={retryRead}>
          {listError}
        </NoticeBanner>
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </div>
  );
}
