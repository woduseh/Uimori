import { useRef, useState } from 'react';
import type { NativeOpening } from '../../../core/native-work.js';
import {
  defaultWorkValues,
  WORK_START_PRESETS_MAX,
  type NativeWorkStartSetup,
  type WorkField,
  type WorkStartPreset,
} from '../../../core/work-fields.js';
import { Chip } from '../../ui/Chip.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import { AddIcon, DeleteIcon } from '../../ui/ui-icons.js';
import { WorkControlFields } from '../story/WorkControlFields.js';
import { cleanOptionalText, rawOptionalText } from './native-work-controls-helpers.js';

function nextSeedId(existing: Iterable<string>): string {
  const taken = new Set(existing);
  let index = 1;
  while (taken.has(`seed_${index}`)) index++;
  return `seed_${index}`;
}

export function NativeWorkStartSetupEditor({
  controls,
  openings,
  startSetup,
  disabled,
  onToggle,
  onUpdate,
}: {
  controls: readonly WorkField[];
  openings: readonly NativeOpening[];
  startSetup?: NativeWorkStartSetup;
  disabled: boolean;
  onToggle: (enabled: boolean) => void;
  onUpdate: (updater: (current: NativeWorkStartSetup) => NativeWorkStartSetup) => void;
}) {
  const [expandedPresetKey, setExpandedPresetKey] = useState<string>('');
  const nextPresetKeyRef = useRef(0);
  const presetKeysRef = useRef<string[]>([]);
  const presetsList = startSetup?.presets ?? [];
  while (presetKeysRef.current.length < presetsList.length) {
    presetKeysRef.current.push(`preset-${nextPresetKeyRef.current++}`);
  }
  if (presetKeysRef.current.length > presetsList.length) {
    presetKeysRef.current.length = presetsList.length;
  }

  function addPreset() {
    if (!startSetup || !controls.length || disabled) return;
    const presets = startSetup.presets ?? [];
    if (presets.length >= WORK_START_PRESETS_MAX) return;
    const id = nextSeedId(presets.map((item) => item.id));
    const created: WorkStartPreset = {
      id,
      title: `추천 시드 ${presets.length + 1}`,
      values: {},
    };
    const nextKey = `preset-${nextPresetKeyRef.current++}`;
    presetKeysRef.current.push(nextKey);
    onUpdate((current) => ({
      ...current,
      presets: [...(current.presets ?? []), created],
    }));
    setExpandedPresetKey(nextKey);
  }

  return (
    <section className="native-start-setup-editor" aria-label={'시작 설정 위저드'}>
      <ToggleRow
        label="새 채팅 시작 화면에 설정 위저드 표시"
        description="켜면 새 채팅을 만들 때 선택한 옵션과 추천 시드, 무작위 시드 뽑기를 보여 줘요."
        checked={Boolean(startSetup)}
        disabled={disabled}
        onChange={onToggle}
      />

      {startSetup && (
        <div className="native-start-setup-body">
          <div className="native-work-grid-2">
            <label>
              <span>{'시작 설정 제목'}</span>
              <input
                type="text"
                maxLength={120}
                placeholder="작품 시작 설정"
                value={startSetup.title ?? ''}
                disabled={disabled}
                onChange={(event) =>
                  onUpdate((current) => {
                    const title = rawOptionalText(event.target.value);
                    const { title: _prev, ...rest } = current;
                    return title !== undefined ? { ...rest, title } : rest;
                  })
                }
                onBlur={(event) =>
                  onUpdate((current) => {
                    const title = cleanOptionalText(event.target.value);
                    const { title: _prev, ...rest } = current;
                    return title ? { ...rest, title } : rest;
                  })
                }
              />
            </label>
            <ToggleRow
              label="첫 메시지 없이 백지 시작 허용"
              checked={startSetup.allowBlankStart !== false}
              disabled={disabled}
              onChange={(checked) =>
                onUpdate((current) => ({ ...current, allowBlankStart: checked }))
              }
            />
          </div>

          <label>
            <span>{'안내 문구'}</span>
            <input
              type="text"
              maxLength={500}
              placeholder="비워 두고 바로 첫 문장을 입력해도 출발해요."
              value={startSetup.description ?? ''}
              disabled={disabled}
              onChange={(event) =>
                onUpdate((current) => {
                  const description = rawOptionalText(event.target.value);
                  const { description: _prev, ...rest } = current;
                  return description !== undefined ? { ...rest, description } : rest;
                })
              }
              onBlur={(event) =>
                onUpdate((current) => {
                  const description = cleanOptionalText(event.target.value);
                  const { description: _prev, ...rest } = current;
                  return description ? { ...rest, description } : rest;
                })
              }
            />
          </label>

          <div className="native-control-field">
            <span>{'시작 화면에 노출할 옵션'}</span>
            <div className="native-chip-picker">
              {controls.map((field) => {
                const selected = startSetup.controlIds.includes(field.id);
                return (
                  <Chip
                    key={field.id}
                    aria-pressed={selected}
                    disabled={disabled || (selected && startSetup.controlIds.length <= 1)}
                    onClick={() =>
                      onUpdate((current) => {
                        const exists = current.controlIds.includes(field.id);
                        if (exists && current.controlIds.length <= 1) return current;
                        return {
                          ...current,
                          controlIds: exists
                            ? current.controlIds.filter((id) => id !== field.id)
                            : [...current.controlIds, field.id],
                        };
                      })
                    }
                  >
                    {field.label}
                  </Chip>
                );
              })}
            </div>
          </div>

          <div className="native-control-options-head">
            <span>{`추천 시작 시드 (${startSetup.presets?.length ?? 0})`}</span>
            <button
              type="button"
              className="secondary"
              data-testid="native-controls-add-preset"
              disabled={disabled || (startSetup.presets?.length ?? 0) >= WORK_START_PRESETS_MAX}
              onClick={addPreset}
            >
              <AddIcon size={14} aria-hidden="true" />
              {'시드 추가'}
            </button>
          </div>

          {(startSetup.presets ?? []).map((preset, presetIdx) => {
            const presetKey = presetKeysRef.current[presetIdx]!;
            const isOpen = expandedPresetKey === presetKey;
            const presetValues = { ...defaultWorkValues(controls), ...preset.values };
            return (
              <article className="native-control-card" key={presetKey}>
                <div className="native-control-card-head">
                  <strong>{preset.title || preset.id}</strong>
                  <div className="native-control-card-actions">
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => setExpandedPresetKey(isOpen ? '' : presetKey)}
                    >
                      {isOpen ? '접기' : '편집'}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      aria-label="시드 삭제"
                      disabled={disabled}
                      onClick={() => {
                        presetKeysRef.current.splice(presetIdx, 1);
                        if (expandedPresetKey === presetKey) setExpandedPresetKey('');
                        onUpdate((current) => {
                          const remaining = (current.presets ?? []).filter(
                            (_, i) => i !== presetIdx
                          );
                          const { presets: _prev, ...rest } = current;
                          return remaining.length ? { ...rest, presets: remaining } : rest;
                        });
                      }}
                    >
                      <DeleteIcon size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                {isOpen && (
                  <div className="native-control-type-body">
                    <div className="native-work-grid-2">
                      <label>
                        <span>{'시드 ID'}</span>
                        <input
                          type="text"
                          maxLength={64}
                          value={preset.id}
                          disabled={disabled}
                          onChange={(event) => {
                            const nextId = event.target.value;
                            onUpdate((current) => ({
                              ...current,
                              presets: (current.presets ?? []).map((item, i) =>
                                i === presetIdx ? { ...item, id: nextId } : item
                              ),
                            }));
                          }}
                        />
                      </label>
                      <label>
                        <span>{'시드 제목'}</span>
                        <input
                          type="text"
                          maxLength={120}
                          value={preset.title}
                          disabled={disabled}
                          onChange={(event) =>
                            onUpdate((current) => ({
                              ...current,
                              presets: (current.presets ?? []).map((item, i) =>
                                i === presetIdx ? { ...item, title: event.target.value } : item
                              ),
                            }))
                          }
                        />
                      </label>
                    </div>
                    <label>
                      <span>{'요약 (선택)'}</span>
                      <input
                        type="text"
                        maxLength={400}
                        value={preset.summary ?? ''}
                        disabled={disabled}
                        onChange={(event) =>
                          onUpdate((current) => ({
                            ...current,
                            presets: (current.presets ?? []).map((item, i) => {
                              if (i !== presetIdx) return item;
                              const summary = rawOptionalText(event.target.value);
                              const { summary: _prev, ...rest } = item;
                              return summary !== undefined ? { ...rest, summary } : rest;
                            }),
                          }))
                        }
                        onBlur={(event) =>
                          onUpdate((current) => ({
                            ...current,
                            presets: (current.presets ?? []).map((item, i) => {
                              if (i !== presetIdx) return item;
                              const summary = cleanOptionalText(event.target.value);
                              const { summary: _prev, ...rest } = item;
                              return summary ? { ...rest, summary } : rest;
                            }),
                          }))
                        }
                      />
                    </label>
                    <label>
                      <span>{'연결 첫 장면 (선택)'}</span>
                      <select
                        value={
                          preset.openingId === null ? '__blank__' : (preset.openingId ?? '__keep__')
                        }
                        disabled={disabled}
                        onChange={(event) => {
                          const raw = event.target.value;
                          onUpdate((current) => ({
                            ...current,
                            presets: (current.presets ?? []).map((item, i) => {
                              if (i !== presetIdx) return item;
                              const { openingId: _prev, ...rest } = item;
                              if (raw === '__keep__') return rest;
                              return { ...rest, openingId: raw === '__blank__' ? null : raw };
                            }),
                          }));
                        }}
                      >
                        <option value="__keep__">{'현재 선택 유지'}</option>
                        <option value="__blank__">{'첫 메시지 없이 시작'}</option>
                        {openings.map((opening) => (
                          <option key={opening.id} value={opening.id}>
                            {opening.hidden ? `${opening.title} (숨김)` : opening.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <WorkControlFields
                      fields={controls}
                      values={presetValues}
                      disabled={disabled}
                      onChange={(fieldId, val) =>
                        onUpdate((current) => ({
                          ...current,
                          presets: (current.presets ?? []).map((item, i) =>
                            i === presetIdx
                              ? { ...item, values: { ...item.values, [fieldId]: val } }
                              : item
                          ),
                        }))
                      }
                    />
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
