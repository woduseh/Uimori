import { CHAT_AUTHOR_NOTE_MAX_CHARS, chatEndpoints, narrativeEndpoints } from '#contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { StoryUiStyleSetting } from '#story-ui/scan';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { RunReceipt } from '../../../core/types.js';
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
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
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
import { NarrativeStateTab } from './NarrativeStateTab.js';
import { StoryPanel } from './StoryPanel.js';
import { WorkControlsTab } from './WorkControlsTab.js';
import {
  clearDirectingAuthorNoteDraft,
  firstRestoredDirectingSection,
  readDirectingAuthorNoteDraft,
  writeDirectingAuthorNoteDraft,
} from './directing-draft.js';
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
  onClose,
  onRefreshChat,
  beginStoryUiAdmission,
  readComposerDraft,
  onApplyComposerPrefill,
  onOpenDirectingPanel,
}: {
  open: boolean;
  modal?: boolean;
  tabs?: (close: () => void) => ReactNode;
  chatId: string;
  botId?: string;
  headRevision: string | null;
  headSourceHash?: string | null;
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
  onClose: () => void;
  onRefreshChat?: () => Promise<void>;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onOpenDirectingPanel?: (panel: DirectingSection, pinSlot?: string) => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const hasWorkControls = Boolean(workSession?.fields.length);
  const [section, setSection] = useState<DirectingSection>(() => {
    if (requestedSection?.section && (requestedSection.section !== 'work' || hasWorkControls)) {
      return requestedSection.section;
    }
    const restoredSection = firstRestoredDirectingSection(chatId, hasWorkControls);
    if (restoredSection) return restoredSection;
    return board.pins.length > 0 ? 'pinned' : 'notes';
  });
  const userPickedSection = useRef(Boolean(requestedSection?.section));
  const lastHandledRequestSeqRef = useRef<number>(requestedSection?.seq ?? 0);
  const [workDirty, setWorkDirty] = useState(false);
  const [storyNotesDirty, setStoryNotesDirty] = useState(false);
  const [narrativeDirty, setNarrativeDirty] = useState(false);
  const [selectedPinSlot, setSelectedPinSlot] = useState(() => requestedSection?.pinSlot ?? '');

  const [initialSavedNote] = useState(() => readDirectingAuthorNoteDraft(chatId));
  const [noteDraft, setNoteDraft] = useState(() =>
    initialSavedNote && initialSavedNote.text !== authorNote ? initialSavedNote.text : authorNote
  );
  const [noteRestored, setNoteRestored] = useState(() =>
    Boolean(initialSavedNote && initialSavedNote.text !== authorNote)
  );
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const noteDraftRef = useRef(noteDraft);
  noteDraftRef.current = noteDraft;
  const syncedAuthorNoteRef = useRef(authorNote);
  const prevNoteChatIdRef = useRef(chatId);
  const [noteConflict, setNoteConflict] = useState(() =>
    Boolean(
      initialSavedNote &&
        initialSavedNote.text !== authorNote &&
        initialSavedNote.baseText !== authorNote
    )
  );
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteNotice, setNoteNotice] = useState<string | null>(null);

  useEffect(() => {
    if (prevNoteChatIdRef.current !== chatId) {
      prevNoteChatIdRef.current = chatId;
      syncedAuthorNoteRef.current = authorNote;
      userPickedSection.current = false;
      const saved = readDirectingAuthorNoteDraft(chatId);
      if (saved && saved.text !== authorNote) {
        setNoteDraft(saved.text);
        setNoteRestored(true);
        setNoteConflict(saved.baseText !== authorNote);
      } else {
        if (saved) clearDirectingAuthorNoteDraft(chatId);
        setNoteDraft(authorNote);
        setNoteRestored(false);
        setNoteConflict(false);
      }
      setNoteError(null);
      setNoteNotice(null);
      return;
    }
    if (authorNote === syncedAuthorNoteRef.current) {
      if (noteDraftRef.current === authorNote && readDirectingAuthorNoteDraft(chatId)) {
        clearDirectingAuthorNoteDraft(chatId);
      }
      return;
    }
    const isLocallyDirty = noteDraftRef.current !== syncedAuthorNoteRef.current;
    syncedAuthorNoteRef.current = authorNote;
    if (!isLocallyDirty || noteDraftRef.current === authorNote) {
      setNoteDraft(authorNote);
      clearDirectingAuthorNoteDraft(chatId);
      setNoteRestored(false);
      setNoteConflict(false);
      setNoteError(null);
    } else {
      setNoteConflict(true);
    }
  }, [chatId, authorNote]);

  useEffect(() => {
    if (open && !tabs) closeButton.current?.focus();
  }, [open, tabs]);

  const noteDirty = noteDraft !== authorNote;

  useEffect(() => {
    if (!open || !requestedSection) return;
    if (requestedSection.seq === lastHandledRequestSeqRef.current) return;
    if (requestedSection.section === 'work' && !hasWorkControls) return;
    lastHandledRequestSeqRef.current = requestedSection.seq;
    userPickedSection.current = true;
    setSection(requestedSection.section);
    if (requestedSection.pinSlot) setSelectedPinSlot(requestedSection.pinSlot);
  }, [open, requestedSection, hasWorkControls]);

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
    if (userPickedSection.current || noteDirty || workDirty || storyNotesDirty || narrativeDirty)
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
    narrativeDirty,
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

  function updateNoteDraft(next: string) {
    setNoteDraft(next);
    if (next === authorNote) {
      clearDirectingAuthorNoteDraft(chatId);
      setNoteRestored(false);
      setNoteConflict(false);
    } else {
      writeDirectingAuthorNoteDraft(chatId, {
        text: next,
        baseText: syncedAuthorNoteRef.current,
      });
    }
  }

  function discardNoteDraft() {
    setNoteDraft(authorNote);
    clearDirectingAuthorNoteDraft(chatId);
    setNoteRestored(false);
    setNoteConflict(false);
    setNoteError(null);
  }

  async function saveAuthorNote(overrideText?: string) {
    const nextNote = overrideText ?? noteDraftRef.current;
    if (overrideText !== undefined && overrideText !== noteDraftRef.current) {
      updateNoteDraft(overrideText);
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
      clearDirectingAuthorNoteDraft(chatId);
      setNoteRestored(false);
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

  useDirtyGuard(`directing:${chatId}`, noteDirty || workDirty || storyNotesDirty || narrativeDirty);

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
                <div className="directing-empty">
                  <p>{'고정된 이야기 UI 현황판이 아직 없어요.'}</p>
                  <p className="muted">
                    {'이야기 중 현황판 블록이 고정되면 이곳에 최신 상태가 모여요.'}
                  </p>
                </div>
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

        <div
          className="directing-section"
          role="tabpanel"
          aria-label={'서사 상태'}
          hidden={section !== 'narrative'}
        >
          <NarrativeStateTab
            chatId={chatId}
            botId={botId}
            headRevision={headRevision}
            state={ledgerState}
            headWriteback={ledgerQuery.data?.headWriteback ?? null}
            loading={ledgerQuery.isPending}
            error={
              ledgerQuery.error
                ? toUiMessage(ledgerQuery.error, '서사 상태를 불러오지 못했어요.')
                : null
            }
            onRetry={() => void ledgerQuery.refetch()}
            onDirtyChange={setNarrativeDirty}
          />
        </div>

        <div
          className="directing-section directing-notes-section"
          role="tabpanel"
          aria-label={'작가 노트'}
          hidden={section !== 'notes'}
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
                  onClick={discardNoteDraft}
                >
                  {'최신 노트 불러오기'}
                </button>
              }
            >
              {'편집하는 동안 다른 곳에서 작가 노트가 바뀌었어요. 저장하면 지금 내용으로 덮어써요.'}
            </NoticeBanner>
          )}
          {noteRestored && noteDirty && !noteConflict && (
            <NoticeBanner
              tone="info"
              compact
              label={'임시 저장 초안 복원'}
              actions={
                <button
                  type="button"
                  className="ghost"
                  disabled={noteSaving}
                  onClick={discardNoteDraft}
                >
                  {'초안 버리기'}
                </button>
              }
            >
              {'저장하지 않은 작가 노트 초안을 복원했어요.'}
            </NoticeBanner>
          )}
          {noteError && <NoticeBanner tone="error">{noteError}</NoticeBanner>}
          <TransientNotice content={noteNotice} />

          <div className="directing-notes-head">
            <h3>{'작가 노트'}</h3>
            <p className="directing-notes-hint">
              {'이 채팅 전체에 적용할 문체와 전개 지침을 적어요. RisuAI 작가 노트와 호환돼요.'}
            </p>
          </div>

          <textarea
            ref={noteTextareaRef}
            className="directing-notes-editor"
            rows={10}
            aria-label={'채팅 작가 노트'}
            placeholder={'이 채팅 전체에 적용할 문체 지침, 전개 방향, 금기 사항을 적어 두세요.'}
            maxLength={CHAT_AUTHOR_NOTE_MAX_CHARS}
            value={noteDraft}
            disabled={noteSaving || profileRevision === undefined}
            onChange={(event) => updateNoteDraft(event.target.value)}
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
                  onClick={discardNoteDraft}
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
            hideHeading
            onDirtyChange={setStoryNotesDirty}
            onChanged={() => {
              void onRefreshChat?.();
            }}
            onError={setNoteError}
          />
        </div>
      </div>
    </SidePanelHost>
  );
}
