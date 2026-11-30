import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { TransientNotice } from './TransientNotice.js';
import {
  promptControls,
  reconcilePromptValues,
  type PromptControl,
  type RisuPrompt,
  type PromptValue,
} from '../core/risu-prompt.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatOptionConflict, ChatOptionState } from '../core/chat-options.js';
import { chatSettingsEndpoints as endpoints, type EndpointInput } from '#contracts';
import { ApiError, callEndpoint, definiteRejection } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { PromptControlFields } from './PromptControlFields.js';
import { PromptOptionGroup } from './PromptOptionGroup.js';
import { SaveButton } from './SaveButton.js';
import { SegmentedControl } from './SegmentedControl.js';
import { IconButton } from './IconButton.js';
import { EditIcon, ResetIcon } from './ui-icons.js';
import {
  editOptionDraft,
  optionDraftValues,
  reviewOptionDraft,
  type OptionDraft,
  type OptionScope,
} from './chat-option-draft.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { useAction } from './useAction.js';
const conflictMessages = {
  fixed_definition_changed:
    '프롬프트 소속이나 옵션 정의가 바뀌어 이전 채팅 고정값을 적용하지 않아요. 현재 정의로 다시 저장해 주세요.',
  pending_definition_changed:
    '다음 요청 옵션의 프롬프트 정의가 바뀌었어요. 선택을 취소하고 다시 지정해 주세요.',
} satisfies Record<ChatOptionConflict, string>;

type Values = Record<string, PromptValue>;
type Props = {
  chatId: string;
  active: boolean;
  disabled: boolean;
  workspaceRevision?: number;
  promptRevision?: string;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
};
type Operation =
  | { kind: 'fixed'; input: EndpointInput<typeof endpoints.fixOptions> }
  | { kind: 'oneoff'; input: EndpointInput<typeof endpoints.stageOptions> }
  | { kind: 'cancel'; input: EndpointInput<typeof endpoints.cancelStagedOptions> };
const send = (operation: Operation) =>
  operation.kind === 'fixed'
    ? callEndpoint(endpoints.fixOptions, operation.input)
    : operation.kind === 'oneoff'
      ? callEndpoint(endpoints.stageOptions, operation.input)
      : callEndpoint(endpoints.cancelStagedOptions, operation.input);
