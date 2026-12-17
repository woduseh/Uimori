import { useMemo, useState } from 'react';
import {
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  NATIVE_PRESET_TEXT_MAX,
  nativePresetControlFactoryDefault,
  type NativeCreativeProgramV1,
  type NativePresetControl,
  type NativePresetControlSlot,
} from '../../../core/native-creative-program.js';
import {
  promptControls,
  reconcilePromptValues,
  type PromptValue,
} from '../../../core/risu-prompt.js';
import type { WorkChoice } from '../../../core/work-fields.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { IconButton } from '../../ui/IconButton.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import { AddIcon, DeleteIcon, DownIcon, ResetIcon, UpIcon } from '../../ui/ui-icons.js';
import { PromptControlFields } from './PromptControlFields.js';

const CONTROL_TYPE_LABELS: Record<NativePresetControl['type'], string> = {
  select: '단일 선택',
  multi: '복수 선택',
  boolean: '스위치',
  text: '텍스트',
};

function nextControlId(prefix: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  let i = 1;
  while (taken.has(`${prefix}_${i}`)) i++;
  return `${prefix}_${i}`;
}

function createDefaultControl(
  type: NativePresetControl['type'],
  existingIds: Iterable<string>
): NativePresetControl {
  const id = nextControlId(type, existingIds);
  if (type === 'boolean') {
    return {
      id,
      type: 'boolean',
      label: '새 스위치 옵션',
      group: '사용자 설정',
      default: false,
      intent: '이 옵션이 켜져 있을 때 반영할 지침을 적어 주세요.',
    };
  }
  if (type === 'select') {
    return {
      id,
      type: 'select',
      label: '새 선택 옵션',
      group: '사용자 설정',
      default: 'auto',
      options: [
        { id: 'auto', label: '자동' },
        { id: 'option_1', label: '옵션 1', intent: '선택 시 반영할 집필 지침을 적어 주세요.' },
      ],
    };
  }
  if (type === 'multi') {
    return {
      id,
      type: 'multi',
      label: '새 복수 선택 옵션',
      group: '사용자 설정',
      options: [
        { id: 'item_1', label: '요소 1', intent: '첫 번째 요소의 집필 지침을 적어 주세요.' },
        { id: 'item_2', label: '요소 2', intent: '두 번째 요소의 집필 지침을 적어 주세요.' },
      ],
    };
  }
  return {
    id,
    type: 'text',
    label: '새 텍스트 옵션',
    group: '사용자 설정',
    multiline: true,
    placeholder: '자유롭게 입력할 내용을 안내해 주세요',
  };
}

