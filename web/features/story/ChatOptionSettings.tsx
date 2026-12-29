import { formatNumber } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  isNativeCreativeProgram,
  isNativePromptProgram,
  type MainWritingProgram,
} from '../../../core/native-creative-program.js';
import {
  nativeRisuToggleItems,
  type NativeRisuToggleItem,
} from '../../../core/risu-native-preset.js';
import {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
} from '../../../core/native-preset-controls.js';
import {
  promptControls,
  reconcilePromptValues,
  type PromptControl,
  type PromptValue,
} from '../../../core/risu-prompt.js';
import type { SavedPromptCombination } from '../../../core/product.js';
import {
  matchingPromptCombination,
  mergePromptCombinationFixedValues,
} from '../../../core/prompt-combinations.js';
import { refValue } from '../library/content-ref.js';
import { useQueryClient } from '@tanstack/react-query';
import { useChatOptions } from './useChatOptions.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatOptionConflict, ChatOptionState } from '../../../core/chat-options.js';
import { chatSettingsEndpoints as endpoints, type EndpointInput } from '#contracts';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { queryKeys } from '../../lib/query-client.js';
import { PromptControlFields } from '../library/PromptControlFields.js';
import { PromptOptionGroup } from '../library/PromptOptionGroup.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { IconButton } from '../../ui/IconButton.js';
import { EditIcon, ResetIcon } from '../../ui/ui-icons.js';
import {
  editOptionDraft,
  optionDraftValues,
  reviewOptionDraft,
  type OptionDraft,
  type OptionEditState,
  type OptionScope,
} from './chat-option-draft.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { useAction } from '../../lib/useAction.js';
const conflictMessages = {
  fixed_definition_changed:
    '프롬프트 소속이나 옵션 정의가 바뀌어 이전 채팅 고정값을 적용하지 않아요. 현재 정의로 다시 저장해 주세요.',
  pending_definition_changed:
    '다음 요청 옵션의 프롬프트 정의가 바뀌었어요. 선택을 취소하고 다시 지정해 주세요.',
} satisfies Record<ChatOptionConflict, string>;

