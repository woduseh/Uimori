import { useMemo, useRef, useState } from 'react';
import {
  areWorkValuesEqual,
  defaultWorkValues,
  normalizeWorkValues,
  type NativeWorkStartSetup,
  type WorkField,
  type WorkStartPreset,
  type WorkValue,
  type WorkValues,
} from '../../../core/work-fields.js';
import { WorkControlFields } from './WorkControlFields.js';
import './work-controls.css';

export function WorkSetupSection({
  controls,
  startSetup,
  values,
  disabled,
  onChangeValue,
  onApplyPreset,
  onBlankStart,
}: {
  controls: readonly WorkField[];
  startSetup: NativeWorkStartSetup;
  values: WorkValues;
  disabled: boolean;
  onChangeValue: (id: string, value: WorkValue) => void;
  onApplyPreset: (preset: WorkStartPreset, nextValues: WorkValues) => void;
  onBlankStart: () => void;
}) {
  const lastRandomPresetIdRef = useRef<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);

  const visibleFields = useMemo(() => {
    const byId = new Map(controls.map((field) => [field.id, field]));
    return startSetup.controlIds
      .map((id) => byId.get(id))
      .filter((field): field is WorkField => Boolean(field));
  }, [controls, startSetup.controlIds]);

  const presets = startSetup.presets ?? [];
  const allowBlankStart = startSetup.allowBlankStart !== false;

  const matchedPresetId = useMemo(() => {
    if (!presets.length) return null;
    if (selectedPresetId) {
      const selected = presets.find((item) => item.id === selectedPresetId);
      if (selected) {
        const expected = normalizeWorkValues(controls, selected.values, {
          base: defaultWorkValues(controls),
        });
        if (areWorkValuesEqual(controls, values, expected)) return selected.id;
      }
    }
    return null;
  }, [controls, presets, selectedPresetId, values]);

  function applyPreset(preset: WorkStartPreset) {
    const nextValues = normalizeWorkValues(controls, preset.values, {
      base: defaultWorkValues(controls),
    });
    setSelectedPresetId(preset.id);
    onApplyPreset(preset, nextValues);
  }

  function pickRandomPreset() {
    if (!presets.length || disabled) return;
    const candidates =
      presets.length >= 2 && lastRandomPresetIdRef.current
        ? presets.filter((item) => item.id !== lastRandomPresetIdRef.current)
        : presets;
    const chosen = candidates[Math.floor(Math.random() * candidates.length)] ?? presets[0]!;
    lastRandomPresetIdRef.current = chosen.id;
    applyPreset(chosen);
  }

  return (
    <section
      className="work-setup-section"
      aria-label={startSetup.title ?? '작품 시작 설정'}
      data-testid="work-setup-section"
    >
      <div className="work-setup-head">
        <h3>{startSetup.title ?? '작품 시작 설정'}</h3>
        {startSetup.description && <p>{startSetup.description}</p>}
      </div>

      {(presets.length > 0 || allowBlankStart) && (
        <div className="work-setup-toolbar">
          {presets.length > 0 && (
            <button
              type="button"
              className="secondary"
              data-testid="work-setup-random-seed"
              disabled={disabled}
              onClick={pickRandomPreset}
            >
              {'🎲 무작위 시드 뽑기'}
            </button>
          )}
          {allowBlankStart && (
            <button
              type="button"
              className="ghost"
              data-testid="work-setup-blank-start"
              disabled={disabled}
              onClick={onBlankStart}
            >
              {'✦ 첫 메시지 없이 백지 시작'}
            </button>
          )}
        </div>
      )}

      {presets.length > 0 && (
        <div className="work-setup-presets" role="group" aria-label={'추천 시작 시드'}>
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="work-setup-preset-card"
              data-testid={`work-setup-preset-${preset.id}`}
              data-selected={matchedPresetId === preset.id ? 'true' : undefined}
              disabled={disabled}
              onClick={() => applyPreset(preset)}
            >
              <strong>{preset.title}</strong>
              {preset.summary && <span>{preset.summary}</span>}
            </button>
          ))}
        </div>
      )}

      <WorkControlFields
        fields={visibleFields}
        values={values}
        disabled={disabled}
        onChange={(id, value) => {
          setSelectedPresetId(null);
          onChangeValue(id, value);
        }}
      />
    </section>
  );
}
