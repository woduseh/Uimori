import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Folder, RotateCcw, Search, Settings, Star } from 'lucide-react';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  ILLUSTRATION_PRESET_GENERATORS,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetScope,
  resolveEffectiveIllustrationPreset,
  resolveInheritedIllustrationPreset,
} from '../../../core/illustration-presets.js';
import { ApiError, api } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { Dialog } from '../../ui/Dialog.js';
import {
  ILLUSTRATION_GENERATOR_META,
  type IllustrationPresetGeneratorFilter,
  type IllustrationPresetGroupMode,
  inheritedPresetSummary,
  matchesIllustrationPresetQuery,
  postIllustrationPresetOrganization,
  presetPreviewLine,
  presetSummaryMeta,
  readIllustrationPresetGroupMode,
  SCOPE_SOURCE_LABELS,
  saveIllustrationPresetGroupMode,
} from './illustration-preset-ui.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import { useAction } from '../../lib/useAction.js';
import './illustration-presets.css';
import './illustration-preset-picker.css';

type BaseProps = {
  open: boolean;
  scopeKey?: string;
  scope: IllustrationPresetScope;
  onClose: () => void;
  onManage?: () => void;
};

type ScopeModeProps = BaseProps & {
  mode: 'scope';
  initialScope?: 'global' | 'bot' | 'chat';
};

type PickModeProps = BaseProps & {
  mode: 'pick';
  title?: string;
  selectedPresetId: string;
  onPick: (presetId: string) => void;
};

export type IllustrationPresetPickerProps = ScopeModeProps | PickModeProps;

type PickerSection = {
  key: string;
  label: string;
  items: IllustrationPreset[];
};

