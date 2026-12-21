import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import { parseOwnJson } from '../../lib/json.js';
import { formatNumber } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { UiError } from '../../lib/ui-error.js';
import { Switch } from '../../ui/BooleanControls.js';
import { FieldError } from '../../ui/FormField.js';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import {
  DEFAULT_LORE_CONTEXT,
  LORE_TOKEN_ESTIMATOR,
  validateLoreContextPolicy,
  type LoreContextPolicy,
  type LoreContextSnapshot,
} from '../../../core/lore-context.js';
import type { PromptCompilation } from '../../../core/risu-prompt.js';
import { readerEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { LoreContextDiagnostics } from './LoreContextDiagnostics.js';
import { knownContextError } from './context-error.js';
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
type Preview = {
  loreContext?: LoreContextSnapshot;
  compilation: PromptCompilation;
  error?: { code: string; detail?: string };
  scope: string;
};

function PreviewFailure({ code, detail }: { code: string; detail?: string }) {
  const known = knownContextError(code);
  return (
    <div className="error" role="alert">
      <p>{known ? known : '이 프롬프트로 프로바이더 요청을 만들지 못했어요.'}</p>
      {code !== 'PROMPT_PREVIEW_FAILED' && (
        <details>
          <summary>{'오류 상세'}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {detail ? `${code}:${detail}` : code}
          </pre>
        </details>
      )}
    </div>
  );
}

export function LoreContextPolicyEditor({
  value,
  onChange,
  onPendingChange,
  chatId,
  profileRevision,
  request = '',
  reset = false,
  defaults = DEFAULT_LORE_CONTEXT,
  resetLabel = '기본값 적용',
  footerAction,
}: {
  value?: LoreContextPolicy;
  onChange: (value: LoreContextPolicy) => void;
  onPendingChange?: (dirty: boolean) => void;
  chatId?: string;
  profileRevision: number;
  request?: string;
  reset?: boolean;
  defaults?: LoreContextPolicy | null;
  resetLabel?: string;
  footerAction?: ReactNode;
}) {
  const validationErrorId = useId();
  const effective = value ?? DEFAULT_LORE_CONTEXT,
    serialized = JSON.stringify(effective);
  const [draft, setDraft] = useState(() => draftOf(effective)),
    [preview, setPreview] = useState<{
      value: Preview;
      fingerprint: string;
    } | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const previous = useRef(serialized),
    sequence = useRef(0);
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
  let policy: LoreContextPolicy | undefined,
    validation: string | null = null,
    invalidField: string | undefined;
  try {
    policy = parseLorePolicyDraft(draft);
  } catch (caught) {
    validation = toUiMessage(caught);
    invalidField = caught instanceof PolicyDraftError ? caught.field : undefined;
  }
  const pending = !!validation;
  useEffect(() => {
    onPendingChange?.(pending);
  }, [pending, onPendingChange]);
  useEffect(
    () => () => {
      sequence.current++;
    },
    []
  );
  const previewRequest = request.trim() ? request : '현재 로어 컨텍스트를 확인해요.';
  const fingerprint = JSON.stringify({
      chatId,
      profileRevision,
      policy,
      request: previewRequest,
      reset,
    }),
    latest = useRef(fingerprint);
  latest.current = fingerprint;
  function change(next: PolicyDraft) {
    setDraft(next);
    setError(null);
    try {
      onChange(parseLorePolicyDraft(next));
    } catch {}
  }
  async function showPreview() {
    if (!policy || !chatId) return;
    const version = ++sequence.current,
      source = fingerprint;
    setBusy(true);
    setError(null);
    try {
      const result = (await callEndpoint(readerEndpoints.previewPrompt, {
        chatId,
        request: previewRequest,
        role: 'main',
        loreContext: policy,
        ...(reset ? { loreContextReset: true } : {}),
      })) as Preview;
      if (sequence.current === version && latest.current === source)
        setPreview({ value: result, fingerprint: source });
    } catch (caught) {
      if (sequence.current === version && latest.current === source)
        setError(
          `미리보기를 구성하지 못했어요. 고정 자료 예산과 저장된 자료와 프롬프트를 확인해 주세요. (${toUiMessage(caught)})`
        );
    } finally {
      if (sequence.current === version) setBusy(false);
    }
  }
  return (
    <section className="lore-context-panel settings-group full" aria-label={'로어 컨텍스트 정책'}>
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
              {tokenFields().map((field) => {
                const fieldInvalid = invalidField === field.key;
                return (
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
                      aria-invalid={fieldInvalid || undefined}
                      aria-describedby={fieldInvalid && validation ? validationErrorId : undefined}
                    />
                  </label>
                );
              })}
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
      <FieldError as="p" id={validationErrorId} live="alert">
        {validation}
      </FieldError>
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
      {chatId && (
        <details className="settings-disclosure-panel lore-context-preview">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'다음 생성의 로어 미리보기'}</span>
          </summary>
          <div className="settings-disclosure-body lore-context-preview-body">
            <button
              type="button"
              className="secondary"
              disabled={busy || !policy}
              onClick={() => void showPreview()}
            >
              <RefreshCw size={16} aria-hidden="true" />{' '}
              {busy ? '로어 미리보기 구성 중…' : '로어 미리보기 갱신'}
            </button>
            {preview && (
              <div className="lore-context-preview-result">
                {preview.fingerprint !== fingerprint && (
                  <p className="muted" role="status">
                    {'정책이나 다음 요청이 바뀌었어요. 아래는 이전 미리보기예요.'}
                  </p>
                )}
                <LoreContextDiagnostics
                  snapshot={preview.value.loreContext}
                  reset={(parseOwnJson(preview.fingerprint) as { reset?: unknown }).reset === true}
                  label={'미리보기의 조회 로어'}
                />
                <details>
                  <summary>
                    {`프롬프트 안의 실제 배치: 메시지 ${preview.value.compilation.messages.length}개`}
                  </summary>
                  <ol className="lore-context-messages">
                    {preview.value.compilation.messages.map((message, index) => (
                      <li key={message.id}>
                        <details>
                          <summary>
                            <span className="ui-meta-row">
                              <span>
                                {index + 1}. {message.role}
                              </span>
                              <span>{message.provenance.origin}</span>
                              <span>{message.provenance.blockId}</span>
                            </span>
                          </summary>
                          <pre>
                            {message.content
                              .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                              .join('\n')}
                          </pre>
                        </details>
                      </li>
                    ))}
                  </ol>
                </details>
                {preview.value.error && <PreviewFailure {...preview.value.error} />}
              </div>
            )}
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
