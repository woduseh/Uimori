import { UiError } from './ui-error.js';

import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useEffect, useRef, useState } from 'react';
import { validateRisuContent, type RisuContent } from '../core/risu-content.js';
import type { Content, Library } from '../core/product.js';
import type { PackageModuleRef } from '../core/package-features.js';
import { ContentAvatar } from './ContentAvatar.js';
import { ContentPicker } from './ContentPicker.js';
import { IconButton } from './IconButton.js';
import { api, libraryChangedKey } from './api.js';
import { toUiMessage } from './api-errors.js';
import { CloseIcon, RefreshIcon } from './ui-icons.js';
import './package-authoring.css';
import { resourceFrame } from './live-frames.js';
import { watchLive } from './live-stream.js';
import { helperRefreshSpacing } from './poll-delays.js';

const referenceKey = (ref: PackageModuleRef | null | undefined) =>
  ref ? `${ref.id}@${ref.revision}` : '';
type ReferenceStatus = { content?: Content; error?: string };

export function PackageFeaturesEditor({
  value,
  onChange,
  onDirtyChange,
}: {
  value: RisuContent;
  onChange: (value: RisuContent) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [library, setLibrary] = useState<Library | null>(null),
    [statuses, setStatuses] = useState<Record<string, ReferenceStatus>>({});
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [listError, setListError] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null),
    [reload, setReload] = useState(0);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const actionVersion = useRef(0),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      actionVersion.current++;
    };
  }, []);
  const refsKey = JSON.stringify(value.modules ?? []);
  const scope = `${value.id}@${value.revision}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Switching packages invalidates actions and clears only the previous package's local drafts.
  useEffect(() => {
    actionVersion.current++;
    setBusy(false);
  }, [scope]);
  useEffect(() => {
    onDirtyChange?.(busy);
  }, [busy, onDirtyChange]);
  useEffect(() => {
    const refresh = () => setReload((current) => current + 1);
    const storage = (event: StorageEvent) => {
      if (event.key === libraryChangedKey) refresh();
    };
    const live = watchLive({
      match: resourceFrame,
      refresh: async () => refresh(),
      minIntervalMs: helperRefreshSpacing,
    });
    window.addEventListener('focus', refresh);
    window.addEventListener('uimori-resource-saved', refresh);
    window.addEventListener('storage', storage);
    return () => {
      live.dispose();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('uimori-resource-saved', refresh);
      window.removeEventListener('storage', storage);
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit reload retries the available module lists for this package.
  useEffect(() => {
    let active = true;
    setLoading(true);
    api<Library>('/library?view=summary')
      .then((contents) => {
        if (!active) return;
        setLibrary(contents);
        setListError(null);
      })
      .catch(() => {
        if (active) setListError('자료 목록을 불러오지 못했어요. 다시 조회해 주세요.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [value.id, reload]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Module selections, package switches and explicit reloads govern reads, not draft object identity.
  useEffect(() => {
    let active = true;
    const refs = value.modules ?? [];
    Promise.all(
      refs.map(async (ref) => {
        try {
          const content = await api<Content>(`/content/${encodeURIComponent(ref.id)}`);
          return [
            referenceKey(ref),
            content.package ? { content } : { error: '연결한 자료가 공통 모듈이 아니에요.' },
          ] as const;
        } catch {
          return [referenceKey(ref), { error: '연결한 자료를 찾거나 읽을 수 없어요.' }] as const;
        }
      })
    ).then((items) => {
      if (active) setStatuses(Object.fromEntries(items));
    });
    return () => {
      active = false;
    };
  }, [value.id, refsKey, reload]);

  const currentAction = (request: number, scope: string) =>
    alive.current &&
    actionVersion.current === request &&
    `${latest.current.value.id}@${latest.current.value.revision}` === scope;
  async function act(work: (request: number, id: string) => Promise<void>) {
    if (busy) return;
    const request = ++actionVersion.current,
      id = scope;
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
      const content = await api<Content>(`/content/${encodeURIComponent(item.id)}`);
      if (!currentAction(request, id)) return;
      if (!content.package) throw new UiError('공통 모듈만 연결할 수 있어요.');
      const current = latest.current.value;
      if (content.id === current.id || current.modules?.some((ref) => ref.id === content.id))
        throw new UiError('자기 자신이나 이미 연결한 자료는 추가할 수 없어요.');
      update({
        modules: [...(current.modules ?? []), { id: content.id, revision: content.revision }],
      });
    });
  }
  const retryRead = (
    <button
      type="button"
      className="secondary"
      disabled={busy || loading}
      onClick={() => setReload((current) => current + 1)}
    >
      <RefreshIcon size={16} aria-hidden="true" />
      {'다시 불러오기'}
    </button>
  );
  return (
    <div className="package-authoring-editor" aria-label={'패키지 모듈과 기능 편집'}>
      <section className="package-module-section">
        {(value.modules ?? []).map((ref) => {
          const status = statuses[referenceKey(ref)];
          return (
            <div className="package-module-row" key={ref.id}>
              <div className="package-module-identity">
                <ContentAvatar content={status?.content} title={status?.content?.title ?? ref.id} />
                <strong>{status?.content?.title ?? ref.id}</strong>
                <IconButton
                  className="ghost"
                  label={`${status?.content?.title ?? ref.id} 연결 해제`}
                  icon={CloseIcon}
                  disabled={busy}
                  onClick={() => {
                    update({ modules: value.modules?.filter((item) => item.id !== ref.id) });
                  }}
                />
              </div>
              {status?.error && (
                <NoticeBanner tone="error" actions={retryRead}>
                  {`${status.error} 자료를 다시 확인하거나 연결을 해제해 주세요.`}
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
            excludeIds={[value.id, ...(value.modules ?? []).map((ref) => ref.id)]}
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
