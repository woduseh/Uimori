import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatNumber } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useEffect, useRef, useState } from 'react';
import type { ChatProfile, ContentListItem, Library } from '../../../core/product.js';
import type { ContentAttachment } from '../../../core/risu-content.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { ContentPicker } from '../library/ContentPicker.js';
import { IconButton } from '../../ui/IconButton.js';
import { queryKeys } from '../../lib/query-client.js';
import { CloseIcon, EditIcon, LoreIcon, TranslateIcon } from '../../ui/ui-icons.js';
import {
  findAttachmentPackage,
  packageResolveKey,
  attachmentQuery,
  readAttachmentSummaries,
} from './package-resolve.js';

const keyOf = (ref: ContentAttachment) => `${ref.id}@${ref.revision}:${ref.role}`;
const refValue = (ref: { id: string; revision: number }) => `${ref.id}@${ref.revision}`;

export function ContentAttachments({
  profile,
  library,
  onChange,
  onError,
  onPendingChange,
  onEditContent,
}: {
  profile: ChatProfile;
  library: Library;
  onChange: (profile: ChatProfile) => void;
  onError: (error: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
  onEditContent?: (content: ContentListItem) => void;
}) {
  const queryClient = useQueryClient();
  const attachments = profile.packageAttachments ?? [],
    viewKey = packageResolveKey(profile.chatId, attachments);
  const [changeError, setChangeError] = useState<string | null>(null);
  const latest = useRef({ profile, onChange, onError, viewKey, library });
  latest.current = { profile, onChange, onError, viewKey, library };
  const version = useRef(0);
  const [changing, setChanging] = useState(false);
  const changeVersion = useRef(0);
  useEffect(() => {
    onPendingChange?.(changing);
  }, [changing, onPendingChange]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);
  useEffect(
    () => () => {
      version.current++;
    },
    []
  );

  const resolveQuery = useQuery(attachmentQuery(viewKey, attachments));
  const readError = resolveQuery.error
    ? `필수 모듈을 확인할 수 없어요. 자료가 누락됐거나 의존 관계가 충돌하는지 확인해 주세요. (${toUiMessage(resolveQuery.error)})`
    : null;
  const loadError = changeError ?? readError;
  const busy = changing || resolveQuery.isPending;

  useEffect(() => {
    if (readError) latest.current.onError(readError);
  }, [readError]);

  async function changeAttachments(next: ContentAttachment[]) {
    const initialKey = latest.current.viewKey,
      request = ++version.current;
    changeVersion.current = request;
    setChanging(true);
    setChangeError(null);
    try {
      const value = await readAttachmentSummaries(next);
      if (version.current !== request || latest.current.viewKey !== initialKey) return;
      const current = latest.current.profile;
      const key = packageResolveKey(current.chatId, next);
      queryClient.setQueryData(queryKeys.packageResolve(key), value);
      latest.current.onChange({
        ...current,
        packageAttachments: next,
      });
    } catch (caught) {
      if (version.current === request && latest.current.viewKey === initialKey) {
        const message = `자료 연결을 바꾸지 못했어요. (${toUiMessage(caught)}) 모듈 연결 문제라면 필요한 모듈이 빠졌거나 모듈끼리 서로를 다시 연결하는지 확인해 주세요.`;
        setChangeError(message);
        latest.current.onError(message);
      }
    } finally {
      if (changeVersion.current === request) setChanging(false);
    }
  }
  const persona = attachments.find((item) => item.role === 'persona');
  const current = resolveQuery.data ?? null;
  const shown = current?.attachments ?? attachments,
    required = new Set(current?.required.map(keyOf) ?? []);
  function add(reference: string) {
    const item = library.contents.find((content) => refValue(content) === reference);
    if (!item || shown.some((ref) => ref.id === item.id && ref.role === 'module')) return;
    void changeAttachments([
      ...attachments,
      { id: item.id, revision: item.revision, role: 'module' },
    ]);
  }
  function personaPicker(selectedContent?: ContentListItem) {
    return (
      <ContentPicker
        library={library}
        role="persona"
        label={'페르소나'}
        value={selectedContent ? refValue(selectedContent) : persona ? refValue(persona) : ''}
        selectedContent={selectedContent}
        allowNone
        noneLabel={'선택 안 함'}
        disabled={busy}
        onChange={(reference) => {
          const selectedPersona = library.contents.find((item) => refValue(item) === reference);
          if (reference && !selectedPersona) return;
          void changeAttachments([
            ...attachments.filter((item) => item.role !== 'persona'),
            ...(selectedPersona
              ? [
                  {
                    id: selectedPersona.id,
                    revision: selectedPersona.revision,
                    role: 'persona' as const,
                  },
                ]
              : []),
          ]);
        }}
      />
    );
  }
  const entries = shown.map((ref) => ({
    ref,
    pkg: findAttachmentPackage(current?.packages, ref),
  }));
  function renderAttachment({ ref, pkg }: (typeof entries)[number]) {
    const scope = keyOf(ref),
      automatic = required.has(scope),
      fixedBot = ref.role === 'bot',
      libraryItem = library.contents.find((candidate) => candidate.id === ref.id),
      title = pkg?.title ?? libraryItem?.title ?? '사용 중인 자료',
      content: ContentListItem | undefined =
        libraryItem ??
        (pkg
          ? {
              id: pkg.id,
              revision: pkg.revision,
              kind: ref.role,
              title: pkg.title,
              description: pkg.description,
              hasPackage: true,
              coverImage: pkg.coverImage,
            }
          : undefined),
      loreCount = `로어 ${pkg ? formatNumber(pkg.lore.length) : '…'}개`,
      guide = pkg?.guide,
      guideSummary = guide
        ? guide.termCount > 0
          ? `번역 지침, 용어 ${formatNumber(guide.termCount)}개`
          : '번역 지침'
        : '';
    return (
      <article
        className={`package-attachment chat-composition-row${fixedBot ? ' package-attachment-fixed-bot' : ''}${ref.role === 'persona' ? ' chat-composition-persona' : ''}`}
        key={scope}
      >
        <header>
          {ref.role === 'persona' ? (
            personaPicker(content)
          ) : (
            <div className="chat-composition-identity">
              <ContentAvatar content={content ?? null} title={title} />
              <div>
                <small>
                  {fixedBot ? '소속 봇' : automatic ? '필수 모듈 (자동 포함)' : '추가 모듈'}
                </small>
                <h3>{title}</h3>
              </div>
            </div>
          )}
          {((libraryItem && onEditContent) || (!automatic && !fixedBot)) && (
            <div className="chat-composition-actions">
              {libraryItem && onEditContent && (
                <button
                  type="button"
                  className="secondary chat-composition-edit"
                  disabled={busy}
                  aria-label={`${title} 원본 편집`}
                  title={'서재 원본을 편집해요. 연결된 다른 채팅에도 다음 요청부터 반영돼요.'}
                  onClick={() => onEditContent(libraryItem)}
                >
                  <EditIcon size={14} aria-hidden="true" />
                  <span>{'원본 편집'}</span>
                </button>
              )}
              {!automatic && !fixedBot && (
                <IconButton
                  className="ghost"
                  icon={CloseIcon}
                  size={18}
                  label={`${title} 선택 해제`}
                  disabled={busy}
                  onClick={() =>
                    void changeAttachments(
                      attachments.filter((item) => item.id !== ref.id || item.role !== ref.role)
                    )
                  }
                />
              )}
            </div>
          )}
        </header>
        {!!pkg?.lore.length && (
          <details className="chat-composition-lore">
            <summary aria-label={`${title}: ${'사용할 로어와 지침 확인'}, ${loreCount}`}>
              <LoreIcon size={16} aria-hidden="true" />
              {loreCount}
            </summary>
            <div className="chat-composition-lore-list">
              {pkg.lore.map((lore) => (
                <p key={lore.id} className="ui-meta-row">
                  <strong>{lore.title}</strong>
                  <span>{lore.loading === 'pinned' ? '항상 포함' : '필요할 때 읽기'}</span>
                </p>
              ))}
            </div>
          </details>
        )}
        {guide && (
          <details className="chat-composition-lore">
            <summary aria-label={`${title}: ${guideSummary} 확인`}>
              <TranslateIcon size={16} aria-hidden="true" />
              {guideSummary}
            </summary>
            <div className="chat-composition-lore-list">
              {guide.instructions && <p>{guide.instructions}</p>}
              {guide.termCount > 0 && (
                <p className="ui-meta-row">
                  <strong>{'표기 목록'}</strong>
                  <span>{`${formatNumber(guide.termCount)}개 병합 적용`}</span>
                </p>
              )}
            </div>
          </details>
        )}
      </article>
    );
  }
  return (
    <section className="package-attachments" aria-label={'사용 중인 자료'}>
      {!!profile.optionAdjustments?.length && (
        <p role="status">
          {'현재 옵션과 맞지 않는 이전 선택값은 기본값으로 조정했어요.'}{' '}
          {profile.optionAdjustments.join(', ')}
        </p>
      )}
      {busy && !loadError && (
        <LoadingState presentation="inline" label={'자료와 필수 모듈을 불러오는 중이에요…'} />
      )}
      {loadError && (
        <div>
          <p className="error" role="alert">
            {loadError}
          </p>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setChangeError(null);
              void resolveQuery.refetch();
            }}
          >
            {'사용 자료 다시 확인'}
          </button>
        </div>
      )}
      {entries.filter(({ ref }) => ref.role === 'bot').map(renderAttachment)}
      {persona ? (
        entries.filter(({ ref }) => ref.role === 'persona').map(renderAttachment)
      ) : (
        <div className="chat-composition-row chat-composition-persona">{personaPicker()}</div>
      )}
      {entries.filter(({ ref }) => ref.role === 'module').map(renderAttachment)}
      <div className="chat-composition-add">
        <ContentPicker
          library={library}
          role="module"
          label={'함께 사용하는 모듈'}
          value=""
          onChange={add}
          disabled={busy}
          excludeIds={shown.filter((ref) => ref.role === 'module').map((ref) => ref.id)}
        />
      </div>
    </section>
  );
}
