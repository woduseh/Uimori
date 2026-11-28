import { tryParseJson } from './json.js';
import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveButton } from './SaveButton.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatVariableState } from '../core/chat-variables.js';
import type { TemplateVariableOrigin } from '../core/template-variables.js';
import { chatSettingsEndpoints as endpoints } from '#contracts';
import { ApiError, callEndpoint, definiteRejection } from './api.js';
import { SearchIcon, ResetIcon } from './ui-icons.js';
import './chat-variables.css';
import { readOptionalJson } from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

type VariableView = ChatVariableState & {
  defaults: Record<string, string>;
  resolved: Record<string, string>;
  origins?: Record<string, TemplateVariableOrigin>;
  sourceHash: string | null;
  pending: boolean;
  variableDefaultsError?: 'TEMPLATE_VARIABLE_DEFAULTS_LIMIT';
};
type SaveBody = {
  expectedRevision: number;
  expectedSourceHash: string | null;
  idempotencyKey: string;
  values: Record<string, string>;
};
type Draft = {
  text: string;
  revision: number;
  sourceHash: string | null;
  pending?: SaveBody;
};
type Props = {
  chatId: string;
  active?: boolean;
  refreshKey?: unknown;
  onChange?: () => void;
};

const encodeValues = (values: Record<string, string>) => JSON.stringify(values, null, 2);
function stringMap(value: unknown): Record<string, string> | null {
  if (!value || Array.isArray(value) || typeof value !== 'object') return null;
  const entries = Object.entries(value);
  if (entries.some(([, item]) => typeof item !== 'string')) return null;
  return Object.fromEntries(entries) as Record<string, string>;
}
function parseValues(text: string): Record<string, string> | null {
  return stringMap(tryParseJson(text, null));
}
function readDraft(key: string): Draft | null {
  const value = readOptionalJson('session', key, null) as Partial<Draft> | null;
  if (
    !value ||
    typeof value.text !== 'string' ||
    !Number.isSafeInteger(value.revision) ||
    !(value.sourceHash === null || typeof value.sourceHash === 'string')
  )
    return null;
  const draft: Draft = {
    text: value.text,
    revision: value.revision as number,
    sourceHash: value.sourceHash,
  };
  const pending = value.pending;
  const pendingValues = pending && stringMap(pending.values);
  const draftValues = parseValues(value.text);
  if (
    pending &&
    typeof pending.idempotencyKey === 'string' &&
    Number.isSafeInteger(pending.expectedRevision) &&
    (pending.expectedSourceHash === null || typeof pending.expectedSourceHash === 'string') &&
    pendingValues &&
    draftValues &&
    JSON.stringify(pendingValues) === JSON.stringify(draftValues)
  )
    draft.pending = pending;
  return draft;
}
function rememberDraft(key: string, value: Draft | null) {
  if (typeof sessionStorage === 'undefined') throw new Error('SESSION_STORAGE_UNAVAILABLE');
  if (value) sessionStorage.setItem(key, JSON.stringify(value));
  else sessionStorage.removeItem(key);
}

