import { CloseIcon } from '../../ui/ui-icons.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { GeminiSafetyCategory, GeminiSafetyThreshold } from '../../../core/gemini-safety.js';
import type { ModelHints } from '../../../core/model-hints.js';
import type { ModelDraft } from './provider-model-draft.js';

export const geminiSafetyLabels: Record<GeminiSafetyCategory, string> = {
  HARM_CATEGORY_HARASSMENT: '괴롭힘',
  HARM_CATEGORY_HATE_SPEECH: '증오 표현',
  HARM_CATEGORY_SEXUALLY_EXPLICIT: '성적 콘텐츠',
  HARM_CATEGORY_DANGEROUS_CONTENT: '위험 콘텐츠',
  HARM_CATEGORY_JAILBREAK: 'Jailbreak',
};
export const geminiThresholdLabels: Record<GeminiSafetyThreshold, string> = {
  OFF: '필터 끄기',
  BLOCK_NONE: '차단 없이 평가 (필터 끄기로 전송)',
  BLOCK_ONLY_HIGH: '높음만 차단',
  BLOCK_MEDIUM_AND_ABOVE: '중간 이상 차단',
  BLOCK_LOW_AND_ABOVE: '낮음 이상 차단',
};
const strengthLabels: Record<string, string> = {
  none: '끄기',
  minimal: '최소',
  low: '낮음',
  medium: '보통',
  high: '높음',
  xhigh: '매우 높음',
  max: '최대',
  MINIMAL: '최소',
  LOW: '낮음',
  MEDIUM: '보통',
  HIGH: '높음',
  XHIGH: '매우 높음',
};
export const strengthLabel = (value: string) => strengthLabels[value] ?? value;
export const modeLabel = (value: string) =>
  value === 'adaptive' ? '적응형' : value === 'disabled' ? '끄기' : value;
export const cacheModeLabel = (mode: string) =>
  mode === 'disabled'
    ? '캐시 끄기'
    : mode === 'explicit'
      ? '프롬프트 캐시 기준점만'
      : mode === 'automatic'
        ? '자동 캐싱 + 기준점'
        : mode;
export const cacheTtlLabel = (ttl: string) =>
  ttl === '5m' ? '5분' : ttl === '30m' ? '30분' : ttl === '1h' ? '60분' : ttl;
const UNDOCUMENTED = () => '이 모델의 지원 여부가 확인되지 않은 값이에요.';

