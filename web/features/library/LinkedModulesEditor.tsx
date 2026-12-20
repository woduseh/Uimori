import { useQuery } from '@tanstack/react-query';
import { libraryEndpoints } from '#contracts';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  type Content,
  type Library,
} from '../../../core/product.js';
import type { PackageModuleRef } from '../../../core/package-features.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CloseIcon, RefreshIcon } from '../../ui/ui-icons.js';
import { ContentAvatar } from './ContentAvatar.js';
import { ContentPicker } from './ContentPicker.js';
import './linked-modules-editor.css';

const referenceKey = (content: Pick<Content, 'id' | 'revision'>) =>
  `${content.id}@${content.revision}`;

export function LinkedModulesEditor({
  selfId,
  modules,
  disabled = false,
  compact = false,
  heading = '연결 모듈',
  description = '이 자료를 쓰는 채팅에 자동으로 함께 포함해요.',
  onChange,
}: {
  selfId?: string;
  modules: readonly PackageModuleRef[];
  disabled?: boolean;
  compact?: boolean;
  heading?: string;
  description?: string;
  onChange: (modules: PackageModuleRef[]) => void;
}) {
  const libraryQuery = useQuery<Library>({
    queryKey: queryKeys.library,
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>,
  });
  const library = libraryQuery.data ?? null;
  const loading = libraryQuery.isFetching;
  const listError = libraryQuery.error
    ? '자료 목록을 불러오지 못했어요. 다시 불러와 주세요.'
    : null;
  const contents = library?.contents ?? [];
  const moduleCandidates = contents.filter(
    (item) =>
      isNativeModuleContent(item) ||
      (isLegacyRisuContent(item) && Boolean(item.package)) ||
      Boolean(item.hasPackage)
  );
  const excludeIds = [...(selfId ? [selfId] : []), ...modules.map((ref) => ref.id)];

  const addModule = (reference: string) => {
    const selected = moduleCandidates.find((item) => referenceKey(item) === reference);
    if (!selected) return;
    if (selected.id === selfId || modules.some((ref) => ref.id === selected.id)) return;
    onChange([...modules, { id: selected.id, revision: selected.revision }]);
  };

  const retryRead = (
    <button
      type="button"
      className="secondary"
      disabled={disabled || loading}
      onClick={() => void libraryQuery.refetch()}
    >
      <RefreshIcon size={16} aria-hidden="true" />
      {'다시 불러오기'}
    </button>
  );

  const body = (
    <>
      {description && <p className="entity-helper-text linked-modules-help">{description}</p>}
      {modules.length > 0 && (
        <ul className="linked-modules-list" aria-label={heading}>
          {modules.map((ref) => {
            const item = contents.find((candidate) => candidate.id === ref.id);
            const isValidModule = Boolean(
              item &&
                (isNativeModuleContent(item) ||
                  (isLegacyRisuContent(item) && Boolean(item.package)) ||
                  Boolean(item.hasPackage))
            );
            const missing = Boolean(library && !loading && !item);
            const invalidKind = Boolean(library && !loading && item && !isValidModule);
            const title = item?.title ?? ref.id;
            return (
              <li className="linked-modules-item" key={ref.id}>
                <div className="linked-modules-row">
                  <ContentAvatar content={isValidModule ? item : null} title={title} />
                  <span className="linked-modules-title">{title}</span>
                  <IconButton
                    className="ghost"
                    icon={CloseIcon}
                    size={16}
                    label={`${title} 연결 해제`}
                    disabled={disabled}
                    onClick={() => onChange(modules.filter((entry) => entry.id !== ref.id))}
                  />
                </div>
                {(missing || invalidKind) && (
                  <NoticeBanner tone="error" actions={retryRead}>
                    {missing
                      ? '연결한 모듈을 찾거나 읽을 수 없어요. 연결을 해제하거나 다시 확인해 주세요.'
                      : '연결한 자료가 모듈이 아니에요. 연결을 해제해 주세요.'}
                  </NoticeBanner>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="linked-modules-add">
        <ContentPicker
          library={{
            ...(library ?? { contents: [], connections: [], models: [], assets: [] }),
            contents: moduleCandidates,
          }}
          value=""
          role="module"
          label="연결할 모듈 추가"
          disabled={disabled || loading || !library}
          excludeIds={excludeIds}
          onChange={addModule}
        />
      </div>
      {loading && !library && (
        <LoadingState presentation="inline" label="모듈 목록을 불러오는 중이에요…" />
      )}
      {listError && (
        <NoticeBanner tone="error" actions={retryRead}>
          {listError}
        </NoticeBanner>
      )}
    </>
  );

  if (compact) {
    return (
      <div className="linked-modules-editor" data-testid="linked-modules-editor">
        {body}
      </div>
    );
  }

  return (
    <section
      className="native-authoring linked-modules-editor"
      aria-label={heading}
      data-testid="linked-modules-editor"
    >
      <h3>{heading}</h3>
      {body}
    </section>
  );
}
