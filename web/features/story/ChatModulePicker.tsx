import { libraryEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  canUseContentAs,
  type ChatProfile,
  type Content,
  type Library,
} from '../../../core/product.js';
import type { ContentAttachment } from '../../../core/risu-content.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { Dialog } from '../../ui/Dialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { CheckIcon, SearchIcon, SettingsIcon } from '../../ui/ui-icons.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import {
  findAttachmentPackage,
  packageResolveKey,
  type ResolvedPackages,
} from './package-resolve.js';
import './chat-module-picker.css';

type ModuleCandidate = {
  id: string;
  revision: number;
  title: string;
  description: string;
  content: Content | null;
  required: boolean;
  direct: boolean;
};

export function ChatModulePicker({
  open,
  scopeKey,
  profile,
  library,
  disabled = false,
  pending = false,
  error = null,
  onToggle,
  onClose,
  onOpenSettings,
}: {
  open: boolean;
  scopeKey: string;
  profile: ChatProfile;
  library: Library;
  disabled?: boolean;
  pending?: boolean;
  error?: string | null;
  onToggle: (module: { id: string; revision: number; title: string }, nextActive: boolean) => void;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const [query, setQuery] = useState('');
  const choicesRef = useRef<HTMLDivElement>(null);
  const attachments = profile.packageAttachments ?? [];
  const viewKey = packageResolveKey(profile.chatId, attachments);

  const resolveQuery = useQuery<ResolvedPackages>({
    queryKey: queryKeys.packageResolve(viewKey),
    queryFn: ({ signal }) =>
      callEndpoint(
        libraryEndpoints.resolvePackages,
        { attachments },
        signal
      ) as Promise<ResolvedPackages>,
    enabled: open,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const directModuleIds = useMemo(
    () => new Set(attachments.filter((ref) => ref.role === 'module').map((ref) => ref.id)),
    [attachments]
  );

  const requiredModuleIds = useMemo(
    () =>
      new Set(
        (resolveQuery.data?.required ?? [])
          .filter((ref) => ref.role === 'module')
          .map((ref) => ref.id)
      ),
    [resolveQuery.data?.required]
  );

  // Capture initial active IDs per open/scope so toggling items does not jump rows mid-interaction.
  const initialActiveRef = useRef<{ key: string; ids: Set<string> }>({
    key: '',
    ids: new Set(),
  });
  const orderKey = `${open ? '1' : '0'}:${scopeKey}`;
  if (open && initialActiveRef.current.key !== orderKey) {
    initialActiveRef.current = {
      key: orderKey,
      ids: new Set([...requiredModuleIds, ...directModuleIds]),
    };
  }
  useEffect(() => {
    if (!open || !resolveQuery.isSuccess) return;
    if (initialActiveRef.current.key === orderKey && initialActiveRef.current.ids.size === 0) {
      for (const id of requiredModuleIds) initialActiveRef.current.ids.add(id);
    }
  }, [open, orderKey, resolveQuery.isSuccess, requiredModuleIds]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening the picker or switching chats starts a fresh search.
  useEffect(() => {
    setQuery('');
  }, [open, scopeKey]);

  const candidates = useMemo<ModuleCandidate[]>(() => {
    const byId = new Map<string, ModuleCandidate>();
    const resolvedPackages = resolveQuery.data?.packages;
    const resolvedAttachments: ContentAttachment[] = resolveQuery.data?.attachments ?? attachments;

    for (const item of library.contents) {
      if (!canUseContentAs(item, 'module')) continue;
      byId.set(item.id, {
        id: item.id,
        revision: item.revision,
        title: item.title,
        description: item.description?.trim() ?? '',
        content: item,
        required: requiredModuleIds.has(item.id) && !directModuleIds.has(item.id),
        direct: directModuleIds.has(item.id),
      });
    }

    for (const ref of resolvedAttachments) {
      if (ref.role !== 'module' || byId.has(ref.id)) continue;
      const pkg = findAttachmentPackage(resolvedPackages, ref);
      const libraryItem = library.contents.find((candidate) => candidate.id === ref.id) ?? null;
      byId.set(ref.id, {
        id: ref.id,
        revision: ref.revision,
        title: pkg?.title ?? libraryItem?.title ?? '사용 중인 모듈',
        description: pkg?.description?.trim() ?? libraryItem?.description?.trim() ?? '',
        content: libraryItem,
        required: requiredModuleIds.has(ref.id) && !directModuleIds.has(ref.id),
        direct: directModuleIds.has(ref.id),
      });
    }

    const pinned = initialActiveRef.current.ids;
    const list = [...byId.values()];
    return list.sort((a, b) => {
      const rank = (item: ModuleCandidate) => (item.required ? 0 : pinned.has(item.id) ? 1 : 2);
      return rank(a) - rank(b);
    });
  }, [
    attachments,
    directModuleIds,
    library.contents,
    requiredModuleIds,
    resolveQuery.data?.attachments,
    resolveQuery.data?.packages,
  ]);

  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      needle
        ? candidates.filter((item) =>
            `${item.title} ${item.description}`.toLocaleLowerCase().includes(needle)
          )
        : candidates,
    [candidates, needle]
  );

  const readError = resolveQuery.error
    ? `필수 모듈을 확인할 수 없어요. (${toUiMessage(resolveQuery.error)})`
    : null;
  const locked = disabled || pending || resolveQuery.isPending;

  return (
    <Dialog
      open={open}
      scopeKey={scopeKey}
      title={'이 채팅의 모듈'}
      onClose={onClose}
      sheet
      className="chat-module-picker-dialog"
    >
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {readError && (
        <NoticeBanner
          tone="error"
          actions={
            <button
              type="button"
              className="secondary"
              disabled={resolveQuery.isFetching}
              onClick={() => void resolveQuery.refetch()}
            >
              {'다시 확인'}
            </button>
          }
        >
          {readError}
        </NoticeBanner>
      )}
      {resolveQuery.isPending && !readError && (
        <LoadingState presentation="inline" label={'적용 중인 모듈을 확인하는 중이에요…'} />
      )}
      <label className="chat-module-picker-search">
        <SearchIcon size={18} aria-hidden="true" />
        <input
          type="search"
          aria-label={'모듈 검색'}
          placeholder={'모듈 검색'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) =>
            movePickerChoiceFocus(event, choicesRef.current, '[data-module-choice]')
          }
        />
      </label>
      <div
        className="chat-module-picker-choices"
        ref={choicesRef}
        onKeyDown={(event) =>
          movePickerChoiceFocus(event, choicesRef.current, '[data-module-choice]')
        }
      >
        {visible.map((item) => {
          const active = item.required || item.direct;
          return (
            <button
              key={item.id}
              type="button"
              className={`secondary chat-module-picker-choice${item.required ? ' is-required' : ''}`}
              data-module-choice
              aria-pressed={active}
              disabled={locked || item.required}
              onClick={() =>
                onToggle({ id: item.id, revision: item.revision, title: item.title }, !item.direct)
              }
            >
              <span className="chat-module-picker-lead">
                <ContentAvatar content={item.content} title={item.title} />
                <span className="chat-module-picker-copy">
                  <span className="chat-module-picker-title-row">
                    <strong>{item.title}</strong>
                    {item.required && <span className="chat-module-picker-badge">{'봇 포함'}</span>}
                    {item.direct && <span className="chat-module-picker-badge">{'추가됨'}</span>}
                  </span>
                  {item.description && (
                    <small className="muted chat-module-picker-desc">{item.description}</small>
                  )}
                </span>
              </span>
              <span className="chat-module-picker-end">
                {active && <CheckIcon size={18} aria-hidden="true" />}
              </span>
            </button>
          );
        })}
      </div>
      {visible.length === 0 && !resolveQuery.isPending && (
        <EmptyState
          title={needle ? '검색 결과가 없어요.' : '서재에 등록된 모듈이 없어요.'}
          actions={
            needle && (
              <button type="button" className="secondary" onClick={() => setQuery('')}>
                {'검색 지우기'}
              </button>
            )
          }
        />
      )}
      {pending && (
        <p className="chat-module-picker-status" role="status">
          {'모듈을 적용하고 있어요…'}
        </p>
      )}
      <div className="chat-module-picker-footer">
        <button type="button" className="secondary" disabled={pending} onClick={onOpenSettings}>
          <SettingsIcon size={16} aria-hidden="true" />
          {'사용 자료에서 자세히 보기'}
        </button>
      </div>
    </Dialog>
  );
}
