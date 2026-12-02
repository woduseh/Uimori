import { useQuery } from '@tanstack/react-query';
import { GitFork, SlidersHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import {
  type IllustrationPresetCatalog,
  resolveEffectiveIllustrationPreset,
} from '../../../core/illustration-presets.js';
import type { RequestImage } from '../../../core/request-images.js';
import type { Job, Source } from '../../../core/types.js';
import { api } from '../../lib/api.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { Dialog } from '../../ui/Dialog.js';
import {
  ILLUSTRATION_GENERATOR_META,
  illustrationPresetSelectGroups,
} from '../illustration/illustration-preset-ui.js';
import { queryKeys } from '../../lib/query-client.js';
import { writeOptionalStorage } from '../../lib/optional-storage.js';
import { StoredRequestImages } from '../story/RequestImages.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
import { IllustrationPresetPicker } from '../workspace/deferred-panels.js';
import { JobCard } from './SceneJobWidgets.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';

export function SceneRewriteDialog({
  open,
  pending,
  requestImages,
  rewriteText,
  rewriteKey,
  rewriteNotKept,
  actionError,
  onCheckRequest,
  retryCanReplace,
  retryDisabled,
  onChangeText,
  onRewrite,
  onClose,
}: {
  open: boolean;
  pending: string;
  requestImages?: RequestImage[];
  rewriteText: string;
  rewriteKey: string;
  rewriteNotKept: boolean;
  actionError: string | null;
  onCheckRequest?: () => Promise<boolean>;
  retryCanReplace: boolean;
  retryDisabled?: boolean;
  onChangeText: (value: string, notKept: boolean) => void;
  onRewrite: (mode: 'replace' | 'copy') => void;
  onClose: () => void;
}) {
  const rewriteInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (open) rewriteInput.current?.focus({ preventScroll: true });
  }, [open]);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title={'다시 쓰기'}
      className="source-retry-dialog"
    >
      <StoredRequestImages images={requestImages} />
      <label>
        {'생성에 사용할 요청'}
        <textarea
          ref={rewriteInput}
          aria-label={'다시 쓸 요청'}
          rows={6}
          maxLength={REQUEST_TEXT_MAX_CHARS}
          value={rewriteText}
          disabled={!!pending || !!onCheckRequest}
          onChange={(event) => {
            onChangeText(
              event.target.value,
              !writeOptionalStorage('session', rewriteKey, event.target.value)
            );
          }}
        />
      </label>
      <div className="form-actions">
        <button type="button" className="secondary" disabled={!!pending} onClick={onClose}>
          {'닫기'}
        </button>
        {onCheckRequest ? (
          <button
            type="button"
            className="primary"
            disabled={!!pending}
            onClick={() => onRewrite('copy')}
          >
            {'이전 요청 확인'}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={retryCanReplace ? 'secondary' : 'primary'}
              disabled={
                !!pending || retryDisabled || (!rewriteText.trim() && !requestImages?.length)
              }
              onClick={() => onRewrite('copy')}
            >
              <GitFork size={18} aria-hidden="true" />
              {'새 채팅에서 다시 요청'}
            </button>
            <button
              type="button"
              className={retryCanReplace ? 'primary' : 'secondary'}
              disabled={
                !!pending ||
                retryDisabled ||
                !retryCanReplace ||
                (!rewriteText.trim() && !requestImages?.length)
              }
              onClick={() => onRewrite('replace')}
            >
              <RefreshIcon size={18} aria-hidden="true" />
              {'다시 쓰기'}
            </button>
          </>
        )}
      </div>
      {rewriteNotKept && (
        <p className="error" role="alert">
          {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
        </p>
      )}
      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}
    </Dialog>
  );
}