export function ChatVariables({ chatId, active = true, refreshKey, onChange }: Props) {
  const storageKey = storageKeys.chatVariableDraft(chatId);
  const [view, setView] = useState<VariableView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(() => readDraft(storageKey));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const [query, setQuery] = useState('');
  const [newKey, setNewKey] = useState('');
  const alive = useRef(true);
  const readEpoch = useRef(0);
  const saving = useRef(false);
  const load = useCallback(async () => {
    const epoch = ++readEpoch.current;
    setLoading(true);
    try {
      const next = (await callEndpoint(endpoints.readVariables, { chatId })) as VariableView;
      if (alive.current && readEpoch.current === epoch) {
        setView(next);
        setError(null);
        setReadFailed(false);
      }
    } catch (cause) {
      if (alive.current && readEpoch.current === epoch) {
        setError(toUiMessage(cause, '채팅 변수를 읽지 못했어요.'));
        setReadFailed(true);
      }
    } finally {
      if (alive.current && readEpoch.current === epoch) setLoading(false);
    }
  }, [chatId]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      readEpoch.current++;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Story refreshes reload server state without replacing a local draft.
  useEffect(() => {
    if (active) void load();
  }, [active, load, refreshKey]);

  function updateDraft(text: string) {
    if (!view) return;
    const next: Draft = {
      text,
      revision: draft?.revision ?? view.revision,
      sourceHash: draft ? draft.sourceHash : view.sourceHash,
      ...(draft?.pending && text === draft.text ? { pending: draft.pending } : {}),
    };
    setDraft(next);
    try {
      rememberDraft(storageKey, next);
    } catch {
      setError('입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.');
    }
    setNotice(null);
  }

  async function save() {
    if (!view || !draft || saving.current) return;
    const parsed = parseValues(draft.text);
    if (!parsed) {
      setError('키와 문자열 값으로만 이루어진 JSON 객체를 입력해 주세요.');
      return;
    }
    const conflict = draft.revision !== view.revision || draft.sourceHash !== view.sourceHash;
    if (conflict && !draft.pending) return;
    const body: SaveBody =
      draft.pending ??
      ({
        expectedRevision: draft.revision,
        expectedSourceHash: draft.sourceHash,
        idempotencyKey: crypto.randomUUID(),
        values: parsed,
      } satisfies SaveBody);
    saving.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    const pendingDraft = { ...draft, pending: body };
    try {
      rememberDraft(storageKey, pendingDraft);
      setDraft(pendingDraft);
    } catch {
      setBusy(false);
      saving.current = false;
      setError('저장 요청을 보관하지 못했어요.');
      return;
    }
    try {
      const saved = (await callEndpoint(endpoints.writeVariables, {
        chatId,
        ...body,
      })) as VariableView;
      if (!alive.current) return;
      readEpoch.current++;
      setLoading(false);
      setView(saved);
      setDraft(null);
      try {
        rememberDraft(storageKey, null);
      } catch {}
      setNotice('채팅 변수를 저장했어요. 다음 생성부터 적용해요.');
      onChange?.();
    } catch (cause) {
      if (!alive.current) return;
      setError(toUiMessage(cause, '저장 결과를 확인하지 못했어요.'));
      if (definiteRejection(cause)) {
        const rejected: Draft = {
          text: pendingDraft.text,
          revision: pendingDraft.revision,
          sourceHash: pendingDraft.sourceHash,
        };
        setDraft(rejected);
        try {
          rememberDraft(storageKey, rejected);
        } catch {}
      }
      if (cause instanceof ApiError && cause.status === 409) await load();
    } finally {
      saving.current = false;
      if (alive.current) setBusy(false);
    }
  }

  const parsed = draft ? parseValues(draft.text) : null;
  const conflict = Boolean(
    draft && view && (draft.revision !== view.revision || draft.sourceHash !== view.sourceHash)
  );
  const hasUncertainSave = Boolean(draft?.pending);
  const text = draft?.text ?? (view ? encodeValues(view.values) : '{}');
  const dirty = Boolean(draft && view && draft.text !== encodeValues(view.values));

  const overrides = draft ? parsed : (view?.values ?? {});
  const showJson = raw || Boolean(draft && !parsed);
  const locked = !view || loading || busy || Boolean(view?.pending) || hasUncertainSave;
  const keys = [
    ...new Set([...Object.keys(view?.defaults ?? {}), ...Object.keys(overrides ?? {})]),
  ];
  const visibleKeys = keys.filter((key) =>
    key.toLocaleLowerCase().includes(query.toLocaleLowerCase())
  );
  const groups: { id: string; title: string; keys: string[] }[] = [];
  for (const key of visibleKeys) {
    const origin = view?.origins?.[key];
    const id = origin
      ? origin.kind === 'preset'
        ? `preset:${origin.title}`
        : `package:${origin.role}:${origin.title}`
      : 'chat';
    const title = !origin
      ? '이 채팅에만 있는 변수'
      : origin.kind === 'preset'
        ? `프롬프트 프리셋: ${origin.title}`
        : `사용 자료: ${origin.title}`;
    const group = groups.find((item) => item.id === id);
    if (group) group.keys.push(key);
    else groups.push({ id, title, keys: [key] });
  }
  const changeValue = (key: string, value: string) => {
    if (locked || !overrides) return;
    updateDraft(encodeValues({ ...overrides, [key]: value }));
  };
  const removeOverride = (key: string) => {
    if (locked || !overrides) return;
    updateDraft(
      encodeValues(Object.fromEntries(Object.entries(overrides).filter(([name]) => name !== key)))
    );
  };

  return (
    <section className="chat-variables" aria-label={'채팅 변수 편집'}>
      {loading && (
        <LoadingState presentation="placeholder" label={'채팅 변수를 불러오는 중이에요…'} />
      )}
      {view?.pending && <p role="status">{'다른 작업에서 변수를 사용 중이에요.'}</p>}
      {view?.variableDefaultsError && (
        <p role="alert" className="error">
          {`자료 기본 변수를 적용하지 못했어요: ${'변수가 너무 많거나 값이 너무 길어요.'}`}
        </p>
      )}
      {conflict && !hasUncertainSave && (
        <div className="behavior-action-result" role="alert">
          <p>{'변수 저장본이나 현재 원문이 바뀌었어요.'}</p>
          <button
            type="button"
            className="secondary"
            disabled={!view || busy || view.pending}
            onClick={() => {
              if (!view || !draft) return;
              const next = { ...draft, revision: view.revision, sourceHash: view.sourceHash };
              setDraft(next);
              setError(null);
              try {
                rememberDraft(storageKey, next);
              } catch {
                setError('입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.');
              }
            }}
          >
            {'입력값 유지하고 계속 편집'}
          </button>
        </div>
      )}
      {hasUncertainSave && <p role="status">{'이전 저장 결과를 확인하지 못했어요.'}</p>}
      <TransientNotice content={notice} />
      {error && (
        <NoticeBanner
          tone="error"
          actions={
            readFailed ? (
              <button
                type="button"
                className="secondary"
                disabled={loading || busy}
                onClick={() => void load()}
              >
                {'다시 시도'}
              </button>
            ) : undefined
          }
        >
          {error}
        </NoticeBanner>
      )}
      <form
        className="chat-variable-editor"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="chat-variable-toolbar">
          <label className="chat-variable-search">
            <SearchIcon size={18} aria-hidden="true" />
            <input
              type="search"
              aria-label={'변수 이름으로 찾기'}
              placeholder={'변수 이름으로 찾기'}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="ghost"
            disabled={Boolean(draft && !parsed)}
            onClick={() => setRaw(!showJson)}
          >
            {showJson ? '행 편집' : 'JSON 편집'}
          </button>
        </div>
        <div hidden={showJson}>
          {groups.map((group) => (
            <section className="chat-variable-group" key={group.id} aria-label={group.title}>
              <h3 className="chat-variable-group-title">
                {group.title}
                <span className="chat-variable-group-count">{group.keys.length}</span>
              </h3>
              <div className="chat-variable-rows settings-group-body">
                {group.keys.map((key) => {
                  const overridden = Object.hasOwn(overrides ?? {}, key);
                  return (
                    <div className="chat-variable-row" key={key}>
                      <label>
                        <span className="chat-variable-identity">
                          <span className="chat-variable-key">{key}</span>
                          <span className="chat-variable-origin">
                            {overridden ? '이 채팅에서 바꿈' : '기본값'}
                          </span>
                        </span>
                        <input
                          aria-label={`${key} 문자열 값`}
                          value={overridden ? overrides![key] : (view?.defaults[key] ?? '')}
                          disabled={locked}
                          onChange={(event) => changeValue(key, event.target.value)}
                        />
                      </label>
                      <button
                        type="button"
                        className="ghost chat-variable-reset"
                        title={`${key} 재정의 해제`}
                        disabled={locked || !overridden}
                        aria-label={`${key} 재정의 해제`}
                        onClick={() => removeOverride(key)}
                      >
                        <ResetIcon size={18} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
          {!loading && view && !visibleKeys.length && (
            <p className="muted">{query ? '일치하는 변수가 없어요.' : '현재 변수가 없어요.'}</p>
          )}
          <details className="chat-variable-add">
            <summary>{'변수 추가'}</summary>
            <div className="chat-variable-toolbar">
              <label>
                {'새 변수 이름'}
                <input
                  value={newKey}
                  disabled={locked}
                  onChange={(event) => setNewKey(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="secondary"
                disabled={locked || !newKey.trim() || keys.includes(newKey.trim())}
                onClick={() => {
                  changeValue(newKey.trim(), '');
                  setNewKey('');
                }}
              >
                {'빈 값으로 추가'}
              </button>
            </div>
          </details>
        </div>
        <div hidden={!showJson}>
          <label>
            {'채팅 변수 재정의 (JSON)'}
            <textarea
              aria-label={'채팅 변수 재정의 (JSON)'}
              rows={6}
              spellCheck={false}
              value={text}
              disabled={!view || loading || busy || Boolean(view?.pending) || hasUncertainSave}
              onChange={(event) => {
                setRaw(true);
                updateDraft(event.target.value);
              }}
            />
          </label>
        </div>
        {draft && !parsed && (
          <small className="error">{'키와 문자열 값으로만 이루어진 JSON 객체여야 해요.'}</small>
        )}
        <div className={`form-actions${hasUncertainSave ? ' chat-variable-recovery-actions' : ''}`}>
          <button
            type="button"
            className="secondary"
            disabled={!view || busy || hasUncertainSave || !dirty}
            onClick={() => {
              if (!view) return;
              setDraft(null);
              try {
                rememberDraft(storageKey, null);
              } catch {}
              setError(null);
              setNotice('서버에 저장된 값으로 되돌렸어요.');
            }}
          >
            <ResetIcon size={16} aria-hidden="true" /> {'서버 값으로 되돌리기'}
          </button>

          <SaveButton
            type="submit"
            label={hasUncertainSave ? '저장 결과 확인' : '채팅 변수 저장'}
            text={hasUncertainSave ? '저장 결과 확인' : '저장'}
            aria-busy={busy}
            disabled={
              !view ||
              (loading && !hasUncertainSave) ||
              busy ||
              !parsed ||
              (!hasUncertainSave && (!dirty || conflict || view.pending))
            }
          />
        </div>
      </form>
      {view && (
        <div className="chat-variable-readbacks">
          <details>
            <summary>
              {`현재 적용값 ${formatNumber(Number(Object.keys(view.resolved).length))}개`}
            </summary>
            <pre>{encodeValues(view.resolved)}</pre>
          </details>
          <details>
            <summary>
              {`자료 기본값 ${formatNumber(Number(Object.keys(view.defaults).length))}개`}
            </summary>
            <pre>{encodeValues(view.defaults)}</pre>
          </details>
        </div>
      )}
    </section>
  );
}
