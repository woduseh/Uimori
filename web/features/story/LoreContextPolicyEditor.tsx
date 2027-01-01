import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import { parseOwnJson } from '../../lib/json.js';
import { formatNumber } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { UiError } from '../../lib/ui-error.js';
import { Switch } from '../../ui/BooleanControls.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, RotateCcw } from 'lucide-react';
import {
  DEFAULT_LORE_CONTEXT,
  LORE_TOKEN_ESTIMATOR,
  validateLoreContextPolicy,
  type LoreContextPolicy,
} from '../../../core/lore-context.js';
import './lore-context.css';
import '../../ui/settings-layout.css';
import { DEFAULT_JEV_JUDGMENT } from '../../../core/judgment.js';

const tokenFields = () =>
  [
    {
      key: 'maxRetainedTokens',
      label: settingFields.maxRetainedTokens[0],
      min: 0,
      max: 200_000,
      unit: '추정 토큰',
    },
    {
      key: 'maxRetainedEntries',
      label: settingFields.maxRetainedEntries[0],
      min: 0,
      max: 256,
      unit: '구간',
    },
    {
      key: 'maxPinnedTokens',
      label: settingFields.maxPinnedTokens[0],
      min: 1,
      max: 1_000_000,
      unit: '추정 토큰',
    },
  ] as const;
type PolicyDraft = {
  enabled: boolean;
  maxRetainedTokens: string;
  maxRetainedEntries: string;
  maxPinnedTokens: string;
  threshold?: string;
  maxSelectedTokens?: string;
  maxInputTokens?: string;
};
const draftOf = (policy: LoreContextPolicy): PolicyDraft => ({
  enabled: policy.enabled,
  maxRetainedTokens: String(policy.maxRetainedTokens),
  maxPinnedTokens: String(policy.maxPinnedTokens),
  maxRetainedEntries: String(policy.maxRetainedEntries),
  threshold: String(policy.judgment?.threshold ?? DEFAULT_JEV_JUDGMENT.threshold),
  maxSelectedTokens: String(
    policy.judgment?.maxSelectedTokens ?? DEFAULT_JEV_JUDGMENT.maxSelectedTokens
  ),
  maxInputTokens: String(policy.judgment?.maxInputTokens ?? DEFAULT_JEV_JUDGMENT.maxInputTokens),
});
class PolicyDraftError extends UiError {
  readonly field?: string;
  constructor(message: string, field?: string) {
    super(message);
    this.field = field;
  }
}
function policyError(message: string, field?: string): Error {
  return new PolicyDraftError(message, field);
}

