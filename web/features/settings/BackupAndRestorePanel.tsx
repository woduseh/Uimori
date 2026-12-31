import { SettingLabel } from './setting-fields.js';
import { ChevronRight } from 'lucide-react';
import { UiError } from '../../lib/ui-error.js';
import { ScheduledBackupSettings } from './ScheduledBackupSettings.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackupFileImport } from './BackupFileImport.js';
import { DownloadIcon } from '../../ui/ui-icons.js';
import { throwApiError } from '../../lib/api.js';
import { useAction } from '../../lib/useAction.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveHandler,
  type SettingsSaveRegistration,
} from './useSettingsSaveHandler.js';

export function BackupAndRestorePanel({
  onImported,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  expanded = false,
}: {
  onImported: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  expanded?: boolean;
}) {
  const downloadAction = useAction();
  const { busy, error } = downloadAction;
  const [importDirty, setImportDirty] = useState(false);
  const [backupDirty, setBackupDirty] = useState(false);
  const backupSave = useRef<SettingsSaveHandler | null>(null);
  const registerBackupSave = useCallback<SettingsSaveRegistration>((handler) => {
    backupSave.current = handler;
  }, []);
  useEffect(() => {
    onDirtyChange?.(busy || importDirty || backupDirty);
  }, [busy, importDirty, backupDirty, onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => {
    if (importDirty)
      throw new UiError(
        '백업과 복원에 선택한 가져오기 파일이 있어요. 계속 편집에서 가져오기를 완료하거나 선택을 취소해 주세요.'
      );
    if (downloadAction.isRunning()) return false;
    return !backupDirty || !!(await backupSave.current?.());
  });
  const Container = expanded ? 'section' : 'details';
  return (
    <Container
      className={expanded ? 'archive-settings' : 'workspace-tools'}
      data-testid="archive-panel"
      aria-label={'백업과 복원'}
    >
      {!expanded && <summary>{'백업과 복원'}</summary>}
      <section className="settings-group" aria-label={'백업과 복원'}>
        <header className="settings-group-heading archive-card-heading">
          <SettingLabel name="backup" as="h3" />
        </header>
        <div className="settings-group-body archive-management-card">
          <div className="archive-action-row settings-row">
            <div className="settings-row-copy">
              <p className="muted">
                {'설정, 원고, 이미지를 저장해요. API 키가 포함된 개인 보관용 파일이에요.'}
              </p>
            </div>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                void downloadAction.run(async () => {
                  onError(null);
                  const response = await fetch('/api/backup');
                  if (!response.ok)
                    await throwApiError(response, {
                      emptyMessage: `백업을 만들지 못했어요. (${response.status})`,
                    });
                  const url = URL.createObjectURL(await response.blob());
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = 'uimori-backup.sqlite';
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                });
              }}
            >
              <DownloadIcon size={18} aria-hidden="true" />
              {busy ? '백업 준비 중…' : '백업 다운로드'}
            </button>
          </div>
          <details className="archive-restore-details">
            <summary>
              <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <SettingLabel name="restore" as="span" />
            </summary>
            <p className="muted">
              {'서버를 멈춘 뒤 설치 폴더에서 새 폴더로 복원 사본을 만들어요.'}
            </p>
            <p className="muted">{'Windows 포터블은 압축을 푼 폴더의 PowerShell에서 실행해요.'}</p>
            <code>
              {
                '& .\\app\\runtime\\node.exe .\\app\\dist\\server\\db\\restore-backup.js "백업 경로" "새 폴더"'
              }
            </code>
            <p className="muted">{'소스에서 설치한 경우'}</p>
            <code>{'npm run backup:restore -- "백업 경로" "새 폴더"'}</code>
            <p className="muted">
              {
                '표시된 DB 경로를 UIMORI_DB에 지정해 다시 시작해요. 확인이 끝날 때까지 기존 DB는 보관해 주세요.'
              }
            </p>
          </details>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </div>
      </section>
      <ScheduledBackupSettings
        onDirtyChange={setBackupDirty}
        onSaveHandlerChange={registerBackupSave}
      />
      <BackupFileImport onImported={onImported} onDirtyChange={setImportDirty} disabled={busy} />
    </Container>
  );
}
