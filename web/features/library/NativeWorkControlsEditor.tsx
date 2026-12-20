import { useRef, useState } from 'react';
import type { NativeWork } from '../../../core/native-work.js';
import {
  WORK_CUSTOM_TEXT_MAX,
  WORK_FIELDS_MAX,
  WORK_NUMBER_ABS_MAX,
  WORK_TEXT_MAX,
  WORK_UNIT_MAX,
  type WorkChoice,
  type WorkField,
} from '../../../core/work-fields.js';
import { formatNumber } from '../../lib/format.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import { AddIcon, DeleteIcon, DownIcon, ExpandIcon, UpIcon } from '../../ui/ui-icons.js';
import { cleanOptionalText, rawOptionalText } from './native-work-controls-helpers.js';
import { NativeWorkControlsPreview } from './NativeWorkControlsPreview.js';

const FIELD_TYPE_LABELS: Record<WorkField['type'], string> = {
  select: '단일 선택',
  boolean: '켜기/끄기 스위치',
  multi: '복수 선택',
  number: '숫자 / 슬라이더',
  text: '자유 텍스트',
};

function nextSafeId(prefix: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  let index = 1;
  while (taken.has(`${prefix}_${index}`)) index++;
  return `${prefix}_${index}`;
}

function createFieldOfType(
  type: WorkField['type'],
  base: { id: string; label: string; group?: string; description?: string }
): WorkField {
  if (type === 'boolean') {
    return {
      ...base,
      type: 'boolean',
      default: false,
      intent: '이 설정이 켜져 있을 때 반영할 서사 방향을 적어 주세요.',
    };
  }
  if (type === 'select') {
    return {
      ...base,
      type: 'select',
      options: [
        { id: 'default', label: '기본' },
        { id: 'alt', label: '변화', intent: '대체 서사 방향을 적어 주세요.' },
      ],
      default: 'default',
    };
  }
  if (type === 'multi') {
    return {
      ...base,
      type: 'multi',
      options: [
        { id: 'tag_1', label: '요소 1', intent: '첫 번째 분위기 의도를 적어 주세요.' },
        { id: 'tag_2', label: '요소 2', intent: '두 번째 분위기 의도를 적어 주세요.' },
      ],
    };
  }
  if (type === 'number') {
    return {
      ...base,
      type: 'number',
      min: 0,
      max: 100,
      step: 1,
      default: 50,
    };
  }
  return {
    ...base,
    type: 'text',
    placeholder: '독자가 직접 적을 내용을 안내해 주세요',
  };
}