function parseLorePolicyDraft(draft: PolicyDraft): LoreContextPolicy {
  for (const field of tokenFields()) {
    const raw = draft[field.key];
    const number = Number(raw);
    if (!raw.trim() || !Number.isSafeInteger(number) || number < field.min || number > field.max)
      throw policyError(
        `${field.label}: ${formatNumber(field.min)}~${formatNumber(field.max)} 사이의 정수를 입력해 주세요.`,
        field.key
      );
  }
  if (!draft.threshold?.trim() || !draft.maxSelectedTokens?.trim() || !draft.maxInputTokens?.trim())
    throw policyError('판단 기준값과 토큰 한도를 입력해 주세요.');
  {
    const threshold = Number(draft.threshold);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
      throw policyError('판단 기준값은 0~1 사이의 숫자로 입력해 주세요.');
    for (const [key, label, min, max] of [
      ['maxSelectedTokens', '선택 로어 토큰 한도', 0, 100000],
      ['maxInputTokens', '판단 입력 토큰 한도', 1000, 262000],
    ] as const) {
      const value = Number(draft[key]);
      if (!Number.isSafeInteger(value) || value < min || value > max)
        throw policyError(
          `${label}: ${formatNumber(min)}~${formatNumber(max)} 사이의 정수를 입력해 주세요.`
        );
    }
  }
  return validateLoreContextPolicy({
    enabled: draft.enabled,
    tokenEstimator: LORE_TOKEN_ESTIMATOR,
    maxRetainedTokens: Number(draft.maxRetainedTokens),
    maxRetainedEntries: Number(draft.maxRetainedEntries),
    maxPinnedTokens: Number(draft.maxPinnedTokens),
    judgment: {
      threshold: Number(draft.threshold),
      maxSelectedTokens: Number(draft.maxSelectedTokens),
      maxInputTokens: Number(draft.maxInputTokens),
    },
  });
}
export function LoreContextPolicyEditor({
  value,
  onChange,
  onPendingChange,
  chatId,
  defaults = DEFAULT_LORE_CONTEXT,
  resetLabel = '기본값 적용',
  footerAction,
}: {
  value?: LoreContextPolicy;
  onChange: (value: LoreContextPolicy) => void;
  onPendingChange?: (dirty: boolean) => void;
  chatId?: string;
  defaults?: LoreContextPolicy | null;
  resetLabel?: string;
  footerAction?: ReactNode;
}) {
  const effective = value ?? DEFAULT_LORE_CONTEXT,
    serialized = JSON.stringify(effective);
  const [draft, setDraft] = useState(() => draftOf(effective));
  const previous = useRef(serialized);
  useEffect(() => {
    if (serialized !== previous.current) {
      const prior = previous.current;
      setDraft((current) => {
        try {
          return JSON.stringify(parseLorePolicyDraft(current)) ===
            JSON.stringify(parseLorePolicyDraft(draftOf(parseOwnJson(prior) as LoreContextPolicy)))
            ? draftOf(parseOwnJson(serialized) as LoreContextPolicy)
            : current;
        } catch {
          return current;
        }
      });
      previous.current = serialized;
    }
  }, [serialized]);
  let validation: string | null = null,
    invalidField: string | undefined;
  try {
    parseLorePolicyDraft(draft);
  } catch (caught) {
    validation = toUiMessage(caught);
    invalidField = caught instanceof PolicyDraftError ? caught.field : undefined;
  }
  const pending = !!validation;
  useEffect(() => {
    onPendingChange?.(pending);
  }, [pending, onPendingChange]);
  function change(next: PolicyDraft) {
    setDraft(next);
    try {
      onChange(parseLorePolicyDraft(next));
    } catch {}
  }
  return (
    <section className="lore-context-panel settings-group full" aria-label={'로어 컨텍스트 정책'}>
      {chatId && <h3>{'다음 장면에 참고할 로어'}</h3>}
      <div className="settings-group-body">
        <div className="lore-context-heading settings-row settings-row-toggle">
          <div className="settings-row-copy">
            <SettingLabel name="keepLore" />
          </div>
          <div className="settings-row-control">
            <Switch
              aria-label={'조회 로어를 다음 생성에도 유지'}
              checked={draft.enabled}
              onChange={(event) => change({ ...draft, enabled: event.target.checked })}
            />
          </div>
        </div>
      </div>
      <details className="settings-disclosure-panel lore-context-advanced">
        <summary>
          <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
          <SettingLabel name="lorePolicy" as="span" />
          <span className="settings-disclosure-summary-meta">
            <span>
              {`유지 ${
                Number.isFinite(Number(draft.maxRetainedTokens)) &&
                draft.maxRetainedTokens.trim() !== ''
                  ? formatNumber(Number(draft.maxRetainedTokens))
                  : draft.maxRetainedTokens
              }토큰`}
            </span>
            <span>{`기준 ${draft.threshold}`}</span>
          </span>
        </summary>
        <div className="settings-disclosure-body">
          <div className="settings-subblock">
            <p className="settings-subblock-title">{'컨텍스트 유지 한도'}</p>
            <div className="settings-field-grid cols-3 lore-context-policy-grid">
              {tokenFields().map((field) => (
                <label key={field.key} data-setting={field.key} className="settings-field-cell">
                  <span className="settings-field-label">
                    <span>{field.label}</span>
                    <small>{field.unit}</small>
                  </span>
                  <input
                    aria-label={field.label}
                    inputMode="numeric"
                    value={draft[field.key]}
                    onChange={(event) => change({ ...draft, [field.key]: event.target.value })}
                    aria-invalid={invalidField === field.key}
                  />
                </label>
              ))}
            </div>
          </div>
          <div className="settings-subblock">
            <p className="settings-subblock-title">{'관련성 판단'}</p>
            <div className="settings-field-grid cols-3 lore-context-policy-grid">
              <label className="settings-field-cell">
                <span className="settings-field-label">
                  <SettingLabel name="threshold" as="span" />
                  <small>{'0~1'}</small>
                </span>
                <input
                  aria-label={'관련성 기준'}
                  type="number"
                  min="0"
                  max="1"
                  step="0.05"
                  value={draft.threshold}
                  onChange={(event) => change({ ...draft, threshold: event.target.value })}
                />
              </label>
              <label className="settings-field-cell">
                <span className="settings-field-label">
                  <SettingLabel name="selectedTokens" as="span" />
                  <small>{'추정 토큰'}</small>
                </span>
                <input
                  aria-label={'선택 로어 토큰 한도'}
                  type="number"
                  min="0"
                  max="100000"
                  value={draft.maxSelectedTokens}
                  onChange={(event) => change({ ...draft, maxSelectedTokens: event.target.value })}
                />
              </label>
              <label className="settings-field-cell">
                <span className="settings-field-label">
                  <SettingLabel name="inputTokens" as="span" />
                  <small>{'추정 토큰'}</small>
                </span>
                <input
                  aria-label={'판단 입력 토큰 한도'}
                  type="number"
                  min="1000"
                  max="262000"
                  value={draft.maxInputTokens}
                  onChange={(event) => change({ ...draft, maxInputTokens: event.target.value })}
                />
              </label>
            </div>
          </div>
          <div className="lore-context-actions settings-form-footer">
            <button
              type="button"
              className="secondary"
              disabled={!defaults}
              onClick={() => {
                if (defaults) change(draftOf(defaults));
              }}
            >
              <RotateCcw size={16} aria-hidden="true" />
              {resetLabel}
            </button>
          </div>
        </div>
      </details>
      {validation && (
        <p className="error" role="alert">
          {validation}
        </p>
      )}
      {(validation || footerAction) && (
        <div className="lore-context-actions settings-form-footer">
          {validation && (
            <button type="button" className="ghost" onClick={() => change(draftOf(effective))}>
              <RotateCcw size={16} aria-hidden="true" />
              {'마지막 유효값으로 되돌리기'}
            </button>
          )}
          {footerAction}
        </div>
      )}
    </section>
  );
}
