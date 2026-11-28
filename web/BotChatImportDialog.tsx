import { readJsonFile } from './json-input.js';
import { formatNumber } from './format.js';
import { UiError } from './ui-error.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useRef, useState } from 'react';
import { validateChatTranscript, type ChatTranscript } from '../core/chat-transcript.js';
import type { Content } from '../core/product.js';
import { transferEndpoints } from '#contracts';
import { callEndpoint, definiteRejection } from './api.js';
import { Dialog } from './Dialog.js';
import { ContentAvatar } from './ContentAvatar.js';
import './bot-chat-import.css';

export function BotChatImportDialog({
  bot,
  onClose,
  onImported,
  onOpenBackups,
}: {
  bot: Content;
  onClose: () => void;
  onImported: () => Promise<void>;
  onOpenBackups: () => void;
}) {
  const [selection, setSelection] = useState<{
    name: string;
    transcript: ChatTranscript;
    idempotencyKey: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lock = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  async function read(file?: File) {
    if (!file || lock.current) return;
    lock.current = true;
    setBusy(true);
    setSelection(null);
    setError(null);
    setNotice(null);
    try {
      if (file.size > 60 * 1024 * 1024) throw new UiError('본문 파일은 60MB까지 가져올 수 있어요.');
      let transcript: ChatTranscript;
      try {
        transcript = validateChatTranscript(
          await readJsonFile(file, 'Uimori에서 내보낸 본문 JSON 파일을 선택해 주세요.')
        );
      } catch {
        throw new UiError('Uimori에서 내보낸 본문 JSON 파일을 선택해 주세요.');
      }
      if (transcript.packageAttachments.some((item) => item.role !== 'bot' && item.id === bot.id))
        throw new UiError(
          '이 파일은 선택한 봇을 다른 역할의 자료로도 사용해요. 역할을 유지하려면 데이터 관리의 개별 채팅 가져오기를 이용해 주세요.'
        );
      transcript = validateChatTranscript({
        ...transcript,
        packageAttachments: [
          { id: bot.id, revision: bot.revision, role: 'bot' },
          ...transcript.packageAttachments.filter((item) => item.role !== 'bot'),
        ],
      });
      setSelection({ name: file.name, transcript, idempotencyKey: crypto.randomUUID() });
    } catch (caught) {
      setError(toUiMessage(caught, 'Uimori에서 내보낸 본문 JSON 파일을 선택해 주세요.'));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function restore() {
    if (!selection || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await callEndpoint(transferEndpoints.importTranscript, {
        transcript: selection.transcript,
        idempotencyKey: selection.idempotencyKey,
      });
      setSelection(null);
      setUncertain(false);
      if (fileInput.current) fileInput.current.value = '';
      setNotice(
        `‘${result.chat.title}’ 채팅을 만들고 대화를 가져왔어요.${Number(result.skippedAttachments.length) === 0 ? '' : ` 찾을 수 없는 연결 자료 ${formatNumber(Number(result.skippedAttachments.length))}개는 제외됐어요.`}`
      );
      await onImported().catch(() =>
        setError('가져오기는 완료했어요. 채팅 목록을 새로고침해 주세요.')
      );
    } catch (caught) {
      const unresolved = uncertain || !definiteRejection(caught);
      setUncertain(unresolved);
      setError(
        unresolved
          ? '결과를 확인하지 못했어요. 같은 요청 확인을 눌러 중복 없이 확인할 수 있어요.'
          : toUiMessage(caught)
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const blocked = busy || uncertain;
  return (
    <Dialog
      open
      title={'이 봇으로 본문 가져오기'}
      className="bot-chat-import-dialog"
      onClose={() => {
        if (!blocked) onClose();
      }}
    >
      <div className="chat-import-target">
        <ContentAvatar content={bot} />
        <div>
          <strong>{bot.title}</strong>
        </div>
      </div>
      <section aria-label={'본문 가져오기'} className="chat-transcript-import">
        <label>
          {'본문 JSON 파일'}
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            disabled={blocked}
            onChange={(event) => void read(event.currentTarget.files?.[0])}
          />
        </label>
        {selection && (
          <div className="chat-import-review">
            <strong>{selection.transcript.title}</strong>
            <small>
              {`${selection.name}, 본문 ${formatNumber(Number(selection.transcript.entries.length))}개, 메모 ${formatNumber(Number(selection.transcript.notes.length))}개`}
            </small>
            <p>{`“${bot.title}” 봇의 새 채팅으로 가져와요.`}</p>
            <button type="button" disabled={busy} onClick={() => void restore()}>
              {busy ? '가져오는 중…' : uncertain ? '같은 요청 확인' : '새 채팅으로 가져오기'}
            </button>
          </div>
        )}
        {busy && (
          <LoadingState
            presentation="inline"
            label={selection ? '채팅 본문을 가져오는 중이에요…' : '파일을 읽고 있어요…'}
          />
        )}
        {notice && <NoticeBanner>{notice}</NoticeBanner>}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      </section>
      <div className="form-actions">
        <button
          type="button"
          className="ghost"
          disabled={blocked || !!selection}
          title={'데이터 관리에서 채팅 백업 복원'}
          onClick={onOpenBackups}
        >
          {'채팅 백업 복원'}
        </button>
        <button type="button" className="secondary" disabled={blocked} onClick={onClose}>
          {'닫기'}
        </button>
      </div>
    </Dialog>
  );
}
