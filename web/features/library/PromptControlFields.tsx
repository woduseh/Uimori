import { useEffect, useId, useRef, useState } from 'react';
import {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
  encodeMultiPromptValue,
  encodeSelectCustomPromptValue,
  NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX,
} from '../../../core/native-preset-controls.js';
import {
  isNativeCreativeProgram,
  type MainWritingProgram,
} from '../../../core/native-creative-program.js';
import {
  nativeRisuToggleItems,
  type NativeRisuToggleItem,
} from '../../../core/risu-native-preset.js';
import { promptControls, type PromptControl, type PromptValue } from '../../../core/risu-prompt.js';
import { formatNumber } from '../../lib/format.js';
import { parseOwnJson } from '../../lib/json.js';
import { Chip } from '../../ui/Chip.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import { PromptOptionGroup } from './PromptOptionGroup.js';
import './prompt-control-fields.css';

const CUSTOM_SELECT_SENTINEL = '__uimori_prompt_custom_select__';

function CustomAllowSelectInput({
  control,
  value,
  onChange,
  label,
  describedBy,
}: {
  control: PromptControl;
  value: PromptValue;
  onChange: (value: PromptValue) => void;
  label: string;
  describedBy?: string;
}) {
  const customInputRef = useRef<HTMLInputElement>(null);
  const customDecoded = decodeSelectCustomPromptValue(value);
  const isCustomValue = customDecoded !== null;
  const fallbackValue =
    control.options?.find((opt) => opt.value === control.default)?.value ??
    control.options?.[0]?.value ??
    control.default;
  const [customMode, setCustomMode] = useState(isCustomValue);
  const [customDraft, setCustomDraft] = useState(isCustomValue ? customDecoded : '');
  const prevValueRef = useRef(value);

  useEffect(() => {
    const prevValue = prevValueRef.current;
    prevValueRef.current = value;
    const nextCustom = decodeSelectCustomPromptValue(value);
    if (nextCustom !== null) {
      setCustomMode(true);
      const prevCustom = decodeSelectCustomPromptValue(prevValue);
      if (prevCustom !== nextCustom) {
        setCustomDraft((current) =>
          current === nextCustom || current.trim() === nextCustom ? current : nextCustom
        );
      }
      return;
    }
    if (prevValue !== value && document.activeElement !== customInputRef.current) {
      setCustomMode(false);
      setCustomDraft('');
    }
  }, [value]);

  const customLimit = control.customMaxLength ?? NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX;
  const selectValue = isCustomValue || customMode ? CUSTOM_SELECT_SENTINEL : JSON.stringify(value);

  return (
    <div className="prompt-option-select-custom">
      <select
        aria-label={label}
        aria-describedby={describedBy}
        value={selectValue}
        onChange={(event) => {
          const next = event.target.value;
          if (next === CUSTOM_SELECT_SENTINEL) {
            setCustomMode(true);
            const trimmed = customDraft.trim().slice(0, customLimit);
            if (trimmed) onChange(encodeSelectCustomPromptValue(trimmed));
            requestAnimationFrame(() => customInputRef.current?.focus());
            return;
          }
          setCustomMode(false);
          setCustomDraft('');
          onChange(parseOwnJson(next) as PromptValue);
        }}
      >
        {control.options
          ?.filter((option) => option.value !== null)
          .map((option, index) => (
            <option key={index} value={JSON.stringify(option.value)}>
              {option.label}
            </option>
          ))}
        <option value={CUSTOM_SELECT_SENTINEL}>{'직접 입력…'}</option>
      </select>
      {customMode && (
        <input
          ref={customInputRef}
          type="text"
          className="prompt-option-custom-input"
          data-testid={`prompt-control-${control.id}-custom-input`}
          aria-label={`${label} 직접 입력`}
          placeholder={control.customPlaceholder ?? '직접 입력해 주세요'}
          maxLength={customLimit}
          value={customDraft}
          onChange={(event) => {
            const clamped = event.target.value.slice(0, customLimit);
            setCustomDraft(clamped);
            const encoded = encodeSelectCustomPromptValue(clamped);
            if (encoded) onChange(encoded);
            else onChange(fallbackValue);
          }}
          onBlur={() => {
            const trimmed = customDraft.trim().slice(0, customLimit);
            if (!trimmed) {
              setCustomMode(false);
              setCustomDraft('');
              onChange(fallbackValue);
            } else {
              const encoded = encodeSelectCustomPromptValue(trimmed);
              setCustomDraft(trimmed);
              if (encoded !== value) onChange(encoded);
            }
          }}
        />
      )}
    </div>
  );
}