const sameValues = (left: Values, right: Values) => {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
  );
};
export function ChatOptionSettings(props: Props) {
  const queryClient = useQueryClient();
  const [base, setBase] = useState<ChatOptionState | null>(null);
  const [latest, setLatest] = useState<ChatOptionState | null>(null);
  const [draft, setDraft] = useState<OptionDraft>({});
  const [scope, setScope] = useState<OptionScope>('fixed');
  const [clearingFixed, setClearingFixed] = useState(false);
  const { fixed, oneoff } = base ? optionDraftValues(base, draft) : { fixed: {}, oneoff: {} };
  const action = useAction();
  const { busy, error, isRunning } = action;
  const [message, setMessage] = useState<string | null>(null);
  const [completion, setCompletion] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [uncertain, setUncertain] = useState<Operation | null>(null);
  const loadedPromptRevision = useRef(props.promptRevision);
  const fixedDirty = !!base && !sameValues(fixed, base.fixedValues);
  const scopedDirty = scope === 'fixed' ? fixedDirty : Object.keys(oneoff).length > 0;
  const dirty = Object.keys(draft).length > 0 || !!uncertain;
  const current = useRef({ base, draft, dirty });
  current.current = { base, draft, dirty };

  const optionsQuery = useQuery<ChatOptionState>({
    queryKey: queryKeys.chatOptions(props.chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        endpoints.readOptions,
        { chatId: props.chatId },
        signal
      ) as Promise<ChatOptionState>,
    enabled: props.active && !props.disabled,
  });
  const loading = optionsQuery.isFetching;
  const readError = optionsQuery.error ? toUiMessage(optionsQuery.error) : null;

  const refresh = useCallback(async () => {
    if (isRunning()) return;
    await optionsQuery.refetch();
  }, [isRunning, optionsQuery.refetch]);

  useEffect(() => {
    const state = optionsQuery.data;
    if (!state || isRunning()) return;
    const draftState = current.current;
    setLatest(state);
    if (!draftState.base || !draftState.dirty) {
      setBase(state);
      setDraft({});
      setConflict(false);
    } else if (
      state.revision !== draftState.base.revision ||
      state.workspaceRevision !== draftState.base.workspaceRevision ||
      state.binding.owner !== draftState.base.binding.owner ||
      state.binding.definitionHash !== draftState.base.binding.definitionHash
    ) {
      setConflict(true);
    }
  }, [isRunning, optionsQuery.data]);

  useEffect(() => {
    if (
      props.active &&
      !props.disabled &&
      ((props.workspaceRevision !== undefined &&
        props.workspaceRevision !== current.current.base?.workspaceRevision) ||
        props.promptRevision !== loadedPromptRevision.current)
    ) {
      loadedPromptRevision.current = props.promptRevision;
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatOptions(props.chatId) });
    }
  }, [
    props.active,
    props.disabled,
    props.chatId,
    props.workspaceRevision,
    props.promptRevision,
    queryClient,
  ]);
  useEffect(() => {
    props.onDirtyChange(dirty);
    return () => props.onDirtyChange(false);
  }, [dirty, props.onDirtyChange]);
  useEffect(() => {
    props.onBusyChange(busy);
    return () => props.onBusyChange(false);
  }, [busy, props.onBusyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);
  async function execute(operation: Operation) {
    if (props.disabled) return;
    await action.run(
      async () => {
        setCompletion(null);
        const accepted = (await send(operation)) as ChatOptionState;
        queryClient.setQueryData(queryKeys.chatOptions(props.chatId), accepted);
        setBase(accepted);
        setLatest(accepted);
        if (operation.kind !== 'cancel') setDraft({});
        setConflict(false);
        setUncertain(null);
        setMessage(null);
        setCompletion(
          {
            fixed: '이 채팅의 고정 옵션을 저장했어요.',
            oneoff: '다음 생성에 한 번 사용할 옵션을 예약했어요.',
            cancel: '다음 생성의 옵션 예약을 취소했어요.',
          }[operation.kind]
        );
        dispatchEvent(new Event('chat-options-changed'));
      },
      {
        formatError: (caught) => {
          const unresolved = !!uncertain || !definiteRejection(caught);
          return unresolved
            ? '반영 여부를 확인하지 못했어요. 같은 요청으로 다시 확인해 주세요.'
            : `${toUiMessage(caught)}`;
        },
        onError: (_message, caught) => {
          const unresolved = !!uncertain || !definiteRejection(caught);
          setUncertain(unresolved ? operation : null);
          if (!unresolved && caught instanceof ApiError && caught.status === 409) {
            setConflict(true);
            setSaveConflict(true);
          }
        },
      }
    );
  }
  function submit(
    operation: { kind: 'fixed' | 'oneoff'; values: Values } | { kind: 'cancel'; pendingId: string }
  ) {
    if (!base || uncertain || loading) return;
    if (conflict) {
      setSaveConflict(true);
      return;
    }
    const request = {
      chatId: props.chatId,
      expectedRevision: base.revision,
      operationId: crypto.randomUUID(),
    };
    void execute(
      operation.kind === 'cancel'
        ? { kind: 'cancel', input: { ...request, pendingId: operation.pendingId } }
        : {
            kind: operation.kind,
            input: { ...request, binding: base.binding, values: operation.values },
          }
    );
  }
  if (!base)
    return (
      <div className="chat-options-body">
        <LoadingState
          presentation="placeholder"
          loading={loading}
          error={readError}
          label={'채팅 옵션을 불러오는 중이에요…'}
          onRetry={() => void refresh()}
          retryLabel={'채팅 옵션 다시 불러오기'}
        />
      </div>
    );
  const disabled = busy || props.disabled || !!uncertain;
  const blocked = disabled || loading;
  const displayState = latest ?? base;
  const fieldLabel = (id: string) =>
    (base.controls ?? promptControls(base.program)).find((control) => control.id === id)?.label ??
    id;

  return (
    <>
      <SaveConflictDialog
        open={saveConflict}
        title={'채팅 옵션 저장본 확인'}
        onClose={() => setSaveConflict(false)}
        readSaved={async () => {
          const input = current.current;
          const value = (await callEndpoint(endpoints.readOptions, {
            chatId: props.chatId,
          })) as ChatOptionState;
          const controls = value.controls ?? promptControls(value.program);
          const review = reviewOptionDraft(input.base!, input.draft, value);
          const adopt = (keepInput: boolean) => {
            queryClient.setQueryData(queryKeys.chatOptions(props.chatId), value);
            setBase(value);
            setLatest(value);
            setDraft(keepInput ? review.draft : {});
            setConflict(false);
            action.reset();
            setSaveConflict(false);
            setMessage(keepInput ? '입력을 확인한 뒤 저장하거나 예약해 주세요.' : null);
            setCompletion(keepInput ? null : '저장본을 불러왔어요.');
          };
          return () => {
            const displayReview = reviewOptionDraft(input.base!, input.draft, value);
            return {
              content: (
                <>
                  {controls.map((control) => (
                    <div className="settings-row" key={control.id}>
                      <span className="settings-row-copy">{control.label}</span>
                      <span className="settings-row-control">
                        {optionText(
                          control,
                          value.fixedValues[control.id] ?? value.globalValues[control.id]
                        )}
                      </span>
                    </div>
                  ))}
                  {displayReview.discarded.length > 0 && (
                    <section aria-label={'유지할 수 없는 입력'}>
                      <h3>{'유지할 수 없는 입력'}</h3>
                      <p>
                        {'계속 편집하면 아래 입력은 제외해요. 필요한 내용은 먼저 복사해 두세요.'}
                      </p>
                      {displayReview.discarded.map((item) => {
                        const control = (
                          input.base!.controls ?? promptControls(input.base!.program)
                        ).find((entry) => entry.id === item.id);
                        return (
                          <div className="settings-row" key={item.scope + ':' + item.id}>
                            <span className="settings-row-copy">
                              {item.label}
                              <small>{item.reason}</small>
                            </span>
                            <span className="settings-row-control">
                              {item.unset
                                ? '개별 지정 해제'
                                : control
                                  ? optionText(control, item.value)
                                  : String(item.value ?? '') || '비어 있음'}
                            </span>
                          </div>
                        );
                      })}
                    </section>
                  )}
                  <p className="muted">
                    {
                      '저장본을 불러오면 작성 중인 옵션 입력을 버려요. 이미 예약한 옵션은 취소하지 않아요.'
                    }
                  </p>
                </>
              ),
              actions: (
                <>
                  <button type="button" className="secondary" onClick={() => adopt(false)}>
                    {'초안 버리고 저장본 불러오기'}
                  </button>
                  <button type="button" className="primary" onClick={() => adopt(true)}>
                    {'입력 유지하고 계속 편집'}
                  </button>
                </>
              ),
            };
          };
        }}
      />
      <div className="chat-options-body chat-specific-options">
        <fieldset className="chat-options-fields" disabled={disabled}>
          <div className="chat-options-scope-switch">
            <SegmentedControl<OptionScope>
              label={'옵션 적용 범위'}
              fullWidth
              value={scope}
              options={[
                { value: 'fixed', label: '이 채팅 고정' },
                { value: 'oneoff', label: '다음 1회만' },
              ]}
              onChange={setScope}
            />
            <p className="chat-options-scope-hint">
              {scope === 'oneoff'
                ? '다음 한 번의 생성 요청에만 적용된 뒤 자동으로 해제돼요.'
                : '이 채팅의 모든 생성에 고정으로 적용돼요.'}
            </p>
          </div>
          <section aria-label={'창작 옵션 값'}>
            <SelectiveValues
              program={base.program}
              definitions={base.controls}
              inherited={
                scope === 'oneoff'
                  ? { ...base.globalValues, ...base.fixedValues }
                  : base.globalValues
              }
              values={scope === 'oneoff' ? oneoff : fixed}
              fixedValues={base.fixedValues}
              onChange={(values) =>
                setDraft((previous) => editOptionDraft(base, previous, scope, values))
              }
              mode={scope}
            />
          </section>
          {scope === 'fixed' &&
            (Object.keys(base.fixedValues).length > 0 || displayState.conflicts.length > 0) && (
              <button
                type="button"
                className="secondary chat-options-reset"
                disabled={blocked}
                onClick={() => setClearingFixed(true)}
              >
                {'고정 옵션 모두 해제'}
              </button>
            )}
        </fieldset>
        <ConfirmDialog
          open={clearingFixed}
          title={'고정 옵션을 모두 해제할까요?'}
          body={'이 채팅에 고정한 값이 지워지고 기본값을 따라요.'}
          action={'고정 옵션 모두 해제'}
          onCancel={() => setClearingFixed(false)}
          onConfirm={() => {
            setClearingFixed(false);
            submit({ kind: 'fixed', values: {} });
          }}
        />
        {displayState.pending.length > 0 && (
          <section aria-label={'1회 옵션 예약'} className="chat-options-pending">
            <h3>{'1회 옵션 예약'}</h3>
            {displayState.pending.map((item) => (
              <div key={item.id} className="chat-option-record">
                <strong>{'1회 옵션'}</strong>
                <OptionValues
                  values={item.values}
                  fieldLabel={fieldLabel}
                  controls={displayState.controls ?? promptControls(displayState.program)}
                />
                <button
                  type="button"
                  disabled={blocked}
                  onClick={() => submit({ kind: 'cancel', pendingId: item.id })}
                >
                  {'예약 취소'}
                </button>
              </div>
            ))}
          </section>
        )}
        {displayState.conflicts.map((item) => (
          <NoticeBanner tone="error" key={item}>
            {conflictMessages[item]}
          </NoticeBanner>
        ))}
        {conflict && (
          <NoticeBanner tone="error">
            {'옵션이 바뀌었어요. 변경 내용을 확인해 주세요.'}
          </NoticeBanner>
        )}
        {readError && (
          <NoticeBanner tone="error">
            {readError}
            <button
              type="button"
              disabled={busy || loading || !!uncertain}
              onClick={() => void refresh()}
            >
              {loading ? '불러오는 중…' : '다시 불러오기'}
            </button>
          </NoticeBanner>
        )}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        {message && <NoticeBanner>{message}</NoticeBanner>}
        <TransientNotice content={completion} />
        {uncertain && (
          <button
            type="button"
            disabled={busy || props.disabled}
            onClick={() => void execute(uncertain)}
          >
            {'같은 요청 다시 확인'}
          </button>
        )}
      </div>
      <footer className="chat-options-footer">
        {dirty && <small>{'저장하지 않은 옵션 초안이 있어요.'}</small>}
        <div>
          <SaveButton
            type="button"
            className="primary"
            label={scope === 'oneoff' ? '1회 옵션 예약' : '채팅 고정 옵션 저장'}
            text={scope === 'oneoff' ? '예약' : '저장'}
            aria-busy={busy}
            disabled={!scopedDirty || blocked}
            onClick={() => submit({ kind: scope, values: scope === 'oneoff' ? oneoff : fixed })}
          />
        </div>
      </footer>
    </>
  );
}

