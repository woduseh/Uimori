import {
  AddIcon,
  CardsIcon,
  CodeIcon,
  DeleteIcon,
  DirectingIcon,
  HelperIcon,
  MapPinIcon,
  MemoryIcon,
  PersonaIcon,
  RefreshIcon,
} from '../../ui/ui-icons.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { chatEndpoints, readerEndpoints } from '#contracts';
import type { StoryUiStyleSetting } from '#story-ui/scan';
import type { ReaderNavigationItem, RunReceipt } from '../../../core/types.js';
import {
  type ChatWorldState,
  emptyChatWorldState,
  type WorldCharacterState,
  type WorldGoalItem,
} from '../../../core/world-state.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { useAction } from '../../lib/useAction.js';
import { SelectionCheckbox, Switch } from '../../ui/BooleanControls.js';
import { ChatVariables } from './ChatVariables.js';
import { IconButton } from '../../ui/IconButton.js';
import { StoryUi } from '../reader/LazyStoryUi.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedTabs } from '../../ui/SegmentedControl.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { StoryBoardSlots } from '../reader/StoryBoardSlots.js';
import { useStoryUiStyleSheet } from '../reader/story-ui-style-loader.js';
import { scopedStoryBoardCss, useStoryUiPresentation } from '../reader/story-ui-theme.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import type { StoryBoardPin, useStoryBoard } from './useStoryBoard.js';
import '../reader/story-board.css';
import './DirectingPanel.css';

export type DirectingSection = 'world' | 'pinned' | 'notes' | 'panel';

function hasWorldStateContent(state: ChatWorldState | undefined): boolean {
  if (!state) return false;
  return Boolean(
    state.time.trim() ||
      state.location.trim() ||
      state.summary.trim() ||
      state.characters.length > 0 ||
      state.goals.length > 0
  );
}

function boardTitle(pin: StoryBoardPin) {
  const message = pin.original.messages[0] as {
    createSurface?: { components?: { id: string; title?: unknown }[] };
  };
  const title = message.createSurface?.components?.find((item) => item.id === 'root')?.title;
  return typeof title === 'string' && title.trim() ? title : pin.slot;
}

