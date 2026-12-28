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
import {
  isRisuChatExportPayload,
  parseRisuChatExport,
  RisuChatImportError,
  type ConvertedRisuChat,
  type RisuChatLengthIssue,
} from '../../../core/risu-chat-import.js';
import type { Content } from '../../../core/product.js';
import { transferEndpoints } from '#contracts';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { inspectBackupFile } from '../settings/backup-file.js';
import { useAction } from '../../lib/useAction.js';
import './bot-chat-import.css';

function lengthNotice(issue: RisuChatLengthIssue) {
  const field =
    issue.field === 'authorNote'
      ? '작가 노트'
      : `${formatNumber(issue.scene!)}번째 장면의 ${issue.field === 'text' ? '본문' : '요청문'}`;
  return `‘${issue.title}’ 대화에서 ${field} 길이가 ${formatNumber(issue.maxChars)}자를 넘어요.`;
}

function RisuImportChanges({ stats }: { stats: ConvertedRisuChat['stats'] }) {
  const changes = [
    stats.shortenedTitle && '긴 대화 제목은 앞부분만 저장해요.',
    stats.trailingUnansweredInputs &&
      `아직 응답이 없는 마지막 입력 ${formatNumber(stats.trailingUnansweredInputs)}개는 제외돼요.`,
    stats.droppedMessages &&
      `비어 있거나 지원하지 않는 메시지 ${formatNumber(stats.droppedMessages)}개는 제외돼요.`,
    stats.droppedVariables &&
      `저장 한도나 이름 중복, 형식 문제로 채팅 변수 ${formatNumber(stats.droppedVariables)}개는 제외돼요.`,
    stats.droppedLocalLore &&
      `최근 항목부터 저장 가능한 로어를 담고 로컬 로어 ${formatNumber(stats.droppedLocalLore)}개는 제외해요.`,
    stats.shortenedLocalLore &&
      `로컬 로어 ${formatNumber(stats.shortenedLocalLore)}개는 긴 제목, 키워드 또는 본문을 줄여서 저장해요.`,
  ].filter(Boolean);
  if (!changes.length) return null;
  return (
    <NoticeBanner compact label="가져올 때 달라지는 내용">
      {changes.join(' ')} 원본 파일은 따로 보관해 주세요.
    </NoticeBanner>
  );
}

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
  const [selection, setSelection] = useState<
    | {
        kind: 'uimori';
        name: string;
        transcript: ChatTranscript;
        idempotencyKey: string;
      }
    | {
        kind: 'risu';
        name: string;
        chats: ConvertedRisuChat[];
        oversized: RisuChatLengthIssue[];
        selectedIndex: number;
        idempotencyKey: string;
      }
    | null
  >(null);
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
          'Uimori 본문 JSON 또는 RisuAI 채팅 내보내기(.json) 파일을 선택해 주세요.'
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
          if (isRisuChatExportPayload(parsed)) {
            const fallbackTitle =
              file.name
                .replace(/\.json$/iu, '')
                .replace(/_chat$/iu, '')
                .trim() || `${bot.title} 대화`;
            let chats: ConvertedRisuChat[];
            const oversized: RisuChatLengthIssue[] = [];
            try {
              chats = parseRisuChatExport(parsed, {
                bot: { id: bot.id, revision: bot.revision },
                fallbackTitle,
                onOversizedChat: (issue) => oversized.push(issue),
              });
            } catch (cause) {
              if (cause instanceof RisuChatImportError) {
                if (cause.issue)
                  throw new UiError(
                    `${lengthNotice(cause.issue)} 내용을 자르지 않고 가져오기를 중단했어요. 원본을 보관하고 사본에서 길이를 조정해 주세요.`
                  );
                if (cause.code === 'RISU_CHAT_UNSUPPORTED_VERSION')
                  throw new UiError('지원하지 않는 RisuAI 채팅 내보내기 버전이에요.');
                if (cause.code === 'RISU_CHAT_EMPTY')
                  throw new UiError('가져올 대화나 설정이 없는 빈 RisuAI 채팅 파일이에요.');
              }
              throw new UiError('올바른 RisuAI 채팅 내보내기(.json) 파일이 아니에요.');
            }
            setSelection({
              kind: 'risu',
              name: file.name,
              chats,
              oversized,
              selectedIndex: 0,
              idempotencyKey: crypto.randomUUID(),
            });
            return;
          }
        }
        let transcript: ChatTranscript;
        try {
          transcript = validateChatTranscript(parsed);
        } catch {
          throw new UiError(
            'Uimori 본문 JSON 또는 RisuAI 채팅 내보내기(.json) 파일을 선택해 주세요.'
          );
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
        setSelection({
          kind: 'uimori',
          name: file.name,
          transcript,
          idempotencyKey: crypto.randomUUID(),
        });
      },
      {
        fallbackError: 'Uimori 본문 JSON 또는 RisuAI 채팅 내보내기(.json) 파일을 선택해 주세요.',
      }
    );
  }
  const activeRisuChat =
    selection?.kind === 'risu'
      ? (selection.chats[selection.selectedIndex] ?? selection.chats[0])
      : null;
  async function restore() {
    if (!selection) return;
    const target = selection;
    const chosenRisu =
      target.kind === 'risu' ? (target.chats[target.selectedIndex] ?? target.chats[0]) : null;
    const payload =
      target.kind === 'uimori'
        ? {
            transcript: target.transcript,
            idempotencyKey: target.idempotencyKey,
          }
        : {
            transcript: chosenRisu!.transcript,
            ...(chosenRisu!.authorNote ? { authorNote: chosenRisu!.authorNote } : {}),
            ...(Object.keys(chosenRisu!.variables).length > 0
              ? { variables: chosenRisu!.variables }
              : {}),
            idempotencyKey: target.idempotencyKey,
          };
    await action.run(
      async () => {
        const result = await callEndpoint(transferEndpoints.importTranscript, payload);
        if (target.kind === 'risu' && target.chats.length > 1) {
          const remaining = target.chats.filter((_, idx) => idx !== target.selectedIndex);
          setSelection({
            ...target,
            chats: remaining,
            selectedIndex: 0,
            idempotencyKey: crypto.randomUUID(),
          });
        } else {
          setSelection(null);
          if (fileInput.current) fileInput.current.value = '';
        }
        setUncertain(false);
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
          {'본문 또는 Risu 채팅 JSON 파일'}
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
        {selection?.kind === 'uimori' && (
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
        {selection?.kind === 'risu' && activeRisuChat && (
          <div className="chat-import-review">
            {selection.oversized.length > 0 && (
              <NoticeBanner compact>
                <details>
                  <summary>
                    {`저장 한도를 넘은 대화 ${formatNumber(selection.oversized.length)}개는 제외했어요.`}
                  </summary>
                  {selection.oversized.map((issue) => (
                    <p key={issue.index}>{lengthNotice(issue)}</p>
                  ))}
                  <p>원본을 보관하고 사본에서 길이를 조정해 주세요.</p>
                </details>
              </NoticeBanner>
            )}
            {selection.chats.length > 1 && (
              <label className="chat-import-thread-picker">
                {`가져올 대화 선택 (${formatNumber(selection.chats.length)}개 중 선택)`}
                <select
                  value={selection.selectedIndex}
                  disabled={busy || uncertain}
                  onChange={(event) => {
                    setUncertain(false);
                    setSelection({
                      ...selection,
                      selectedIndex: Number(event.target.value),
                      idempotencyKey: crypto.randomUUID(),
                    });
                  }}
                >
                  {selection.chats.map((item, idx) => (
                    <option key={`${item.index}:${item.title}`} value={idx}>
                      {`${item.title} (장면 ${formatNumber(item.stats.scenes)}개)`}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <strong>{activeRisuChat.title}</strong>
            <small>
              {[
                selection.name,
                `장면 ${formatNumber(activeRisuChat.stats.scenes)}개`,
                activeRisuChat.authorNote ? '작가 노트 포함' : null,
                activeRisuChat.stats.variables > 0
                  ? `채팅 변수 ${formatNumber(activeRisuChat.stats.variables)}개`
                  : null,
                activeRisuChat.stats.localLore > 0
                  ? `로컬 로어 ${formatNumber(activeRisuChat.stats.localLore)}개`
                  : null,
              ]
                .filter(Boolean)
                .join(', ')}
            </small>
            <p>
              {`RisuAI 채팅 기록의 대화 본문과 작가 노트, 채팅 변수를 “${bot.title}” 봇의 새 채팅으로 가져와요. 파일에 바이트가 포함되지 않는 Risu 인레이 이미지나 요약 벡터는 제외돼요.`}
            </p>
            <RisuImportChanges stats={activeRisuChat.stats} />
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
