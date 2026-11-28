import {
  Compass,
  LayoutGrid,
  MapPin,
  Plus,
  RefreshCw,
  Sliders,
  Sparkles,
  Trash2,
  UserRound,
} from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import type { StoryUiStyleSetting } from '../core/story-ui-style.js';
import type { RunReceipt } from '../core/types.js';
import {
  type ChatWorldState,
  emptyChatWorldState,
  type WorldCharacterState,
  type WorldGoalItem,
} from '../core/world-state.js';
import { api } from './api.js';
import { toUiMessage } from './api-errors.js';
import { SelectionCheckbox } from './BooleanControls.js';
import { ChatVariables } from './ChatVariables.js';
import { Dialog } from './Dialog.js';
import { IconButton } from './IconButton.js';
import { StoryUi } from './LazyStoryUi.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveButton } from './SaveButton.js';
import { ScrollStrip } from './ScrollStrip.js';
import type { StoryBoardPin, useStoryBoard } from './StoryBoardPanel.js';
import { scopedStoryBoardCss, useStoryUiPresentation } from './story-ui-theme.js';
import { TransientNotice } from './TransientNotice.js';
import './world-hub.css';

export type WorldHubTab = 'world' | 'pinned' | 'panel';

function boardTitle(pin: StoryBoardPin) {
  const message = pin.original.messages[0] as {
    createSurface?: { components?: { id: string; title?: unknown }[] };
  };
  const title = message.createSurface?.components?.find((item) => item.id === 'root')?.title;
  return typeof title === 'string' && title.trim() ? title : pin.slot;
}

