import { storyEndpoints } from '#contracts';
import { useEffect, useRef, useState } from 'react';
import type { NativeWork } from '../../../core/native-work.js';
import {
  inferScriptLanguage,
  NATIVE_WORK_MAX_SCRIPT_MODULES,
  NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS,
  NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS,
  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS,
  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS,
  resolveScriptEntryId,
  UIMORI_WORK_SCRIPT_DTS,
  type NativeWorkScriptModule,
  type NativeWorkScripts,
} from '../../../core/work-script-types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { CodeField } from '../../ui/CodeField.js';
import { codeFieldName } from '../../ui/code-field-reveal.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { AddIcon, DeleteIcon } from '../../ui/ui-icons.js';
import { useStudioItem } from './EditorStudio.js';
import { DraftCommitInput } from './NativeWorkMediaSubpanels.js';

const STARTER_SCRIPT_SOURCE = `// Uimori Native Work Script (QuickJS-NG ES2023 + Erasable TypeScript)
// 공식 타입 정의는 docs/uimori-work-script.d.ts 또는 아래 API 레퍼런스를 참고하세요.

export function onAction(ctx: ActionContext) {
  if (ctx.action.name === 'ping') {
    const count = ctx.incState('clicks', 1);
    ctx.notify(\`스크립트 액션 실행됨 (누적 \${count}회)\`);
  }
}

export function onTurnCommitted(ctx: TurnCommittedContext) {
  const day = Number(ctx.state.day ?? 1);
  ctx.setState('day', day + 1);
}

export function renderView(ctx: RenderViewContext) {
  if (ctx.tag !== 'script-demo') return null;
  const clicks = Number(ctx.state.clicks ?? 0);
  return {
    html: \`<div class="demo-box">
      <strong>스크립트 뷰 예시</strong>
      <span>누적 클릭: \${ctx.escapeHtml(clicks)}</span>
      <button type="button" data-ui-script="ping">0토큰 스크립트 실행</button>
    </div>\`,
    css: \`.demo-box { display: flex; gap: 0.5rem; align-items: center; padding: 0.65rem 0.9rem; border: 1px solid var(--_cv-border); border-radius: 10px; background: var(--_cv-surface); }\`,
  };
}

export function projectContext(ctx: ProjectContextContext) {
  const day = Number(ctx.state.day ?? 1);
  return {
    briefingMd: \`- 현재 진행 일차: \${day}일차\`,
  };
}

export function renderOpening(ctx: RenderOpeningContext) {
  return ctx.opening.textMd.replaceAll('{{user}}', ctx.meta.userName);
}
`;

function uniqueModuleId(existing: ReadonlySet<string>, base: string): string {
  if (!existing.has(base)) return base;
  const extMatch = /(\.[A-Za-z0-9]+)$/u.exec(base);
  const stem = extMatch ? base.slice(0, -extMatch[1]!.length) : base;
  const ext = extMatch ? extMatch[1]! : '.js';
  let idx = 2;
  while (existing.has(`${stem}-${idx}${ext}`)) idx++;
  return `${stem}-${idx}${ext}`;
}