export function IllustrationPresetPicker(props: IllustrationPresetPickerProps) {
  const { open, scopeKey, scope, onClose, onManage, mode } = props;
  const queryClient = useQueryClient();
  const defaultTarget: 'global' | 'bot' | 'chat' =
    mode === 'scope' && props.initialScope
      ? props.initialScope
      : scope.chatId
        ? 'chat'
        : scope.botId
          ? 'bot'
          : 'global';

  const [target, setTarget] = useState<'global' | 'bot' | 'chat'>(defaultTarget);
  const [query, setQuery] = useState('');
  const [generatorFilter, setGeneratorFilter] = useState<IllustrationPresetGeneratorFilter>('all');
  const [folderFilter, setFolderFilter] = useState<'all' | 'pinned' | 'uncategorized' | string>(
    'all'
  );
  const [groupMode, setGroupMode] = useState<IllustrationPresetGroupMode>(
    readIllustrationPresetGroupMode
  );
  const choicesRef = useRef<HTMLDivElement>(null);
  const mutation = useAction({ formatError: toUiMessage });

  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening or changing chats starts a fresh picker filter state.
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setGeneratorFilter('all');
    setFolderFilter('all');
    setGroupMode(readIllustrationPresetGroupMode());
    setTarget(defaultTarget);
    mutation.reset();
  }, [open, scopeKey]);

  const catalogQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
    enabled: open,
  });

  const catalog = catalogQuery.data ?? null;
  const preferences = catalog?.preferences;
  const presets = catalog?.presets ?? [];

  const folderMap = useMemo(
    () => new Map((preferences?.folders ?? []).map((folder) => [folder.id, folder])),
    [preferences?.folders]
  );

  const pinnedSet = useMemo(
    () => new Set(preferences?.pinnedPresetIds ?? []),
    [preferences?.pinnedPresetIds]
  );

  useEffect(() => {
    if (!preferences) return;
    if (folderFilter === 'pinned' && pinnedSet.size === 0) {
      setFolderFilter('all');
      return;
    }
    if (
      folderFilter !== 'all' &&
      folderFilter !== 'pinned' &&
      folderFilter !== 'uncategorized' &&
      !folderMap.has(folderFilter)
    ) {
      setFolderFilter('all');
    }
  }, [preferences, folderFilter, pinnedSet, folderMap]);

  const generatorCounts = useMemo(() => {
    const counts = { novelai: 0, comfyui: 0, codex: 0 };
    for (const preset of presets) counts[preset.generator] += 1;
    return counts;
  }, [presets]);

  const filtered = useMemo(() => {
    return presets.filter((preset) => {
      if (generatorFilter !== 'all' && preset.generator !== generatorFilter) return false;
      if (folderFilter === 'pinned' && !pinnedSet.has(preset.id)) return false;
      const assigned = preferences?.presetFolders[preset.id];
      const validFolder = assigned && folderMap.has(assigned) ? assigned : null;
      if (folderFilter === 'uncategorized' && validFolder !== null) return false;
      if (
        folderFilter !== 'all' &&
        folderFilter !== 'pinned' &&
        folderFilter !== 'uncategorized' &&
        validFolder !== folderFilter
      ) {
        return false;
      }
      const folderTitle = validFolder ? folderMap.get(validFolder)?.title : null;
      return matchesIllustrationPresetQuery(preset, query, folderTitle);
    });
  }, [
    presets,
    generatorFilter,
    folderFilter,
    query,
    preferences?.presetFolders,
    folderMap,
    pinnedSet,
  ]);

  const sections = useMemo<PickerSection[]>(() => {
    if (!filtered.length) return [];
    const folders = preferences?.folders ?? [];
    const effectiveMode: IllustrationPresetGroupMode = query.trim()
      ? 'flat'
      : groupMode === 'generator'
        ? 'generator'
        : folderFilter !== 'all'
          ? 'flat'
          : groupMode === 'folders' && folders.length === 0 && pinnedSet.size === 0
            ? 'flat'
            : groupMode;

    if (effectiveMode === 'flat') {
      return [{ key: 'flat', label: '', items: filtered }];
    }

    if (effectiveMode === 'generator') {
      const result: PickerSection[] = [];
      for (const generator of ILLUSTRATION_PRESET_GENERATORS) {
        const items = filtered.filter((item) => item.generator === generator);
        if (items.length) {
          const ordered = [
            ...items.filter((item) => pinnedSet.has(item.id)),
            ...items.filter((item) => !pinnedSet.has(item.id)),
          ];
          result.push({
            key: `gen:${generator}`,
            label: ILLUSTRATION_GENERATOR_META[generator].label,
            items: ordered,
          });
        }
      }
      return result;
    }

    const pinned = filtered.filter((item) => pinnedSet.has(item.id));
    const unpinned = filtered.filter((item) => !pinnedSet.has(item.id));
    const result: PickerSection[] = [];
    if (pinned.length) result.push({ key: 'pinned', label: '즐겨찾기', items: pinned });

    const byFolder = new Map<string | null, IllustrationPreset[]>();
    for (const item of unpinned) {
      const assigned = preferences?.presetFolders[item.id];
      const key = assigned && folderMap.has(assigned) ? assigned : null;
      const list = byFolder.get(key);
      if (list) list.push(item);
      else byFolder.set(key, [item]);
    }
    for (const folder of folders) {
      const items = byFolder.get(folder.id);
      if (items?.length) result.push({ key: `folder:${folder.id}`, label: folder.title, items });
    }
    const loose = byFolder.get(null);
    if (loose?.length) {
      result.push({
        key: 'uncategorized',
        label: folders.length > 0 ? '미분류' : '기타 프리셋',
        items: loose,
      });
    }
    return result;
  }, [
    filtered,
    preferences?.folders,
    preferences?.presetFolders,
    folderFilter,
    query,
    groupMode,
    pinnedSet,
    folderMap,
  ]);

  const effective = catalog ? resolveEffectiveIllustrationPreset(catalog, scope) : null;
  const inherited = catalog ? resolveInheritedIllustrationPreset(catalog, scope, target) : null;
  const activeSelectionId =
    mode === 'pick'
      ? props.selectedPresetId
      : !preferences
        ? ''
        : target === 'global'
          ? preferences.defaultPresetId
          : target === 'bot'
            ? (preferences.botPresets[scope.botId ?? ''] ?? '')
            : (preferences.chatPresets[scope.chatId ?? ''] ?? '');

  function changeGroupMode(next: IllustrationPresetGroupMode) {
    setGroupMode(next);
    saveIllustrationPresetGroupMode(next);
  }

  async function refreshCatalog() {
    await queryClient.fetchQuery({
      queryKey: queryKeys.illustrationPresets,
      queryFn: ({ signal }) =>
        api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
      staleTime: 0,
    });
  }

  async function applyScopeSelection(presetId: string | null) {
    if (!preferences) return;
    if (presetId === null && !activeSelectionId) {
      onClose();
      return;
    }
    const ok = await mutation.run(async () => {
      try {
        await api('/illustration-presets/selection', {
          scope: target,
          targetId: target === 'bot' ? scope.botId : target === 'chat' ? scope.chatId : undefined,
          presetId,
          expectedRevision: preferences.revision,
        });
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          await refreshCatalog();
        }
        throw cause;
      }
      await refreshCatalog();
      return true;
    });
    if (ok === true && presetId !== null) onClose();
  }

  async function togglePin(presetId: string, pinned: boolean) {
    await mutation.run(async () => {
      await postIllustrationPresetOrganization({ action: 'toggle-pin', presetId, pinned });
      await refreshCatalog();
    });
  }

  async function restoreBuiltin() {
    await mutation.run(async () => {
      await postIllustrationPresetOrganization({ action: 'set-builtin-hidden', hidden: false });
      await refreshCatalog();
    });
  }

  function moveFocus(event: KeyboardEvent<HTMLElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.target instanceof HTMLInputElement && ['Home', 'End'].includes(event.key)) return;
    const buttons = [
      ...(choicesRef.current?.querySelectorAll<HTMLButtonElement>(
        '[data-preset-choice]:not(:disabled)'
      ) ?? []),
    ];
    if (!buttons.length) return;
    event.preventDefault();
    event.stopPropagation();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1) % buttons.length
            : index <= 0
              ? buttons.length - 1
              : index - 1;
    buttons[next]?.focus();
  }

  const title =
    mode === 'pick'
      ? (props.title ?? '삽화 프리셋 선택')
      : scope.chatId
        ? '삽화 프리셋 선택'
        : '기본 삽화 프리셋 선택';
  const loadError = catalogQuery.error ? toUiMessage(catalogQuery.error) : null;
  const folders = preferences?.folders ?? [];

  return (
    <Dialog
      open={open}
      scopeKey={scopeKey}
      title={title}
      onClose={onClose}
      className="illustration-preset-picker-dialog"
    >
      {mode === 'scope' && (
        <div className="illustration-picker-scope-row">
          <div className="illustration-segmented" role="group" aria-label={'적용할 범위'}>
            {scope.chatId && (
              <button
                type="button"
                aria-pressed={target === 'chat'}
                disabled={mutation.busy}
                onClick={() => setTarget('chat')}
              >
                {'이 채팅만'}
              </button>
            )}
            {scope.botId && (
              <button
                type="button"
                aria-pressed={target === 'bot'}
                disabled={mutation.busy}
                onClick={() => setTarget('bot')}
              >
                {'이 봇 기본'}
              </button>
            )}
            <button
              type="button"
              aria-pressed={target === 'global'}
              disabled={mutation.busy}
              onClick={() => setTarget('global')}
            >
              {'전체 기본값'}
            </button>
          </div>
          {effective && (
            <span className="illustration-picker-effective">
              {effective.preset ? (
                <>
                  <span>{'현재 적용'}</span>
                  <strong>{illustrationPresetTitle(effective.preset)}</strong>
                  <small>{SCOPE_SOURCE_LABELS[effective.source]}</small>
                </>
              ) : (
                <small>{'적용된 기본 프리셋 없음'}</small>
              )}
            </span>
          )}
        </div>
      )}

      {(mutation.error || loadError) && (
        <NoticeBanner tone="error">{(mutation.error ?? loadError)!}</NoticeBanner>
      )}

      {catalogQuery.isPending && !catalog ? (
        <LoadingState presentation="inline" loading label={'삽화 프리셋을 불러오는 중이에요…'} />
      ) : (
        <>
          <div className="illustration-picker-filters">
            <label className="illustration-picker-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label={'삽화 프리셋 검색'}
                placeholder={'프리셋, NAI, ComfyUI, GPT, 폴더 검색'}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={moveFocus}
              />
            </label>
            <div className="illustration-picker-filter-row">
              <div
                className="illustration-segmented illustration-picker-generators"
                role="group"
                aria-label={'생성기 필터'}
              >
                <button
                  type="button"
                  aria-pressed={generatorFilter === 'all'}
                  onClick={() => setGeneratorFilter('all')}
                >
                  <span>{'전체'}</span>
                  <small>{presets.length}</small>
                </button>
                {ILLUSTRATION_PRESET_GENERATORS.map((generator) => (
                  <button
                    key={generator}
                    type="button"
                    aria-pressed={generatorFilter === generator}
                    onClick={() => setGeneratorFilter(generator)}
                  >
                    <span
                      className="illustration-generator-dot"
                      data-generator={generator}
                      aria-hidden="true"
                    />
                    <span>{ILLUSTRATION_GENERATOR_META[generator].shortLabel}</span>
                    <small>{generatorCounts[generator]}</small>
                  </button>
                ))}
              </div>
              <div
                className="illustration-segmented illustration-picker-grouping"
                role="group"
                aria-label={'모아보기'}
              >
                <button
                  type="button"
                  aria-pressed={groupMode === 'folders'}
                  onClick={() => changeGroupMode('folders')}
                >
                  {'폴더'}
                </button>
                <button
                  type="button"
                  aria-pressed={groupMode === 'generator'}
                  onClick={() => changeGroupMode('generator')}
                >
                  {'종류'}
                </button>
                <button
                  type="button"
                  aria-pressed={groupMode === 'flat'}
                  onClick={() => changeGroupMode('flat')}
                >
                  {'순서'}
                </button>
              </div>
            </div>
            {(folders.length > 0 || pinnedSet.size > 0) && (
              <ScrollStrip
                className="illustration-folder-chips illustration-picker-folders"
                role="group"
                aria-label={'폴더 필터'}
              >
                <button
                  type="button"
                  className="illustration-folder-chip"
                  aria-pressed={folderFilter === 'all'}
                  onClick={() => setFolderFilter('all')}
                >
                  <span>{'전체 폴더'}</span>
                </button>
                {pinnedSet.size > 0 && (
                  <button
                    type="button"
                    className="illustration-folder-chip"
                    aria-pressed={folderFilter === 'pinned'}
                    onClick={() => setFolderFilter('pinned')}
                  >
                    <Star size={14} className="illustration-chip-star" aria-hidden="true" />
                    <span>{'즐겨찾기'}</span>
                  </button>
                )}
                {folders.map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    className="illustration-folder-chip"
                    aria-pressed={folderFilter === folder.id}
                    onClick={() => setFolderFilter(folder.id)}
                  >
                    <Folder size={14} aria-hidden="true" />
                    <span>{folder.title}</span>
                  </button>
                ))}
                {folders.length > 0 && (
                  <button
                    type="button"
                    className="illustration-folder-chip"
                    aria-pressed={folderFilter === 'uncategorized'}
                    onClick={() => setFolderFilter('uncategorized')}
                  >
                    <span>{'미분류'}</span>
                  </button>
                )}
              </ScrollStrip>
            )}
          </div>

          <div className="illustration-picker-choices" ref={choicesRef} onKeyDown={moveFocus}>
            {mode === 'pick' && (
              <button
                type="button"
                className="secondary illustration-picker-choice illustration-picker-default-choice"
                data-preset-choice
                aria-pressed={!activeSelectionId}
                disabled={mutation.busy}
                onClick={() => {
                  props.onPick('');
                  onClose();
                }}
              >
                <span className="illustration-picker-choice-body">
                  <strong>{'현재 적용 프리셋 사용'}</strong>
                  <small>
                    {effective?.preset
                      ? `${illustrationPresetTitle(effective.preset)} (${ILLUSTRATION_GENERATOR_META[effective.preset.generator].label})`
                      : '적용된 기본 프리셋 없음'}
                  </small>
                </span>
                {!activeSelectionId && (
                  <Check size={18} className="illustration-picker-check" aria-hidden="true" />
                )}
              </button>
            )}
            {mode === 'scope' && (
              <button
                type="button"
                className="secondary illustration-picker-choice illustration-picker-default-choice"
                data-preset-choice
                aria-pressed={!activeSelectionId}
                disabled={mutation.busy}
                onClick={() => void applyScopeSelection(null)}
              >
                <span className="illustration-picker-choice-body">
                  <strong>{target === 'global' ? '기본값 해제' : '상위 설정 따르기'}</strong>
                  <small>
                    {target === 'global'
                      ? '작업실 기본 프리셋을 비워 둬요'
                      : inherited
                        ? inheritedPresetSummary(inherited)
                        : '이 범위의 별도 지정을 해제해요'}
                  </small>
                </span>
                {!activeSelectionId ? (
                  <Check size={18} className="illustration-picker-check" aria-hidden="true" />
                ) : (
                  <RotateCcw size={16} aria-hidden="true" />
                )}
              </button>
            )}

            {sections.map((section) => (
              <div key={section.key} className="illustration-picker-group">
                {section.label && (
                  <div className="illustration-picker-group-label">
                    <span>{section.label}</span>
                    <small>{section.items.length}</small>
                  </div>
                )}
                {section.items.map((preset) => {
                  const presetTitle = illustrationPresetTitle(preset);
                  const selected = activeSelectionId === preset.id;
                  const pinned = pinnedSet.has(preset.id);
                  const folderId = preferences?.presetFolders[preset.id];
                  const folderTitle = folderId ? folderMap.get(folderId)?.title : null;
                  const meta = presetSummaryMeta(
                    preset,
                    section.key.startsWith('folder:') ? null : folderTitle
                  );
                  const preview = presetPreviewLine(preset);

                  return (
                    <div
                      key={preset.id}
                      className={`illustration-picker-row${selected ? ' is-selected' : ''}`}
                      data-generator={preset.generator}
                    >
                      <span
                        className="illustration-card-stripe"
                        data-generator={preset.generator}
                        aria-hidden="true"
                      />
                      <button
                        type="button"
                        className="secondary illustration-picker-choice"
                        data-preset-choice
                        aria-pressed={selected}
                        disabled={mutation.busy}
                        onClick={() => {
                          if (mode === 'pick') {
                            props.onPick(preset.id);
                            onClose();
                          } else {
                            void applyScopeSelection(preset.id);
                          }
                        }}
                      >
                        <span className="illustration-picker-choice-body">
                          <span className="illustration-picker-choice-head">
                            <strong>{presetTitle}</strong>
                            {preset.id.startsWith('builtin:') && <small>{'내장'}</small>}
                          </span>
                          {preview && (
                            <span className="illustration-picker-choice-desc">{preview}</span>
                          )}
                          <span className="illustration-picker-choice-meta">
                            <span
                              className="illustration-generator-dot"
                              data-generator={preset.generator}
                              aria-hidden="true"
                            />
                            {meta.items.map((item, itemIndex) => (
                              <span key={`${itemIndex}:${item}`}>{item}</span>
                            ))}
                            {meta.warning && (
                              <span className="illustration-preset-meta-warning">
                                {meta.warning}
                              </span>
                            )}
                          </span>
                        </span>
                        {selected && (
                          <Check
                            size={18}
                            className="illustration-picker-check"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                      <button
                        type="button"
                        className={`secondary illustration-picker-pin${pinned ? ' is-pinned' : ''}`}
                        aria-label={
                          pinned ? `${presetTitle} 즐겨찾기 해제` : `${presetTitle} 즐겨찾기 추가`
                        }
                        aria-pressed={pinned}
                        disabled={mutation.busy}
                        onClick={() => void togglePin(preset.id, !pinned)}
                      >
                        <Star size={16} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}

            {sections.length === 0 && (
              <div className="illustration-picker-empty">
                <p>
                  {presets.length === 0
                    ? '선택할 수 있는 삽화 프리셋이 없어요.'
                    : '조건에 맞는 삽화 프리셋이 없어요.'}
                </p>
                {presets.length === 0 && preferences?.hideBuiltinDefault && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={mutation.busy}
                    onClick={() => void restoreBuiltin()}
                  >
                    <RotateCcw size={16} aria-hidden="true" />
                    {"내장 '기본' 프리셋 복원"}
                  </button>
                )}
                {(query.trim() || generatorFilter !== 'all' || folderFilter !== 'all') && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setQuery('');
                      setGeneratorFilter('all');
                      setFolderFilter('all');
                    }}
                  >
                    {'필터 초기화'}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {mutation.busy && (
        <p role="status" className="illustration-picker-busy">
          {'적용하는 중이에요…'}
        </p>
      )}

      {onManage && (
        <div className="illustration-picker-footer">
          <button
            type="button"
            className="secondary"
            disabled={mutation.busy}
            onClick={() => {
              onClose();
              onManage();
            }}
          >
            <Settings size={16} aria-hidden="true" />
            {'프리셋 관리와 폴더 편집'}
          </button>
        </div>
      )}
    </Dialog>
  );
}
