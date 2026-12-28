import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { libraryCategory, libraryFolderOf } from '../../../core/library-organization.js';
import { canUseContentAs, type ChatProfile, type Library } from '../../../core/product.js';
import type { ContentAttachment } from '../../../core/risu-content.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SettingsIcon } from '../../ui/ui-icons.js';
import {
  ContentPickerDialog,
  type ContentPickerDialogBadge,
  type ContentPickerDialogItem,
} from '../library/ContentPicker.js';
import { attachmentQuery, findAttachmentPackage, packageResolveKey } from './package-resolve.js';

type ToggleCandidate = {
  id: string;
  revision: number;
  title: string;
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
  const attachments = profile.packageAttachments ?? [];
  const viewKey = packageResolveKey(profile.chatId, attachments);

  const resolveQuery = useQuery({ ...attachmentQuery(viewKey, attachments), enabled: open });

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

  const { items, toggleByKey } = useMemo(() => {
    const byId = new Map<string, ContentPickerDialogItem & { rank: number }>();
    const toggleMap = new Map<string, ToggleCandidate>();
    const resolvedPackages = resolveQuery.data?.packages;
    const resolvedAttachments: ContentAttachment[] = resolveQuery.data?.attachments ?? attachments;
    const pinned = initialActiveRef.current.ids;

    const toBadges = (required: boolean, direct: boolean): ContentPickerDialogBadge[] => {
      const badges: ContentPickerDialogBadge[] = [];
      if (required) badges.push({ label: '봇 포함', tone: 'outline' });
      if (direct) badges.push({ label: '추가됨', tone: 'accent' });
      return badges;
    };

    for (const item of library.contents) {
      if (!canUseContentAs(item, 'module')) continue;
      const required = requiredModuleIds.has(item.id) && !directModuleIds.has(item.id);
      const direct = directModuleIds.has(item.id);
      const active = required || direct;
      byId.set(item.id, {
        key: item.id,
        content: item,
        title: item.title,
        description: item.description?.trim() ?? '',
        active,
        disabled: required,
        required,
        alwaysIncludeInRole: active || pinned.has(item.id),
        badges: toBadges(required, direct),
        rank: required ? 0 : pinned.has(item.id) ? 1 : 2,
      });
      toggleMap.set(item.id, {
        id: item.id,
        revision: item.revision,
        title: item.title,
        direct,
      });
    }

    for (const ref of resolvedAttachments) {
      if (ref.role !== 'module' || byId.has(ref.id)) continue;
      const pkg = findAttachmentPackage(resolvedPackages, ref);
      const libraryItem = library.contents.find((candidate) => candidate.id === ref.id) ?? null;
      const required = requiredModuleIds.has(ref.id) && !directModuleIds.has(ref.id);
      const direct = directModuleIds.has(ref.id);
      const active = required || direct;
      const title = pkg?.title ?? libraryItem?.title ?? '사용 중인 모듈';
      byId.set(ref.id, {
        key: ref.id,
        content: libraryItem,
        title,
        description: pkg?.description?.trim() ?? libraryItem?.description?.trim() ?? '',
        category: libraryItem ? libraryCategory(library, libraryItem) : 'module',
        folderId: libraryItem
          ? libraryFolderOf(library, { kind: 'content', id: libraryItem.id })
          : null,
        active,
        disabled: required,
        required,
        alwaysIncludeInRole: true,
        badges: toBadges(required, direct),
        rank: required ? 0 : pinned.has(ref.id) ? 1 : 2,
      });
      toggleMap.set(ref.id, {
        id: ref.id,
        revision: ref.revision,
        title,
        direct,
      });
    }

    const sorted: ContentPickerDialogItem[] = [...byId.values()]
      .sort((a, b) => a.rank - b.rank)
      .map(({ rank: _rank, ...rest }) => rest);
    return { items: sorted, toggleByKey: toggleMap };
  }, [
    attachments,
    directModuleIds,
    library,
    requiredModuleIds,
    resolveQuery.data?.attachments,
    resolveQuery.data?.packages,
  ]);

  const readError = resolveQuery.error
    ? `필수 모듈을 확인할 수 없어요. (${toUiMessage(resolveQuery.error)})`
    : null;
  const locked = disabled || pending || resolveQuery.isPending;

  return (
    <ContentPickerDialog
      open={open}
      scopeKey={scopeKey}
      title={'이 채팅의 모듈'}
      searchLabel={'모듈 검색'}
      folderLabel={'모듈 폴더'}
      library={library}
      role="module"
      items={items}
      disabled={locked}
      loading={resolveQuery.isPending}
      onChoose={(item) => {
        const target = toggleByKey.get(item.key);
        if (!target) return;
        onToggle({ id: target.id, revision: target.revision, title: target.title }, !target.direct);
      }}
      onClose={onClose}
      beforeFilters={
        <>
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
        </>
      }
      status={pending ? '모듈을 적용하고 있어요…' : null}
      footer={
        <button type="button" className="secondary" disabled={pending} onClick={onOpenSettings}>
          <SettingsIcon size={16} aria-hidden="true" />
          {'사용 자료에서 자세히 보기'}
        </button>
      }
    />
  );
}