export function NativeWorkScriptsSubpanel({
  work,
  disabled,
  focus = null,
  onConsumeFocus,
  onChangeWork,
}: {
  work: NativeWork;
  disabled: boolean;
  focus?: { index: number; epoch: number } | null;
  onConsumeFocus?: () => void;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const scripts = work.scripts;
  const modules = scripts?.modules ?? [];
  const entryId = scripts ? resolveScriptEntryId(scripts) : 'main.ts';
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [pendingDeleteIdx, setPendingDeleteIdx] = useState<number | null>(null);
  const [validating, setValidating] = useState(false);

  const focusEpoch = focus?.epoch;
  const focusIndex = focus?.index;
  const lastFocusEpoch = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      focusEpoch === undefined ||
      focusIndex === undefined ||
      lastFocusEpoch.current === focusEpoch
    )
      return;
    lastFocusEpoch.current = focusEpoch;
    if (focusIndex >= 0 && focusIndex < modules.length) {
      setSelectedIdx(focusIndex);
    }
    onConsumeFocus?.();
  }, [focusEpoch, focusIndex, modules.length, onConsumeFocus]);
  const [validationResult, setValidationResult] = useState<{
    ok: boolean;
    hooks: string[];
    exports: string[];
    logs: string[];
    code?: string;
    moduleId?: string;
    message?: string;
  } | null>(null);
  const [copiedDts, setCopiedDts] = useState(false);

  const activeModule = modules[selectedIdx] ?? modules[0];
  const activeIndex = activeModule ? modules.indexOf(activeModule) : -1;
  useStudioItem(activeIndex >= 0 ? activeIndex : null, activeModule?.id ?? '');

  const updateScripts = (
    updater: (current: NativeWorkScripts | undefined) => NativeWorkScripts | undefined
  ) => {
    onChangeWork((current) => {
      const next = updater(current.scripts);
      const copy = { ...current };
      if (next && next.modules.length > 0) copy.scripts = next;
      else delete copy.scripts;
      return copy;
    });
  };

  const addModule = (starter?: { id: string; source: string; language: 'js' | 'ts' }) => {
    const used = new Set(modules.map((m) => m.id));
    const id = uniqueModuleId(
      used,
      starter?.id ?? (modules.length === 0 ? 'main.ts' : 'helper.ts')
    );
    const nextMod: NativeWorkScriptModule = {
      id,
      language: starter?.language ?? inferScriptLanguage(id),
      source: starter?.source ?? `// ${id}\nexport const helperVersion = 1;\n`,
    };
    updateScripts((cur) => ({
      entry: cur?.entry ?? id,
      modules: [...(cur?.modules ?? []), nextMod],
      ...(cur?.aux ? { aux: cur.aux } : {}),
    }));
    setSelectedIdx(modules.length);
    setValidationResult(null);
  };

  const removeModule = (idx: number) => {
    updateScripts((cur) => {
      if (!cur) return undefined;
      const target = cur.modules[idx];
      const nextModules = cur.modules.filter((_, i) => i !== idx);
      if (nextModules.length === 0) return undefined;
      const nextEntry = cur.entry === target?.id ? nextModules[0]!.id : cur.entry;
      return {
        ...cur,
        entry: nextEntry,
        modules: nextModules,
      };
    });
    setSelectedIdx((prev) => Math.max(0, prev - 1));
    setValidationResult(null);
  };

  const updateModuleAt = (
    idx: number,
    updater: (prev: NativeWorkScriptModule) => NativeWorkScriptModule
  ) => {
    updateScripts((cur) => {
      if (!cur || !cur.modules[idx]) return cur;
      const prevId = cur.modules[idx]!.id;
      const nextList = [...cur.modules];
      const updated = updater(cur.modules[idx]!);
      nextList[idx] = updated;
      const nextEntry = cur.entry === prevId ? updated.id : cur.entry;
      return { ...cur, entry: nextEntry, modules: nextList };
    });
  };

  async function runValidation() {
    if (!scripts || modules.length === 0 || validating) return;
    setValidating(true);
    setValidationResult(null);
    try {
      const res = await callEndpoint(storyEndpoints.validateWorkScripts, { scripts });
      setValidationResult(res);
    } catch (caught) {
      setValidationResult({
        ok: false,
        hooks: [],
        exports: [],
        logs: [],
        message: toUiMessage(caught, '스크립트를 검사하지 못했어요.'),
      });
    } finally {
      setValidating(false);
    }
  }

  return (
    <div className="studio-prose-block">
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          disabled={disabled || modules.length >= NATIVE_WORK_MAX_SCRIPT_MODULES}
          onClick={() => addModule()}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'새 스크립트 모듈 추가'}
        </button>
        {modules.length === 0 && (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() =>
              addModule({ id: 'main.ts', language: 'ts', source: STARTER_SCRIPT_SOURCE })
            }
          >
            <AddIcon size={16} aria-hidden="true" />
            {'스타터 스크립트(5개 훅 예시) 추가'}
          </button>
        )}
        {modules.length > 0 && (
          <button
            type="button"
            disabled={validating}
            data-testid="validate-work-scripts-btn"
            onClick={() => void runValidation()}
          >
            {validating ? '검사 중…' : '문법과 훅 검사'}
          </button>
        )}
      </div>

      {validationResult && (
        <NoticeBanner tone={validationResult.ok ? 'info' : 'error'}>
          {validationResult.ok ? (
            <div className="studio-prose-block">
              <strong>{'스크립트 구문과 모듈 연결이 정상이에요.'}</strong>
              <div className="form-actions">
                {validationResult.hooks.length > 0 ? (
                  validationResult.hooks.map((hook) => (
                    <Badge key={hook} tone="accent">
                      {hook}
                    </Badge>
                  ))
                ) : (
                  <span className="muted">
                    {
                      '감지된 표준 훅(onAction, onTurnCommitted, renderView, projectContext, renderOpening)이 아직 없어요.'
                    }
                  </span>
                )}
              </div>
              {validationResult.logs.length > 0 && (
                <p className="entity-helper-text">{`로그: ${validationResult.logs.join(' / ')}`}</p>
              )}
            </div>
          ) : (
            <div>
              <strong>
                {validationResult.moduleId
                  ? `[${validationResult.moduleId}] 검사 오류`
                  : '스크립트 검사 오류'}
              </strong>
              <p>{validationResult.message ?? validationResult.code ?? '알 수 없는 오류'}</p>
            </div>
          )}
        </NoticeBanner>
      )}

      {modules.length === 0 ? (
        <EmptyState title="등록된 작품 스크립트가 없어요">
          {
            'QuickJS-NG Wasm 샌드박스에서 실행되는 ES2023 JS 또는 Erasable TypeScript 모듈을 추가하면 0토큰 인터랙션, 턴 후처리, 동적 뷰 렌더링, Zone 5 컨텍스트 투영, 1회성 오프닝 전개를 작성할 수 있어요.'
          }
        </EmptyState>
      ) : (
        <div className="studio-prose-block">
          <div className="form-actions" role="tablist" aria-label="스크립트 모듈 목록">
            {modules.map((mod, idx) => (
              <button
                key={`script-mod-${idx}`}
                type="button"
                role="tab"
                aria-selected={idx === activeIndex}
                className={idx === activeIndex ? '' : 'secondary'}
                onClick={() => setSelectedIdx(idx)}
              >
                {mod.id === entryId ? `${mod.id} (진입)` : mod.id}
              </button>
            ))}
          </div>

          {activeModule && activeIndex >= 0 && (
            <div className="studio-writing-sheet">
              <div className="studio-field-head">
                <div className="form-actions">
                  <strong>{activeModule.id}</strong>
                  <Badge tone="neutral">
                    {inferScriptLanguage(activeModule.id, activeModule.language).toUpperCase()}
                  </Badge>
                  {activeModule.id === entryId && <Badge tone="accent">{'진입 모듈'}</Badge>}
                </div>
                <div className="form-actions">
                  {activeModule.id !== entryId && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={disabled}
                      onClick={() =>
                        updateScripts((cur) => (cur ? { ...cur, entry: activeModule.id } : cur))
                      }
                    >
                      {'진입 모듈로 지정'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled}
                    onClick={() => {
                      if (activeModule.source.trim()) setPendingDeleteIdx(activeIndex);
                      else removeModule(activeIndex);
                    }}
                  >
                    <DeleteIcon size={16} aria-hidden="true" />
                    {'모듈 삭제'}
                  </button>
                </div>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))',
                  gap: '0.75rem',
                }}
              >
                <label>
                  <span className="studio-field-label">
                    {'모듈 파일 경로 (.js, .mjs, .ts, .mts)'}
                  </span>
                  <DraftCommitInput
                    committedValue={activeModule.id}
                    disabled={disabled}
                    placeholder="main.ts"
                    maxLength={120}
                    normalize={(raw) => {
                      const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\/+/u, '');
                      if (!/^[A-Za-z0-9._/-]{1,120}\.(?:js|mjs|ts|mts)$/u.test(cleaned)) {
                        return null;
                      }
                      if (cleaned.includes('..') || cleaned.includes('//')) return null;
                      const others = new Set(
                        modules.filter((_, i) => i !== activeIndex).map((m) => m.id)
                      );
                      return uniqueModuleId(others, cleaned);
                    }}
                    onCommit={(cleaned) => {
                      updateModuleAt(activeIndex, (prev) => ({
                        ...prev,
                        id: cleaned,
                        language: inferScriptLanguage(cleaned),
                      }));
                    }}
                  />
                </label>
                <label>
                  <span className="studio-field-label">{'언어 모드'}</span>
                  <select
                    value={inferScriptLanguage(activeModule.id, activeModule.language)}
                    disabled={disabled}
                    onChange={(e) =>
                      updateModuleAt(activeIndex, (prev) => ({
                        ...prev,
                        language: e.target.value === 'ts' ? 'ts' : 'js',
                      }))
                    }
                  >
                    <option value="js">{'ES2023 JavaScript (.js)'}</option>
                    <option value="ts">{'Erasable TypeScript (.ts)'}</option>
                  </select>
                </label>
              </div>

              <label>
                <span className="studio-field-label">{'모듈 소스 코드'}</span>
                <CodeField
                  language={inferScriptLanguage(activeModule.id, activeModule.language)}
                  font="mono"
                  name={codeFieldName('views', activeIndex, 'source')}
                  aria-label={`${activeModule.id} 소스 코드`}
                  className="studio-prose-area"
                  rows={18}
                  spellCheck={false}
                  disabled={disabled}
                  data-testid="work-script-code-editor"
                  value={activeModule.source}
                  onChange={(source) =>
                    updateModuleAt(activeIndex, (prev) => ({
                      ...prev,
                      source,
                    }))
                  }
                />
              </label>
            </div>
          )}

          <div className="studio-writing-sheet">
            <h4 className="studio-field-label">{'보조 LLM 호출(ctx.askAux) 정책'}</h4>
            <p className="entity-helper-text">
              {
                'onAction과 onTurnCommitted 훅에서 보조 모델(역할별 모델의 보조 모델)을 호출해 상태나 요약 수치를 갱신할 수 있어요. 메인 집필 모델은 호출하지 않으며, 모든 호출은 사용량 기록에 투명하게 남아요.'
              }
            </p>
            <label className="ui-meta-row">
              <Switch
                checked={scripts?.aux?.enabled === true}
                disabled={disabled}
                onChange={(e) =>
                  updateScripts((cur) => {
                    if (!cur) return cur;
                    return {
                      ...cur,
                      aux: {
                        ...cur.aux,
                        enabled: e.target.checked,
                      },
                    };
                  })
                }
              />
              <span>{'이 작품의 스크립트에서 ctx.askAux 호출 허용'}</span>
            </label>
            {scripts?.aux?.enabled && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))',
                  gap: '0.75rem',
                }}
              >
                <label>
                  <span className="studio-field-label">
                    {`훅당 최대 호출 횟수 (1~${NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS})`}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS}
                    disabled={disabled}
                    value={scripts.aux.maxCallsPerHook ?? NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (!Number.isFinite(val)) return;
                      updateScripts((cur) =>
                        cur
                          ? {
                              ...cur,
                              aux: {
                                ...cur.aux,
                                enabled: true,
                                maxCallsPerHook: Math.min(
                                  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS,
                                  Math.max(1, Math.round(val))
                                ),
                              },
                            }
                          : cur
                      );
                    }}
                  />
                </label>
                <label>
                  <span className="studio-field-label">
                    {`호출당 최대 출력 토큰 (64~${NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS})`}
                  </span>
                  <input
                    type="number"
                    min={64}
                    max={NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS}
                    step={64}
                    disabled={disabled}
                    value={
                      scripts.aux.maxOutputTokens ??
                      NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS
                    }
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (!Number.isFinite(val)) return;
                      updateScripts((cur) =>
                        cur
                          ? {
                              ...cur,
                              aux: {
                                ...cur.aux,
                                enabled: true,
                                maxOutputTokens: Math.min(
                                  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS,
                                  Math.max(64, Math.round(val))
                                ),
                              },
                            }
                          : cur
                      );
                    }}
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      )}

      <details className="studio-writing-sheet">
        <summary className="studio-field-label">{'공식 스크립트 API 타입 정의 (.d.ts)'}</summary>
        <div className="form-actions" style={{ marginTop: '0.5rem' }}>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              void navigator.clipboard
                ?.writeText(UIMORI_WORK_SCRIPT_DTS)
                .then(() => {
                  setCopiedDts(true);
                  setTimeout(() => setCopiedDts(false), 1800);
                })
                .catch(() => {});
            }}
          >
            {copiedDts ? '복사됨' : '.d.ts 전체 복사'}
          </button>
        </div>
        <pre
          style={{
            marginTop: '0.5rem',
            maxHeight: '22rem',
            overflow: 'auto',
            fontFamily: 'var(--font-mono)',
            fontSize: 'var(--font-small)',
            whiteSpace: 'pre',
          }}
        >
          {UIMORI_WORK_SCRIPT_DTS}
        </pre>
      </details>

      <ConfirmDialog
        open={pendingDeleteIdx !== null}
        title="스크립트 모듈 삭제"
        body={`'${pendingDeleteIdx !== null ? (modules[pendingDeleteIdx]?.id ?? '모듈') : '모듈'}' 모듈을 삭제할까요? 저장 전에는 편집 취소로 되돌릴 수 있어요.`}
        action="모듈 삭제"
        onCancel={() => setPendingDeleteIdx(null)}
        onConfirm={() => {
          if (pendingDeleteIdx !== null) removeModule(pendingDeleteIdx);
          setPendingDeleteIdx(null);
        }}
      />
    </div>
  );
}