export function SceneIllustrationDialog({
  open,
  pending,
  source,
  count,
  direction,
  directingMode,
  presetId,
  actionError,
  requestKey,
  onChangeCount,
  onChangeDirection,
  onChangeDirectingMode,
  onChangePresetId,
  onAction,
  onRefresh,
  onClose,
}: {
  open: boolean;
  pending: string;
  source: Source;
  count: number;
  direction: string;
  directingMode: '' | import('../../../core/illustration.js').IllustrationDirectingMode;
  presetId: string;
  actionError: string | null;
  requestKey: { current: string };
  onChangeCount: (value: number) => void;
  onChangeDirection: (value: string) => void;
  onChangeDirectingMode: (
    value: '' | import('../../../core/illustration.js').IllustrationDirectingMode
  ) => void;
  onChangePresetId: (value: string) => void;
  onAction: (name: string, operation: () => Promise<unknown>) => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const { botId } = useSourceReaderEnv();
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    if (!open) setPickerOpen(false);
  }, [open]);
  const presetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
    enabled: open,
  });
  const catalog = presetsQuery.data;
  const presetGroups = illustrationPresetSelectGroups(catalog);
  const presetScope = { chatId: source.chatId, botId };
  const effective = catalog ? resolveEffectiveIllustrationPreset(catalog, presetScope) : null;
  const selectedPresetValid =
    !presetId || !catalog || catalog.presets.some((item) => item.id === presetId);
  useEffect(() => {
    if (!selectedPresetValid) {
      onChangePresetId('');
      requestKey.current = crypto.randomUUID();
    }
  }, [selectedPresetValid, onChangePresetId, requestKey]);
  const effectivePresetId = selectedPresetValid ? presetId : '';
  const missingEffective = !!catalog && !effective?.preset && !effectivePresetId;
  const currentDefaultLabel = effective?.preset
    ? `현재 적용: ${illustrationPresetTitle(effective.preset)} (${ILLUSTRATION_GENERATOR_META[effective.preset.generator].shortLabel})`
    : catalog
      ? '적용된 기본 프리셋 없음 (선택 필요)'
      : '현재 적용 프리셋';

  return (
    <>
      <Dialog
        open={open}
        className="illustration-request-dialog"
        onClose={() => {
          if (pending !== 'illustrate') onClose();
        }}
        title={'삽화 생성'}
      >
        <div className="illustration-preset-field">
          <span>{'화풍 프리셋'}</span>
          <div className="illustration-preset-select-row">
            <select
              aria-label={'이번 삽화 화풍 프리셋'}
              value={effectivePresetId}
              disabled={pending === 'illustrate'}
              onChange={(event) => {
                onChangePresetId(event.target.value);
                requestKey.current = crypto.randomUUID();
              }}
            >
              <option value="">{currentDefaultLabel}</option>
              {presetGroups.map((group) => (
                <optgroup key={group.key} label={group.label}>
                  {group.presets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {`${illustrationPresetTitle(preset)} (${ILLUSTRATION_GENERATOR_META[preset.generator].shortLabel})`}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <button
              type="button"
              className="secondary illustration-preset-browse-btn"
              aria-label={'화풍 프리셋 찾아보기'}
              title={'폴더와 종류별로 프리셋 찾아보기'}
              disabled={pending === 'illustrate'}
              onPointerEnter={() => IllustrationPresetPicker.preload()}
              onClick={() => setPickerOpen(true)}
            >
              <SlidersHorizontal size={16} aria-hidden="true" />
              {'찾아보기'}
            </button>
          </div>
          {missingEffective && (
            <p className="illustration-preset-missing-note">
              {'적용된 기본 프리셋이 없어요. 이번 생성에 쓸 프리셋을 골라 주세요.'}
            </p>
          )}
        </div>
        <label>
          {'최대 컷 수'}
          <select
            aria-label={'최대 컷 수'}
            value={count}
            disabled={pending === 'illustrate'}
            onChange={(event) => {
              onChangeCount(Number(event.target.value));
              requestKey.current = crypto.randomUUID();
            }}
          >
            {Array.from({ length: 8 }, (_, index) => (
              <option key={index + 1} value={index + 1}>
                {`${index + 1}컷`}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'연출 모드'}
          <select
            aria-label={'이번 삽화 연출 모드'}
            value={directingMode}
            disabled={pending === 'illustrate'}
            onChange={(event) => {
              onChangeDirectingMode(
                event.target.value as
                  | ''
                  | import('../../../core/illustration.js').IllustrationDirectingMode
              );
              requestKey.current = crypto.randomUUID();
            }}
          >
            <option value="">{'프리셋 기본값'}</option>
            <option value="standard">{'표준 (Standard)'}</option>
            <option value="pov">{'1인칭 시점 (POV)'}</option>
            <option value="ensemble">{'군상·다인물 (Ensemble)'}</option>
            <option value="comic">{'만화·말풍선 (Comic)'}</option>
          </select>
        </label>
        <label>
          {'이번 삽화 연출 (선택)'}
          <textarea
            rows={3}
            maxLength={8000}
            value={direction}
            disabled={pending === 'illustrate'}
            onChange={(event) => {
              onChangeDirection(event.target.value);
              requestKey.current = crypto.randomUUID();
            }}
          />
        </label>
        {actionError && (
          <p className="error" role="alert">
            {actionError}
          </p>
        )}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={pending === 'illustrate'}
            onClick={onClose}
          >
            {'닫기'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={pending === 'illustrate' || missingEffective}
            onClick={() =>
              void onAction('illustrate', async () => {
                await api(`/sources/${source.id}/illustrations`, {
                  expectedSourceHash: source.hash,
                  maxTargets: count,
                  direction: direction.trim() || undefined,
                  ...(directingMode ? { directingMode } : {}),
                  ...(effectivePresetId ? { presetId: effectivePresetId } : {}),
                  idempotencyKey: requestKey.current,
                });
                onClose();
                onChangeDirection('');
                onChangeDirectingMode('');
                onChangePresetId('');
                requestKey.current = '';
                await onRefresh();
              })
            }
          >
            {pending === 'illustrate' ? '예약 중…' : '삽화 만들기'}
          </button>
        </div>
      </Dialog>
      {pickerOpen && (
        <IllustrationPresetPicker
          open={pickerOpen}
          mode="pick"
          title={'이번 삽화 화풍 프리셋 선택'}
          scope={presetScope}
          selectedPresetId={effectivePresetId}
          onPick={(nextId) => {
            onChangePresetId(nextId);
            requestKey.current = crypto.randomUUID();
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}

export function SceneInfoDialog({
  open,
  hasActivityNode,
  source,
  displayJobs,
  refresh,
  onReportActionError,
  onClose,
}: {
  open: boolean;
  hasActivityNode: boolean;
  source: Source;
  displayJobs: Job[];
  refresh: () => Promise<void>;
  onReportActionError: (error: string | null) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={hasActivityNode ? '원문 연결 정보' : '작업 상세'}
      className="source-info-dialog"
    >
      {open && (
        <>
          {!hasActivityNode && (
            <div className="derived">
              {displayJobs.map((job) => (
                <JobCard
                  key={job.id}
                  job={job}
                  refresh={refresh}
                  onError={onReportActionError}
                  hideText={job.kind === 'translation'}
                />
              ))}
            </div>
          )}
          <div className="inspector">
            <dl>
              <dt>{'수정 번호'}</dt>
              <dd>{source.id}</dd>
              <dt>{'이전 수정 번호'}</dt>
              <dd>{source.parentRevision || '시작'}</dd>
              <dt>SHA-256</dt>
              <dd>{source.hash}</dd>
            </dl>
            <details>
              <summary>{'현재 원문'}</summary>
              <pre data-testid="source-raw">{source.text}</pre>
            </details>
          </div>
        </>
      )}
    </Dialog>
  );
}
