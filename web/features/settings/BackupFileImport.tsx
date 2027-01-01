import { SettingLabel } from './setting-fields.js';
import { formatNumber } from '../../lib/format.js';

import { useEffect, useRef, useState } from 'react';
import type { NativeArchivePrepare } from '../../../core/native-archive.js';
import { transferEndpoints } from '#contracts';
import { callEndpoint, definiteImportFailure } from '../../lib/api.js';
import { inspectBackupFile, uploadBackupArchive } from './backup-file.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useAction } from '../../lib/useAction.js';
import './backup-file-import.css';

type Selection = {
  key: string;
  kind: 'resources' | 'chat';
  preview: NativeArchivePrepare;
};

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
  const warnings = new Set(selection?.preview.warnings.map((warning) => warning.message));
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
    if (action.isRunning()) return;
    const current = ++version.current;
    setSelection(null);
    setUncertain(false);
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
      const upload = await uploadBackupArchive(file);
      const preview = (await callEndpoint(
        contents.kind === 'chat'
          ? transferEndpoints.prepareChatArchive
          : transferEndpoints.prepareArchive,
        { uploadId: upload.uploadId }
      )) as NativeArchivePrepare;
      if (current === version.current) setSelection({ kind: contents.kind, preview, key });
    });
  }

  async function restore() {
    if (!selection || action.isRunning()) return;
    const target = selection;
    setPhase('restore');
    await action.run(
      async () => {
        setNotice(null);
        const command = {
          preparedId: target.preview.preparedId,
          digest: target.preview.digest,
          idempotencyKey: target.key,
        };
        if (target.kind === 'resources') {
          const result = await callEndpoint(transferEndpoints.applyArchive, command);
          setNotice(`자료 ${formatNumber(Number(result.items.length))}개를 추가했어요.`);
        } else {
          const result = await callEndpoint(transferEndpoints.importChatArchive, command);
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
              accept=".uimori,.sqlite,.sqlite3,.db"
              aria-label={'백업 파일 선택'}
              disabled={disabled || busy || reading}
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
              <p>
                {`채팅 백업, ${selection.preview.backup!.title}, 채팅 ${formatNumber(Number(selection.preview.backup!.chats))}개, 본문 ${formatNumber(Number(selection.preview.backup!.sources))}개`}
              </p>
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
              '응답이 끊겨 가져오기 결과를 확인하지 못했어요. 같은 요청으로 다시 확인하거나 다른 파일을 선택할 수 있어요.'
            }
          </NoticeBanner>
        )}
        {notice && <NoticeBanner>{notice}</NoticeBanner>}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      </div>
    </section>
  );
}