type Values = Record<string, PromptValue>;
type RecoveredOption = { key: string; label: string; text: string; reason: string };
type Props = {
  chatId: string;
  active: boolean;
  disabled: boolean;
  combinations?: SavedPromptCombination[];
  isNativeWork?: boolean;
  workspaceRevision?: number;
  promptRevision?: string;
  onEditStateChange: (state: OptionEditState) => void;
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
  const [recovered, setRecovered] = useState<RecoveredOption[]>([]);
  const [scope, setScope] = useState<OptionScope>('fixed');
  const [clearingFixed, setClearingFixed] = useState(false);
  const { fixed, oneoff } = base ? optionDraftValues(base, draft) : { fixed: {}, oneoff: {} };
  const action = useAction();
  const { busy, error, isRunning } = action;
  const [message, setMessage] = useState<string | null>(null);
  const [completion, setCompletion] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const loadedPromptRevision = useRef(props.promptRevision);
  const fixedDirty = !!base && !sameValues(fixed, base.fixedValues);
  const scopedDirty = scope === 'fixed' ? fixedDirty : Object.keys(oneoff).length > 0;
  const dirty = Object.keys(draft).length > 0;
  const editState: OptionEditState = dirty ? 'draft' : recovered.length ? 'recovery' : 'clean';
  const current = useRef({ base, draft, dirty });
  current.current = { base, draft, dirty };

  const optionsQuery = useChatOptions(props.chatId, props.active && !props.disabled);
  const loading = optionsQuery.isPending || (optionsQuery.isFetching && !base);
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
    props.onEditStateChange(editState);
    return () => props.onEditStateChange('clean');
  }, [editState, props.onEditStateChange]);
  useEffect(() => {
    props.onBusyChange(busy);
    return () => props.onBusyChange(false);
  }, [busy, props.onBusyChange]);
  useDirtyGuard(`chat-options:${props.chatId}`, editState !== 'clean');

  async function reviewChanges(operation: Operation) {
    setConflict(true);
    const { data: saved } = await optionsQuery.refetch({ throwOnError: true });
    const input = current.current;
    if (!saved || !input.base) return;
    const review = reviewOptionDraft(input.base, input.draft, saved);
    if (review.discarded.length) {
      const controls = input.base.controls ?? promptControls(input.base.program);
      const previous = review.discarded.map(({ id, label, value, reason, unset }) => {
        const control = controls.find((entry) => entry.id === id);
        const custom =
          control?.type === 'select' && control.allowCustomText
            ? decodeSelectCustomPromptValue(value)
            : null;
        const text = unset
          ? '프롬프트 기본값 따르기'
          : (custom ?? (control ? optionText(control, value) : String(value ?? '')));
        return { key: crypto.randomUUID(), label, text, reason };
      });
      setRecovered((items) => [...items, ...previous]);
    }
    setBase(saved);
    setLatest(saved);
    setDraft(review.draft);
    setConflict(false);
    const changed =
      operation.kind === 'fixed'
        ? !sameValues(optionDraftValues(saved, review.draft).fixed, saved.fixedValues)
        : operation.kind === 'oneoff' && Object.keys(review.draft).length > 0;
    setMessage(
      changed
        ? '최신 설정에 맞춰 초안을 정리했어요. 남은 값을 확인하고 다시 저장해 주세요.'
        : '다른 곳에서 바뀐 최신 옵션을 불러왔어요.'
    );
  }
  async function execute(operation: Operation) {
    if (props.disabled) return;
    await action.run(
      async () => {
        setCompletion(null);
        setMessage(null);
        let accepted: ChatOptionState;
        try {
          accepted = (await send(operation)) as ChatOptionState;
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 409)) throw cause;
          return reviewChanges(operation);
        }
        queryClient.setQueryData(queryKeys.chatOptions(props.chatId), accepted);
        setBase(accepted);
        setLatest(accepted);
        if (operation.kind !== 'cancel') setDraft({});
        setConflict(false);
        setCompletion(
          {
            fixed: '이 채팅의 고정 옵션을 저장했어요.',
            oneoff: '다음 생성에 한 번 사용할 옵션을 예약했어요.',
            cancel: '다음 생성의 옵션 예약을 취소했어요.',
          }[operation.kind]
        );
        void queryClient.invalidateQueries({ queryKey: queryKeys.chatOptionsPrefix });
      },
      {
        formatError: (caught) =>
          toUiMessage(caught, '옵션을 저장하지 못했어요. 다시 시도해 주세요.'),
      }
    );
  }
  function submit(
    operation: { kind: 'fixed' | 'oneoff'; values: Values } | { kind: 'cancel'; pendingId: string }
  ) {
    if (!base || loading) return;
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
  const disabled = busy || props.disabled;
  const blocked = disabled || loading;
  const displayState = latest ?? base;
  const fieldLabel = (id: string) =>
    (base.controls ?? promptControls(base.program)).find((control) => control.id === id)?.label ??
    id;

  const legacyPresetWithNativeWork =
    Boolean(props.isNativeWork) && !isNativeCreativeProgram(base.program);
  const combinations = props.combinations ?? [];
  const promptControlIds = new Set(promptControls(base.program).map((control) => control.id));
  const hasPromptFixedOverrides = Object.keys(fixed).some((id) => promptControlIds.has(id));
  const matchedCombination = combinations.length
    ? matchingPromptCombination(combinations, base.program, { ...base.globalValues, ...fixed })
    : null;
  const comboValue = matchedCombination
    ? refValue(matchedCombination)
    : hasPromptFixedOverrides
      ? 'custom'
      : 'default';

  return (
    <>
      <div className="chat-options-body chat-specific-options">
        {recovered.length > 0 && (
          <section className="chat-option-record" aria-label="적용하지 못한 옵션 초안">
            <h3>적용하지 못한 옵션 초안</h3>
            <div role="alert">이전 입력은 저장되지 않아요. 필요한 내용은 복사해 두세요.</div>
            {recovered.map((item) => (
              <label key={item.key}>
                <strong>{item.label}</strong> {item.reason}
                <textarea
                  aria-label={`${item.label} 이전 입력`}
                  readOnly
                  rows={2}
                  value={item.text}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
            ))}
            <button type="button" onClick={() => setRecovered([])}>
              이전 입력 지우기
            </button>
          </section>
        )}
        {legacyPresetWithNativeWork && (
          <p className="muted" data-testid="chat-options-legacy-preset-notice">
            {'Risu 프리셋에서는 작품의 집필 설정이 일부만 반영돼요.'}
          </p>
        )}
        {displayState.pending.map((item) => (
          <section key={item.id} aria-label={'1회 옵션 예약'} className="chat-option-record">
            <header>
              <h3>{'1회 옵션 예약'}</h3>
              <button
                type="button"
                disabled={blocked}
                onClick={() => submit({ kind: 'cancel', pendingId: item.id })}
              >
                {'예약 취소'}
              </button>
            </header>
            <OptionValues
              values={item.values}
              fieldLabel={fieldLabel}
              controls={displayState.controls ?? promptControls(displayState.program)}
            />
          </section>
        ))}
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
            {scope === 'fixed' && combinations.length > 0 && (
              <label className="chat-options-preset-row">
                <span>{'옵션 프리셋'}</span>
                <select
                  aria-label={'채팅 옵션 프리셋'}
                  value={comboValue}
                  disabled={blocked || conflict}
                  onChange={(event) => {
                    const chosen = event.target.value;
                    if (chosen === 'custom') return;
                    if (chosen === 'default') {
                      const nextFixed = mergePromptCombinationFixedValues(base.program, fixed, {});
                      setDraft((previous) => editOptionDraft(base, previous, 'fixed', nextFixed));
                      return;
                    }
                    const item = combinations.find((entry) => refValue(entry) === chosen);
                    if (!item) return;
                    const nextFixed = mergePromptCombinationFixedValues(
                      base.program,
                      fixed,
                      item.values
                    );
                    setDraft((previous) => editOptionDraft(base, previous, 'fixed', nextFixed));
                  }}
                >
                  <option value="default">{'기본 설정 따르기'}</option>
                  <option value="custom" disabled>
                    {'사용자 설정'}
                  </option>
                  {combinations.map((item) => (
                    <option key={refValue(item)} value={refValue(item)}>
                      {item.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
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
            <button type="button" disabled={busy || loading} onClick={() => void refresh()}>
              {loading ? '불러오는 중…' : '다시 불러오기'}
            </button>
          </NoticeBanner>
        )}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        {message && <NoticeBanner>{message}</NoticeBanner>}
        <TransientNotice content={completion} />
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
  if (control.type === 'multi') {
    const selected = decodeMultiPromptValue(effective) ?? [];
    if (selected.length === 0) return '선택 없음';
    const selectedSet = new Set(selected);
    const labels = (control.options ?? [])
      .filter((option) => typeof option.value === 'string' && selectedSet.has(option.value))
      .map((option) => option.label);
    return labels.length > 0 ? labels.join(', ') : '선택 없음';
  }
  if (control.type === 'select' && control.allowCustomText) {
    const custom = decodeSelectCustomPromptValue(effective);
    if (custom !== null) return custom ? `직접 입력: ${custom}` : '비어 있음';
  }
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
  program: MainWritingProgram;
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
  if (!definitions.length) return <p className="muted">이 프롬프트에 조정할 옵션이 없어요.</p>;
  const words = getScopeWords()[mode];
  let rawItems: NativeRisuToggleItem[];
  if (isNativePromptProgram(program)) {
    rawItems = definitions.map((control): NativeRisuToggleItem => ({ type: 'control', control }));
  } else {
    const declaration = program.nativeRisuPreset.preset.customPromptTemplateToggle;
    const remaining = new Map(definitions.map((control) => [control.id, control]));
    try {
      rawItems = nativeRisuToggleItems(typeof declaration === 'string' ? declaration : '').flatMap(
        (item): NativeRisuToggleItem[] => {
          if (item.type !== 'control') return [item];
          const matched = remaining.get(item.control.id);
          if (!matched) return [];
          remaining.delete(matched.id);
          return [{ type: 'control', control: matched }];
        }
      );
      // The preset owns its captions and order. Package-only toggles follow in server order.
      for (const control of remaining.values()) rawItems.push({ type: 'control', control });
    } catch {
      rawItems = definitions.map((control): NativeRisuToggleItem => ({ type: 'control', control }));
    }
  }
  const groups = new Map<string, NativeRisuToggleItem[]>();
  for (const item of rawItems) {
    const group =
      item.type === 'control' ? (item.control.group?.trim() ?? '') : (item.group?.trim() ?? '');
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  const row = (control: PromptControl) => {
    const selected = Object.hasOwn(values, control.id);
    const current = reconciledValues[control.id]!;
    const live = control.type === 'boolean' || control.input === 'switch' || selected;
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
        const groupControls = items.filter(
          (item): item is Extract<NativeRisuToggleItem, { type: 'control' }> =>
            item.type === 'control'
        );
        if (!groupControls.length) return null;
        const scoped = groupControls.filter((item) =>
          Object.hasOwn(values, item.control.id)
        ).length;
        return (
          <PromptOptionGroup
            key={group}
            identity={`chat:${mode}:${group}`}
            className="chat-option-group"
            summary={
              <>
                <span className="chat-option-group-name">{group || '기본 설정'}</span>
                <span className="chat-option-group-count">
                  {scoped > 0
                    ? `${formatNumber(Number(scoped))}개 지정, 전체 ${formatNumber(Number(groupControls.length))}개`
                    : `${formatNumber(Number(groupControls.length))}개`}
                </span>
              </>
            }
          >
            <div className="chat-option-group-body">
              {items.map((item, index) =>
                item.type === 'control' ? (
                  row(item.control)
                ) : item.type === 'caption' ? (
                  <p className="prompt-option-caption" key={`caption:${group}:${index}`}>
                    {item.label}
                  </p>
                ) : (
                  <div
                    className="prompt-option-divider"
                    role="separator"
                    key={`divider:${group}:${index}`}
                  >
                    {item.label && <span>{item.label}</span>}
                  </div>
                )
              )}
            </div>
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
