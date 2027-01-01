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

type PolicyDraft = {
  enabled: boolean;
  maxRetainedTokens: string;
  maxRetainedEntries: number;
  maxPinnedTokens: number;
  threshold: string;
  maxSelectedTokens: string;
  maxInputTokens: number;
};

const draftOf = (policy: LoreContextPolicy): PolicyDraft => ({
  enabled: policy.enabled,
  maxRetainedTokens: String(policy.maxRetainedTokens),
  maxRetainedEntries: policy.maxRetainedEntries,
  maxPinnedTokens: policy.maxPinnedTokens,
  threshold: String(policy.judgment?.threshold ?? DEFAULT_JEV_JUDGMENT.threshold),
  maxSelectedTokens: String(
    policy.judgment?.maxSelectedTokens ?? DEFAULT_JEV_JUDGMENT.maxSelectedTokens
  ),
  maxInputTokens: policy.judgment?.maxInputTokens ?? DEFAULT_JEV_JUDGMENT.maxInputTokens,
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
  const maxRetainedTokens = Number(draft.maxRetainedTokens);
  if (
    !draft.maxRetainedTokens.trim() ||
    !Number.isSafeInteger(maxRetainedTokens) ||
    maxRetainedTokens < 0 ||
    maxRetainedTokens > 200_000
  )
    throw policyError(
      `${settingFields.maxRetainedTokens[0]}: 0~${formatNumber(200_000)} 사이의 정수를 입력해 주세요.`,
      'maxRetainedTokens'
    );
  if (!draft.threshold.trim() || !draft.maxSelectedTokens.trim())
    throw policyError('판단 기준값과 토큰 한도를 입력해 주세요.');
  const threshold = Number(draft.threshold);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw policyError('판단 기준값은 0~1 사이의 숫자로 입력해 주세요.', 'threshold');
  const maxSelectedTokens = Number(draft.maxSelectedTokens);
  if (
    !Number.isSafeInteger(maxSelectedTokens) ||
    maxSelectedTokens < 0 ||
    maxSelectedTokens > 100_000
  )
    throw policyError(
      `${settingFields.selectedTokens[0]}: 0~${formatNumber(100_000)} 사이의 정수를 입력해 주세요.`,
      'maxSelectedTokens'
    );
  return validateLoreContextPolicy({
    enabled: draft.enabled,
    tokenEstimator: LORE_TOKEN_ESTIMATOR,
    maxRetainedTokens,
    maxRetainedEntries: draft.maxRetainedEntries,
    maxPinnedTokens: draft.maxPinnedTokens,
    judgment: {
      threshold,
      maxSelectedTokens,
      maxInputTokens: draft.maxInputTokens,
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
            <p className="settings-subblock-title">{'유지와 선별 한도'}</p>
            <div className="settings-field-grid cols-3 lore-context-policy-grid">
              <label data-setting="maxRetainedTokens" className="settings-field-cell">
                <span className="settings-field-label">
                  <span>{settingFields.maxRetainedTokens[0]}</span>
                  <small>{'추정 토큰'}</small>
                </span>
                <input
                  aria-label={settingFields.maxRetainedTokens[0]}
                  inputMode="numeric"
                  value={draft.maxRetainedTokens}
                  onChange={(event) => change({ ...draft, maxRetainedTokens: event.target.value })}
                  aria-invalid={invalidField === 'maxRetainedTokens'}
                />
              </label>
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
                  aria-invalid={invalidField === 'threshold'}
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
                  aria-invalid={invalidField === 'maxSelectedTokens'}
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