function ValueInput({
  control,
  value,
  onChange,
  label,
  compact = false,
}: {
  control: PromptControl;
  value: PromptValue;
  onChange: (value: PromptValue) => void;
  label: string;
  compact?: boolean;
}) {
  const descriptionId = useId();
  const describedBy = control.description ? descriptionId : undefined;
  const nativeToggle = control.input === 'switch';
  const isToggle = nativeToggle || control.type === 'boolean';

  if (control.type === 'multi') {
    const options = (control.options ?? []).filter(
      (option): option is { label: string; value: string } => typeof option.value === 'string'
    );
    const optionOrder = options.map((option) => option.value);
    const selected = decodeMultiPromptValue(value) ?? [];
    const selectedSet = new Set(selected);
    const maxSelected = control.maxSelected ?? options.length;
    const atLimit = selected.length >= maxSelected;
    return (
      <div
        className={`prompt-option-field is-wide${compact ? ' is-compact' : ''}`}
        data-testid={`prompt-control-${control.id}`}
      >
        <div className="prompt-option-multi-head">
          <span className="prompt-option-multi-label">{label}</span>
          {control.maxSelected !== undefined && (
            <span className="prompt-option-multi-meta">
              {`${formatNumber(selected.length)}/${formatNumber(control.maxSelected)}`}
            </span>
          )}
        </div>
        {control.description && (
          <small id={descriptionId} className="prompt-option-multi-desc">
            {control.description}
          </small>
        )}
        <div
          className="prompt-option-chips"
          role="group"
          aria-label={label}
          aria-describedby={describedBy}
        >
          {options.map((option) => {
            const active = selectedSet.has(option.value);
            return (
              <Chip
                key={option.value}
                data-testid={`prompt-control-${control.id}-option-${option.value}`}
                aria-pressed={active}
                disabled={!active && atLimit}
                onClick={() => {
                  const next = active
                    ? selected.filter((item) => item !== option.value)
                    : [...selected, option.value];
                  onChange(encodeMultiPromptValue(next, optionOrder));
                }}
              >
                {option.label}
              </Chip>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`prompt-option-field${compact ? ' is-compact' : ''}`}
      data-testid={`prompt-control-${control.id}`}
    >
      {isToggle ? (
        <ToggleRow
          label={label}
          description={control.description}
          checked={nativeToggle ? value === '1' : value === true}
          onChange={(checked) => onChange(nativeToggle ? (checked ? '1' : '0') : checked)}
        />
      ) : (
        <label>
          {compact ? (
            <span>
              {label}
              {control.description && <small id={descriptionId}>{control.description}</small>}
            </span>
          ) : (
            label
          )}
          {control.type === 'select' ? (
            control.allowCustomText ? (
              <CustomAllowSelectInput
                control={control}
                value={value}
                onChange={onChange}
                label={label}
                describedBy={describedBy}
              />
            ) : (
              <select
                aria-label={label}
                aria-describedby={describedBy}
                value={JSON.stringify(value)}
                onChange={(event) => onChange(parseOwnJson(event.target.value) as PromptValue)}
              >
                {control.options
                  ?.filter((option) => option.value !== null)
                  .map((option, index) => (
                    <option key={index} value={JSON.stringify(option.value)}>
                      {option.label}
                    </option>
                  ))}
              </select>
            )
          ) : control.type === 'number' ? (
            <input
              aria-label={label}
              aria-describedby={describedBy}
              type="number"
              min={control.min}
              max={control.max}
              step="any"
              value={value === null ? '' : String(value)}
              onChange={(event) =>
                onChange(event.target.value === '' ? null : Number(event.target.value))
              }
            />
          ) : control.input === 'text' ? (
            <input
              aria-label={label}
              aria-describedby={describedBy}
              type="text"
              maxLength={control.maxLength}
              value={value === null ? '' : String(value)}
              onChange={(event) => onChange(event.target.value)}
            />
          ) : (
            <textarea
              className="prompt-option-textarea"
              aria-label={label}
              aria-describedby={describedBy}
              rows={2}
              maxLength={control.maxLength}
              value={value === null ? '' : String(value)}
              onChange={(event) => onChange(event.target.value)}
            />
          )}
        </label>
      )}
      {!compact && !isToggle && control.description && (
        <small id={descriptionId}>{control.description}</small>
      )}
    </div>
  );
}

export function PromptControlFields({
  program,
  values,
  controlIds,
  definitions,
  onChange,
  compact = false,
}: {
  program: MainWritingProgram;
  values: Record<string, PromptValue>;
  controlIds?: string[];
  definitions?: PromptControl[];
  onChange: (id: string, value: PromptValue) => void;
  compact?: boolean;
}) {
  let items: NativeRisuToggleItem[];
  try {
    if (isNativeCreativeProgram(program)) {
      const nativeControls = definitions ?? promptControls(program);
      items = nativeControls
        .filter((control) => !controlIds || controlIds.includes(control.id))
        .map((control): NativeRisuToggleItem => ({ type: 'control', control }));
    } else {
      const declaration = program.nativeRisuPreset.preset.customPromptTemplateToggle;
      items = (
        definitions
          ? definitions.map((control): NativeRisuToggleItem => ({ type: 'control', control }))
          : nativeRisuToggleItems(typeof declaration === 'string' ? declaration : '')
      ).filter(
        (item) => !controlIds || (item.type === 'control' && controlIds.includes(item.control.id))
      );
    }
  } catch {
    return (
      <p role="alert" className="error prompt-controls-error">
        {'옵션 표시 조건을 확인하지 못했어요.'}
      </p>
    );
  }
  if (items.length === 0) return null;
  const groups: { name: string; items: NativeRisuToggleItem[] }[] = [];
  if (compact) {
    const rows: NativeRisuToggleItem[] = [];
    for (const item of items) {
      const previous = rows.at(-1);
      if (
        item.type === 'caption' &&
        previous?.type === 'control' &&
        item.group === previous.control.group
      ) {
        previous.control = {
          ...previous.control,
          description: [previous.control.description, item.label].filter(Boolean).join('\n'),
        };
      } else rows.push(item.type === 'control' ? { ...item } : item);
    }
    return (
      <div className="prompt-option-inline">
        {rows.map((item, index) =>
          item.type === 'control' ? (
            <ValueInput
              key={`control:${item.control.id}`}
              control={item.control}
              label={item.control.label}
              value={
                Object.hasOwn(values, item.control.id)
                  ? (values[item.control.id] ?? item.control.default)
                  : item.control.default
              }
              onChange={(value) => onChange(item.control.id, value)}
              compact
            />
          ) : item.type === 'caption' ? (
            <p className="prompt-option-caption" key={index}>
              {item.label}
            </p>
          ) : (
            <div className="prompt-option-divider" key={index}>
              {item.label && <span>{item.label}</span>}
              <hr />
            </div>
          )
        )}
      </div>
    );
  }
  for (const item of items) {
    const name = (item.type === 'control' ? item.control.group : item.group)?.trim() ?? '';
    const previous = groups.at(-1);
    if (previous?.name === name) previous.items.push(item);
    else groups.push({ name, items: [item] });
  }
  return (
    <div className="prompt-option-groups">
      {groups.map(({ name, items }, index) => (
        <PromptOptionGroup
          key={`${name}:${index}`}
          identity={`controls:${name}`}
          className="prompt-option-group"
          summary={
            items.every(
              (item) => !(item.type === 'control' ? item.control.group : item.group)?.trim()
            )
              ? '기본 설정'
              : name
          }
        >
          <div className="pc-control-values">
            {items.map((item, index) => {
              if (item.type === 'caption')
                return (
                  <p className="prompt-option-caption" key={`caption:${index}`}>
                    {item.label}
                  </p>
                );
              if (item.type === 'divider')
                return (
                  <div className="prompt-option-divider" key={`divider:${index}`}>
                    {item.label && <span>{item.label}</span>}
                    <hr />
                  </div>
                );
              const { control } = item;
              return (
                <ValueInput
                  key={`control:${control.id}`}
                  control={control}
                  label={control.label}
                  value={
                    Object.hasOwn(values, control.id)
                      ? (values[control.id] ?? control.default)
                      : control.default
                  }
                  onChange={(value) => onChange(control.id, value)}
                />
              );
            })}
          </div>
        </PromptOptionGroup>
      ))}
    </div>
  );
}
