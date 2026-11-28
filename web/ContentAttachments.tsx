import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { useEffect, useRef, useState } from 'react';
import type { ChatProfile, Content, Library } from '../core/product.js';
import type { RisuContent, ContentAttachment } from '../core/risu-content.js';
import { api } from './api.js';
import { ContentAvatar } from './ContentAvatar.js';
import { ContentPicker } from './ContentPicker.js';
import { IconButton } from './IconButton.js';
import { CloseIcon, LoreIcon } from './ui-icons.js';
import './package-authoring.css';
import { useRetryableEffect } from './useRetryableEffect.js';
const keyOf = (ref: ContentAttachment) => `${ref.id}@${ref.revision}:${ref.role}`;
const refValue = (ref: { id: string; revision: number }) => `${ref.id}@${ref.revision}`;
type ResolvedPackages = {
  attachments: ContentAttachment[];
  packages: RisuContent[];
  required: ContentAttachment[];
};
const requestKey = (chatId: string, attachments: ContentAttachment[]) =>
  `${chatId}/${JSON.stringify(attachments)}`;

export function ContentAttachments({
  profile,
  library,
  onChange,
  onError,
  onPendingChange,
}: {
  profile: ChatProfile;
  library: Library;
  onChange: (profile: ChatProfile) => void;
  onError: (error: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const attachments = profile.packageAttachments ?? [],
    viewKey = requestKey(profile.chatId, attachments);
  const [resolved, setResolved] = useState<{ key: string; value: ResolvedPackages } | null>(null),
    [busy, setBusy] = useState(false),
    [loadError, setLoadError] = useState<string | null>(null);
  const latest = useRef({ profile, onChange, onError, viewKey, library });
  latest.current = { profile, onChange, onError, viewKey, library };
  const version = useRef(0),
    cache = useRef<typeof resolved>(null);
  const [changing, setChanging] = useState(false);
  const changeVersion = useRef(0);
  useEffect(() => {
    onPendingChange?.(changing);
  }, [changing, onPendingChange]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: viewKey includes all attachments and the chat, so the read does not react to array identity.
  const retryResolve = useRetryableEffect(() => {
    const request = ++version.current;
    setLoadError(null);
    if (cache.current?.key === viewKey) {
      setResolved(cache.current);
      setBusy(false);
      return;
    }
    setBusy(true);
    api<ResolvedPackages>('/packages/resolve', { attachments })
      .then((value) => {
        if (version.current !== request || latest.current.viewKey !== viewKey) return;
        cache.current = { key: viewKey, value };
        setResolved(cache.current);
      })
      .catch((caught) => {
        if (version.current === request && latest.current.viewKey === viewKey) {
          const message = `필수 모듈을 확인할 수 없어요. 자료가 누락됐거나 의존 관계가 충돌하는지 확인해 주세요. (${toUiMessage(caught)})`;
          setLoadError(message);
          latest.current.onError(message);
        }
      })
      .finally(() => {
        if (version.current === request && latest.current.viewKey === viewKey) setBusy(false);
      });
    return () => {
      if (version.current === request) version.current++;
    };
  }, [viewKey]);
  useEffect(
    () => () => {
      version.current++;
    },
    []
  );

  async function changeAttachments(next: ContentAttachment[]) {
    const initialKey = latest.current.viewKey,
      request = ++version.current;
    changeVersion.current = request;
    setChanging(true);
    setBusy(true);
    setLoadError(null);
    try {
      const value = await api<ResolvedPackages>('/packages/resolve', { attachments: next });
      if (version.current !== request || latest.current.viewKey !== initialKey) return;
      const current = latest.current.profile;
      const key = requestKey(current.chatId, next);
      cache.current = { key, value };
      setResolved(cache.current);
      latest.current.onChange({
        ...current,
        packageAttachments: next,
      });
    } catch (caught) {
      if (version.current === request && latest.current.viewKey === initialKey) {
        const message = `자료 연결을 바꾸지 못했어요. (${toUiMessage(caught)}) 모듈 연결 문제라면 필요한 모듈이 빠졌거나 모듈끼리 서로를 다시 연결하는지 확인해 주세요.`;
        setLoadError(message);
        latest.current.onError(message);
      }
    } finally {
      if (changeVersion.current === request) setChanging(false);
      if (version.current === request) setBusy(false);
    }
  }
  function add(reference: string) {
    const item = library.contents.find((content) => refValue(content) === reference);
    if (!item || attachments.some((ref) => ref.id === item.id && ref.role === 'module')) return;
    void changeAttachments([
      ...attachments,
      { id: item.id, revision: item.revision, role: 'module' },
    ]);
  }
  const persona = attachments.find((item) => item.role === 'persona');
  const current = resolved?.key === viewKey ? resolved.value : null;
  const shown = current?.attachments ?? attachments,
    required = new Set(current?.required.map(keyOf) ?? []);
  function personaPicker(selectedContent?: Content) {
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
  const entries = shown.map((ref, index) => ({ ref, pkg: current?.packages[index] }));
  function renderAttachment({ ref, pkg }: (typeof entries)[number]) {
    const scope = keyOf(ref),
      automatic = required.has(scope),
      title = pkg?.title ?? '사용 중인 자료',
      fixedBot = ref.role === 'bot',
      content: Content | undefined = pkg
        ? {
            id: pkg.id,
            revision: pkg.revision,
            kind: ref.role,
            title: pkg.title,
            description: pkg.description,
            text: '',
            loading: 'pinned',
            relatedIds: [],
            package: pkg,
          }
        : undefined,
      loreCount = `로어 ${pkg ? formatNumber(pkg.lore.length) : '…'}개`;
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
              cache.current = null;
              retryResolve();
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
          library={{
            ...library,
            contents: library.contents.filter((content) => content.package || content.hasPackage),
          }}
          role="module"
          label={'함께 사용하는 모듈'}
          value=""
          onChange={add}
          disabled={busy}
          excludeIds={attachments.filter((ref) => ref.role === 'module').map((ref) => ref.id)}
        />
      </div>
    </section>
  );
}
