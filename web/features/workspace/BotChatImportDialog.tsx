import { readJsonFile } from '../../lib/json-input.js';
import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useRef, useState } from 'react';
import { CHAT_BACKUP_FORMAT } from '../../../core/chat-backup.js';
import { validateChatTranscript, type ChatTranscript } from '../../../core/chat-transcript.js';
import { NATIVE_TRANSFER_FORMAT } from '../../../core/native-transfer.js';
import type { Content } from '../../../core/product.js';
import { transferEndpoints } from '#contracts';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { inspectBackupFile } from '../settings/backup-file.js';
import { useAction } from '../../lib/useAction.js';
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
  const [backupDetected, setBackupDetected] = useState<{
    name: string;
    kind: 'chat' | 'resources' | 'database';
  } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const action = useAction();
  const { busy, error } = action;
  const fileInput = useRef<HTMLInputElement>(null);
  async function read(file?: File) {
    if (!file) return;
    await action.run(
      async () => {
        setSelection(null);
        setBackupDetected(null);
        setNotice(null);
        if (/\.uimori$/i.test(file.name)) {
          try {
            const contents = await inspectBackupFile(file);
            setBackupDetected({ name: file.name, kind: contents.kind });
          } catch {
            setBackupDetected({
              name: file.name,
              kind: /\.chat\.uimori$/i.test(file.name) ? 'chat' : 'resources',
            });
          }
          return;
        }
        if (file.size > 60 * 1024 * 1024)
          throw new UiError('본문 파일은 60MB까지 가져올 수 있어요.');
        const parsed = await readJsonFile(
          file,
          'Uimori에서 내보낸 본문 JSON 파일을 선택해 주세요.'
        );
        if (parsed && typeof parsed === 'object') {
          const format = (parsed as { format?: unknown }).format;
          if (format === CHAT_BACKUP_FORMAT || format === NATIVE_TRANSFER_FORMAT) {
            setBackupDetected({
              name: file.name,
              kind: format === CHAT_BACKUP_FORMAT ? 'chat' : 'resources',
            });
            return;
          }
        }
        let transcript: ChatTranscript;
        try {
          transcript = validateChatTranscript(parsed);
        } catch {
          throw new UiError('Uimori에서 내보낸 본문 JSON 파일을 선택해 주세요.');
        }
        if (transcript.packageAttachments.some((item) => item.role !== 'bot' && item.id === bot.id))
          throw new UiError(
            '이 파일은 선택한 봇을 다른 역할의 자료로도 사용해요. 역할을 유지하려면 백업과 복원의 개별 채팅 가져오기를 이용해 주세요.'
          );
        transcript = validateChatTranscript({
          ...transcript,
          packageAttachments: [
            { id: bot.id, revision: bot.revision, role: 'bot' },
            ...transcript.packageAttachments.filter((item) => item.role !== 'bot'),
          ],
        });
        setSelection({ name: file.name, transcript, idempotencyKey: crypto.randomUUID() });
      },
      { fallbackError: 'Uimori에서 내보낸 본문 JSON 파일을 선택해 주세요.' }
    );
  }
  async function restore() {
    if (!selection) return;
    const target = selection;
    await action.run(
      async () => {
        const result = await callEndpoint(transferEndpoints.importTranscript, {
          transcript: target.transcript,
          idempotencyKey: target.idempotencyKey,
        });
        setSelection(null);
        setUncertain(false);
        if (fileInput.current) fileInput.current.value = '';
        setNotice(
          `‘${result.chat.title}’ 채팅을 만들고 대화를 가져왔어요.${Number(result.skippedAttachments.length) === 0 ? '' : ` 찾을 수 없는 연결 자료 ${formatNumber(Number(result.skippedAttachments.length))}개는 제외됐어요.`}`
        );
        await onImported().catch(() =>
          action.fail('가져오기는 완료했어요. 채팅 목록을 새로고침해 주세요.')
        );
      },
      {
        formatError: (caught) => {
          const unresolved = uncertain || !definiteRejection(caught);
          return unresolved
            ? '응답이 중간에 끊겼어요. 다시 눌러 이어서 가져올 수 있어요.'
            : toUiMessage(caught);
        },
        onError: (_message, caught) => {
          setUncertain(uncertain || !definiteRejection(caught));
        },
      }
    );
  }
  return (
    <Dialog
      open
      title={'이 봇으로 본문 가져오기'}
      className="bot-chat-import-dialog"
      onClose={() => {
        if (!busy) onClose();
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
            accept=".json,.uimori,application/json"
            disabled={busy}
            onChange={(event) => {
              setUncertain(false);
              void read(event.currentTarget.files?.[0]);
            }}
          />
        </label>
        {backupDetected && (
          <NoticeBanner
            actions={
              <button type="button" className="primary" disabled={busy} onClick={onOpenBackups}>
                {'백업과 복원으로 이동'}
              </button>
            }
          >
            {backupDetected.kind === 'chat'
              ? `‘${backupDetected.name}’ 파일은 봇, 페르소나, 연결 자료가 함께 담긴 채팅 백업이에요. 현재 봇에 합치면 설정과 자료가 어긋날 수 있으니 ‘설정 > 백업과 복원’에서 독립 채팅으로 복원해 주세요.`
              : backupDetected.kind === 'database'
                ? `‘${backupDetected.name}’ 파일은 전체 작업실 백업이에요. ‘설정 > 백업과 복원’의 전체 복원 안내를 따라 복원해 주세요.`
                : `‘${backupDetected.name}’ 파일은 Uimori 자료 백업이에요. ‘설정 > 백업과 복원’ 또는 서재 가져오기에서 불러와 주세요.`}
          </NoticeBanner>
        )}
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
          disabled={busy || !!selection}
          title={'백업과 복원에서 채팅 백업 복원'}
          onClick={onOpenBackups}
        >
          {'채팅 백업 복원'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {'닫기'}
        </button>
      </div>
    </Dialog>
  );
}
