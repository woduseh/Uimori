import {
  INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS,
  type InputSuggestionEffort,
  type InputSuggestionSettings,
  type InputSuggestionVoiceScope,
} from '#contracts';
import { useId, useRef, useState } from 'react';
import type { Library } from '../../../core/product.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useModelSelection } from '../providers/model-selection.js';
import { SettingLabel } from '../settings/setting-fields.js';
import { InputStyleExamples } from './InputStyleExamples.js';
import {
  useInputSuggestionSettings,
  useSaveInputSuggestionSettings,
} from './input-suggestion-settings.js';

export function InputSuggestionSettingsPanel({
  library,
  onOpenModels,
}: {
  library: Library;
  onOpenModels?: () => void;
}) {
  const query = useInputSuggestionSettings();
  const { save, busy, error } = useSaveInputSuggestionSettings();
  const [editing, setEditing] = useState(false);
  const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null);
  const [timeoutError, setTimeoutError] = useState<string | null>(null);
  const committingTimeout = useRef(false);
  const timeoutId = useId();
  const timeoutHelpId = useId();
  const timeoutErrorId = useId();
  const { canSelect } = useModelSelection(library.models, library.connections);
  const settings = query.data;
  if (!settings)
    return (
      <section className="settings-section settings-loading-region" aria-label="다음 입력 제안">
        <LoadingState
          presentation="region"
          loading={query.isPending}
          label="제안 설정을 불러오고 있어요…"
          error={query.error ? toUiMessage(query.error) : null}
          onRetry={() => void query.refetch()}
        />
      </section>
    );
  const followMain = settings.modelSource === 'follow-main';
  const selectedModel =
    !followMain && settings.model?.id
      ? library.models.find((item) => item.id === settings.model?.id)
      : undefined;
  const selectedModelSelectable = Boolean(selectedModel && canSelect(selectedModel));
  const unavailable = !followMain && Boolean(settings.model?.id) && !selectedModelSelectable;
  const hasModelSelection = followMain || Boolean(settings.model?.id);
  const modelSummary = followMain
    ? '현재 채팅 본문 모델 따르기'
    : selectedModel
      ? selectedModelSelectable
        ? selectedModel.title
        : `${selectedModel.title} (사용 불가)`
      : settings.model?.id
        ? '선택한 모델 확인 필요'
        : '미지정';
  const timeoutValue =
    timeoutDraft ?? (settings.timeoutSeconds === null ? '' : String(settings.timeoutSeconds));
  const displayError = timeoutError ?? error;

  async function commitTimeout(badInput = false) {
    if (!settings || busy || committingTimeout.current) return;
    if (badInput) {
      setTimeoutError(
        `응답 시간 제한은 ${INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS}~${INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS}초 사이의 정수로 입력해 주세요.`
      );
      return;
    }
    if (timeoutDraft === null) return;
    const trimmed = timeoutDraft.trim();
    const next = trimmed === '' ? null : Number(trimmed);
    if (next === settings.timeoutSeconds) {
      setTimeoutDraft(null);
      setTimeoutError(null);
      return;
    }
    if (
      next !== null &&
      (!Number.isInteger(next) ||
        next < INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS ||
        next > INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS)
    ) {
      setTimeoutError(
        `응답 시간 제한은 ${INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS}~${INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS}초 사이의 정수로 입력해 주세요.`
      );
      return;
    }
    setTimeoutError(null);
    committingTimeout.current = true;
    try {
      const ok = await save({ ...settings, timeoutSeconds: next });
      if (ok) setTimeoutDraft(null);
    } finally {
      committingTimeout.current = false;
    }
  }

  return (
    <section className="settings-section settings-stack" aria-label="다음 입력 제안">
      <div className="settings-group">
        <div className="settings-group-body">
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>제안 모델</strong>
              <small>{modelSummary}</small>
            </span>
            {onOpenModels && (
              <span className="settings-row-control">
                <button type="button" className="secondary" onClick={onOpenModels}>
                  {hasModelSelection && !unavailable
                    ? '역할별 모델에서 변경'
                    : '역할별 모델에서 선택'}
                </button>
              </span>
            )}
          </div>
          <label className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="inputSuggestionMode" />
              {!hasModelSelection ? (
                <small>먼저 역할별 모델에서 제안 모델을 선택해 주세요.</small>
              ) : (
                <small>
                  <kbd>Alt+[</kbd> <kbd>Alt+]</kbd> 전환, <kbd>Tab</kbd> 채택
                </small>
              )}
            </span>
            <select
              aria-label="제안 시점"
              disabled={busy || !hasModelSelection}
              value={settings.mode}
              onChange={(event) =>
                void save({
                  ...settings,
                  mode: event.target.value as InputSuggestionSettings['mode'],
                })
              }
            >
              <option value="off">사용 안 함</option>
              <option value="manual" disabled={unavailable}>
                요청할 때만
              </option>
              <option value="auto" disabled={unavailable}>
                응답 완료 후 자동
              </option>
            </select>
          </label>
          <label className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="inputSuggestionEffort" />
            </span>
            <select
              aria-label="추론 깊이"
              disabled={busy}
              value={settings.effort}
              onChange={(event) =>
                void save({ ...settings, effort: event.target.value as InputSuggestionEffort })
              }
            >
              <option value="preset">모델 프리셋 따르기</option>
              <option value="low">빠름 (낮은 추론)</option>
              <option value="high">깊게 (높은 추론)</option>
            </select>
          </label>
          <div className="settings-row">
            <div className="settings-row-copy">
              <label htmlFor={timeoutId} data-setting="inputSuggestionTimeout">
                응답 시간 제한 (초)
              </label>
              <small id={timeoutHelpId}>
                {`${INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS}~${INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS}초, 비우면 기본값(${INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS}초)`}
              </small>
            </div>
            <div className="settings-row-control">
              <input
                id={timeoutId}
                type="number"
                inputMode="numeric"
                min={INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS}
                max={INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS}
                step={1}
                enterKeyHint="done"
                disabled={busy}
                placeholder={String(INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS)}
                value={timeoutValue}
                aria-invalid={timeoutError ? true : undefined}
                aria-describedby={
                  timeoutError ? `${timeoutHelpId} ${timeoutErrorId}` : timeoutHelpId
                }
                onChange={(event) => {
                  setTimeoutDraft(event.target.value);
                  if (timeoutError) setTimeoutError(null);
                }}
                onBlur={(event) => void commitTimeout(event.currentTarget.validity.badInput)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    void commitTimeout(event.currentTarget.validity.badInput);
                  }
                }}
              />
            </div>
          </div>
          <label className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="inputSuggestionVoiceScope" />
            </span>
            <select
              aria-label="말투 참고 범위"
              disabled={busy}
              value={settings.voiceScope}
              onChange={(event) =>
                void save({
                  ...settings,
                  voiceScope: event.target.value as InputSuggestionVoiceScope,
                })
              }
            >
              <option value="workspace">전체 작업실 자동 갱신</option>
              <option value="work">현재 작품과 페르소나만 자동</option>
              <option value="pinned">직접 고른 예시만</option>
              <option value="off">사용 안 함</option>
            </select>
          </label>
          <div className="settings-row">
            <div className="settings-row-copy">
              <SettingLabel name="inputSuggestionExamples" />
              <small>항상 함께 참고하는 고정 예시</small>
            </div>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              {formatNumber(settings.examples.length)}개 관리
            </button>
          </div>
        </div>
      </div>
      {displayError && (
        <p id={timeoutError ? timeoutErrorId : undefined} className="error" role="alert">
          {displayError}
        </p>
      )}
      {editing && <InputStyleExamples onClose={() => setEditing(false)} />}
    </section>
  );
}