function getScopeWords() {
  return {
    fixed: {
      set: '개별 지정',
      unset: '프롬프트 기본값 따르기',
      scoped: '이 채팅 지정',
    },
    oneoff: {
      set: '다음 생성에만 적용',
      unset: '지정 해제',
      scoped: '다음 생성에만 적용',
    },
  } as const;
}

function optionText(control: PromptControl, value: PromptValue | undefined) {
  const effective = value ?? control.default ?? (control.type === 'text' ? '' : '0');
  if (typeof effective === 'boolean') return effective ? '켬' : '끔';
  const choice = control.options?.find((option) => option.value === effective);
  if (choice) return choice.label;
  return effective === '' ? '비어 있음' : String(effective);
}

function SelectiveValues({
  program,
  definitions = promptControls(program),
  inherited,
  values,
  fixedValues,
  onChange,
  mode,
}: {
  program: RisuPrompt;
  definitions?: PromptControl[];
  inherited: Values;
  values: Values;
  fixedValues: Values;
  onChange: (values: Values) => void;
  mode: 'fixed' | 'oneoff';
}) {
  const effective = { ...inherited, ...values };
  let reconciledValues: Values;
  try {
    reconciledValues = reconcilePromptValues(definitions, effective).values;
  } catch {
    return <NoticeBanner tone="error">{'옵션 표시 조건을 확인하지 못했어요.'}</NoticeBanner>;
  }
  if (definitions.length === 0)
    return <p className="muted">{'현재 프롬프트에 조정할 옵션이 없어요.'}</p>;
  const words = getScopeWords()[mode];
  const groups = new Map<string, PromptControl[]>();
  for (const control of definitions) {
    const group = control.group?.trim() ?? '';
    groups.set(group, [...(groups.get(group) ?? []), control]);
  }
  const row = (control: PromptControl) => {
    const selected = Object.hasOwn(values, control.id);
    const current = reconciledValues[control.id]!;
    const live = control.type === 'boolean' || selected;
    return (
      <div key={control.id} className="chat-option-choice" data-scoped={String(selected)}>
        {live ? (
          <div className="chat-option-value">
            <PromptControlFields
              program={program}
              definitions={definitions}
              controlIds={[control.id]}
              compact
              values={{ [control.id]: current }}
              onChange={(id, value) => onChange({ ...values, [id]: value })}
            />
          </div>
        ) : (
          <div className="chat-option-inherited">
            <span className="chat-option-name">{control.label}</span>
            <span className="chat-option-current">{optionText(control, current)}</span>
          </div>
        )}
        <div className="chat-option-scope">
          {(selected || (mode === 'oneoff' && Object.hasOwn(fixedValues, control.id))) && (
            <span className="chat-option-origin">{selected ? words.scoped : '고정 옵션'}</span>
          )}
          {(selected || !live) && (
            <IconButton
              type="button"
              className="ghost"
              icon={selected ? ResetIcon : EditIcon}
              label={`${control.label} ${selected ? words.unset : words.set}`}
              onClick={() => {
                if (selected) {
                  const next = { ...values };
                  delete next[control.id];
                  onChange(next);
                } else onChange({ ...values, [control.id]: current });
              }}
            />
          )}
        </div>
      </div>
    );
  };
  return (
    <div className="chat-selective-values">
      {[...groups].map(([group, items]) => {
        const scoped = items.filter((control) => Object.hasOwn(values, control.id)).length;
        return (
          <PromptOptionGroup
            key={group}
            identity={`chat:fixed:${group}`}
            className="chat-option-group"
            summary={
              <>
                <span className="chat-option-group-name">
                  {items[0]?.group?.trim() || '기본 설정'}
                </span>
                <span className="chat-option-group-count">
                  {scoped > 0
                    ? `${formatNumber(Number(scoped))}개 지정, 전체 ${formatNumber(Number(items.length))}개`
                    : `${formatNumber(Number(items.length))}개`}
                </span>
              </>
            }
          >
            <div className="chat-option-group-body">{items.map(row)}</div>
          </PromptOptionGroup>
        );
      })}
    </div>
  );
}

function OptionValues({
  values,
  fieldLabel,
  controls,
}: {
  values: Values;
  fieldLabel: (id: string) => string;
  controls: PromptControl[];
}) {
  return (
    <dl className="chat-option-values">
      {Object.entries(values).map(([id, value]) => {
        const control = controls.find((item) => item.id === id);
        return (
          <div key={id}>
            <dt>{fieldLabel(id)}</dt>
            <dd>{control ? optionText(control, value) : String(value ?? '') || '비어 있음'}</dd>
          </div>
        );
      })}
    </dl>
  );
}
