import { BookmarkCheck, GitBranchPlus, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  EpisodeHandoverApplyMode,
  EpisodeHandoverApplyResult,
  EpisodeHandoverLoreDraft,
  EpisodeHandoverPreview,
} from '../../../core/episode-handover.js';
import { chatEndpoints } from '#contracts';
import type { Chat } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';

export function EpisodeHandoverDialog({
  open,
  chatId,
  chatTitle,
  botTitle,
  onClose,
  onCreated,
}: {
  open: boolean;
  chatId: string;
  chatTitle: string;
  botTitle?: string;
  onClose: () => void;
  onCreated: (chat: Chat) => void;
}) {
  const [focus, setFocus] = useState('');
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<EpisodeHandoverPreview | null>(null);
  const [mode, setMode] = useState<EpisodeHandoverApplyMode>('merge-bot');
  const [spinoffTitle, setSpinoffTitle] = useState('');
  const [nextChatTitle, setNextChatTitle] = useState('');
  const [firstMessage, setFirstMessage] = useState('');
  const [entries, setEntries] = useState<
    (EpisodeHandoverLoreDraft & { clientId: string; selected: boolean })[]
  >([]);

  useEffect(() => {
    if (!open) return;
    setError(null);
  }, [open]);

  async function extractMemory() {
    if (loading || applying) return;
    setLoading(true);
    setError(null);
    try {
      const result = (await callEndpoint(chatEndpoints.previewEpisodeHandover, {
        chatId,
        focus,
      })) as EpisodeHandoverPreview;
      setPreview(result);
      setSpinoffTitle(result.suggestedSpinoffTitle);
      setNextChatTitle(result.suggestedChatTitle);
      setFirstMessage(result.suggestedFirstMessage);
      setEntries(
        result.loreEntries.map((entry) => ({
          ...entry,
          clientId: crypto.randomUUID(),
          selected: true,
        }))
      );
    } catch (caught) {
      setError(toUiMessage(caught, '에피소드 기억을 추출하지 못했어요.'));
    } finally {
      setLoading(false);
    }
  }

  async function applyHandover() {
    if (!preview || applying) return;
    const selectedEntries = entries
      .filter((entry) => entry.selected && entry.name.trim() && entry.content.trim())
      .map(({ clientId: _clientId, selected: _selected, ...rest }) => rest);
    if (!selectedEntries.length) {
      setError('박제할 로어북 항목을 하나 이상 선택해 주세요.');
      return;
    }
    setApplying(true);
    setError(null);
    try {
      const result = (await callEndpoint(chatEndpoints.applyEpisodeHandover, {
        chatId,
        mode,
        expectedBotRevision: preview.botRevision,
        loreEntries: selectedEntries,
        spinoffTitle: mode === 'spinoff-bot' ? spinoffTitle : '',
        chatTitle: nextChatTitle,
        firstMessage: mode === 'spinoff-bot' ? firstMessage : '',
      })) as EpisodeHandoverApplyResult;
      onCreated(result.chat);
      onClose();
    } catch (caught) {
      setError(toUiMessage(caught, '새 채팅을 열지 못했어요.'));
    } finally {
      setApplying(false);
    }
  }

  const updateEntry = (
    index: number,
    patch: Partial<EpisodeHandoverLoreDraft & { selected: boolean }>
  ) =>
    setEntries((prev) => prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));

  return (
    <Dialog
      open={open}
      wide
      title={'에피소드 기억 박제 & 새 채팅 열기'}
      onClose={applying ? () => {} : onClose}
      className="episode-handover-dialog"
    >
      <div className="episode-handover-body">
        <p className="muted">
          {`「${chatTitle}」의 핵심 사건과 관계 변화를 로어북으로 정리해 ${botTitle ? `「${botTitle}」` : '봇'}에 박제하거나 스핀오프 봇으로 복제한 뒤, 가벼운 새 채팅을 열어요. 원본 채팅은 그대로 보존돼요.`}
        </p>

        <label className="episode-handover-field">
          <span>{'정리 방향 / 시간 경과 메모 (선택)'}</span>
          <input
            type="text"
            placeholder={'예: 7년 뒤 시점으로 관계 변화와 약속을 중심으로 정리해 줘'}
            value={focus}
            disabled={loading || applying}
            onChange={(event) => setFocus(event.target.value)}
          />
        </label>

        <div className="form-actions">
          <button
            type="button"
            className="primary"
            disabled={loading || applying}
            aria-busy={loading}
            onClick={() => void extractMemory()}
          >
            <Sparkles size={16} aria-hidden="true" />
            {loading
              ? '장면을 읽어 기억 로어북을 정리하는 중…'
              : preview
                ? '에피소드 기억 다시 추출'
                : '에피소드 기억 추출'}
          </button>
        </div>

        {loading && (
          <LoadingState presentation="inline" label={'기억 로어북 초안을 만들고 있어요…'} />
        )}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}

        {preview && (
          <>
            <SegmentedControl
              label={'적용 방식'}
              value={mode}
              disabled={applying}
              options={[
                {
                  value: 'merge-bot',
                  label: '현재 봇에 로어 합치기 & 새 채팅',
                  icon: BookmarkCheck,
                },
                {
                  value: 'spinoff-bot',
                  label: '스핀오프 봇 복제 & 새 채팅',
                  icon: GitBranchPlus,
                },
              ]}
              onChange={setMode}
            />

            <div className="episode-handover-meta">
              <label className="episode-handover-field">
                <span>{'새 채팅 제목'}</span>
                <input
                  type="text"
                  value={nextChatTitle}
                  disabled={applying}
                  onChange={(event) => setNextChatTitle(event.target.value)}
                />
              </label>
              {mode === 'spinoff-bot' && (
                <>
                  <label className="episode-handover-field">
                    <span>{'스핀오프 봇 이름'}</span>
                    <input
                      type="text"
                      value={spinoffTitle}
                      disabled={applying}
                      onChange={(event) => setSpinoffTitle(event.target.value)}
                    />
                  </label>
                  <label className="episode-handover-field">
                    <span>{'스핀오프 첫 메시지 (비워두면 원본 유지)'}</span>
                    <textarea
                      rows={3}
                      value={firstMessage}
                      disabled={applying}
                      onChange={(event) => setFirstMessage(event.target.value)}
                    />
                  </label>
                </>
              )}
            </div>

            <div className="episode-handover-lore-header">
              <h3>{`박제할 로어북 항목 (${entries.filter((e) => e.selected).length}개 선택)`}</h3>
              <button
                type="button"
                className="secondary"
                disabled={applying || entries.length >= 10}
                onClick={() =>
                  setEntries((prev) => [
                    ...prev,
                    {
                      clientId: crypto.randomUUID(),
                      name: '',
                      keys: [],
                      content: '',
                      constant: false,
                      selected: true,
                    },
                  ])
                }
              >
                <Plus size={16} aria-hidden="true" />
                {'항목 추가'}
              </button>
            </div>

            <div className="episode-handover-entries">
              {entries.map((entry, idx) => (
                <article key={entry.clientId} className="episode-handover-entry">
                  <div className="episode-handover-entry-head">
                    <label className="check">
                      <SelectionCheckbox
                        checked={entry.selected}
                        disabled={applying}
                        onChange={(event) => updateEntry(idx, { selected: event.target.checked })}
                      />
                      <span>{`항목 ${idx + 1}`}</span>
                    </label>
                    <label className="check">
                      <SelectionCheckbox
                        checked={entry.constant}
                        disabled={applying}
                        onChange={(event) => updateEntry(idx, { constant: event.target.checked })}
                      />
                      <span>{'상시 활성화'}</span>
                    </label>
                    <IconButton
                      type="button"
                      className="ghost"
                      icon={Trash2}
                      size={16}
                      label={`항목 ${idx + 1} 제거`}
                      disabled={applying}
                      onClick={() => setEntries((prev) => prev.filter((_, i) => i !== idx))}
                    />
                  </div>
                  <input
                    type="text"
                    aria-label={`항목 ${idx + 1} 이름`}
                    placeholder={'로어 항목 이름'}
                    value={entry.name}
                    disabled={applying}
                    onChange={(event) => updateEntry(idx, { name: event.target.value })}
                  />
                  {!entry.constant && (
                    <DelimitedListInput
                      aria-label={`항목 ${idx + 1} 키워드`}
                      placeholder={'활성화 키워드 (쉼표로 구분)'}
                      value={entry.keys}
                      disabled={applying}
                      separator={/[,，]/u}
                      joiner=", "
                      onChange={(keys) => updateEntry(idx, { keys })}
                    />
                  )}
                  <textarea
                    rows={4}
                    aria-label={`항목 ${idx + 1} 내용`}
                    placeholder={'기억 내용'}
                    value={entry.content}
                    disabled={applying}
                    onChange={(event) => updateEntry(idx, { content: event.target.value })}
                  />
                </article>
              ))}
            </div>

            <div className="form-actions">
              <button type="button" className="secondary" disabled={applying} onClick={onClose}>
                {'닫기'}
              </button>
              <button
                type="button"
                className="primary"
                disabled={applying || !entries.some((e) => e.selected)}
                aria-busy={applying}
                onClick={() => void applyHandover()}
              >
                {applying ? '적용하는 중…' : '적용하고 새 채팅 열기'}
              </button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
