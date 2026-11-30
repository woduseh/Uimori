import { useQuery, useQueryClient } from '@tanstack/react-query';
import { tryParseJson } from './json.js';
import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveButton } from './SaveButton.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatVariableState } from '../core/chat-variables.js';
import type { PromptControl } from '../core/risu-prompt.js';
import {
  groupTemplateVariablesByDeclaration,
  parseTemplateVariableToggleCatalog,
  templateVariableGroupId,
  templateVariableGroupTitle,
  type TemplateVariableOrigin,
  type TemplateVariableToggleCatalog,
} from '../core/template-variables.js';
import { chatSettingsEndpoints as endpoints } from '#contracts';
import { ApiError, callEndpoint, definiteRejection } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { Switch } from './BooleanControls.js';
import { SegmentedControl } from './SegmentedControl.js';
import { SearchIcon, ResetIcon } from './ui-icons.js';
import './chat-variables.css';
import { readOptionalJson } from './optional-storage.js';
import { storageKeys } from './storage-keys.js';
import { useAction } from './useAction.js';

type VariableView = ChatVariableState & {
  defaults: Record<string, string>;
  resolved: Record<string, string>;
  origins?: Record<string, TemplateVariableOrigin>;
  toggleDeclarations?: Record<string, string>;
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
  const queryClient = useQueryClient();
  const storageKey = storageKeys.chatVariableDraft(chatId);
  const [draft, setDraft] = useState<Draft | null>(() => readDraft(storageKey));
  const [notice, setNotice] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const [query, setQuery] = useState('');
  const [newKey, setNewKey] = useState('');
  const [toggledSubgroups, setToggledSubgroups] = useState<Record<string, boolean>>({});
  const saveAction = useAction({ fallbackError: '저장 결과를 확인하지 못했어요.' });
  const { busy } = saveAction;

  const variablesQuery = useQuery<VariableView>({
    queryKey: queryKeys.chatVariables(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(endpoints.readVariables, { chatId }, signal) as Promise<VariableView>,
    enabled: active,
  });
  const view = variablesQuery.data ?? null;
  const loading = variablesQuery.isPending || (variablesQuery.isFetching && !view);
  const readError = variablesQuery.error
    ? toUiMessage(variablesQuery.error, '채팅 변수를 읽지 못했어요.')
    : null;
  const error = saveAction.error ?? readError;
  const readFailed = !saveAction.error && readError !== null;
  const setError = (next: string | null) => {
    if (next === null) saveAction.reset();
    else saveAction.fail(next);
  };
  const setView = (next: VariableView) => {
    queryClient.setQueryData(queryKeys.chatVariables(chatId), next);
  };
  const { reset: resetSaveError } = saveAction;
  const load = useCallback(async () => {
    resetSaveError();
    await variablesQuery.refetch();
  }, [resetSaveError, variablesQuery.refetch]);
  const prevRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (prevRefreshKey.current === refreshKey) return;
    prevRefreshKey.current = refreshKey;
    if (active)
      void queryClient.invalidateQueries(
        { queryKey: queryKeys.chatVariables(chatId) },
        { cancelRefetch: false }
      );
  }, [active, chatId, refreshKey, queryClient]);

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
    if (!view || !draft || saveAction.isRunning()) return;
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
    const pendingDraft = { ...draft, pending: body };
    await saveAction.run(async () => {
      setNotice(null);
      try {
        rememberDraft(storageKey, pendingDraft);
        setDraft(pendingDraft);
      } catch {
        saveAction.fail('저장 요청을 보관하지 못했어요.');
        return;
      }
      try {
        const saved = (await callEndpoint(endpoints.writeVariables, {
          chatId,
          ...body,
        })) as VariableView;
        if (!saveAction.isMounted()) return;
        setView(saved);
        setDraft(null);
        try {
          rememberDraft(storageKey, null);
        } catch {}
        setNotice('채팅 변수를 저장했어요. 다음 생성부터 적용해요.');
        onChange?.();
      } catch (cause) {
        if (!saveAction.isMounted()) return;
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
        if (cause instanceof ApiError && cause.status === 409) {
          await load();
          return;
        }
        throw cause;
      }
    });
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
  const toggleCatalogs = useMemo(() => {
    const map = new Map<string, TemplateVariableToggleCatalog>();
    for (const [groupId, declaration] of Object.entries(view?.toggleDeclarations ?? {})) {
      const catalog = parseTemplateVariableToggleCatalog(declaration);
      if (catalog.byKey.size > 0) map.set(groupId, catalog);
    }
    return map;
  }, [view?.toggleDeclarations]);

  const resolveKeyGroup = (key: string): { id: string; control?: PromptControl } => {
    const origin = view?.origins?.[key];
    if (origin) {
      const id = templateVariableGroupId(origin);
      return { id, control: toggleCatalogs.get(id)?.byKey.get(key) };
    }
    for (const [groupId, catalog] of toggleCatalogs) {
      const control = catalog.byKey.get(key);
      if (control) return { id: groupId, control };
    }
    return { id: 'chat' };
  };

  const keys = [
    ...new Set([...Object.keys(view?.defaults ?? {}), ...Object.keys(overrides ?? {})]),
  ];
  const trimmedQuery = query.trim().toLocaleLowerCase();
  const visibleKeys = keys.filter((key) => {
    if (!trimmedQuery) return true;
    const { control } = resolveKeyGroup(key);
    return (
      key.toLocaleLowerCase().includes(trimmedQuery) ||
      Boolean(control?.label.toLocaleLowerCase().includes(trimmedQuery)) ||
      Boolean(control?.group?.toLocaleLowerCase().includes(trimmedQuery)) ||
      Boolean(control?.description?.toLocaleLowerCase().includes(trimmedQuery))
    );
  });
  const groups: { id: string; title: string; keys: string[] }[] = [];
  for (const key of visibleKeys) {
    const { id } = resolveKeyGroup(key);
    const title = templateVariableGroupTitle(id);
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

  const renderPlainRow = (key: string) => {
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
  };

  const renderControlField = (key: string, control: PromptControl) => {
    const overridden = Object.hasOwn(overrides ?? {}, key);
    const currentValue = overridden ? (overrides![key] ?? '') : (view?.defaults[key] ?? '');
    const resetButton = (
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
    );
    const meta = (
      <span className="chat-variable-control-meta">
        <span className="chat-variable-badge" data-overridden={String(overridden)}>
          {overridden ? '이 채팅에서 바꿈' : '기본값'}
        </span>
        <code className="chat-variable-code">{key}</code>
      </span>
    );

    if (control.input === 'switch' && (currentValue === '0' || currentValue === '1')) {
      return (
        <div className="chat-variable-control-switch" key={key}>
          <div className="chat-variable-control-switch-copy">
            <div className="chat-variable-control-head">
              <span className="chat-variable-control-label">{control.label}</span>
              {meta}
            </div>
            {control.description && <p className="chat-variable-caption">{control.description}</p>}
          </div>
          <div className="chat-variable-control-switch-actions">
            <Switch
              aria-label={control.label}
              checked={currentValue === '1'}
              disabled={locked}
              onChange={(event) => changeValue(key, event.target.checked ? '1' : '0')}
            />
            {resetButton}
          </div>
        </div>
      );
    }

    const validOptions =
      control.type === 'select'
        ? (control.options ?? []).filter((option) => option.value !== null)
        : [];
    const matchesSelect =
      control.type === 'select' &&
      validOptions.some((option) => String(option.value) === currentValue);

    return (
      <div className="chat-variable-control" key={key}>
        <div className="chat-variable-control-head">
          <span className="chat-variable-control-label">{control.label}</span>
          {meta}
        </div>
        <div className="chat-variable-control-input">
          {matchesSelect ? (
            <select
              aria-label={control.label}
              value={currentValue}
              disabled={locked}
              onChange={(event) => changeValue(key, event.target.value)}
            >
              {validOptions.map((option, index) => (
                <option key={index} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
            </select>
          ) : control.input === 'textarea' ? (
            <textarea
              aria-label={control.label}
              rows={2}
              value={currentValue}
              disabled={locked}
              onChange={(event) => changeValue(key, event.target.value)}
            />
          ) : (
            <input
              type="text"
              aria-label={control.label}
              value={currentValue}
              disabled={locked}
              onChange={(event) => changeValue(key, event.target.value)}
            />
          )}
          {resetButton}
        </div>
        {control.description && <p className="chat-variable-caption">{control.description}</p>}
      </div>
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
              placeholder={'변수 이름이나 항목으로 찾기'}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <SegmentedControl<'rows' | 'json'>
            label={'변수 편집 방식'}
            value={showJson ? 'json' : 'rows'}
            disabled={Boolean(draft && !parsed)}
            options={[
              { value: 'rows', label: '행 편집' },
              { value: 'json', label: 'JSON 편집' },
            ]}
            onChange={(mode) => setRaw(mode === 'json')}
          />
        </div>
        <div hidden={showJson}>
          {groups.map((group) => {
            const layout = groupTemplateVariablesByDeclaration(
              group.keys,
              view?.toggleDeclarations?.[group.id]
            );
            return (
              <section className="chat-variable-group" key={group.id} aria-label={group.title}>
                <h3 className="chat-variable-group-title">
                  {group.title}
                  <span className="chat-variable-group-count">{group.keys.length}</span>
                </h3>
                {layout.hasControls ? (
                  <div className="chat-variable-subgroups">
                    {layout.subgroups.map((subgroup, index) => {
                      const subgroupId = `${group.id}::${subgroup.name}:${index}`;
                      const overriddenCount = subgroup.keys.filter((key) =>
                        Object.hasOwn(overrides ?? {}, key)
                      ).length;
                      const defaultOpen =
                        Boolean(trimmedQuery) ||
                        group.keys.length <= 20 ||
                        index === 0 ||
                        overriddenCount > 0;
                      const isOpen = trimmedQuery
                        ? true
                        : (toggledSubgroups[subgroupId] ?? defaultOpen);
                      return (
                        <details
                          className="chat-variable-subgroup"
                          key={subgroupId}
                          open={isOpen}
                          onToggle={(event) => {
                            if (trimmedQuery) return;
                            const next = event.currentTarget.open;
                            if (next === isOpen) return;
                            setToggledSubgroups((prev) => ({ ...prev, [subgroupId]: next }));
                          }}
                        >
                          <summary>
                            <span className="chat-variable-subgroup-name">{subgroup.name}</span>
                            <span className="chat-variable-subgroup-count">
                              {overriddenCount > 0
                                ? `${formatNumber(overriddenCount)}개 바꿈 · ${formatNumber(subgroup.keys.length)}`
                                : formatNumber(subgroup.keys.length)}
                            </span>
                          </summary>
                          <div className="chat-variable-subgroup-body">
                            {subgroup.items.map((item, itemIndex) =>
                              item.type === 'divider' ? (
                                <div
                                  className="chat-variable-divider"
                                  key={`divider:${subgroupId}:${itemIndex}`}
                                >
                                  {item.label && <span>{item.label}</span>}
                                  <hr />
                                </div>
                              ) : (
                                renderControlField(item.key, item.control)
                              )
                            )}
                          </div>
                        </details>
                      );
                    })}
                    {layout.unmatchedKeys.length > 0 &&
                      (() => {
                        const otherId = `${group.id}::__other__`;
                        const overriddenCount = layout.unmatchedKeys.filter((key) =>
                          Object.hasOwn(overrides ?? {}, key)
                        ).length;
                        const defaultOpen =
                          Boolean(trimmedQuery) || group.keys.length <= 20 || overriddenCount > 0;
                        const isOpen = trimmedQuery
                          ? true
                          : (toggledSubgroups[otherId] ?? defaultOpen);
                        return (
                          <details
                            className="chat-variable-subgroup"
                            key={otherId}
                            open={isOpen}
                            onToggle={(event) => {
                              if (trimmedQuery) return;
                              const next = event.currentTarget.open;
                              if (next === isOpen) return;
                              setToggledSubgroups((prev) => ({ ...prev, [otherId]: next }));
                            }}
                          >
                            <summary>
                              <span className="chat-variable-subgroup-name">{'기타 변수'}</span>
                              <span className="chat-variable-subgroup-count">
                                {overriddenCount > 0
                                  ? `${formatNumber(overriddenCount)}개 바꿈 · ${formatNumber(layout.unmatchedKeys.length)}`
                                  : formatNumber(layout.unmatchedKeys.length)}
                              </span>
                            </summary>
                            <div className="chat-variable-rows settings-group-body">
                              {layout.unmatchedKeys.map(renderPlainRow)}
                            </div>
                          </details>
                        );
                      })()}
                  </div>
                ) : (
                  <div className="chat-variable-rows settings-group-body">
                    {group.keys.map(renderPlainRow)}
                  </div>
                )}
              </section>
            );
          })}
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
