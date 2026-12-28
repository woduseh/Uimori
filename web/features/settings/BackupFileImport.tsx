import { SettingLabel } from './setting-fields.js';
import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';

import { useEffect, useRef, useState } from 'react';
import { CHAT_BACKUP_VERSION, type ChatBackup } from '../../../core/chat-backup.js';
import type { NativeArchivePrepare } from '../../../core/native-archive.js';
import type { NativeTransferFile, NativeTransferPrepare } from '../../../core/native-transfer.js';
import { transferEndpoints } from '#contracts';
import { apiBinary, callEndpoint, definiteImportFailure } from '../../lib/api.js';
import { chatBackupPolicyWarning, inspectBackupFile } from './backup-file.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useAction } from '../../lib/useAction.js';
import './backup-file-import.css';

type Selection = { key: string } & (
  | {
      kind: 'resources';
      preview: NativeTransferPrepare;
      file?: NativeTransferFile;
      preparedId?: string;
    }
  | { kind: 'chat'; backup?: ChatBackup; archive?: NativeArchivePrepare; warning?: string }
);

export function BackupFileImport({
  onImported,
  onDirtyChange,
  disabled = false,
}: {
  onImported: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  disabled?: boolean;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const preview = selection?.kind === 'resources' ? selection.preview : selection?.archive;
  const warnings = new Set(preview?.warnings.map((warning) => warning.message));
  if (selection?.kind === 'chat' && selection.warning) warnings.add(selection.warning);
  const [database, setDatabase] = useState(false);
  const [phase, setPhase] = useState<'read' | 'restore'>('read');
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const action = useAction();
  const reading = action.busy && phase === 'read';
  const busy = action.busy && phase === 'restore';
  const error = action.error;
  const input = useRef<HTMLInputElement>(null);
  const version = useRef(0);
  useEffect(
    () => onDirtyChange(!!selection || reading || busy),
    [onDirtyChange, selection, reading, busy]
  );
  useEffect(
    () => () => {
      version.current++;
    },
    []
  );

  async function read(file?: File) {
    if (action.isRunning() || uncertain) return;
    const current = ++version.current;
    setSelection(null);
    setDatabase(false);
    action.reset();
    setNotice(null);
    if (!file) return;
    setPhase('read');
    await action.run(async () => {
      const contents = await inspectBackupFile(file);
      if (current !== version.current) return;
      if (contents.kind === 'database') {
        setDatabase(true);
        return;
      }
      const key = crypto.randomUUID();
      if (contents.archive) {
        const upload = await apiBinary<{ uploadId: string }>('/uploads', file);
        const preview = (await callEndpoint(
          contents.kind === 'chat'
            ? transferEndpoints.prepareChatArchive
            : transferEndpoints.prepareArchive,
          { uploadId: upload.uploadId }
        )) as NativeArchivePrepare;
        if (current === version.current)
          setSelection(
            contents.kind === 'chat'
              ? { kind: 'chat', archive: preview, key }
              : { kind: 'resources', preview, preparedId: preview.preparedId, key }
          );
      } else if (contents.kind === 'resources') {
        const preview = (await callEndpoint(transferEndpoints.prepareFile, {
          file: contents.file,
        })) as NativeTransferPrepare;
        if (current === version.current)
          setSelection({ kind: 'resources', file: contents.file, preview, key });
      } else {
        const backup = contents.backup;
        if (backup.version !== CHAT_BACKUP_VERSION)
          throw new UiError(
            '이 버전의 채팅 백업은 지원하지 않아요. 파일을 만든 버전에 맞는 앱에서 확인해 주세요.'
          );
        if (!Array.isArray(backup.chats) || !backup.chats.length || !backup.resources)
          throw new UiError('채팅 백업의 필수 정보가 없어요.');
        if (
          typeof backup.title !== 'string' ||
          !backup.chats.every((chat) => Array.isArray(chat?.transcript?.entries))
        )
          throw new UiError(
            '채팅 백업의 제목 또는 본문 목록이 올바르지 않아요. 원본 파일을 확인해 주세요.'
          );
        setSelection({ kind: 'chat', backup, key, warning: chatBackupPolicyWarning(backup) });
      }
    });
  }

  async function restore() {
    if (!selection || action.isRunning()) return;
    const target = selection;
    setPhase('restore');
    await action.run(
      async () => {
        setNotice(null);
        if (target.kind === 'resources') {
          const command = {
            digest: target.preview.digest,
            idempotencyKey: target.key,
          };
          const result = target.preparedId
            ? await callEndpoint(transferEndpoints.applyArchive, {
                ...command,
                preparedId: target.preparedId,
              })
            : await callEndpoint(transferEndpoints.applyFile, { ...command, file: target.file });
          setNotice(`자료 ${formatNumber(Number(result.items.length))}개를 추가했어요.`);
        } else {
          const idempotencyKey = target.key;
          const result = target.archive
            ? await callEndpoint(transferEndpoints.importChatArchive, {
                preparedId: target.archive.preparedId,
                digest: target.archive.digest,
                idempotencyKey,
              })
            : await callEndpoint(transferEndpoints.importChatBackup, {
                backup: target.backup,
                idempotencyKey,
              });
          setNotice(
            `${Number(result.chats.length) === 1 ? `‘${result.chat.title}’ 채팅과 본문 ${formatNumber(Number(result.sources))}개를 복원했어요.` : `‘${result.chat.title}’ 채팅을 포함해 채팅 ${formatNumber(Number(result.chats.length))}개와 본문 ${formatNumber(Number(result.sources))}개를 복원했어요.`}`
          );
        }
        setSelection(null);
        setUncertain(false);
        if (input.current) input.current.value = '';
        await onImported().catch(() =>
          action.fail('가져오기는 완료했어요. 목록을 새로 읽지 못했으니 새로고침해 주세요.')
        );
      },
      {
        onError: (_message, caught) => {
          const confirmedFailure = definiteImportFailure(caught, uncertain);
          setUncertain(!confirmedFailure);
          if (confirmedFailure) {
            setSelection(null);
            if (input.current) input.current.value = '';
          }
        },
      }
    );
  }

  return (
    <section className="settings-group chat-backup-import" aria-label={'백업 파일 가져오기'}>
      <header className="settings-group-heading archive-card-heading">
        <div>
          <SettingLabel name="importBackup" as="h3" />
        </div>
      </header>
      <div className="settings-group-body archive-management-card">
        <div className="archive-file-field">
          <label>
            {'백업 파일 선택'}
            <input
              ref={input}
              type="file"
              accept=".json,application/json,.uimori,.zip,application/zip,.sqlite,.sqlite3,.db"
              aria-label={'백업 파일 선택'}
              disabled={disabled || busy || reading || uncertain}
              onChange={(event) => void read(event.currentTarget.files?.[0])}
            />
          </label>
        </div>
        {reading && <LoadingState presentation="inline" label={'백업 파일을 읽고 있어요…'} />}
        {database && (
          <NoticeBanner>
            {
              '전체 작업실 백업은 이 화면에서 가져올 수 없어요. 위의 ‘전체 복원 방법’을 따라 복원해 주세요.'
            }
          </NoticeBanner>
        )}
        {selection && (
          <div className="archive-file-summary">
            {selection.kind === 'resources' ? (
              <p>
                {`자료 백업: 자료 ${formatNumber(Number(selection.preview.summary.contents))}개, 프리셋 ${formatNumber(Number(selection.preview.summary.prompts))}개, 이미지 ${formatNumber(Number(selection.preview.summary.images))}개`}
              </p>
            ) : (
              <>
                <p>
                  {`채팅 백업, ${selection.archive?.backup?.title ?? selection.backup!.title}, 채팅 ${formatNumber(Number(selection.archive?.backup?.chats ?? selection.backup!.chats.length))}개, 본문 ${formatNumber(
                    Number(
                      selection.archive?.backup?.sources ??
                        selection.backup!.chats.reduce(
                          (sum, chat) => sum + chat.transcript.entries.length,
                          0
                        )
                    )
                  )}개`}
                </p>
              </>
            )}
            {warnings.size > 0 && (
              <NoticeBanner label="가져오기 전 확인">
                {[...warnings].map((message) => (
                  <p key={message}>{message}</p>
                ))}
              </NoticeBanner>
            )}
            <div className="archive-import-actions">
              <button type="button" disabled={disabled || busy} onClick={() => void restore()}>
                {busy
                  ? '처리 중…'
                  : uncertain
                    ? '같은 요청으로 다시 확인'
                    : selection.kind === 'resources'
                      ? '새 자료로 가져오기'
                      : '새 채팅으로 가져오기'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  action.reset();
                  setSelection(null);
                  setUncertain(false);
                  if (input.current) input.current.value = '';
                }}
              >
                {'선택 취소'}
              </button>
            </div>
          </div>
        )}
        {busy && <LoadingState presentation="inline" label={'백업을 가져오는 중이에요…'} />}
        {uncertain && (
          <NoticeBanner>
            {
              '응답이 끊겨 가져오기 결과를 확인하지 못했어요. 같은 요청으로 다시 확인해 주세요. 다른 파일을 고르려면 선택을 취소하세요.'
            }
          </NoticeBanner>
        )}
        {notice && <NoticeBanner>{notice}</NoticeBanner>}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      </div>
    </section>
  );
}