export function ModelOptionSelect({
  label,
  hint,
  value,
  choices,
  vocabulary,
  onChange,
  format = (item: string) => item,
  defaultLabel = '모델 기본값',
  invalidMessage,
  validationError,
  full,
}: {
  label: string;
  hint?: string;
  value: string;
  choices: readonly string[] | undefined;
  vocabulary?: readonly string[];
  onChange: (value: string) => void;
  format?: (value: string) => string;
  defaultLabel?: string;
  invalidMessage?: string;
  validationError?: string | null;
  full?: boolean;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  const all = vocabulary ?? choices;
  const unsendable = value !== '' && !!vocabulary && !vocabulary.includes(value);
  const undocumented = value !== '' && !unsendable && !!choices && !choices.includes(value);
  const error =
    validationError ??
    (unsendable
      ? (invalidMessage ??
        `${label}의 현재 값은 이 프로바이더에서 보낼 수 없어요. ${defaultLabel}이나 목록의 값으로 변경해 주세요.`)
      : null);
  const shownError = error ? error : '';
  useEffect(() => {
    ref.current?.setCustomValidity(shownError);
  }, [shownError]);
  if (!all?.length && !value) return null;
  const documented = choices ? (all ?? []).filter((item) => choices.includes(item)) : (all ?? []);
  const rest = choices ? (all ?? []).filter((item) => !choices.includes(item)) : [];
  const option = (item: string) => (
    <option key={item} value={item}>
      {format(item)}
    </option>
  );
  return (
    <label className={full ? 'full' : undefined}>
      {hint ? (
        <span className="provider-field-label" title={hint}>
          {label}
        </span>
      ) : (
        label
      )}
      <select
        ref={ref}
        aria-label={label}
        aria-invalid={!!error || undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{defaultLabel}</option>
        {unsendable && (
          <option value={value} disabled>
            {`${format(value)}, 보낼 수 없음`}
          </option>
        )}
        {choices && rest.length > 0 ? (
          <>
            <optgroup label={'권장'}>{documented.map(option)}</optgroup>
            <optgroup label={'기타'}>{rest.map(option)}</optgroup>
          </>
        ) : (
          documented.map(option)
        )}
      </select>
      {error ? (
        <small className="error">{shownError}</small>
      ) : undocumented ? (
        <small className="provider-undocumented">{UNDOCUMENTED()}</small>
      ) : null}
    </label>
  );
}
export const optionalNumberOffered = (sendable: boolean, documented: boolean | undefined) =>
  sendable && documented !== false;
export function SamplingOptions({
  shown,
  stored,
  session,
  children,
}: {
  shown: boolean;
  stored: boolean;
  session: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(stored);
  const [opened, setOpened] = useState(session);
  if (opened !== session) {
    setOpened(session);
    setOpen(stored);
  }
  useEffect(() => {
    if (stored) setOpen(true);
  }, [stored]);
  if (!shown) return null;
  return (
    <details
      className="provider-stop-sequences full"
      data-model-options="compatibility"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{'호환 옵션'}</summary>
      <div className="provider-stop-sequences-body editor-fields">
        <p className="muted full">
          {
            '최신 주력 모델은 이 값을 무시하거나 거절해요. 이전 모델이나 호환 프로바이더에만 지정해요.'
          }
        </p>
        {children}
      </div>
    </details>
  );
}
export function OptionalNumber({
  label,
  value,
  sendable,
  documented,
  onChange,
  min,
  max,
}: {
  label: string;
  value: string;
  sendable: boolean;
  documented: boolean | undefined;
  onChange: (value: string) => void;
  min: number;
  max: number;
}) {
  const ref = useRef<HTMLInputElement>(null),
    invalid = value !== '' && !sendable;
  const error = invalid ? `${label}: 이 프로바이더에서 전송할 수 없어요. 값을 비워 주세요.` : null;
  const shownError = error ? error : '';
  useEffect(() => {
    ref.current?.setCustomValidity(shownError);
  }, [shownError]);
  if (!optionalNumberOffered(sendable, documented) && value === '') return null;
  return (
    <label>
      {label}
      <input
        ref={ref}
        aria-label={label}
        aria-invalid={invalid || undefined}
        type="number"
        step="any"
        min={min}
        max={max}
        placeholder={'모델 기본값'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {error ? (
        <small className="error">{shownError}</small>
      ) : documented === false && value !== '' ? (
        <small className="provider-undocumented">{UNDOCUMENTED()}</small>
      ) : null}
    </label>
  );
}
export function StopSequence({
  value,
  index,
  sendable,
  onChange,
  onRemove,
}: {
  value: string;
  index: number;
  sendable: boolean;
  onChange: (value: string) => void;
  onRemove: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null),
    error = sendable
      ? null
      : '이 프로바이더는 생성 중단 문자열을 보낼 수 없어요. 이 항목을 삭제해 주세요.';
  const shownError = error ? error : '';
  useEffect(() => {
    ref.current?.setCustomValidity(shownError);
  }, [shownError]);
  return (
    <div className="provider-stop-row full">
      <label>
        {`생성 중단 문자열 ${index + 1}`}
        <textarea
          ref={ref}
          aria-label={`생성 중단 문자열 ${index + 1}`}
          aria-invalid={!sendable || undefined}
          maxLength={1000}
          required
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        {error && <small className="error">{shownError}</small>}
      </label>
      <button
        type="button"
        className="secondary icon-button"
        aria-label={`생성 중단 문자열 ${index + 1} 삭제`}
        title={`생성 중단 문자열 ${index + 1} 삭제`}
        onClick={onRemove}
      >
        <CloseIcon size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
export function ThinkingSelect({
  hints,
  value,
  onChange,
  full = true,
}: {
  hints: ModelHints;
  value: ModelDraft;
  onChange: (next: Partial<ModelDraft>) => void;
  full?: boolean;
}) {
  const thinking = hints.thinking;
  const stale = (['thinkingLevel', 'reasoningEffort', 'outputEffort'] as const).filter(
    (field) => field !== thinking?.field && value[field] !== ''
  );
  return (
    <>
      {thinking && (
        <ModelOptionSelect
          label={'추론 강도'}
          hint={`API: ${thinking.wire}`}
          value={value[thinking.field]}
          choices={thinking.known}
          vocabulary={thinking.all}
          onChange={(next) => onChange({ [thinking.field]: next })}
          format={strengthLabel}
          full={full}
        />
      )}
      {stale.map((field) => (
        <ModelOptionSelect
          key={field}
          label={`이전 설정의 추론 강도: ${field}`}
          value={value[field]}
          choices={undefined}
          vocabulary={[]}
          onChange={(next) => onChange({ [field]: next })}
          format={strengthLabel}
        />
      ))}
    </>
  );
}
