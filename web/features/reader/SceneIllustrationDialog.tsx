import { illustrationEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Illustration,
  IllustrationDirectingMode,
  IllustrationSettingsView,
} from '../../../core/illustration.js';
import {
  countUsedIllustrationSlots,
  DEFAULT_ILLUSTRATION_MAX_PER_SOURCE,
} from '../../../core/illustration-cuts.js';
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

export type SceneIllustrationDraft = {
  count: number;
  direction: string;
  directingMode: '' | IllustrationDirectingMode;
  presetId: string;
};

const emptyDraft: SceneIllustrationDraft = {
  count: 1,
  direction: '',
  directingMode: '',
  presetId: '',
};

export type SceneIllustrationDialogProps = {
  open: boolean;
  pending: string;
  source: Source;
  illustrations?: readonly Illustration[];
  initialDraft?: SceneIllustrationDraft;
  actionError: string | null;
  requestKey: { current: string };
  onAction: (name: string, operation: () => Promise<unknown>) => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose: (draft?: SceneIllustrationDraft) => void;
};

export function SceneIllustrationDialog({
  open,
  pending,
  source,
  illustrations = [],
  initialDraft,
  actionError,
  requestKey,
  onAction,
  onRefresh,
  onClose,
}: SceneIllustrationDialogProps) {
  const { botId } = useSourceReaderEnv();
  const [draft, setDraft] = useState(initialDraft ?? emptyDraft);
  const { count, directingMode, presetId } = draft;
  const directionInput = useRef<HTMLTextAreaElement>(null);
  const readDirection = () => directionInput.current?.value ?? draft.direction;
  const close = () => onClose({ ...draft, direction: readDirection() });
  // Closing and reopening keeps the same request. Only a change to its
  // contents, a new source revision or a successful submission starts another.
  const updateDraft = useCallback(
    (change: Partial<SceneIllustrationDraft>) => {
      setDraft((previous) => ({ ...previous, ...change }));
      requestKey.current = crypto.randomUUID();
    },
    [requestKey]
  );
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
  const settingsQuery = useQuery<IllustrationSettingsView>({
    queryKey: queryKeys.illustrationSettings,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.readSettings,
        undefined,
        signal
      ) as unknown as Promise<IllustrationSettingsView>,
    enabled: open,
  });
  const usedSlots = countUsedIllustrationSlots(illustrations, source.hash);
  const settingsReady = settingsQuery.data !== undefined;
  const maxPerSource =
    settingsQuery.data?.maxPerSource ??
    Math.max(DEFAULT_ILLUSTRATION_MAX_PER_SOURCE, usedSlots + 1);
  const remainingSlots = Math.max(0, maxPerSource - usedSlots);
  const limitReached = settingsReady && remainingSlots === 0;
  const selectableMax = Math.max(1, remainingSlots);
  const effectiveCount = Math.min(Math.max(1, count), selectableMax);
  useEffect(() => {
    if (open && settingsReady && count > selectableMax) updateDraft({ count: selectableMax });
  }, [open, settingsReady, count, selectableMax, updateDraft]);
  const catalog = presetsQuery.data;
  const presetGroups = illustrationPresetSelectGroups(catalog);
  const presetScope = { chatId: source.chatId, botId };
  const effective = catalog ? resolveEffectiveIllustrationPreset(catalog, presetScope) : null;
  const selectedPresetValid =
    !presetId || !catalog || catalog.presets.some((item) => item.id === presetId);
  useEffect(() => {
    if (!selectedPresetValid) updateDraft({ presetId: '' });
  }, [selectedPresetValid, updateDraft]);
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
          if (pending !== 'illustrate') close();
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
              onChange={(event) => updateDraft({ presetId: event.target.value })}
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
              {'적용된 기본 프리셋이 없어요. 이번 화풍을 골라 주세요.'}
            </p>
          )}
        </div>
        <label>
          {'최대 컷 수'}
          <select
            aria-label={'최대 컷 수'}
            value={effectiveCount}
            disabled={pending === 'illustrate' || limitReached}
            onChange={(event) => updateDraft({ count: Number(event.target.value) })}
          >
            {Array.from({ length: selectableMax }, (_, index) => (
              <option key={index + 1} value={index + 1}>
                {`${index + 1}컷`}
              </option>
            ))}
          </select>
          {limitReached ? (
            <p className="illustration-preset-missing-note">
              {`장면당 ${maxPerSource}컷을 모두 썼어요. 설정 → 삽화에서 상한을 늘려 주세요.`}
            </p>
          ) : (
            settingsReady &&
            usedSlots > 0 && (
              <p className="illustration-cut-limit-note">
                {`${maxPerSource}컷 중 ${usedSlots}컷 사용, ${remainingSlots}컷 남음`}
              </p>
            )
          )}
        </label>
        <label>
          {'연출 모드'}
          <select
            aria-label={'이번 삽화 연출 모드'}
            value={directingMode}
            disabled={pending === 'illustrate'}
            onChange={(event) =>
              updateDraft({ directingMode: event.target.value as '' | IllustrationDirectingMode })
            }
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
            ref={directionInput}
            rows={3}
            maxLength={8000}
            defaultValue={draft.direction}
            disabled={pending === 'illustrate'}
            onChange={() => {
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
            onClick={close}
          >
            {'닫기'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={pending === 'illustrate' || missingEffective || limitReached}
            onClick={() =>
              void onAction('illustrate', async () => {
                await callEndpoint(illustrationEndpoints.createSourceIllustrations, {
                  id: source.id,
                  expectedSourceHash: source.hash,
                  maxTargets: effectiveCount,
                  direction: readDirection().trim() || undefined,
                  ...(directingMode ? { directingMode } : {}),
                  ...(effectivePresetId ? { presetId: effectivePresetId } : {}),
                  idempotencyKey: requestKey.current,
                });
                requestKey.current = '';
                onClose({ ...emptyDraft, count });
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
          onPick={(nextId) => updateDraft({ presetId: nextId })}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}