export function DirectingPanel({
  open,
  modal = false,
  tabs,
  chatId,
  headRevision,
  headSourceHash,
  board,
  storyUiStyle,
  translated,
  authorNote,
  profileRevision,
  profileImage,
  sceneMemos,
  navigation,
  onClose,
  onRefreshChat,
  beginStoryUiAdmission,
  onWorldStateChanged,
  onOpenScene,
}: {
  open: boolean;
  modal?: boolean;
  tabs?: (close: () => void) => ReactNode;
  chatId: string;
  headRevision: string | null;
  headSourceHash?: string | null;
  board: ReturnType<typeof useStoryBoard>;
  storyUiStyle?: StoryUiStyleSetting;
  translated: boolean;
  authorNote: string;
  profileRevision?: number;
  profileImage?: boolean;
  sceneMemos: Record<string, string>;
  navigation: ReaderNavigationItem[];
  onClose: () => void;
  onRefreshChat?: () => Promise<void>;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  onWorldStateChanged?: () => void;
  onOpenScene?: (sourceId: string) => void;
}) {
  const queryClient = useQueryClient();
  const closeButton = useRef<HTMLButtonElement>(null);
  const [section, setSection] = useState<DirectingSection>('world');
  const userPickedSection = useRef(false);
  const [draft, setDraft] = useState<ChatWorldState | null>(null);
  const worldAction = useAction();
  const [mutation, setMutation] = useState<{
    status: 'idle' | 'saving' | 'refreshing';
    error: string | null;
    notice: string | null;
  }>({ status: 'idle', error: null, notice: null });
  const [selectedPinSlot, setSelectedPinSlot] = useState('');

  const [noteDraft, setNoteDraft] = useState(authorNote);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteNotice, setNoteNotice] = useState<string | null>(null);
  const [editingMemoSourceId, setEditingMemoSourceId] = useState<string | null>(null);
  const [memoDraft, setMemoDraft] = useState('');
  const [memoSaving, setMemoSaving] = useState(false);

  useEffect(() => {
    setNoteDraft(authorNote);
    setNoteError(null);
  }, [authorNote]);

  useEffect(() => {
    if (open && !tabs) closeButton.current?.focus();
  }, [open, tabs]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const background = [
      ...document.querySelectorAll<HTMLElement>(
        '.app-shell > .sidebar, .app-shell > .story-workspace'
      ),
    ];
    for (const node of background) node.inert = modal;
    return () => {
      for (const node of background) node.inert = false;
    };
  }, [open, modal]);

  const worldQuery = useQuery({
    queryKey: queryKeys.worldState(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(chatEndpoints.readWorldState, { chatId }, signal) as Promise<ChatWorldState>,
    enabled: open && Boolean(chatId),
  });

  useEffect(() => {
    userPickedSection.current = false;
    if (!chatId) {
      setDraft(null);
      return;
    }
    const recovered = readOptionalJson(
      'session',
      storageKeys.worldHubDraft(chatId),
      null
    ) as ChatWorldState | null;
    setDraft(recovered ?? null);
    setMutation({ status: 'idle', error: null, notice: null });
    setEditingMemoSourceId(null);
  }, [chatId]);

  useEffect(() => {
    if (!open || !chatId) {
      userPickedSection.current = false;
      return;
    }
    if (userPickedSection.current || draft !== null) return;
    if (hasWorldStateContent(worldQuery.data)) {
      setSection('world');
      return;
    }
    if (board.pins.length > 0 && !worldQuery.isPending) {
      setSection('pinned');
      return;
    }
    if (board.pins.length === 0) {
      setSection('world');
    }
  }, [open, chatId, board.pins.length, worldQuery.isPending, worldQuery.data, draft]);

  useEffect(() => {
    if (!chatId) return;
    if (draft) {
      writeOptionalStorage('session', storageKeys.worldHubDraft(chatId), JSON.stringify(draft));
    } else {
      removeOptionalStorage('session', storageKeys.worldHubDraft(chatId));
    }
  }, [chatId, draft]);

  const state = draft ?? worldQuery.data ?? emptyChatWorldState();
  const dirty = draft !== null;
  const loading = worldQuery.isPending;
  const saving = mutation.status === 'saving';
  const refreshing = mutation.status === 'refreshing';
  const error =
    mutation.error ??
    (worldQuery.error ? toUiMessage(worldQuery.error, '세계 현황을 불러오지 못했어요.') : null);
  const notice = mutation.notice;

  const setState = (updater: (prev: ChatWorldState) => ChatWorldState) => {
    setDraft((prev) => updater(prev ?? worldQuery.data ?? emptyChatWorldState()));
  };

  const pin = board.pins.find((item) => item.slot === selectedPinSlot) ?? board.pins[0];
  const segment = (translated && pin?.translated) || pin?.original;
  const boardId = useId();
  const presentation = useStoryUiPresentation(storyUiStyle, segment?.messages);
  const theme = presentation.theme?.storyUi;
  const boardCss = useMemo(
    () => scopedStoryBoardCss(theme?.boardCss ?? '', boardId),
    [theme?.boardCss, boardId]
  );
  const matchedStyle =
    segment && !theme && presentation.style !== 'default' ? presentation.style : undefined;
  useStoryUiStyleSheet(matchedStyle);

  const memoEntries = useMemo(() => {
    return navigation
      .map((item) => ({
        sourceId: item.id,
        label: item.opening ? '첫 메시지' : item.label || `장면 ${item.number}`,
        memo: sceneMemos[item.id] ?? '',
      }))
      .filter((item) => item.memo.trim().length > 0 || item.sourceId === headRevision);
  }, [navigation, sceneMemos, headRevision]);

  async function refreshWithAi() {
    if (worldAction.isRunning()) return;
    await worldAction.run(async () => {
      setMutation({ status: 'refreshing', error: null, notice: null });
      try {
        const next = (await callEndpoint(chatEndpoints.refreshWorldState, {
          chatId,
        })) as ChatWorldState;
        queryClient.setQueryData(queryKeys.worldState(chatId), next);
        setDraft(null);
        setMutation({
          status: 'idle',
          error: null,
          notice: '최근 장면을 읽어 세계 현황과 인물 상태를 갱신했어요.',
        });
        onWorldStateChanged?.();
      } catch (caught) {
        setMutation({
          status: 'idle',
          error: toUiMessage(caught, '세계 현황을 AI로 갱신하지 못했어요.'),
          notice: null,
        });
      }
    });
  }

  async function saveWorldState() {
    if (worldAction.isRunning()) return;
    await worldAction.run(async () => {
      setMutation({ status: 'saving', error: null, notice: null });
      try {
        const saved = (await callEndpoint(chatEndpoints.saveWorldState, {
          chatId,
          expectedRevision: state.revision,
          time: state.time,
          location: state.location,
          summary: state.summary,
          goals: state.goals,
          characters: state.characters,
          injectInPrompt: state.injectInPrompt,
        })) as ChatWorldState;
        queryClient.setQueryData(queryKeys.worldState(chatId), saved);
        setDraft(null);
        setMutation({
          status: 'idle',
          error: null,
          notice: '세계 현황을 저장했어요. 착장 변경은 삽화 프로필에도 반영돼요.',
        });
        onWorldStateChanged?.();
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 409) {
          void worldQuery.refetch();
        }
        setMutation({
          status: 'idle',
          error: toUiMessage(caught, '세계 현황을 저장하지 못했어요.'),
          notice: null,
        });
      }
    });
  }

  async function toggleInjectInPrompt(nextValue: boolean) {
    setState((prev) => ({ ...prev, injectInPrompt: nextValue }));
    if (dirty || worldAction.isRunning()) return;
    await worldAction.run(async () => {
      setMutation({ status: 'saving', error: null, notice: null });
      try {
        const base = worldQuery.data ?? emptyChatWorldState();
        const saved = (await callEndpoint(chatEndpoints.saveWorldState, {
          chatId,
          expectedRevision: base.revision,
          time: base.time,
          location: base.location,
          summary: base.summary,
          goals: base.goals,
          characters: base.characters,
          injectInPrompt: nextValue,
        })) as ChatWorldState;
        queryClient.setQueryData(queryKeys.worldState(chatId), saved);
        setDraft(null);
        setMutation({
          status: 'idle',
          error: null,
          notice: nextValue
            ? '다음 장면부터 세계 현황을 본문 프롬프트에 자동 반영해요.'
            : '세계 현황의 본문 프롬프트 자동 반영을 껐어요.',
        });
        onWorldStateChanged?.();
      } catch (caught) {
        setMutation({
          status: 'idle',
          error: toUiMessage(caught, '프롬프트 반영 설정을 저장하지 못했어요.'),
          notice: null,
        });
      }
    });
  }

  async function saveAuthorNote() {
    if (profileRevision === undefined || noteSaving) return;
    setNoteSaving(true);
    setNoteError(null);
    setNoteNotice(null);
    try {
      await callEndpoint(chatEndpoints.updateProfile, {
        chatId,
        expectedRevision: profileRevision,
        image: Boolean(profileImage),
        authorNote: noteDraft,
      });
      await onRefreshChat?.();
      setNoteNotice('작가 노트를 저장했어요.');
    } catch (caught) {
      setNoteError(toUiMessage(caught, '작가 노트를 저장하지 못했어요.'));
    } finally {
      setNoteSaving(false);
    }
  }

  async function saveSceneMemo(sourceId: string) {
    if (memoSaving) return;
    setMemoSaving(true);
    setNoteError(null);
    setNoteNotice(null);
    try {
      await callEndpoint(readerEndpoints.saveSourceMemo, {
        sourceId,
        memo: memoDraft,
      });
      setEditingMemoSourceId(null);
      await onRefreshChat?.();
      setNoteNotice(memoDraft.trim() ? '장면 메모를 저장했어요.' : '장면 메모를 삭제했어요.');
    } catch (caught) {
      setNoteError(toUiMessage(caught, '장면 메모를 저장하지 못했어요.'));
    } finally {
      setMemoSaving(false);
    }
  }

  const updateCharacter = (id: string, patch: Partial<WorldCharacterState>) => {
    setState((prev) => ({
      ...prev,
      characters: prev.characters.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    }));
  };

  const updateGoal = (id: string, patch: Partial<WorldGoalItem>) => {
    setState((prev) => ({
      ...prev,
      goals: prev.goals.map((g) => (g.id === id ? { ...g, ...patch } : g)),
    }));
  };

  const noteDirty = noteDraft !== authorNote;
  const memoDirty =
    editingMemoSourceId !== null && memoDraft !== (sceneMemos[editingMemoSourceId] ?? '');
  useDirtyGuard(`directing:${chatId}`, dirty || noteDirty || memoDirty);

  return (
    <aside
      id="directing-panel"
      className="directing-panel"
      data-testid="directing-panel"
      hidden={!open}
      role={modal ? 'dialog' : 'region'}
      aria-modal={modal && open ? true : undefined}
      aria-label={'디렉팅 보드'}
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
    >
      {tabs ? (
        tabs(onClose)
      ) : (
        <header className="directing-panel-header">
          <h2>{'디렉팅 보드'}</h2>
          <IconButton
            ref={closeButton}
            label={'디렉팅 보드 닫기'}
            icon={CloseIcon}
            onClick={onClose}
          />
        </header>
      )}
      <div className="directing-panel-body">
        <SegmentedTabs
          label={'디렉팅 항목'}
          value={section}
          scroll
          fullWidth
          size="compact"
          tabs={[
            { value: 'world', label: '세계 현황', icon: DirectingIcon },
            {
              value: 'pinned',
              label: `현황판${board.pins.length ? ` (${board.pins.length})` : ''}`,
              icon: CardsIcon,
            },
            { value: 'notes', label: '노트와 메모', icon: MemoryIcon },
            { value: 'panel', label: '봇 변수', icon: CodeIcon },
          ]}
          onChange={(next) => {
            userPickedSection.current = true;
            setSection(next);
          }}
        />

        {section === 'world' && (
          <div className="directing-section" role="tabpanel" aria-label={'세계 현황'}>
            <div className="directing-inject-row">
              <div className="directing-inject-copy">
                <strong>{'다음 장면에 현황 자동 반영'}</strong>
              </div>
              <Switch
                checked={state.injectInPrompt}
                aria-label={'다음 장면에 현황 자동 반영'}
                disabled={saving || refreshing}
                onChange={(event) => void toggleInjectInPrompt(event.target.checked)}
              />
            </div>

            <div className="directing-toolbar">
              <button
                type="button"
                className="secondary"
                disabled={refreshing || saving || !headRevision}
                aria-busy={refreshing}
                onClick={() => void refreshWithAi()}
              >
                {refreshing ? (
                  <RefreshIcon size={16} className="spin" aria-hidden="true" />
                ) : (
                  <HelperIcon size={16} aria-hidden="true" />
                )}
                <span>{refreshing ? '최근 장면 분석 중…' : 'AI로 현황 갱신'}</span>
              </button>
              <SaveButton
                type="button"
                label={'현황 저장'}
                disabled={!dirty || saving || refreshing}
                aria-busy={saving}
                onClick={() => void saveWorldState()}
              />
              {dirty && (
                <button
                  type="button"
                  className="ghost"
                  disabled={saving || refreshing}
                  onClick={() => {
                    setDraft(null);
                    setMutation({ status: 'idle', error: null, notice: null });
                  }}
                >
                  {'변경 취소'}
                </button>
              )}
            </div>

            {loading && <LoadingState presentation="inline" label={'세계 현황을 불러오는 중…'} />}
            {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
            <TransientNotice content={notice} />

            <div className="directing-group">
              <label>
                <span>{'시간과 시점'}</span>
                <input
                  type="text"
                  placeholder={'예: 2일차 늦은 밤, 비가 내리는 부두'}
                  value={state.time}
                  disabled={saving || refreshing}
                  onChange={(e) => setState((prev) => ({ ...prev, time: e.target.value }))}
                />
              </label>
              <label>
                <span>
                  <MapPinIcon size={14} aria-hidden="true" /> {'현재 위치'}
                </span>
                <input
                  type="text"
                  placeholder={'예: 등불이 켜진 선착장 카페'}
                  value={state.location}
                  disabled={saving || refreshing}
                  onChange={(e) => setState((prev) => ({ ...prev, location: e.target.value }))}
                />
              </label>
              <label>
                <span>{'현재 상황 요약'}</span>
                <textarea
                  rows={2}
                  placeholder={'현재 장면의 핵심 상황과 분위기'}
                  value={state.summary}
                  disabled={saving || refreshing}
                  onChange={(e) => setState((prev) => ({ ...prev, summary: e.target.value }))}
                />
              </label>
            </div>

            <div className="directing-block-head">
              <h3>{`등장인물 (${state.characters.length})`}</h3>
              <button
                type="button"
                className="secondary"
                disabled={saving || refreshing || state.characters.length >= 100}
                onClick={() => {
                  setState((prev) => ({
                    ...prev,
                    characters: [
                      ...prev.characters,
                      {
                        id: crypto.randomUUID().slice(0, 10),
                        name: '',
                        role: '',
                        location: prev.location,
                        outfit: '',
                        relation: '',
                        affection: '',
                        mood: '',
                        note: '',
                      },
                    ],
                  }));
                }}
              >
                <AddIcon size={14} aria-hidden="true" />
                <span>{'인물 추가'}</span>
              </button>
            </div>

            {state.characters.length === 0 ? (
              <p className="muted">
                {'아직 정리된 인물이 없어요. 「AI로 현황 갱신」을 누르거나 직접 추가해 보세요.'}
              </p>
            ) : (
              <div className="directing-characters">
                {state.characters.map((character) => (
                  <article key={character.id} className="directing-character-item">
                    <div className="directing-character-head">
                      <div className="directing-avatar">
                        {character.portraitUrl ? (
                          <img src={character.portraitUrl} alt={character.name} loading="lazy" />
                        ) : (
                          <PersonaIcon size={20} aria-hidden="true" />
                        )}
                      </div>
                      <div className="directing-character-title">
                        <input
                          type="text"
                          aria-label={'인물 이름'}
                          placeholder={'이름'}
                          value={character.name}
                          disabled={saving || refreshing}
                          onChange={(e) => updateCharacter(character.id, { name: e.target.value })}
                        />
                        <input
                          type="text"
                          aria-label={'인물 역할'}
                          placeholder={'역할 / 상태'}
                          value={character.role}
                          disabled={saving || refreshing}
                          onChange={(e) => updateCharacter(character.id, { role: e.target.value })}
                        />
                      </div>
                      <IconButton
                        type="button"
                        className="ghost"
                        icon={DeleteIcon}
                        size={16}
                        label={`${character.name || '인물'} 제거`}
                        disabled={saving || refreshing}
                        onClick={() => {
                          setState((prev) => ({
                            ...prev,
                            characters: prev.characters.filter((c) => c.id !== character.id),
                          }));
                        }}
                      />
                    </div>
                    <div className="directing-character-fields">
                      <label>
                        <span>{'관계'}</span>
                        <input
                          type="text"
                          value={character.relation}
                          placeholder={'예: 연인 / 동료'}
                          disabled={saving || refreshing}
                          onChange={(e) =>
                            updateCharacter(character.id, { relation: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        <span>{'호감도'}</span>
                        <input
                          type="text"
                          value={character.affection}
                          placeholder={'예: 신뢰 높음'}
                          disabled={saving || refreshing}
                          onChange={(e) =>
                            updateCharacter(character.id, { affection: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        <span>{'감정과 분위기'}</span>
                        <input
                          type="text"
                          value={character.mood}
                          placeholder={'예: 따뜻함, 긴장'}
                          disabled={saving || refreshing}
                          onChange={(e) => updateCharacter(character.id, { mood: e.target.value })}
                        />
                      </label>
                      <label>
                        <span>{'현재 복장 (삽화 착장 연동)'}</span>
                        <input
                          type="text"
                          value={character.outfit}
                          placeholder={'예: 크림색 니트 가디건, 검은 치마'}
                          disabled={saving || refreshing}
                          onChange={(e) =>
                            updateCharacter(character.id, { outfit: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        <span>{'메모'}</span>
                        <input
                          type="text"
                          value={character.note}
                          placeholder={'소지품, 부상, 최근 약속 등'}
                          disabled={saving || refreshing}
                          onChange={(e) => updateCharacter(character.id, { note: e.target.value })}
                        />
                      </label>
                    </div>
                  </article>
                ))}
              </div>
            )}

            <div className="directing-block-head">
              <h3>{`진행 중인 목표와 떡밥 (${state.goals.length})`}</h3>
              <button
                type="button"
                className="secondary"
                disabled={saving || refreshing || state.goals.length >= 100}
                onClick={() => {
                  setState((prev) => ({
                    ...prev,
                    goals: [
                      ...prev.goals,
                      { id: crypto.randomUUID().slice(0, 10), text: '', done: false },
                    ],
                  }));
                }}
              >
                <AddIcon size={14} aria-hidden="true" />
                <span>{'목표 추가'}</span>
              </button>
            </div>
            {state.goals.length > 0 && (
              <div className="directing-goals">
                {state.goals.map((goal) => (
                  <div key={goal.id} className="directing-goal-row">
                    <SelectionCheckbox
                      checked={goal.done}
                      disabled={saving || refreshing}
                      onChange={(e) => updateGoal(goal.id, { done: e.target.checked })}
                    />
                    <input
                      type="text"
                      value={goal.text}
                      placeholder={'목표 또는 진행 중인 사건'}
                      disabled={saving || refreshing}
                      onChange={(e) => updateGoal(goal.id, { text: e.target.value })}
                    />
                    <IconButton
                      type="button"
                      className="ghost"
                      icon={DeleteIcon}
                      size={16}
                      label={'목표 삭제'}
                      disabled={saving || refreshing}
                      onClick={() => {
                        setState((prev) => ({
                          ...prev,
                          goals: prev.goals.filter((g) => g.id !== goal.id),
                        }));
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {section === 'pinned' && (
          <div className="directing-section" role="tabpanel" aria-label={'현황판'}>
            <div
              className={matchedStyle ? 'story-board-body story-ui-tokens' : 'story-board-body'}
              data-story-ui-style={matchedStyle}
              data-story-board-custom={boardCss ? boardId : undefined}
            >
              {boardCss && <style>{boardCss}</style>}
              {board.pins.length > 1 && (
                <StoryBoardSlots
                  items={board.pins.map((item) => ({ id: item.slot, label: boardTitle(item) }))}
                  selectedId={pin?.slot ?? board.pins[0]!.slot}
                  onSelect={setSelectedPinSlot}
                />
              )}
              {segment && pin ? (
                <StoryUi
                  key={`${pin.sourceId}:${segment.id}:${JSON.stringify(segment.messages)}`}
                  segment={segment}
                  chatId={chatId}
                  sourceId={pin.sourceId}
                  sourceHash={
                    headRevision && pin.sourceId === headRevision
                      ? (headSourceHash ?? undefined)
                      : undefined
                  }
                  latest={Boolean(headRevision && pin.sourceId === headRevision)}
                  actionBlockId={pin.original.id}
                  refresh={onRefreshChat}
                  beginAdmission={beginStoryUiAdmission}
                  style={storyUiStyle}
                  actionNote={
                    headRevision && pin.sourceId === headRevision
                      ? undefined
                      : '선택은 최신 장면에서 바로 실행할 수 있어요.'
                  }
                />
              ) : board.loading || board.error ? (
                <LoadingState loading={board.loading} error={board.error} />
              ) : (
                <p className="muted">
                  {'이 채팅에 고정된 이야기 UI(<a2ui>) 현황판이 아직 없어요.'}
                </p>
              )}
            </div>
          </div>
        )}

        {section === 'notes' && (
          <div className="directing-section" role="tabpanel" aria-label={'노트와 메모'}>
            {noteError && <NoticeBanner tone="error">{noteError}</NoticeBanner>}
            <TransientNotice content={noteNotice} />

            <div className="directing-group">
              <div className="directing-block-head">
                <h3>{'작가 노트'}</h3>
                <div className="directing-memo-actions">
                  {noteDirty && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={noteSaving}
                      onClick={() => {
                        setNoteDraft(authorNote);
                        setNoteError(null);
                      }}
                    >
                      {'취소'}
                    </button>
                  )}
                  <SaveButton
                    type="button"
                    label={'저장'}
                    disabled={!noteDirty || noteSaving || profileRevision === undefined}
                    aria-busy={noteSaving}
                    onClick={() => void saveAuthorNote()}
                  />
                </div>
              </div>
              <textarea
                rows={5}
                aria-label={'채팅 작가 노트'}
                placeholder={'이 채팅 전체에 적용할 문체 지침, 전개 방향, 금기 사항을 적어 두세요.'}
                value={noteDraft}
                disabled={noteSaving || profileRevision === undefined}
                onChange={(event) => setNoteDraft(event.target.value)}
              />
            </div>

            <div className="directing-block-head">
              <h3>{`장면 메모 (${Object.values(sceneMemos).filter((v) => v.trim()).length})`}</h3>
            </div>
            {memoEntries.length === 0 ? (
              <p className="muted">{'아직 장면 메모가 없어요.'}</p>
            ) : (
              <div className="directing-memos">
                {memoEntries.map((entry) => {
                  const editing = editingMemoSourceId === entry.sourceId;
                  return (
                    <div key={entry.sourceId} className="directing-memo-item">
                      <div className="directing-memo-head">
                        <button
                          type="button"
                          className="ghost directing-memo-link"
                          onClick={() => onOpenScene?.(entry.sourceId)}
                        >
                          {entry.label}
                        </button>
                        {!editing && (
                          <button
                            type="button"
                            className="ghost"
                            onClick={() => {
                              setEditingMemoSourceId(entry.sourceId);
                              setMemoDraft(entry.memo);
                            }}
                          >
                            {entry.memo ? '수정' : '메모 추가'}
                          </button>
                        )}
                      </div>
                      {editing ? (
                        <div className="directing-memo-editor">
                          <textarea
                            rows={3}
                            aria-label={`${entry.label} 장면 메모`}
                            value={memoDraft}
                            disabled={memoSaving}
                            onChange={(e) => setMemoDraft(e.target.value)}
                          />
                          <div className="directing-memo-actions">
                            <button
                              type="button"
                              className="secondary"
                              disabled={memoSaving}
                              onClick={() => void saveSceneMemo(entry.sourceId)}
                            >
                              {memoSaving ? '저장 중…' : '저장'}
                            </button>
                            <button
                              type="button"
                              className="ghost"
                              disabled={memoSaving}
                              onClick={() => setEditingMemoSourceId(null)}
                            >
                              {'취소'}
                            </button>
                          </div>
                        </div>
                      ) : entry.memo ? (
                        <p className="directing-memo-text">{entry.memo}</p>
                      ) : (
                        <p className="muted">{'현재 최신 장면에 남긴 메모가 없어요.'}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {section === 'panel' && (
          <div className="directing-section" role="tabpanel" aria-label={'봇 변수'}>
            <ChatVariables
              chatId={chatId}
              refreshKey={headRevision ?? ''}
              onChange={() => onWorldStateChanged?.()}
            />
          </div>
        )}
      </div>
    </aside>
  );
}
