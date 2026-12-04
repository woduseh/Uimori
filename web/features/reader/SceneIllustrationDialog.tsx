import { illustrationEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { IllustrationDirectingMode } from '../../../core/illustration.js';
import {
  type IllustrationPresetCatalog,
  resolveEffectiveIllustrationPreset,
} from '../../../core/illustration-presets.js';
import type { Source } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { Dialog } from '../../ui/Dialog.js';
import {
  ILLUSTRATION_GENERATOR_META,
  illustrationPresetSelectGroups,
} from '../illustration/illustration-preset-ui.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { IllustrationPresetPicker } from '../workspace/deferred-panels.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';

export type SceneIllustrationDialogProps = {
  open: boolean;
  pending: string;
  source: Source;
  count: number;
  direction: string;
  directingMode: '' | IllustrationDirectingMode;
  presetId: string;
  actionError: string | null;
  requestKey: { current: string };
  onChangeCount: (value: number) => void;
  onChangeDirection: (value: string) => void;
  onChangeDirectingMode: (value: '' | IllustrationDirectingMode) => void;
  onChangePresetId: (value: string) => void;
  onAction: (name: string, operation: () => Promise<unknown>) => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose: () => void;
};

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
}: SceneIllustrationDialogProps) {
  const { botId } = useSourceReaderEnv();
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    if (!open) setPickerOpen(false);
  }, [open]);
  const presetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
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
              onFocus={() => IllustrationPresetPicker.preload()}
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
              onChangeDirectingMode(event.target.value as '' | IllustrationDirectingMode);
              requestKey.current = crypto.randomUUID();
            }}
          >
            <option value="">{'프리셋 기본값'}</option>
            <option value="standard">{'표준 (Standard)'}</option>
            <option value="pov">{'1인칭 시점 (POV)'}</option>
            <option value="ensemble">{'다인물 군상 (Ensemble)'}</option>
            <option value="comic">{'만화와 말풍선 (Comic)'}</option>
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
                await callEndpoint(illustrationEndpoints.createSourceIllustrations, {
                  id: source.id,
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