function sanitizeOptional(raw: string): string | undefined {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function withOptionalText<T extends NativePresetControl>(
  control: T,
  key: 'group' | 'description' | 'heading' | 'template',
  raw: string
): T {
  const next = { ...control } as Record<string, unknown>;
  const cleaned = sanitizeOptional(raw);
  if (cleaned !== undefined) next[key] = cleaned;
  else delete next[key];
  return next as T;
}

export function NativePresetControlsEditor({
  program,
  values,
  onChangeProgram,
  onValuesChange,
}: {
  program: NativeCreativeProgramV1;
  values?: Record<string, PromptValue>;
  onChangeProgram: (program: NativeCreativeProgramV1) => void;
  onValuesChange?: (values: Record<string, PromptValue>) => void;
}) {
  const controls = program.controls ?? [];
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const resolvedValues = useMemo(() => {
    const defs = promptControls(program);
    const merged = { ...(program.defaultControlValues ?? {}), ...(values ?? {}) };
    return reconcilePromptValues(defs, merged).values;
  }, [program, values]);

  const factoryDefaults = useMemo(() => {
    const out: Record<string, PromptValue> = {};
    for (const control of controls) {
      out[control.id] = nativePresetControlFactoryDefault(control);
    }
    return out;
  }, [controls]);

  const hasNonFactoryDefault = useMemo(
    () =>
      Boolean(program.defaultControlValues && Object.keys(program.defaultControlValues).length) ||
      controls.some((control) => resolvedValues[control.id] !== factoryDefaults[control.id]),
    [program.defaultControlValues, controls, resolvedValues, factoryDefaults]
  );

  function commitControls(nextControls: NativePresetControl[]) {
    const nextProgram: NativeCreativeProgramV1 = { ...program };
    if (nextControls.length > 0) nextProgram.controls = nextControls;
    else delete nextProgram.controls;

    if (nextProgram.defaultControlValues) {
      const nextDefs = promptControls({
        kind: 'native-semantic',
        controls: nextControls,
      });
      const validIds = new Set(nextDefs.map((c) => c.id));
      const pruned: Record<string, PromptValue> = {};
      for (const [k, v] of Object.entries(nextProgram.defaultControlValues)) {
        if (!validIds.has(k)) continue;
        const single = nextDefs.find((c) => c.id === k);
        if (!single) continue;
        const reconciled = reconcilePromptValues([single], { [k]: v });
        if (reconciled.resetKeys.length === 0) pruned[k] = reconciled.values[k]!;
      }
      if (Object.keys(pruned).length > 0) nextProgram.defaultControlValues = pruned;
      else delete nextProgram.defaultControlValues;
    }

    onChangeProgram(nextProgram);
  }

  function updateControl(
    index: number,
    updater: (current: NativePresetControl) => NativePresetControl
  ) {
    const next = controls.map((item, idx) => (idx === index ? updater(item) : item));
    commitControls(next);
  }

  function addControl(type: NativePresetControl['type']) {
    if (controls.length >= NATIVE_PRESET_CONTROLS_MAX) return;
    const created = createDefaultControl(
      type,
      controls.map((item) => item.id)
    );
    commitControls([...controls, created]);
    setExpandedIds((prev) => new Set(prev).add(created.id));
  }

  function moveControl(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= controls.length) return;
    const next = [...controls];
    const [picked] = next.splice(index, 1);
    next.splice(target, 0, picked!);
    commitControls(next);
  }

  function deleteControl(index: number) {
    const removed = controls[index];
    const next = controls.filter((_, idx) => idx !== index);
    commitControls(next);
    if (removed) {
      setExpandedIds((prev) => {
        if (!prev.has(removed.id)) return prev;
        const copy = new Set(prev);
        copy.delete(removed.id);
        return copy;
      });
    }
  }

  function resetAllDefaults() {
    if (program.defaultControlValues) {
      const nextProgram: NativeCreativeProgramV1 = { ...program };
      delete nextProgram.defaultControlValues;
      onChangeProgram(nextProgram);
    }
    onValuesChange?.(factoryDefaults);
  }

  function handleDefaultValueChange(id: string, value: PromptValue) {
    const nextValues = { ...resolvedValues, [id]: value };
    if (onValuesChange) {
      onValuesChange(nextValues);
    } else {
      const nextOverrides: Record<string, PromptValue> = {};
      for (const control of controls) {
        const current = nextValues[control.id];
        if (current !== undefined && current !== factoryDefaults[control.id]) {
          nextOverrides[control.id] = current;
        }
      }
      const nextProgram: NativeCreativeProgramV1 = { ...program };
      if (Object.keys(nextOverrides).length > 0) nextProgram.defaultControlValues = nextOverrides;
      else delete nextProgram.defaultControlValues;
      onChangeProgram(nextProgram);
    }
  }

  function updateChoices(controlIndex: number, updater: (choices: WorkChoice[]) => WorkChoice[]) {
    updateControl(controlIndex, (current) => {
      if (current.type !== 'select' && current.type !== 'multi') return current;
      const nextOptions = updater(current.options);
      if (nextOptions.length === 0) return current;
      if (current.type === 'select') {
        const nextDefault =
          current.default && nextOptions.some((opt) => opt.id === current.default)
            ? current.default
            : nextOptions[0]!.id;
        return { ...current, options: nextOptions, default: nextDefault };
      }
      const validIds = new Set(nextOptions.map((opt) => opt.id));
      const nextDefault = current.default?.filter((id) => validIds.has(id));
      const nextMax =
        current.maxSelected !== undefined
          ? Math.min(current.maxSelected, nextOptions.length)
          : undefined;
      return {
        ...current,
        options: nextOptions,
        ...(nextDefault?.length ? { default: nextDefault } : {}),
        ...(nextMax !== undefined ? { maxSelected: nextMax } : {}),
      };
    });
  }

  return (
    <div className="native-preset-controls-editor" data-testid="native-preset-controls-editor">
      <p className="entity-helper-text">
        {
          '선언형 창작 옵션은 매 턴 동적 지시 영역(Zone 5)에만 반영되어 프리픽스 캐시를 깨뜨리지 않고, 기본 프롬프트, 옵션 프리셋, 채팅별 옵션과 그대로 연동돼요.'
        }
      </p>

      {controls.length > 0 && (
        <section
          className="native-preset-controls-section"
          data-testid="native-preset-default-values"
          aria-label={'프리셋 기본 선택값'}
        >
          <div className="native-preset-controls-head">
            <div>
              <h3>{'프리셋 기본 선택값'}</h3>
              <p className="entity-helper-text">
                {'이 프리셋을 적용했을 때 기본으로 켜질 언어, 문체, 장르, 분량 등을 미리 지정해요.'}
              </p>
            </div>
            <button
              type="button"
              className="secondary"
              data-testid="native-preset-controls-reset"
              disabled={!hasNonFactoryDefault}
              onClick={resetAllDefaults}
            >
              <ResetIcon size={16} aria-hidden="true" />
              {'기본값으로 초기화'}
            </button>
          </div>
          <PromptControlFields
            program={program}
            values={resolvedValues}
            onChange={handleDefaultValueChange}
          />
        </section>
      )}

      <section
        className="native-preset-controls-section"
        data-testid="native-preset-controls-schema"
        aria-label={'선언형 옵션 정의'}
      >
        <div className="native-preset-controls-head">
          <div className="native-preset-controls-title-row">
            <h3>{'선언형 옵션 정의'}</h3>
            <Badge tone="neutral">
              {`${formatNumber(controls.length)} / ${formatNumber(NATIVE_PRESET_CONTROLS_MAX)}`}
            </Badge>
          </div>
          <div className="native-preset-controls-add-bar">
            {(['select', 'multi', 'boolean', 'text'] as const).map((type) => (
              <button
                key={type}
                type="button"
                className="secondary"
                data-testid={`add-native-preset-control-${type}`}
                disabled={controls.length >= NATIVE_PRESET_CONTROLS_MAX}
                onClick={() => addControl(type)}
              >
                <AddIcon size={14} aria-hidden="true" />
                {CONTROL_TYPE_LABELS[type]}
              </button>
            ))}
          </div>
        </div>

        {controls.length === 0 ? (
          <EmptyState align="start" title={'아직 선언형 옵션이 없어요.'}>
            {
              '언어, 문체, 장르, 분량 같은 선택지를 추가하면 워크스페이스 옵션, 저장 옵션 조합, 채팅별 옵션 패널에서 바로 조절할 수 있어요.'
            }
          </EmptyState>
        ) : (
          <div className="native-preset-control-list">
            {controls.map((control, index) => {
              const isOpen = expandedIds.has(control.id);
              const choiceCount =
                control.type === 'select' || control.type === 'multi'
                  ? control.options.length
                  : null;
              return (
                <details
                  key={control.id}
                  className="native-preset-control-card"
                  data-testid={`native-preset-control-card-${control.id}`}
                  open={isOpen}
                  onToggle={(event) => {
                    const openNow = event.currentTarget.open;
                    setExpandedIds((prev) => {
                      const has = prev.has(control.id);
                      if (openNow === has) return prev;
                      const next = new Set(prev);
                      if (openNow) next.add(control.id);
                      else next.delete(control.id);
                      return next;
                    });
                  }}
                >
                  <summary className="native-preset-control-summary">
                    <div className="native-preset-control-summary-main">
                      <strong>{control.label}</strong>
                      <Badge tone="neutral">{CONTROL_TYPE_LABELS[control.type]}</Badge>
                      {control.group && (
                        <span className="native-preset-control-meta">{control.group}</span>
                      )}
                      {choiceCount !== null && (
                        <span className="native-preset-control-meta">
                          {`선택지 ${formatNumber(choiceCount)}개`}
                        </span>
                      )}
                    </div>
                    <div className="native-preset-control-actions">
                      <IconButton
                        icon={UpIcon}
                        size={16}
                        className="ghost"
                        label={`${control.label} 위로 이동`}
                        disabled={index === 0}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          moveControl(index, -1);
                        }}
                      />
                      <IconButton
                        icon={DownIcon}
                        size={16}
                        className="ghost"
                        label={`${control.label} 아래로 이동`}
                        disabled={index === controls.length - 1}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          moveControl(index, 1);
                        }}
                      />
                      <IconButton
                        icon={DeleteIcon}
                        size={16}
                        className="ghost"
                        label={`${control.label} 삭제`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          deleteControl(index);
                        }}
                      />
                    </div>
                  </summary>

                  <div className="native-preset-control-body">
                    <div className="native-preset-control-grid">
                      <label>
                        <span>{'표시 이름'}</span>
                        <input
                          type="text"
                          value={control.label}
                          maxLength={120}
                          onChange={(event) => {
                            const nextLabel = event.target.value;
                            if (!nextLabel.trim()) return;
                            updateControl(index, (cur) => ({ ...cur, label: nextLabel }));
                          }}
                        />
                      </label>
                      <label>
                        <span>{'그룹'}</span>
                        <input
                          type="text"
                          placeholder="예: 기본 설정, 문체와 강조"
                          value={control.group ?? ''}
                          maxLength={80}
                          onChange={(event) =>
                            updateControl(index, (cur) =>
                              withOptionalText(cur, 'group', event.target.value)
                            )
                          }
                        />
                      </label>
                      <label>
                        <span>{'배치 영역 (Zone 5)'}</span>
                        <select
                          value={control.slot ?? 'response-style'}
                          onChange={(event) => {
                            const slot = event.target.value as NativePresetControlSlot;
                            updateControl(index, (cur) => {
                              const next = { ...cur };
                              if (slot === 'reader-preference') next.slot = slot;
                              else delete next.slot;
                              return next;
                            });
                          }}
                        >
                          <option value="response-style">
                            {'응답 연출 (<active_response_controls>)'}
                          </option>
                          <option value="reader-preference">
                            {'독자 취향 (<reader_preference>)'}
                          </option>
                        </select>
                      </label>
                      <label>
                        <span>{'묶음 소제목 (선택)'}</span>
                        <input
                          type="text"
                          placeholder="예: ### Genre Influences"
                          value={control.heading ?? ''}
                          maxLength={160}
                          onChange={(event) =>
                            updateControl(index, (cur) =>
                              withOptionalText(cur, 'heading', event.target.value)
                            )
                          }
                        />
                      </label>
                    </div>

                    <label>
                      <span>{'설명 (선택)'}</span>
                      <input
                        type="text"
                        placeholder="사용자에게 보여 줄 짧은 안내 문구"
                        value={control.description ?? ''}
                        maxLength={400}
                        onChange={(event) =>
                          updateControl(index, (cur) =>
                            withOptionalText(cur, 'description', event.target.value)
                          )
                        }
                      />
                    </label>

                    {control.type === 'boolean' && (
                      <>
                        <ToggleRow
                          label={'기본 상태 켜짐'}
                          checked={control.default === true}
                          onChange={(checked) =>
                            updateControl(index, (cur) =>
                              cur.type === 'boolean' ? { ...cur, default: checked } : cur
                            )
                          }
                        />
                        <label>
                          <span>{'켜졌을 때 반영할 지시문'}</span>
                          <textarea
                            rows={2}
                            value={control.intent}
                            maxLength={1500}
                            onChange={(event) => {
                              const nextIntent = event.target.value;
                              if (!nextIntent.trim()) return;
                              updateControl(index, (cur) =>
                                cur.type === 'boolean' ? { ...cur, intent: nextIntent } : cur
                              );
                            }}
                          />
                        </label>
                      </>
                    )}

                    {control.type === 'text' && (
                      <div className="native-preset-control-stack">
                        <div className="native-preset-control-grid">
                          <label>
                            <span>{'안내 문구 (선택)'}</span>
                            <input
                              type="text"
                              value={control.placeholder ?? ''}
                              maxLength={200}
                              onChange={(event) =>
                                updateControl(index, (cur) => {
                                  if (cur.type !== 'text') return cur;
                                  const next = { ...cur };
                                  const cleaned = sanitizeOptional(event.target.value);
                                  if (cleaned) next.placeholder = cleaned;
                                  else delete next.placeholder;
                                  return next;
                                })
                              }
                            />
                          </label>
                          <label>
                            <span>{'최대 글자 수'}</span>
                            <input
                              type="number"
                              min={1}
                              max={NATIVE_PRESET_TEXT_MAX}
                              value={control.maxLength ?? 2000}
                              onChange={(event) => {
                                const parsed = Number(event.target.value);
                                if (
                                  !Number.isSafeInteger(parsed) ||
                                  parsed < 1 ||
                                  parsed > NATIVE_PRESET_TEXT_MAX
                                )
                                  return;
                                updateControl(index, (cur) =>
                                  cur.type === 'text' ? { ...cur, maxLength: parsed } : cur
                                );
                              }}
                            />
                          </label>
                        </div>
                        <ToggleRow
                          label={'여러 줄 입력 사용'}
                          checked={control.multiline === true}
                          onChange={(checked) =>
                            updateControl(index, (cur) =>
                              cur.type === 'text' ? { ...cur, multiline: checked } : cur
                            )
                          }
                        />
                        <label>
                          <span>{'출력 템플릿 (선택, {{value}} 치환)'}</span>
                          <textarea
                            rows={2}
                            placeholder="예: **Custom Genre** — {{value}}."
                            value={control.template ?? ''}
                            maxLength={2000}
                            onChange={(event) =>
                              updateControl(index, (cur) =>
                                withOptionalText(cur, 'template', event.target.value)
                              )
                            }
                          />
                        </label>
                      </div>
                    )}

                    {(control.type === 'select' || control.type === 'multi') && (
                      <div className="native-preset-control-stack">
                        {control.type === 'select' && (
                          <>
                            <div className="native-preset-control-grid">
                              <label>
                                <span>{'기본 선택지'}</span>
                                <select
                                  value={control.default ?? control.options[0]?.id ?? ''}
                                  onChange={(event) =>
                                    updateControl(index, (cur) =>
                                      cur.type === 'select'
                                        ? { ...cur, default: event.target.value }
                                        : cur
                                    )
                                  }
                                >
                                  {control.options.map((opt) => (
                                    <option key={opt.id} value={opt.id}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <ToggleRow
                                label={'직접 입력 허용'}
                                checked={control.allowCustomText === true}
                                onChange={(checked) =>
                                  updateControl(index, (cur) => {
                                    if (cur.type !== 'select') return cur;
                                    const next = { ...cur };
                                    if (checked) next.allowCustomText = true;
                                    else delete next.allowCustomText;
                                    return next;
                                  })
                                }
                              />
                            </div>
                            {control.allowCustomText && (
                              <label>
                                <span>{'직접 입력 출력 템플릿 (선택, {{value}} 치환)'}</span>
                                <textarea
                                  rows={2}
                                  placeholder="예: **Response Language — Custom: {{value}}.**"
                                  value={control.template ?? ''}
                                  maxLength={2000}
                                  onChange={(event) =>
                                    updateControl(index, (cur) =>
                                      withOptionalText(cur, 'template', event.target.value)
                                    )
                                  }
                                />
                              </label>
                            )}
                          </>
                        )}

                        <div className="native-preset-choices-head">
                          <span>{`선택지 목록 (${formatNumber(control.options.length)}개)`}</span>
                          <button
                            type="button"
                            className="secondary"
                            disabled={control.options.length >= NATIVE_PRESET_CHOICES_MAX}
                            onClick={() =>
                              updateChoices(index, (choices) => [
                                ...choices,
                                {
                                  id: nextControlId(
                                    'opt',
                                    choices.map((item) => item.id)
                                  ),
                                  label: `선택지 ${choices.length + 1}`,
                                },
                              ])
                            }
                          >
                            <AddIcon size={14} aria-hidden="true" />
                            {'선택지 추가'}
                          </button>
                        </div>

                        <div className="native-preset-choice-list">
                          {control.options.map((choice, choiceIndex) => (
                            <div key={choice.id} className="native-preset-choice-row">
                              <input
                                type="text"
                                aria-label={`${control.label} 선택지 이름 ${choiceIndex + 1}`}
                                value={choice.label}
                                maxLength={120}
                                onChange={(event) => {
                                  const nextLabel = event.target.value;
                                  if (!nextLabel.trim()) return;
                                  updateChoices(index, (choices) =>
                                    choices.map((item, idx) =>
                                      idx === choiceIndex ? { ...item, label: nextLabel } : item
                                    )
                                  );
                                }}
                              />
                              <input
                                type="text"
                                aria-label={`${control.label} 선택지 지시문 ${choiceIndex + 1}`}
                                placeholder="비워 두면 중립 기본값 (0토큰)"
                                value={choice.intent ?? ''}
                                maxLength={1500}
                                onChange={(event) => {
                                  const cleaned = sanitizeOptional(event.target.value);
                                  updateChoices(index, (choices) =>
                                    choices.map((item, idx) => {
                                      if (idx !== choiceIndex) return item;
                                      const nextItem: WorkChoice = {
                                        id: item.id,
                                        label: item.label,
                                      };
                                      if (cleaned) nextItem.intent = cleaned;
                                      return nextItem;
                                    })
                                  );
                                }}
                              />
                              <IconButton
                                icon={DeleteIcon}
                                size={16}
                                className="ghost"
                                label={`${choice.label} 선택지 삭제`}
                                disabled={control.options.length <= 1}
                                onClick={() =>
                                  updateChoices(index, (choices) =>
                                    choices.filter((_, idx) => idx !== choiceIndex)
                                  )
                                }
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