export function NativeWorkControlsEditor({
  work,
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const controls = work.controls ?? [];
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const nextKeySeqRef = useRef(0);
  const controlKeysRef = useRef<string[]>([]);
  const choiceKeysRef = useRef<Map<string, string[]>>(new Map());

  function toggleCardCollapsed(controlKey: string) {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(controlKey)) next.delete(controlKey);
      else next.add(controlKey);
      return next;
    });
  }

  while (controlKeysRef.current.length < controls.length) {
    controlKeysRef.current.push(`ctrl-${nextKeySeqRef.current++}`);
  }
  if (controlKeysRef.current.length > controls.length) {
    const removed = controlKeysRef.current.splice(controls.length);
    for (const key of removed) choiceKeysRef.current.delete(key);
  }

  function getChoiceKeys(controlKey: string, count: number): string[] {
    let keys = choiceKeysRef.current.get(controlKey);
    if (!keys) {
      keys = [];
      choiceKeysRef.current.set(controlKey, keys);
    }
    while (keys.length < count) {
      keys.push(`opt-${nextKeySeqRef.current++}`);
    }
    if (keys.length > count) {
      keys.length = count;
    }
    return keys;
  }

  function setControls(nextControls: WorkField[]) {
    onChangeWork((current) => {
      const next: NativeWork = { ...current };
      if (nextControls.length > 0) {
        next.controls = nextControls;
      } else {
        delete next.controls;
      }
      return next;
    });
  }

  function addControl(type: WorkField['type']) {
    if (disabled || controls.length >= WORK_FIELDS_MAX) return;
    const id = nextSafeId(
      'option',
      controls.map((item) => item.id)
    );
    const created = createFieldOfType(type, {
      id,
      label: `새 옵션 ${controls.length + 1}`,
    });
    setControls([...controls, created]);
  }

  function updateControl(index: number, updater: (field: WorkField) => WorkField) {
    const previous = controls[index];
    if (!previous) return;
    const updated = updater(previous);
    const nextControls = controls.map((item, idx) => (idx === index ? updated : item));
    onChangeWork((current) => ({ ...current, controls: nextControls }));
  }

  function removeControl(index: number) {
    const [removedKey] = controlKeysRef.current.splice(index, 1);
    if (removedKey) choiceKeysRef.current.delete(removedKey);
    setControls(controls.filter((_, idx) => idx !== index));
  }

  function moveControl(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= controls.length) return;
    const [movedKey] = controlKeysRef.current.splice(index, 1);
    if (movedKey !== undefined) controlKeysRef.current.splice(target, 0, movedKey);
    const next = [...controls];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    setControls(next);
  }

  return (
    <div
      className="native-section-body studio-wide-canvas studio-controls-workbench"
      data-testid="native-work-controls-editor"
    >
      <div className="studio-controls-author">
        <div className="native-controls-header studio-controls-header">
          <div>
            <div className="studio-assets-title-row">
              <h3>{'작품 옵션 정의'}</h3>
              <span className="studio-tabular-count">
                {`${formatNumber(controls.length)} / ${formatNumber(WORK_FIELDS_MAX)}`}
              </span>
            </div>
            <p className="muted">
              {
                '선언형 옵션을 정의하면 디렉팅 보드 작품 탭과 커스텀 뷰, 스크립트에서 함께 사용해요.'
              }
            </p>
          </div>
          <div className="studio-controls-add-group" role="group" aria-label="옵션 형식 추가">
            {(['select', 'boolean', 'multi', 'number', 'text'] as const).map((type) => (
              <button
                key={type}
                type="button"
                className="studio-controls-add-btn"
                data-testid={`native-controls-add-${type}`}
                disabled={disabled || controls.length >= WORK_FIELDS_MAX}
                onClick={() => addControl(type)}
              >
                <AddIcon size={14} aria-hidden="true" />
                <span>{FIELD_TYPE_LABELS[type]}</span>
              </button>
            ))}
          </div>
        </div>

        {controls.length === 0 ? (
          <EmptyState title="선언된 작품 옵션이 없어요">
            {
              '장르, 분위기, 특별한 규칙 같은 선택지를 추가해 독자가 이야기 방향을 고를 수 있게 해 보세요.'
            }
          </EmptyState>
        ) : (
          <div className="native-controls-list">
            {controls.map((field, index) => {
              const controlKey = controlKeysRef.current[index]!;
              const collapsed = collapsedKeys.has(controlKey);
              const choiceKeys =
                field.type === 'select' || field.type === 'multi'
                  ? getChoiceKeys(controlKey, field.options.length)
                  : [];
              return (
                <article
                  key={controlKey}
                  className="native-control-card studio-control-card"
                  data-testid={`native-control-card-${field.id}`}
                  data-collapsed={collapsed ? 'true' : undefined}
                >
                  <div className="native-control-card-head">
                    <button
                      type="button"
                      className="studio-control-collapse-btn"
                      aria-expanded={!collapsed}
                      onClick={() => toggleCardCollapsed(controlKey)}
                    >
                      <ExpandIcon size={16} className="studio-control-chevron" aria-hidden="true" />
                      <strong>{field.label || field.id}</strong>
                      <span className="studio-control-type-tag">
                        {FIELD_TYPE_LABELS[field.type]}
                      </span>
                      {field.group && <span className="studio-inline-tag">{field.group}</span>}
                    </button>
                    <div className="native-control-card-actions">
                      <button
                        type="button"
                        className="ghost"
                        aria-label="위로 이동"
                        disabled={disabled || index === 0}
                        onClick={() => moveControl(index, -1)}
                      >
                        <UpIcon size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        aria-label="아래로 이동"
                        disabled={disabled || index === controls.length - 1}
                        onClick={() => moveControl(index, 1)}
                      >
                        <DownIcon size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        aria-label="옵션 삭제"
                        disabled={disabled}
                        onClick={() => removeControl(index)}
                      >
                        <DeleteIcon size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {!collapsed && (
                    <div className="studio-control-card-body">
                      <div className="native-work-grid-2">
                        <label>
                          <span>{'표시 이름'}</span>
                          <input
                            type="text"
                            maxLength={120}
                            value={field.label}
                            disabled={disabled}
                            onChange={(event) =>
                              updateControl(index, (current) => ({
                                ...current,
                                label: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <label>
                          <span>{'형식'}</span>
                          <select
                            value={field.type}
                            disabled={disabled}
                            onChange={(event) => {
                              const nextType = event.target.value as WorkField['type'];
                              if (nextType === field.type) return;
                              updateControl(index, (current) =>
                                createFieldOfType(nextType, {
                                  id: current.id,
                                  label: current.label,
                                  ...(current.group ? { group: current.group } : {}),
                                  ...(current.description
                                    ? { description: current.description }
                                    : {}),
                                })
                              );
                            }}
                          >
                            {(['select', 'boolean', 'multi', 'number', 'text'] as const).map(
                              (type) => (
                                <option key={type} value={type}>
                                  {FIELD_TYPE_LABELS[type]}
                                </option>
                              )
                            )}
                          </select>
                        </label>
                        <label>
                          <span>{'식별자 (ID)'}</span>
                          <input
                            type="text"
                            maxLength={64}
                            spellCheck={false}
                            value={field.id}
                            disabled={disabled}
                            onChange={(event) =>
                              updateControl(index, (current) => ({
                                ...current,
                                id: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <label>
                          <span>{'그룹 (선택)'}</span>
                          <input
                            type="text"
                            maxLength={80}
                            placeholder="예: 세계 설정"
                            value={field.group ?? ''}
                            disabled={disabled}
                            onChange={(event) =>
                              updateControl(index, (current) => {
                                const group = rawOptionalText(event.target.value);
                                const { group: _prev, ...rest } = current;
                                return group !== undefined
                                  ? ({ ...rest, group } as WorkField)
                                  : (rest as WorkField);
                              })
                            }
                            onBlur={(event) =>
                              updateControl(index, (current) => {
                                const group = cleanOptionalText(event.target.value);
                                const { group: _prev, ...rest } = current;
                                return group
                                  ? ({ ...rest, group } as WorkField)
                                  : (rest as WorkField);
                              })
                            }
                          />
                        </label>
                      </div>

                      <label>
                        <span>{'설명 (선택)'}</span>
                        <input
                          type="text"
                          maxLength={400}
                          placeholder="독자에게 보여 줄 짧은 안내 문구"
                          value={field.description ?? ''}
                          disabled={disabled}
                          onChange={(event) =>
                            updateControl(index, (current) => {
                              const description = rawOptionalText(event.target.value);
                              const { description: _prev, ...rest } = current;
                              return description !== undefined
                                ? ({ ...rest, description } as WorkField)
                                : (rest as WorkField);
                            })
                          }
                          onBlur={(event) =>
                            updateControl(index, (current) => {
                              const description = cleanOptionalText(event.target.value);
                              const { description: _prev, ...rest } = current;
                              return description
                                ? ({ ...rest, description } as WorkField)
                                : (rest as WorkField);
                            })
                          }
                        />
                      </label>

                      {field.type === 'boolean' && (
                        <div className="native-control-type-body">
                          <label>
                            <span>{'켜졌을 때 전달할 서사 의도'}</span>
                            <textarea
                              rows={2}
                              maxLength={600}
                              value={field.intent}
                              disabled={disabled}
                              onChange={(event) =>
                                updateControl(index, (current) =>
                                  current.type === 'boolean'
                                    ? { ...current, intent: event.target.value }
                                    : current
                                )
                              }
                            />
                          </label>
                          <ToggleRow
                            label="기본으로 켜기"
                            checked={field.default === true}
                            disabled={disabled}
                            onChange={(checked) =>
                              updateControl(index, (current) =>
                                current.type === 'boolean'
                                  ? { ...current, default: checked }
                                  : current
                              )
                            }
                          />
                        </div>
                      )}

                      {(field.type === 'select' || field.type === 'multi') && (
                        <div className="native-control-type-body">
                          <div className="native-control-options-head">
                            <span>{'선택지 목록'}</span>
                            <button
                              type="button"
                              className="secondary"
                              disabled={disabled || field.options.length >= 30}
                              onClick={() =>
                                updateControl(index, (current) => {
                                  if (current.type !== 'select' && current.type !== 'multi')
                                    return current;
                                  const optionId = nextSafeId(
                                    'choice',
                                    current.options.map((o) => o.id)
                                  );
                                  return {
                                    ...current,
                                    options: [
                                      ...current.options,
                                      {
                                        id: optionId,
                                        label: `선택지 ${current.options.length + 1}`,
                                      },
                                    ],
                                  };
                                })
                              }
                            >
                              <AddIcon size={14} aria-hidden="true" />
                              {'선택지 추가'}
                            </button>
                          </div>
                          <div className="studio-choice-columns" aria-hidden="true">
                            <span>{'ID'}</span>
                            <span>{'표시 이름'}</span>
                            <span>{'서사 의도'}</span>
                            <span />
                          </div>
                          <div className="native-control-choices">
                            {field.options.map((choice, optIdx) => (
                              <div className="native-control-choice-row" key={choiceKeys[optIdx]}>
                                <input
                                  type="text"
                                  aria-label="선택지 ID"
                                  placeholder="id"
                                  maxLength={64}
                                  value={choice.id}
                                  disabled={disabled}
                                  onChange={(event) => {
                                    const nextOptId = event.target.value;
                                    updateControl(index, (current) => {
                                      if (current.type !== 'select' && current.type !== 'multi') {
                                        return current;
                                      }
                                      const nextOptions: WorkChoice[] = current.options.map(
                                        (o, i) => (i === optIdx ? { ...o, id: nextOptId } : o)
                                      );
                                      if (current.type === 'select') {
                                        return {
                                          ...current,
                                          options: nextOptions,
                                          ...(current.default === choice.id
                                            ? { default: nextOptId }
                                            : {}),
                                        };
                                      }
                                      return {
                                        ...current,
                                        options: nextOptions,
                                        ...(current.default
                                          ? {
                                              default: current.default.map((d) =>
                                                d === choice.id ? nextOptId : d
                                              ),
                                            }
                                          : {}),
                                      };
                                    });
                                  }}
                                />
                                <input
                                  type="text"
                                  aria-label="선택지 이름"
                                  placeholder="표시 이름"
                                  maxLength={120}
                                  value={choice.label}
                                  disabled={disabled}
                                  onChange={(event) =>
                                    updateControl(index, (current) => {
                                      if (current.type !== 'select' && current.type !== 'multi') {
                                        return current;
                                      }
                                      return {
                                        ...current,
                                        options: current.options.map((o, i) =>
                                          i === optIdx ? { ...o, label: event.target.value } : o
                                        ),
                                      };
                                    })
                                  }
                                />
                                <input
                                  type="text"
                                  aria-label="서사 의도"
                                  placeholder="서사 의도 (비우면 중립, 0토큰)"
                                  maxLength={600}
                                  value={choice.intent ?? ''}
                                  disabled={disabled}
                                  onChange={(event) =>
                                    updateControl(index, (current) => {
                                      if (current.type !== 'select' && current.type !== 'multi') {
                                        return current;
                                      }
                                      const intent = rawOptionalText(event.target.value);
                                      return {
                                        ...current,
                                        options: current.options.map((o, i) => {
                                          if (i !== optIdx) return o;
                                          const { intent: _prev, ...rest } = o;
                                          return intent !== undefined ? { ...rest, intent } : rest;
                                        }),
                                      };
                                    })
                                  }
                                  onBlur={(event) =>
                                    updateControl(index, (current) => {
                                      if (current.type !== 'select' && current.type !== 'multi') {
                                        return current;
                                      }
                                      const intent = cleanOptionalText(event.target.value);
                                      return {
                                        ...current,
                                        options: current.options.map((o, i) => {
                                          if (i !== optIdx) return o;
                                          const { intent: _prev, ...rest } = o;
                                          return intent ? { ...rest, intent } : rest;
                                        }),
                                      };
                                    })
                                  }
                                />
                                <button
                                  type="button"
                                  className="ghost"
                                  aria-label="선택지 삭제"
                                  disabled={disabled || field.options.length <= 1}
                                  onClick={() => {
                                    choiceKeysRef.current.get(controlKey)?.splice(optIdx, 1);
                                    updateControl(index, (current) => {
                                      if (current.type !== 'select' && current.type !== 'multi') {
                                        return current;
                                      }
                                      const remaining = current.options.filter(
                                        (_, i) => i !== optIdx
                                      );
                                      if (current.type === 'select') {
                                        return {
                                          ...current,
                                          options: remaining,
                                          ...(current.default === choice.id
                                            ? { default: remaining[0]!.id }
                                            : {}),
                                        };
                                      }
                                      return {
                                        ...current,
                                        options: remaining,
                                        ...(current.default
                                          ? {
                                              default: current.default.filter(
                                                (d) => d !== choice.id
                                              ),
                                            }
                                          : {}),
                                        ...(current.maxSelected &&
                                        current.maxSelected > remaining.length
                                          ? { maxSelected: remaining.length }
                                          : {}),
                                      };
                                    });
                                  }}
                                >
                                  <DeleteIcon size={14} aria-hidden="true" />
                                </button>
                              </div>
                            ))}
                          </div>

                          {field.type === 'select' && (
                            <div className="native-work-grid-2">
                              <label>
                                <span>{'기본 선택지'}</span>
                                <select
                                  value={field.default ?? field.options[0]!.id}
                                  disabled={disabled}
                                  onChange={(event) =>
                                    updateControl(index, (current) =>
                                      current.type === 'select'
                                        ? { ...current, default: event.target.value }
                                        : current
                                    )
                                  }
                                >
                                  {field.options.map((choice) => (
                                    <option key={choice.id} value={choice.id}>
                                      {choice.label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <ToggleRow
                                label="직접 입력 허용"
                                checked={field.allowCustomText === true}
                                disabled={disabled}
                                onChange={(checked) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'select') return current;
                                    if (checked) return { ...current, allowCustomText: true };
                                    const {
                                      allowCustomText: _a,
                                      customPlaceholder: _p,
                                      customMaxLength: _m,
                                      ...rest
                                    } = current;
                                    return rest;
                                  })
                                }
                              />
                              {field.allowCustomText && (
                                <>
                                  <label>
                                    <span>{'직접 입력 안내 문구'}</span>
                                    <input
                                      type="text"
                                      maxLength={200}
                                      value={field.customPlaceholder ?? ''}
                                      disabled={disabled}
                                      onChange={(event) =>
                                        updateControl(index, (current) => {
                                          if (current.type !== 'select') return current;
                                          const customPlaceholder = rawOptionalText(
                                            event.target.value
                                          );
                                          const { customPlaceholder: _prev, ...rest } = current;
                                          return customPlaceholder !== undefined
                                            ? { ...rest, customPlaceholder }
                                            : rest;
                                        })
                                      }
                                      onBlur={(event) =>
                                        updateControl(index, (current) => {
                                          if (current.type !== 'select') return current;
                                          const customPlaceholder = cleanOptionalText(
                                            event.target.value
                                          );
                                          const { customPlaceholder: _prev, ...rest } = current;
                                          return customPlaceholder
                                            ? { ...rest, customPlaceholder }
                                            : rest;
                                        })
                                      }
                                    />
                                  </label>
                                  <label>
                                    <span>{'직접 입력 글자 상한'}</span>
                                    <input
                                      type="number"
                                      min={1}
                                      max={WORK_CUSTOM_TEXT_MAX}
                                      value={field.customMaxLength ?? ''}
                                      placeholder="200"
                                      disabled={disabled}
                                      onChange={(event) =>
                                        updateControl(index, (current) => {
                                          if (current.type !== 'select') return current;
                                          const parsed = Number.parseInt(event.target.value, 10);
                                          const { customMaxLength: _prev, ...rest } = current;
                                          return Number.isSafeInteger(parsed) &&
                                            parsed >= 1 &&
                                            parsed <= WORK_CUSTOM_TEXT_MAX
                                            ? { ...rest, customMaxLength: parsed }
                                            : rest;
                                        })
                                      }
                                    />
                                  </label>
                                </>
                              )}
                            </div>
                          )}

                          {field.type === 'multi' && (
                            <label>
                              <span>{'최대 선택 개수 (선택)'}</span>
                              <input
                                type="number"
                                min={1}
                                max={field.options.length}
                                value={field.maxSelected ?? ''}
                                placeholder={String(field.options.length)}
                                disabled={disabled}
                                onChange={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'multi') return current;
                                    const parsed = Number.parseInt(event.target.value, 10);
                                    const { maxSelected: _prev, ...rest } = current;
                                    if (
                                      Number.isSafeInteger(parsed) &&
                                      parsed >= 1 &&
                                      parsed <= current.options.length
                                    ) {
                                      return {
                                        ...rest,
                                        maxSelected: parsed,
                                        ...(rest.default && rest.default.length > parsed
                                          ? { default: rest.default.slice(0, parsed) }
                                          : {}),
                                      };
                                    }
                                    return rest;
                                  })
                                }
                              />
                            </label>
                          )}
                        </div>
                      )}

                      {field.type === 'number' && (
                        <div className="native-control-type-body">
                          <div className="native-work-grid-2">
                            <label>
                              <span>{'최솟값 (선택)'}</span>
                              <input
                                type="number"
                                min={-WORK_NUMBER_ABS_MAX}
                                max={WORK_NUMBER_ABS_MAX}
                                step="any"
                                value={field.min ?? ''}
                                disabled={disabled}
                                onChange={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'number') return current;
                                    const parsed = Number(event.target.value);
                                    const { min: _prev, ...rest } = current;
                                    return event.target.value.trim() !== '' &&
                                      Number.isFinite(parsed) &&
                                      Math.abs(parsed) <= WORK_NUMBER_ABS_MAX
                                      ? { ...rest, min: parsed }
                                      : rest;
                                  })
                                }
                              />
                            </label>
                            <label>
                              <span>{'최댓값 (선택)'}</span>
                              <input
                                type="number"
                                min={-WORK_NUMBER_ABS_MAX}
                                max={WORK_NUMBER_ABS_MAX}
                                step="any"
                                value={field.max ?? ''}
                                disabled={disabled}
                                onChange={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'number') return current;
                                    const parsed = Number(event.target.value);
                                    const { max: _prev, ...rest } = current;
                                    return event.target.value.trim() !== '' &&
                                      Number.isFinite(parsed) &&
                                      Math.abs(parsed) <= WORK_NUMBER_ABS_MAX
                                      ? { ...rest, max: parsed }
                                      : rest;
                                  })
                                }
                              />
                            </label>
                            <label>
                              <span>{'단위 간격 step (선택)'}</span>
                              <input
                                type="number"
                                min={0.0001}
                                max={WORK_NUMBER_ABS_MAX}
                                step="any"
                                value={field.step ?? ''}
                                disabled={disabled}
                                onChange={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'number') return current;
                                    const parsed = Number(event.target.value);
                                    const { step: _prev, ...rest } = current;
                                    return event.target.value.trim() !== '' &&
                                      Number.isFinite(parsed) &&
                                      parsed > 0 &&
                                      parsed <= WORK_NUMBER_ABS_MAX
                                      ? { ...rest, step: parsed }
                                      : rest;
                                  })
                                }
                              />
                            </label>
                            <label>
                              <span>{'기본값 (선택)'}</span>
                              <input
                                type="number"
                                min={field.min ?? -WORK_NUMBER_ABS_MAX}
                                max={field.max ?? WORK_NUMBER_ABS_MAX}
                                step={field.step ?? 'any'}
                                value={field.default ?? ''}
                                disabled={disabled}
                                onChange={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'number') return current;
                                    const parsed = Number(event.target.value);
                                    const { default: _prev, ...rest } = current;
                                    return event.target.value.trim() !== '' &&
                                      Number.isFinite(parsed) &&
                                      Math.abs(parsed) <= WORK_NUMBER_ABS_MAX
                                      ? { ...rest, default: parsed }
                                      : rest;
                                  })
                                }
                              />
                            </label>
                            <label>
                              <span>{'단위 표시 (선택)'}</span>
                              <input
                                type="text"
                                maxLength={WORK_UNIT_MAX}
                                placeholder="예: %, 일차, pt"
                                value={field.unit ?? ''}
                                disabled={disabled}
                                onChange={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'number') return current;
                                    const unit = rawOptionalText(event.target.value);
                                    const { unit: _prev, ...rest } = current;
                                    return unit !== undefined ? { ...rest, unit } : rest;
                                  })
                                }
                                onBlur={(event) =>
                                  updateControl(index, (current) => {
                                    if (current.type !== 'number') return current;
                                    const unit = cleanOptionalText(event.target.value);
                                    const { unit: _prev, ...rest } = current;
                                    return unit ? { ...rest, unit } : rest;
                                  })
                                }
                              />
                            </label>
                          </div>
                          <label>
                            <span>{'전달할 서사 의도 (선택, {{value}} 치환 지원)'}</span>
                            <textarea
                              rows={2}
                              maxLength={600}
                              placeholder="예: 현재 긴장도는 {{value}}% 수준으로 유지한다."
                              value={field.intent ?? ''}
                              disabled={disabled}
                              onChange={(event) =>
                                updateControl(index, (current) => {
                                  if (current.type !== 'number') return current;
                                  const intent = rawOptionalText(event.target.value);
                                  const { intent: _prev, ...rest } = current;
                                  return intent !== undefined ? { ...rest, intent } : rest;
                                })
                              }
                              onBlur={(event) =>
                                updateControl(index, (current) => {
                                  if (current.type !== 'number') return current;
                                  const intent = cleanOptionalText(event.target.value);
                                  const { intent: _prev, ...rest } = current;
                                  return intent ? { ...rest, intent } : rest;
                                })
                              }
                            />
                          </label>
                        </div>
                      )}

                      {field.type === 'text' && (
                        <div className="native-work-grid-2">
                          <label>
                            <span>{'입력 안내 문구'}</span>
                            <input
                              type="text"
                              maxLength={200}
                              value={field.placeholder ?? ''}
                              disabled={disabled}
                              onChange={(event) =>
                                updateControl(index, (current) => {
                                  if (current.type !== 'text') return current;
                                  const placeholder = rawOptionalText(event.target.value);
                                  const { placeholder: _prev, ...rest } = current;
                                  return placeholder !== undefined
                                    ? { ...rest, placeholder }
                                    : rest;
                                })
                              }
                              onBlur={(event) =>
                                updateControl(index, (current) => {
                                  if (current.type !== 'text') return current;
                                  const placeholder = cleanOptionalText(event.target.value);
                                  const { placeholder: _prev, ...rest } = current;
                                  return placeholder ? { ...rest, placeholder } : rest;
                                })
                              }
                            />
                          </label>
                          <label>
                            <span>{'최대 글자 수'}</span>
                            <input
                              type="number"
                              min={1}
                              max={WORK_TEXT_MAX}
                              value={field.maxLength ?? ''}
                              placeholder="500"
                              disabled={disabled}
                              onChange={(event) =>
                                updateControl(index, (current) => {
                                  if (current.type !== 'text') return current;
                                  const parsed = Number.parseInt(event.target.value, 10);
                                  const { maxLength: _prev, ...rest } = current;
                                  return Number.isSafeInteger(parsed) &&
                                    parsed >= 1 &&
                                    parsed <= WORK_TEXT_MAX
                                    ? { ...rest, maxLength: parsed }
                                    : rest;
                                })
                              }
                            />
                          </label>
                          <ToggleRow
                            label="여러 줄 입력"
                            checked={field.multiline === true}
                            disabled={disabled}
                            onChange={(checked) =>
                              updateControl(index, (current) =>
                                current.type === 'text'
                                  ? checked
                                    ? { ...current, multiline: true }
                                    : (() => {
                                        const { multiline: _m, ...rest } = current;
                                        return rest;
                                      })()
                                  : current
                              )
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      <NativeWorkControlsPreview controls={controls} />
    </div>
  );
}