export function useWorldStateSummary(chatId: string, refreshKey: string | number) {
  const [state, setState] = useState<ChatWorldState | null>(null);
  useEffect(() => {
    void refreshKey;
    if (!chatId) {
      setState(null);
      return;
    }
    const controller = new AbortController();
    void api<ChatWorldState>(
      `/chats/${encodeURIComponent(chatId)}/world-state`,
      undefined,
      'GET',
      controller.signal
    )
      .then((next) => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [chatId, refreshKey]);
  return state;
}

export function WorldHubModal({
  open,
  chatId,
  headRevision,
  headSourceHash,
  board,
  storyUiStyle,
  translated,
  onClose,
  onRefreshChat,
  beginStoryUiAdmission,
  onWorldStateChanged,
}: {
  open: boolean;
  chatId: string;
  headRevision: string | null;
  headSourceHash?: string | null;
  board: ReturnType<typeof useStoryBoard>;
  storyUiStyle?: StoryUiStyleSetting;
  translated: boolean;
  onClose: () => void;
  onRefreshChat?: () => Promise<void>;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  onWorldStateChanged?: () => void;
}) {
  const [tab, setTab] = useState<WorldHubTab>('world');
  const [state, setState] = useState<ChatWorldState>(emptyChatWorldState);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedPinSlot, setSelectedPinSlot] = useState('');

  useEffect(() => {
    if (!open || !chatId) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setNotice(null);
    void api<ChatWorldState>(
      `/chats/${encodeURIComponent(chatId)}/world-state`,
      undefined,
      'GET',
      controller.signal
    )
      .then((next) => {
        if (controller.signal.aborted) return;
        setState(next);
        setDirty(false);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          setError(toUiMessage(caught, '월드 현황을 불러오지 못했어요.'));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, chatId]);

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

  async function refreshWithAi() {
    if (refreshing || saving) return;
    setRefreshing(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api<ChatWorldState>(
        `/chats/${encodeURIComponent(chatId)}/world-state/refresh`,
        {}
      );
      setState(next);
      setDirty(false);
      setNotice('최근 장면을 읽어 월드 현황과 인물 상태를 갱신했어요.');
      onWorldStateChanged?.();
    } catch (caught) {
      setError(toUiMessage(caught, '월드 현황을 AI로 갱신하지 못했어요.'));
    } finally {
      setRefreshing(false);
    }
  }

  async function save() {
    if (saving || refreshing) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api<ChatWorldState>(
        `/chats/${encodeURIComponent(chatId)}/world-state`,
        {
          expectedRevision: state.revision,
          time: state.time,
          location: state.location,
          summary: state.summary,
          goals: state.goals,
          characters: state.characters,
        },
        'PUT'
      );
      setState(saved);
      setDirty(false);
      setNotice('월드 현황을 저장했어요. 착장 변경은 삽화 프로필에도 반영돼요.');
      onWorldStateChanged?.();
    } catch (caught) {
      setError(toUiMessage(caught, '월드 현황을 저장하지 못했어요.'));
    } finally {
      setSaving(false);
    }
  }

  const updateCharacter = (id: string, patch: Partial<WorldCharacterState>) => {
    setState((prev) => ({
      ...prev,
      characters: prev.characters.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    }));
    setDirty(true);
  };

  const updateGoal = (id: string, patch: Partial<WorldGoalItem>) => {
    setState((prev) => ({
      ...prev,
      goals: prev.goals.map((g) => (g.id === id ? { ...g, ...patch } : g)),
    }));
    setDirty(true);
  };

  return (
    <Dialog
      open={open}
      wide
      title={'월드 허브'}
      headerTitle={'월드 허브'}
      className="world-hub-dialog"
      scopeKey={chatId}
      onClose={onClose}
    >
      <div className="world-hub">
        <div className="segmented world-hub-tabs" role="tablist" aria-label={'월드 허브 탭'}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'world'}
            onClick={() => setTab('world')}
          >
            <Compass size={15} aria-hidden="true" />
            {'인물 · 현황'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'pinned'}
            onClick={() => setTab('pinned')}
          >
            <LayoutGrid size={15} aria-hidden="true" />
            {`고정 화면${board.pins.length ? ` (${board.pins.length})` : ''}`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'panel'}
            onClick={() => setTab('panel')}
          >
            <Sliders size={15} aria-hidden="true" />
            {'봇 패널 · 변수'}
          </button>
        </div>

        {tab === 'world' && (
          <div className="world-hub-section" role="tabpanel" aria-label={'인물 · 현황'}>
            <div className="world-hub-toolbar">
              <button
                type="button"
                className="secondary"
                disabled={refreshing || saving || !headRevision}
                aria-busy={refreshing}
                onClick={() => void refreshWithAi()}
              >
                {refreshing ? (
                  <RefreshCw size={15} className="spin" aria-hidden="true" />
                ) : (
                  <Sparkles size={15} aria-hidden="true" />
                )}
                {refreshing ? '최근 장면 분석 중…' : 'AI로 현황 갱신'}
              </button>
              <SaveButton
                type="button"
                label={'현황 저장'}
                disabled={!dirty || saving || refreshing}
                aria-busy={saving}
                onClick={() => void save()}
              />
            </div>

            {loading && <LoadingState presentation="inline" label={'월드 현황을 불러오는 중…'} />}
            {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
            <TransientNotice content={notice} />

            <div className="world-hub-banner">
              <label>
                <span>{'시간 · 시점'}</span>
                <input
                  type="text"
                  placeholder={'예: 2일차 늦은 밤, 비가 내리는 부두'}
                  value={state.time}
                  disabled={saving || refreshing}
                  onChange={(e) => {
                    setState((prev) => ({ ...prev, time: e.target.value }));
                    setDirty(true);
                  }}
                />
              </label>
              <label>
                <span>
                  <MapPin size={13} aria-hidden="true" /> {'현재 위치'}
                </span>
                <input
                  type="text"
                  placeholder={'예: 등불이 켜진 선착장 카페'}
                  value={state.location}
                  disabled={saving || refreshing}
                  onChange={(e) => {
                    setState((prev) => ({ ...prev, location: e.target.value }));
                    setDirty(true);
                  }}
                />
              </label>
              <label className="world-hub-summary-field">
                <span>{'현재 상황 요약'}</span>
                <textarea
                  rows={2}
                  placeholder={'현재 장면의 핵심 상황과 분위기'}
                  value={state.summary}
                  disabled={saving || refreshing}
                  onChange={(e) => {
                    setState((prev) => ({ ...prev, summary: e.target.value }));
                    setDirty(true);
                  }}
                />
              </label>
            </div>

            <div className="world-hub-block-head">
              <h3>{`등장인물 (${state.characters.length})`}</h3>
              <button
                type="button"
                className="secondary"
                disabled={saving || refreshing || state.characters.length >= 16}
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
                  setDirty(true);
                }}
              >
                <Plus size={15} aria-hidden="true" />
                {'인물 추가'}
              </button>
            </div>

            {state.characters.length === 0 ? (
              <p className="muted">
                {'아직 정리된 인물이 없어요. 「AI로 현황 갱신」을 누르거나 직접 추가해 보세요.'}
              </p>
            ) : (
              <div className="world-hub-characters">
                {state.characters.map((character) => (
                  <article key={character.id} className="world-hub-character-card">
                    <div className="world-hub-character-head">
                      <div className="world-hub-avatar">
                        {character.portraitUrl ? (
                          <img src={character.portraitUrl} alt={character.name} loading="lazy" />
                        ) : (
                          <UserRound size={22} aria-hidden="true" />
                        )}
                      </div>
                      <div className="world-hub-character-title">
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
                        icon={Trash2}
                        size={15}
                        label={`${character.name || '인물'} 제거`}
                        disabled={saving || refreshing}
                        onClick={() => {
                          setState((prev) => ({
                            ...prev,
                            characters: prev.characters.filter((c) => c.id !== character.id),
                          }));
                          setDirty(true);
                        }}
                      />
                    </div>
                    <div className="world-hub-character-grid">
                      <label>
                        <span>{'관계'}</span>
                        <input
                          type="text"
                          value={character.relation}
                          placeholder={'예: 연인 / 신뢰하는 동료'}
                          disabled={saving || refreshing}
                          onChange={(e) =>
                            updateCharacter(character.id, { relation: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        <span>{'호감도 / 감정'}</span>
                        <input
                          type="text"
                          value={character.affection || character.mood}
                          placeholder={'예: 따뜻함 · 호감 높음'}
                          disabled={saving || refreshing}
                          onChange={(e) =>
                            updateCharacter(character.id, {
                              affection: e.target.value,
                              mood: e.target.value,
                            })
                          }
                        />
                      </label>
                      <label className="world-hub-character-wide">
                        <span>{'현재 복장 (저장 시 삽화 착장과 연동)'}</span>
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
                      <label className="world-hub-character-wide">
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

            <div className="world-hub-block-head">
              <h3>{`진행 중인 목표 · 떡밥 (${state.goals.length})`}</h3>
              <button
                type="button"
                className="secondary"
                disabled={saving || refreshing || state.goals.length >= 20}
                onClick={() => {
                  setState((prev) => ({
                    ...prev,
                    goals: [
                      ...prev.goals,
                      { id: crypto.randomUUID().slice(0, 10), text: '', done: false },
                    ],
                  }));
                  setDirty(true);
                }}
              >
                <Plus size={15} aria-hidden="true" />
                {'목표 추가'}
              </button>
            </div>
            {state.goals.length > 0 && (
              <div className="world-hub-goals">
                {state.goals.map((goal) => (
                  <div key={goal.id} className="world-hub-goal-row">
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
                      icon={Trash2}
                      size={15}
                      label={'목표 삭제'}
                      disabled={saving || refreshing}
                      onClick={() => {
                        setState((prev) => ({
                          ...prev,
                          goals: prev.goals.filter((g) => g.id !== goal.id),
                        }));
                        setDirty(true);
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'pinned' && (
          <div className="world-hub-section" role="tabpanel" aria-label={'고정 화면'}>
            <div
              className={matchedStyle ? 'story-board-body story-ui-tokens' : 'story-board-body'}
              data-story-ui-style={matchedStyle}
              data-story-board-custom={boardCss ? boardId : undefined}
            >
              {boardCss && <style>{boardCss}</style>}
              {board.pins.length > 1 && (
                <ScrollStrip className="story-board-slots" role="tablist" aria-label={'현황 종류'}>
                  {board.pins.map((item) => (
                    <button
                      key={item.slot}
                      type="button"
                      role="tab"
                      className="secondary"
                      aria-selected={item === pin}
                      tabIndex={item === pin ? 0 : -1}
                      onClick={() => setSelectedPinSlot(item.slot)}
                    >
                      {boardTitle(item)}
                    </button>
                  ))}
                </ScrollStrip>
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
                <p className="muted">{'이 채팅에 고정된 이야기 UI(<a2ui>) 화면이 아직 없어요.'}</p>
              )}
            </div>
          </div>
        )}

        {tab === 'panel' && (
          <div className="world-hub-section" role="tabpanel" aria-label={'봇 패널 · 변수'}>
            <p className="muted">
              {
                '외부 Risu 카드·모듈의 채팅 변수와 토글을 넓은 화면에서 바로 확인하고 수정할 수 있어요.'
              }
            </p>
            <ChatVariables
              chatId={chatId}
              refreshKey={headRevision ?? ''}
              onChange={() => onWorldStateChanged?.()}
            />
          </div>
        )}
      </div>
    </Dialog>
  );
}
