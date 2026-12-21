import { SettingLabel, settingFields } from './setting-fields.js';
import { formatNumber, formatDate } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useFormFieldIds } from '../../ui/FormField.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import './scheduled-backups.css';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { BackupIcon, DownloadIcon, ExpandIcon, RefreshIcon } from '../../ui/ui-icons.js';
import type {
  BackupSettings as Settings,
  BackupStatus,
  BackupStatusCode,
} from '../../../core/backups.js';
import { personalWorkspaceEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { Switch } from '../../ui/BooleanControls.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { queryKeys } from '../../lib/query-client.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';

const statusMessages: Record<BackupStatusCode, string> = {
  BACKUP_DISK_FULL: '저장 공간이 부족해요. 기존 백업은 유지했어요.',
  BACKUP_PERMISSION_DENIED: '백업 저장 위치에 쓸 권한이 없어요.',
  BACKUP_FAILED:
    '백업을 완성하지 못했어요. 기존 백업은 유지했어요. 저장 공간과 권한을 확인해 주세요.',
  BACKUP_INTERRUPTED: '이전 백업이 중단됐어요. 완성된 백업만 목록에 표시해요.',
  BACKUP_STATE_UNRECORDED: '백업 상태를 기록하지 못했어요. 저장 공간을 확인해 주세요.',
  BACKUP_SCHEDULE_FAILED: '예약 백업을 시작하지 못했어요.',
  BACKUP_PRUNE_INCOMPLETE: '새 백업은 저장했지만 오래된 백업 일부를 정리하지 못했어요.',
};
const date = (value: string) =>
  formatDate(new Date(value), {
    timeZone: 'Asia/Seoul',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
export function BackupSettings({
  onDirtyChange,
  onSaveHandlerChange,
}: {
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
}) {
  const id = useId();
  const [draft, setDraft] = useState<Settings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [operation, setOperation] = useState<'save' | 'backup' | null>(null);
  const busy = operation !== null;
  const [writeError, setWriteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);

  const statusQuery = useQuery<BackupStatus>({
    queryKey: queryKeys.backups,
    queryFn: ({ signal }) => callEndpoint(personalWorkspaceEndpoints.readBackups, {}, signal),
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 1500 : false),
  });
  const status = statusQuery.data ?? null;
  const error = writeError ?? (statusQuery.error ? toUiMessage(statusQuery.error) : null);
  const refreshStatus = () => {
    void statusQuery.refetch();
  };

  const syncedAt = useRef(0);
  useEffect(() => {
    if (!status || dirty || statusQuery.dataUpdatedAt === syncedAt.current) return;
    syncedAt.current = statusQuery.dataUpdatedAt;
    setDraft(status.settings);
  }, [status, dirty, statusQuery.dataUpdatedAt]);

  function reloadSettings() {
    setConfirmReload(false);
    setWriteError(null);
    setNotice(null);
    syncedAt.current = statusQuery.dataUpdatedAt;
    setDraft(null);
    setDirty(false);
    refreshStatus();
  }
  useEffect(() => {
    onDirtyChange?.(dirty || busy);
  }, [dirty, busy, onDirtyChange]);
  const retainInvalid =
    !!draft && (!Number.isInteger(draft.retain) || draft.retain < 1 || draft.retain > 30);
  const invalid =
    !!draft &&
    (retainInvalid ||
      !Number.isInteger(draft.hour) ||
      draft.hour < 0 ||
      draft.hour > 23 ||
      !Number.isInteger(draft.minute) ||
      draft.minute < 0 ||
      draft.minute > 59);
  const retainField = useFormFieldIds({ invalid: retainInvalid });
  const change = (value: Partial<Settings>) => {
    setDraft((old) => old && { ...old, ...value });
    setDirty(true);
    setNotice(null);
  };
  async function save(): Promise<boolean> {
    if (!draft || invalid || busy) return false;
    if (!dirty) return true;
    setOperation('save');
    setWriteError(null);
    setNotice(null);
    try {
      const saved = await callEndpoint(personalWorkspaceEndpoints.updateBackupSettings, {
        enabled: draft.enabled,
        hour: draft.hour,
        minute: draft.minute,
        retain: draft.retain,
      });
      setDraft(saved);
      setDirty(false);
      setNotice('백업 설정을 저장했어요.');
      refreshStatus();
      return true;
    } catch (caught) {
      setWriteError(toUiMessage(caught));
      return false;
    } finally {
      setOperation(null);
    }
  }
  useSettingsSaveHandler(onSaveHandlerChange, save);
  async function start() {
    if (busy) return;
    setOperation('backup');
    setWriteError(null);
    try {
      await callEndpoint(personalWorkspaceEndpoints.startBackup);
      refreshStatus();
    } catch (caught) {
      setWriteError(toUiMessage(caught));
    } finally {
      setOperation(null);
    }
  }
  return (
    <section className="settings-group scheduled-backups" aria-label={'서버 자동 백업'}>
      <header className="settings-group-heading">
        <h3>{'서버 자동 백업'}</h3>
      </header>
      <div className="settings-group-body archive-management-card">
        {draft && (
          <fieldset disabled={busy}>
            <div className="settings-row settings-row-toggle backup-enable-row">
              <div className="settings-row-copy">
                <label htmlFor={`${id}-enabled`} data-setting="scheduled">
                  {settingFields.scheduled[0]}
                </label>
              </div>
              <div className="settings-row-control">
                <Switch
                  id={`${id}-enabled`}
                  aria-label={'서버 자동 백업'}
                  checked={draft.enabled}
                  disabled={busy}
                  onChange={(event) => change({ enabled: event.target.checked })}
                />
              </div>
            </div>
            <div className="backup-fields">
              {draft.enabled && (
                <label>
                  <SettingLabel name="backupTime" as="span" />
                  <input
                    type="time"
                    aria-label={'백업 시각 (한국 시간)'}
                    required
                    value={
                      Number.isFinite(draft.hour + draft.minute)
                        ? `${String(draft.hour).padStart(2, '0')}:${String(draft.minute).padStart(2, '0')}`
                        : ''
                    }
                    onChange={(event) => {
                      const [hour, minute] = event.target.value
                        ? event.target.value.split(':').map(Number)
                        : [NaN, NaN];
                      change({ hour, minute });
                    }}
                  />
                </label>
              )}
              <label>
                <span data-setting="retain">
                  {settingFields.retain[0]} <small>{'1~30개'}</small>
                </span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  required
                  aria-label={'성공본 보관 개수'}
                  value={Number.isFinite(draft.retain) ? draft.retain : ''}
                  {...retainField.controlProps}
                  onChange={(event) => change({ retain: event.target.valueAsNumber })}
                />
              </label>
            </div>
            {invalid && (
              <NoticeBanner id={retainField.errorId} tone="error">
                {'백업 시간과 보관 개수를 확인해 주세요.'}
              </NoticeBanner>
            )}
          </fieldset>
        )}
        {error && (
          <NoticeBanner
            tone="error"
            actions={
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (dirty) setConfirmReload(true);
                  else reloadSettings();
                }}
              >
                <RefreshIcon size={16} aria-hidden="true" />
                {'다시 확인'}
              </button>
            }
          >
            {error}
          </NoticeBanner>
        )}
        {status && (
          <>
            <dl className="backup-status" aria-live="polite">
              <div>
                <dt>{'최근 백업'}</dt>
                <dd>
                  {status.status === 'running'
                    ? '생성 및 검증 중…'
                    : status.lastSuccess
                      ? `${date(status.lastSuccess.createdAt)}, 성공`
                      : '아직 없음'}
                </dd>
              </div>
              <div>
                <dt>{'다음 백업'}</dt>
                <dd>
                  {status.settings.nextRunAt ? date(status.settings.nextRunAt) : '예약 안 함'}
                </dd>
              </div>
            </dl>
            {status.error && (
              <NoticeBanner tone="error">
                {Object.hasOwn(statusMessages, status.error)
                  ? (statusMessages as Record<string, string>)[status.error]
                  : status.error}
              </NoticeBanner>
            )}
            {status.warning && (
              <NoticeBanner>
                {Object.hasOwn(statusMessages, status.warning)
                  ? (statusMessages as Record<string, string>)[status.warning]
                  : status.warning}
              </NoticeBanner>
            )}
            <div className="backup-actions">
              <button
                type="button"
                disabled={busy || status.status === 'running'}
                onClick={() => void start()}
              >
                <BackupIcon size={16} aria-hidden="true" />
                {'지금 백업'}
              </button>
              <SaveButton
                type="button"
                label={'백업 설정 저장'}
                aria-busy={operation === 'save'}
                disabled={busy || !dirty || invalid}
                onClick={() => void save()}
              />
            </div>
            {status.backups.length ? (
              <details className="backup-list">
                <summary>
                  <ExpandIcon
                    size={16}
                    className="settings-disclosure-chevron"
                    aria-hidden="true"
                  />
                  <span>{'저장된 백업'}</span>
                  <span className="backup-list-count">
                    {`${formatNumber(Number(status.backups.length))}개`}
                  </span>
                </summary>
                {status.backups.map((item) => (
                  <div key={item.id} className="archive-action-row">
                    <span>
                      {date(item.createdAt)}
                      <small>
                        {`${formatNumber(item.bytes / 1048576, {
                          minimumFractionDigits: 1,
                          maximumFractionDigits: 1,
                        })} MiB`}
                      </small>
                    </span>
                    <a
                      href={`/api/backups/${item.id}/download`}
                      download
                      aria-label={`${date(item.createdAt)} 백업 다운로드`}
                    >
                      <DownloadIcon size={16} aria-hidden="true" />
                      {'다운로드'}
                    </a>
                  </div>
                ))}
              </details>
            ) : null}
          </>
        )}
        {!status && !error && (
          <LoadingState presentation="placeholder" label={'백업 설정을 불러오는 중이에요…'} />
        )}
        <TransientNotice content={notice} />
        <Dialog
          open={confirmReload}
          title={'백업 설정 변경 버리기'}
          variant="confirmation"
          role="alertdialog"
          onClose={() => setConfirmReload(false)}
        >
          <p>{'작성 중인 백업 설정을 버리고 최신 설정을 불러올까요?'}</p>
          <DraftDiscardActions
            open={confirmReload}
            disabled={busy}
            onContinue={() => setConfirmReload(false)}
            onDiscard={reloadSettings}
            discardLabel={'초안 버리고 불러오기'}
          />
        </Dialog>
      </div>
    </section>
  );
}
