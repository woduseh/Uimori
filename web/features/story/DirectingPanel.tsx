import { CHAT_AUTHOR_NOTE_MAX_CHARS, chatEndpoints, narrativeEndpoints } from '#contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { StoryUiStyleSetting } from '#story-ui/scan';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReaderTarget } from '../../../core/reader-target.js';
import type { ReaderNavigationItem, RunReceipt } from '../../../core/types.js';
import type { WorkSession } from '../../../core/work-fields.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedTabs } from '../../ui/SegmentedControl.js';
import { SidePanelHost } from '../../ui/SidePanelHost.js';
import { revealTextareaCaret } from '../../ui/textarea-position.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  BackIcon,
  CardsIcon,
  CloseIcon,
  LedgerIcon,
  MemoryIcon,
  OptionsIcon,
  PinIcon,
} from '../../ui/ui-icons.js';
import { useTextareaSubmit } from '../../ui/useTextareaSubmit.js';
import { StoryUi } from '../reader/LazyStoryUi.js';
import { StoryBoardSlots } from '../reader/StoryBoardSlots.js';
import { extractStoryPinHeader } from '../reader/story-pin-header.js';
import { scopedStoryBoardCss, useStoryUiPresentation } from '../reader/story-ui-theme.js';
import { type NarrativeDraftState, NarrativeStateTab } from './NarrativeStateTab.js';
import { StoryPanel } from './StoryPanel.js';
import { WorkControlsTab } from './WorkControlsTab.js';
import type { useStoryBoard } from './useStoryBoard.js';
import '../reader/story-board.css';
import './DirectingPanel.css';

export type DirectingSection = 'pinned' | 'work' | 'narrative' | 'notes';

