import {
  INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_LOW_EFFORT_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS,
  personalWorkspaceEndpoints as endpoints,
  type InputSuggestionEffort,
  type InputSuggestionSettings,
  type InputSuggestionVoiceScope,
} from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type { Library, ModelPreset } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { InputStyleExamples } from './InputStyleExamples.js';
import { modelOptionLabel } from './storyLabels.js';
import {
  useInputSuggestionSettings,
  useSaveInputSuggestionSettings,
} from './input-suggestion-settings.js';

const FOLLOW_MAIN = '__follow_main__';

export function InputSuggestionSettingsPanel({
  library,
  models,
  modelsFailed,
}: {
  library?: Library;
  models: ModelPreset[] | undefined;
  modelsFailed: boolean;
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
  const { data: stats } = useQuery({
    queryKey: queryKeys.inputSuggestionStats,
    queryFn: ({ signal }) => callEndpoint(endpoints.readInputSuggestionStats, {}, signal),
    staleTime: 0,
  });
  const settings = query.data;
  if (!settings)
    return (
      <LoadingState
        presentation="region"
        loading={query.isPending}
        label="제안 설정을 불러오고 있어요…"
        error={query.error ? toUiMessage(query.error) : null}
        onRetry={() => void query.refetch()}
      />
    );
  const followMain = settings.modelSource === 'follow-main';
  const selectedId = followMain ? FOLLOW_MAIN : (settings.model?.id ?? '');
  const unavailable =
    !followMain && !!selectedId && !models?.some((model) => model.id === selectedId);
  const unavailableModel = unavailable
    ? library?.models.find((model) => model.id === selectedId)
    : undefined;
  const hasModelSelection = followMain || Boolean(settings.model?.id);
  const defaultTimeoutSeconds =
    settings.effort === 'low'
      ? INPUT_SUGGESTION_LOW_EFFORT_TIMEOUT_SECONDS
      : INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS;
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
    <>
      <label className="settings-row">
        <span className="settings-row-copy">
          <strong>제안 모델</strong>
        </span>
        <select
          aria-label="제안 모델"
          disabled={busy || !models}
          value={selectedId}
          onChange={(event) => {
            const value = event.target.value;
            if (value === FOLLOW_MAIN) {
              void save({ ...settings, modelSource: 'follow-main', model: null });
            } else if (!value) {
              void save({ ...settings, mode: 'off', modelSource: 'custom', model: null });
            } else {
              void save({ ...settings, modelSource: 'custom', model: { id: value } });
            }
          }}
        >
          {!models ? (
            <option value={selectedId}>
              {modelsFailed ? '목록 불러오기 실패' : '모델 불러오는 중…'}
            </option>
          ) : (
            <>
              <option value={FOLLOW_MAIN}>현재 채팅 본문 모델 따르기</option>
              <option value="">모델 선택 안 함</option>
            </>
          )}
          {models && unavailable && (
            <option value={selectedId} disabled>
              {unavailableModel ? `${unavailableModel.title} (사용 불가)` : '사용할 수 없는 모델'}
            </option>
          )}
          {models?.map((model) => (
            <option key={model.id} value={model.id}>
              {modelOptionLabel(model, library, {
                includeAsync: false,
                candidates: models,
              })}
            </option>
          ))}
        </select>
      </label>
      <label className="settings-row">
        <span className="settings-row-copy">
          <strong>제안 시점</strong>
          {!hasModelSelection ? (
            <small>먼저 제안 모델을 선택해 주세요.</small>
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
            void save({ ...settings, mode: event.target.value as InputSuggestionSettings['mode'] })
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
          <strong>추론 깊이</strong>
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
          <label htmlFor={timeoutId}>응답 시간 제한 (초)</label>
          <small id={timeoutHelpId}>
            {`${INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS}~${INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS}초, 비우면 기본값(${defaultTimeoutSeconds}초)`}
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
            placeholder={String(defaultTimeoutSeconds)}
            value={timeoutValue}
            aria-invalid={timeoutError ? true : undefined}
            aria-describedby={timeoutError ? `${timeoutHelpId} ${timeoutErrorId}` : timeoutHelpId}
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
          <strong>말투 참고 범위</strong>
        </span>
        <select
          aria-label="말투 참고 범위"
          disabled={busy}
          value={settings.voiceScope}
          onChange={(event) =>
            void save({ ...settings, voiceScope: event.target.value as InputSuggestionVoiceScope })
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
          <strong>내 말투 예시</strong>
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
      {stats && (
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>제안 사용 기록</strong>
            <small>{`표시 ${formatNumber(stats.shown)}회, 그대로 전송 ${formatNumber(stats.sent)}회, 수정 후 전송 ${formatNumber(stats.edited)}회, 닫거나 지움 ${formatNumber(stats.dismissed)}회, 표시 전 폐기 ${formatNumber(stats.discarded)}회`}</small>
          </div>
        </div>
      )}
      {displayError && (
        <p id={timeoutError ? timeoutErrorId : undefined} className="error" role="alert">
          {displayError}
        </p>
      )}
      {editing && <InputStyleExamples onClose={() => setEditing(false)} />}
    </>
  );
}
