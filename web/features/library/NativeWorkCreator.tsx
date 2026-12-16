import { libraryEndpoints } from '#contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { NATIVE_WORK_FORMAT, type Content } from '../../../core/product.js';
import type { CreativeMode } from '../../../core/creative-policy.js';
import { createEmptyNativeWork } from '../../../core/native-work.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Dialog } from '../../ui/Dialog.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';
import './narrative-studio.css';

export function NativeWorkCreator({
  open,
  canStartChat,
  onClose,
  onCreated,
}: {
  open: boolean;
  canStartChat: boolean;
  onClose: () => void;
  onCreated: (work: Content, mode: 'edit' | 'start-chat') => Promise<void> | void;
}) {
  const { workspace } = usePromptWorkspace();
  const titleId = useId();
  const premiseId = useId();
  const worldId = useId();
  const openingTitleId = useId();
  const openingTextId = useId();
  const titleInput = useRef<HTMLInputElement>(null);

  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<CreativeMode>('novel');
  const [premiseMd, setPremiseMd] = useState('');
  const [worldMd, setWorldMd] = useState('');
  const [openingTitle, setOpeningTitle] = useState('첫 장면');
  const [openingText, setOpeningText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const hasDraft = Boolean(
    title.trim() || premiseMd.trim() || worldMd.trim() || openingText.trim()
  );

  function resetForm() {
    setTitle('');
    setMode('novel');
    setPremiseMd('');
    setWorldMd('');
    setOpeningTitle('첫 장면');
    setOpeningText('');
    setError(null);
    setConfirmDiscard(false);
  }

  function requestClose() {
    if (busy) return;
    if (hasDraft) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }

  useEffect(() => {
    if (!open) return;
    setError(null);
    requestAnimationFrame(() => titleInput.current?.focus());
  }, [open]);

  async function submit(nextAction: 'edit' | 'start-chat') {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('작품 제목을 입력해 주세요.');
      titleInput.current?.focus();
      return;
    }
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const work = createEmptyNativeWork(mode);
      work.premiseMd = premiseMd;
      work.worldMd = worldMd;
      if (openingText.trim()) {
        work.openings = [
          {
            id: 'opening-1',
            title: openingTitle.trim() || '첫 장면',
            textMd: openingText,
          },
        ];
      }
      const created = (await callEndpoint(libraryEndpoints.createContent, {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: trimmedTitle,
        description: premiseMd.trim().slice(0, 140),
        work,
      })) as Content;
      resetForm();
      await onCreated(created, nextAction);
    } catch (caught) {
      setError(toUiMessage(caught, '작품을 만들지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  const mainPromptTitle = workspace?.main?.title;

  return (
    <>
      <Dialog
        open={open}
        title="새 작품"
        headerTitle="새 작품"
        wide
        sheet
        className="native-work-creator-dialog"
        onClose={requestClose}
      >
        <form
          className="native-work-creator-form"
          data-testid="native-work-creator"
          onSubmit={(event) => {
            event.preventDefault();
            void submit('edit');
          }}
        >
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <label htmlFor={titleId}>
            <span>{'제목'}</span>
            <input
              ref={titleInput}
              id={titleId}
              type="text"
              required
              maxLength={200}
              disabled={busy}
              placeholder="작품 제목을 입력하세요"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>

          <div className="native-creator-mode-row">
            <span className="native-creator-mode-label">{'집필 방식'}</span>
            <SegmentedControl
              label="집필 방식"
              size="compact"
              value={mode}
              disabled={busy}
              options={[
                { value: 'novel', label: '소설' },
                { value: 'roleplay', label: '역할극' },
              ]}
              onChange={setMode}
            />
          </div>

          <label htmlFor={premiseId}>
            <span>{'작품의 출발점'}</span>
            <textarea
              id={premiseId}
              rows={3}
              disabled={busy}
              placeholder="이야기가 시작되는 상황이나 중심 갈등을 자유롭게 적어 보세요."
              value={premiseMd}
              onChange={(event) => setPremiseMd(event.target.value)}
            />
          </label>

          <details className="native-creator-disclosure">
            <summary>{'세계관과 첫 장면 추가 (선택)'}</summary>
            <div className="native-creator-disclosure-body">
              <label htmlFor={worldId}>
                <span>{'세계관'}</span>
                <textarea
                  id={worldId}
                  rows={3}
                  disabled={busy}
                  placeholder="배경, 분위기, 규칙 등 작품 전체의 전제를 적어 보세요."
                  value={worldMd}
                  onChange={(event) => setWorldMd(event.target.value)}
                />
              </label>
              <label htmlFor={openingTextId}>
                <span>{'첫 장면 본문'}</span>
                <textarea
                  id={openingTextId}
                  rows={4}
                  disabled={busy}
                  placeholder="비워 두면 첫 장면 없이 바로 입력으로 시작할 수 있어요."
                  value={openingText}
                  onChange={(event) => setOpeningText(event.target.value)}
                />
              </label>
              {openingText.trim().length > 0 && (
                <label htmlFor={openingTitleId}>
                  <span>{'첫 장면 제목'}</span>
                  <input
                    id={openingTitleId}
                    type="text"
                    maxLength={200}
                    disabled={busy}
                    value={openingTitle}
                    onChange={(event) => setOpeningTitle(event.target.value)}
                  />
                </label>
              )}
            </div>
          </details>

          <p className="native-creator-footnote">
            {mainPromptTitle ? `기본 창작 프롬프트: ${mainPromptTitle}. ` : ''}
            {'인물과 세계, 관계, 비밀은 작품을 만든 뒤 필요할 때 언제든 추가할 수 있어요.'}
          </p>

          <div className="native-creator-actions">
            <button type="button" className="secondary" disabled={busy} onClick={requestClose}>
              {'취소'}
            </button>
            {canStartChat && (
              <button
                type="button"
                className="secondary"
                disabled={busy || !title.trim()}
                onClick={() => void submit('start-chat')}
              >
                {'만들고 바로 채팅'}
              </button>
            )}
            <button type="submit" className="primary" disabled={busy || !title.trim()}>
              {busy ? '만드는 중…' : '작품 만들기'}
            </button>
          </div>
        </form>
      </Dialog>
      <ConfirmDialog
        open={confirmDiscard}
        title="작성 중인 새 작품 초안을 버릴까요?"
        body="제목이나 출발점에 적어 둔 내용이 저장되지 않고 사라져요."
        action="초안 버리고 닫기"
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          resetForm();
          onClose();
        }}
      />
    </>
  );
}