export function DirectingPanel({
  open,
  modal = false,
  tabs,
  chatId,
  botId,
  headRevision,
  headSourceHash,
  navigation,
  board,
  storyUiStyle,
  storyUiEnabled = true,
  botAssetsEnabled = true,
  translated,
  authorNote,
  profileRevision,
  settingsRevision = 0,
  refreshKey,
  workSession,
  runActive = false,
  dockedPinSlot = null,
  onDockedPinSlotChange,
  requestedSection,
  notesReturnTarget,
  onReturnToSettings,
  onClose,
  onRefreshChat,
  beginStoryUiAdmission,
  readComposerDraft,
  onApplyComposerPrefill,
  onOpenDirectingPanel,
  onOpenSceneTarget,
}: {
  open: boolean;
  modal?: boolean;
  tabs?: (close: () => void) => ReactNode;
  chatId: string;
  botId?: string;
  headRevision: string | null;
  headSourceHash?: string | null;
  navigation: readonly ReaderNavigationItem[];
  board: ReturnType<typeof useStoryBoard>;
  storyUiStyle?: StoryUiStyleSetting;
  storyUiEnabled?: boolean;
  botAssetsEnabled?: boolean;
  translated: boolean;
  authorNote: string;
  profileRevision?: number;
  settingsRevision?: number;
  refreshKey?: unknown;
  workSession?: WorkSession;
  runActive?: boolean;
  dockedPinSlot?: string | null;
  onDockedPinSlotChange?: (slot: string | null) => void;
  requestedSection?: { section: DirectingSection; pinSlot?: string; seq: number } | null;
  notesReturnTarget?: 'userNotes' | 'authorNote';
  onReturnToSettings?: () => void;
  onClose: () => void;
  onRefreshChat?: () => Promise<void>;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onOpenDirectingPanel?: (panel: DirectingSection, pinSlot?: string) => void;
  onOpenSceneTarget?: (target: ReaderTarget) => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const hasWorkControls = Boolean(workSession?.fields.length);
  const [section, setSection] = useState<DirectingSection>(() =>
    requestedSection?.section && (requestedSection.section !== 'work' || hasWorkControls)
      ? requestedSection.section
      : board.pins.length > 0
        ? 'pinned'
        : 'notes'
  );
  const userPickedSection = useRef(Boolean(requestedSection?.section));
  const lastHandledRequestSeqRef = useRef<number>(0);
  const [workDirty, setWorkDirty] = useState(false);
  const [storyNotesDirty, setStoryNotesDirty] = useState(false);
  const [narrativeDraft, setNarrativeDraft] = useState<NarrativeDraftState>({
    dirty: false,
    existingScope: null,
  });
  const [narrativeResetKey, setNarrativeResetKey] = useState(0);
  const [selectedPinSlot, setSelectedPinSlot] = useState(() => requestedSection?.pinSlot ?? '');

  const [noteDraft, setNoteDraft] = useState(authorNote);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const noteDraftRef = useRef(noteDraft);
  noteDraftRef.current = noteDraft;
  const syncedAuthorNoteRef = useRef(authorNote);
  const prevNoteChatIdRef = useRef(chatId);
  const [noteConflict, setNoteConflict] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteNotice, setNoteNotice] = useState<string | null>(null);

  useEffect(() => {
    if (prevNoteChatIdRef.current !== chatId) {
      prevNoteChatIdRef.current = chatId;
      syncedAuthorNoteRef.current = authorNote;
      userPickedSection.current = false;
      setNoteDraft(authorNote);
      setNoteConflict(false);
      setNoteError(null);
      setNoteNotice(null);
      return;
    }
    if (authorNote === syncedAuthorNoteRef.current) return;
    const isLocallyDirty = noteDraftRef.current !== syncedAuthorNoteRef.current;
    syncedAuthorNoteRef.current = authorNote;
    if (!isLocallyDirty) {
      setNoteDraft(authorNote);
      setNoteConflict(false);
      setNoteError(null);
    } else {
      setNoteConflict(true);
    }
  }, [chatId, authorNote]);

  useEffect(() => {
    if (open) closeButton.current?.focus();
  }, [open]);

  useEffect(() => {
    const field = noteTextareaRef.current;
    if (!open || section !== 'notes' || !field) return;
    const observer = new ResizeObserver(() => {
      if (field === field.ownerDocument.activeElement) revealTextareaCaret(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [open, section]);

  const noteDirty = noteDraft !== authorNote;

  useEffect(() => {
    if (!open || !requestedSection) return;
    if (requestedSection.seq === lastHandledRequestSeqRef.current) return;
    if (requestedSection.section === 'work' && !hasWorkControls) return;
    lastHandledRequestSeqRef.current = requestedSection.seq;
    userPickedSection.current = true;
    setSection(requestedSection.section);
    if (requestedSection.pinSlot) setSelectedPinSlot(requestedSection.pinSlot);
    if (requestedSection.section === 'notes' && notesReturnTarget === 'authorNote') {
      requestAnimationFrame(() => {
        noteTextareaRef.current?.focus();
        noteTextareaRef.current?.scrollIntoView({ block: 'nearest' });
      });
    }
  }, [open, requestedSection, hasWorkControls, notesReturnTarget]);

  useEffect(() => {
    if (section === 'work' && !hasWorkControls) {
      setSection(board.pins.length > 0 ? 'pinned' : 'notes');
    }
  }, [section, hasWorkControls, board.pins.length]);

  useEffect(() => {
    if (!open || !chatId) {
      userPickedSection.current = false;
      return;
    }
    if (
      userPickedSection.current ||
      noteDirty ||
      workDirty ||
      storyNotesDirty ||
      narrativeDraft.dirty
    )
      return;
    if (board.pins.length > 0) {
      setSection('pinned');
      return;
    }
    if (!board.loading) {
      setSection('notes');
    }
  }, [
    open,
    chatId,
    board.pins.length,
    board.loading,
    noteDirty,
    workDirty,
    storyNotesDirty,
    narrativeDraft.dirty,
  ]);

  const ledgerQuery = useQuery({
    queryKey: queryKeys.narrativeLedger(chatId, headRevision),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readLedger,
        headRevision ? { chatId, headRevision } : { chatId },
        signal
      ),
    enabled: open && Boolean(chatId),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === chatId ? keepPreviousData(previousData) : undefined,
  });
  const ledgerState =
    ledgerQuery.data && ledgerQuery.data.chatId === chatId ? ledgerQuery.data.state : null;
  // Hold the prior snapshot only while editing an existing record from another scene/branch.
  // Adding a brand-new record smoothly follows the latest scene without locking the form.
  const previousDraft =
    narrativeDraft.existingScope && narrativeDraft.existingScope.headRevision !== headRevision
      ? narrativeDraft.existingScope
      : null;
  const narrativeHead = previousDraft ? previousDraft.headRevision : headRevision;
  const activeNarrativeCount = useMemo(() => {
    if (!ledgerState) return 0;
    let changedEpistemics = 0;
    for (const holders of Object.values(ledgerState.epistemicStates)) {
      for (const holder of Object.values(holders)) {
        if (holder.eventId !== null) changedEpistemics++;
      }
    }
    return ledgerState.facts.length + ledgerState.openThreads.length + changedEpistemics;
  }, [ledgerState]);

  const pin = board.pins.find((item) => item.slot === selectedPinSlot) ?? board.pins[0];
  const segment = (translated && pin?.translated) || pin?.original;
  const boardId = useId();
  const presentation = useStoryUiPresentation(storyUiStyle, segment?.doc);
  const theme = presentation.theme?.storyUi;
  const boardCss = useMemo(
    () => scopedStoryBoardCss(theme?.boardCss ?? '', boardId),
    [theme?.boardCss, boardId]
  );
  const matchedStyle =
    segment && !theme && presentation.style !== 'default' ? presentation.style : undefined;

  async function saveAuthorNote(overrideText?: string) {
    const nextNote = overrideText ?? noteDraftRef.current;
    if (overrideText !== undefined && overrideText !== noteDraftRef.current) {
      setNoteDraft(overrideText);
    }
    if (profileRevision === undefined || noteSaving || nextNote === authorNote) return;
    setNoteSaving(true);
    setNoteError(null);
    setNoteNotice(null);
    try {
      await callEndpoint(chatEndpoints.updateProfile, {
        chatId,
        expectedRevision: profileRevision,
        authorNote: nextNote,
      });
      syncedAuthorNoteRef.current = nextNote;
      setNoteConflict(false);
      await onRefreshChat?.();
      setNoteNotice('작가 노트를 저장했어요.');
    } catch (caught) {
      setNoteError(toUiMessage(caught, '작가 노트를 저장하지 못했어요.'));
    } finally {
      setNoteSaving(false);
    }
  }

  const noteSubmit = useTextareaSubmit({
    ref: noteTextareaRef,
    disabled: noteSaving || profileRevision === undefined,
    resetKey: chatId,
    onSubmit: (value) => {
      void saveAuthorNote(value);
    },
  });

  useDirtyGuard(
    `directing:${chatId}`,
    noteDirty || workDirty || storyNotesDirty || narrativeDraft.dirty
  );

  return (
    <SidePanelHost
      id="directing-panel"
      className="directing-panel"
      data-testid="directing-panel"
      open={open}
      modal={modal}
      label={'디렉팅 보드'}
      globalEscape
      onClose={onClose}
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
          fullWidth
          size="compact"
          tabs={[
            {
              value: 'pinned',
              label: `현황판${board.pins.length ? ` (${board.pins.length})` : ''}`,
              icon: CardsIcon,
            },
            ...(hasWorkControls
              ? [{ value: 'work' as const, label: '작품', icon: OptionsIcon }]
              : []),
            {
              value: 'narrative',
              label: `서사 상태${activeNarrativeCount ? ` (${activeNarrativeCount})` : ''}`,
              icon: LedgerIcon,
            },
            { value: 'notes', label: '작가 노트', icon: MemoryIcon },
          ]}
          onChange={(next) => {
            userPickedSection.current = true;
            setSection(next);
          }}
        />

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
                  items={board.pins.map((item) => ({
                    id: item.slot,
                    label: extractStoryPinHeader(item, translated).title,
                  }))}
                  selectedId={pin?.slot ?? board.pins[0]!.slot}
                  onSelect={setSelectedPinSlot}
                />
              )}
              {pin && onDockedPinSlotChange && (storyUiEnabled || dockedPinSlot === pin.slot) && (
                <div className="directing-pin-toolbar">
                  <button
                    type="button"
                    className={dockedPinSlot === pin.slot ? 'secondary' : 'ghost'}
                    data-testid="pin-dock-toggle"
                    aria-pressed={dockedPinSlot === pin.slot}
                    onClick={() =>
                      onDockedPinSlotChange(dockedPinSlot === pin.slot ? null : pin.slot)
                    }
                  >
                    <PinIcon size={14} aria-hidden="true" />
                    {dockedPinSlot === pin.slot ? '상단 고정 해제' : '상단에 축약 고정'}
                  </button>
                </div>
              )}
              {segment && pin ? (
                <StoryUi
                  key={`${pin.sourceId ?? 'starter'}:${pin.slot}:${segment.id}:${segment.markup}`}
                  segment={segment}
                  originalDoc={pin.original.doc}
                  chatId={chatId}
                  sourceId={pin.sourceId ?? undefined}
                  sourceHash={
                    pin.sourceId && headRevision && pin.sourceId === headRevision
                      ? (headSourceHash ?? undefined)
                      : undefined
                  }
                  latest={Boolean(pin.sourceId && headRevision && pin.sourceId === headRevision)}
                  storyUiEnabled={storyUiEnabled}
                  runActive={runActive}
                  hasWorkControls={hasWorkControls}
                  actionBlockId={pin.original.id}
                  disableBotAssets={!botAssetsEnabled}
                  refresh={onRefreshChat}
                  beginAdmission={beginStoryUiAdmission}
                  style={storyUiStyle}
                  readComposerDraft={readComposerDraft}
                  onApplyComposerPrefill={onApplyComposerPrefill}
                  onOpenDirectingPanel={onOpenDirectingPanel}
                  actionNote={
                    pin.starter
                      ? '시작 현황판은 읽기 전용이에요.'
                      : !storyUiEnabled
                        ? '이 채팅에서 이야기 UI가 꺼져 있어요.'
                        : pin.sourceId && headRevision && pin.sourceId === headRevision
                          ? undefined
                          : '선택은 최신 장면에서 바로 실행할 수 있어요.'
                  }
                />
              ) : board.loading || board.error ? (
                <LoadingState loading={board.loading} error={board.error} />
              ) : (
                <p className="directing-empty">{'고정된 현황판이 없어요.'}</p>
              )}
            </div>
          </div>
        )}

        {hasWorkControls && workSession && (
          <div
            className="directing-section"
            role="tabpanel"
            aria-label={'작품'}
            hidden={section !== 'work'}
          >
            <WorkControlsTab
              open={open}
              chatId={chatId}
              headRevision={headRevision}
              workSession={workSession}
              runActive={runActive}
              onDirtyChange={setWorkDirty}
            />
          </div>
        )}

        {(section === 'narrative' || narrativeDraft.dirty) && (
          <div
            className="directing-section"
            role="tabpanel"
            aria-label={'서사 상태'}
            hidden={section !== 'narrative'}
          >
            {previousDraft && (
              <NoticeBanner
                actions={
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setNarrativeDraft({ dirty: false, existingScope: null });
                      setNarrativeResetKey((key) => key + 1);
                    }}
                  >
                    {'초안 버리고 현재 장면 보기'}
                  </button>
                }
              >
                {
                  '장면이나 분기가 바뀌어 편집 중이던 이전 기록을 표시하고 있어요. 필요하면 내용을 복사한 뒤 현재 장면으로 돌아가세요.'
                }
              </NoticeBanner>
            )}
            <NarrativeStateTab
              key={narrativeResetKey}
              chatId={chatId}
              botId={botId}
              headRevision={narrativeHead}
              navigation={navigation}
              state={
                previousDraft?.state ?? ledgerState ?? narrativeDraft.existingScope?.state ?? null
              }
              headWriteback={previousDraft ? null : (ledgerQuery.data?.headWriteback ?? null)}
              onDraftChange={setNarrativeDraft}
              stale={!!previousDraft}
              loading={ledgerQuery.isPending}
              error={
                ledgerQuery.error
                  ? toUiMessage(ledgerQuery.error, '서사 상태를 불러오지 못했어요.')
                  : null
              }
              onRetry={() => void ledgerQuery.refetch()}
              onOpenSceneTarget={
                onOpenSceneTarget
                  ? (target) => {
                      onOpenSceneTarget(target);
                      if (modal) onClose();
                    }
                  : undefined
              }
            />
          </div>
        )}

        {(section === 'notes' || storyNotesDirty) && (
          <div
            className="directing-section directing-notes-section"
            hidden={section !== 'notes'}
            role="tabpanel"
            aria-label={'작가 노트'}
          >
            {noteConflict && (
              <NoticeBanner
                tone="info"
                label={'작가 노트 외부 변경'}
                actions={
                  <button
                    type="button"
                    className="secondary"
                    disabled={noteSaving}
                    onClick={() => {
                      setNoteDraft(authorNote);
                      setNoteConflict(false);
                      setNoteError(null);
                    }}
                  >
                    {'최신 노트 불러오기'}
                  </button>
                }
              >
                {
                  '편집하는 동안 다른 곳에서 작가 노트가 바뀌었어요. 저장하면 지금 내용으로 덮어써요.'
                }
              </NoticeBanner>
            )}
            {noteError && <NoticeBanner tone="error">{noteError}</NoticeBanner>}
            <TransientNotice content={noteNotice} />

            <textarea
              ref={noteTextareaRef}
              className="directing-notes-editor"
              rows={10}
              aria-label={'채팅 작가 노트'}
              placeholder={'이 채팅에 적용할 문체, 전개 방향, 금기 사항'}
              maxLength={CHAT_AUTHOR_NOTE_MAX_CHARS}
              value={noteDraft}
              disabled={noteSaving || profileRevision === undefined}
              onChange={(event) => setNoteDraft(event.target.value)}
              {...noteSubmit}
            />

            <div className="directing-notes-footer">
              <span className="directing-notes-meta">
                {noteDraft.length > 0
                  ? `${formatNumber(noteDraft.length)}자, Ctrl+Enter로 저장`
                  : 'Ctrl+Enter로 저장'}
              </span>
              <div className="directing-notes-actions">
                {noteDirty && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={noteSaving}
                    onClick={() => {
                      setNoteDraft(authorNote);
                      setNoteConflict(false);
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

            <StoryPanel
              chatId={chatId}
              headRevision={headRevision}
              settingsRevision={settingsRevision}
              profileRevision={profileRevision}
              refreshKey={refreshKey}
              active={open && section === 'notes'}
              revealNotes={
                onReturnToSettings && notesReturnTarget !== 'authorNote'
                  ? requestedSection?.seq
                  : undefined
              }
              hideHeading
              onDirtyChange={setStoryNotesDirty}
              onChanged={() => {
                void onRefreshChat?.();
              }}
              onError={setNoteError}
            />
            {onReturnToSettings && (
              <button
                type="button"
                className="secondary"
                disabled={noteDirty || storyNotesDirty || noteSaving}
                title={noteDirty ? '작가 노트를 먼저 저장하거나 취소해 주세요.' : undefined}
                onClick={() => {
                  onClose();
                  onReturnToSettings();
                }}
              >
                <BackIcon size={16} aria-hidden="true" />
                {notesReturnTarget === 'authorNote'
                  ? '생성 설정으로 돌아가기'
                  : '로어 컨텍스트로 돌아가기'}
              </button>
            )}
          </div>
        )}
      </div>
    </SidePanelHost>
  );
}
