import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  defaultWorkNumberValue,
  defaultWorkValues,
  isWorkSelectCustomValue,
  WORK_CUSTOM_TEXT_DEFAULT_MAX,
  WORK_NUMBER_ABS_MAX,
  WORK_TEXT_DEFAULT_MAX,
  type WorkField,
  type WorkSelectField,
  type WorkValue,
  type WorkValues,
} from '../../../core/work-fields.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import './work-controls.css';

const CUSTOM_OPTION_VALUE = '__uimori_custom_select__';

function useCompactOptionChips(field: WorkSelectField): boolean {
  const totalButtons = field.options.length + (field.allowCustomText ? 1 : 0);
  return totalButtons <= 4 && field.options.every((option) => option.label.length <= 14);
}

function SelectWorkField({
  field,
  value,
  disabled,
  onChange,
}: {
  field: WorkSelectField;
  value: WorkValue | undefined;
  disabled: boolean;
  onChange: (value: WorkValue) => void;
}) {
  const inputId = useId();
  const descId = useId();
  const customInputRef = useRef<HTMLInputElement>(null);
  const fallbackOptionId = field.default ?? field.options[0]!.id;
  const isCustomValue = isWorkSelectCustomValue(value);
  const [customMode, setCustomMode] = useState(isCustomValue);
  const [customDraft, setCustomDraft] = useState(isCustomValue ? value.customText : '');
  const prevValueRef = useRef(value);

  useEffect(() => {
    const prevValue = prevValueRef.current;
    prevValueRef.current = value;
    if (isWorkSelectCustomValue(value)) {
      setCustomMode(true);
      if (!isWorkSelectCustomValue(prevValue) || prevValue.customText !== value.customText) {
        setCustomDraft((current) =>
          current === value.customText || current.trim() === value.customText
            ? current
            : value.customText
        );
      }
      return;
    }
    if (prevValue !== value && document.activeElement !== customInputRef.current) {
      setCustomMode(false);
      setCustomDraft('');
    }
  }, [value]);

  const activeOptionId = isCustomValue
    ? CUSTOM_OPTION_VALUE
    : customMode
      ? CUSTOM_OPTION_VALUE
      : typeof value === 'string' && field.options.some((o) => o.id === value)
        ? value
        : fallbackOptionId;

  const customLimit = field.customMaxLength ?? WORK_CUSTOM_TEXT_DEFAULT_MAX;
  const chipStyle = useCompactOptionChips(field);

  function selectOption(optionId: string) {
    if (optionId === CUSTOM_OPTION_VALUE) {
      setCustomMode(true);
      if (customDraft.trim()) {
        onChange({ customText: customDraft.slice(0, customLimit) });
      }
      requestAnimationFrame(() => customInputRef.current?.focus());
      return;
    }
    setCustomMode(false);
    setCustomDraft('');
    onChange(optionId);
  }

  function handleCustomTextChange(nextRaw: string) {
    const clamped = nextRaw.slice(0, customLimit);
    setCustomDraft(clamped);
    if (clamped.trim().length > 0) {
      onChange({ customText: clamped });
    } else {
      onChange(fallbackOptionId);
    }
  }

  return (
    <div className="work-control-field" data-testid={`work-field-${field.id}`}>
      <div className="work-control-head">
        <label className="work-control-label" htmlFor={chipStyle ? undefined : inputId}>
          {field.label}
        </label>
        {customMode && customDraft.length > 0 && (
          <span className="work-control-meta">
            {`${formatNumber(customDraft.length)}/${formatNumber(customLimit)}`}
          </span>
        )}
      </div>
      {field.description && (
        <p className="work-control-description" id={descId}>
          {field.description}
        </p>
      )}
      {chipStyle ? (
        <div
          className="work-control-chips"
          role="group"
          aria-label={field.label}
          aria-describedby={field.description ? descId : undefined}
        >
          {field.options.map((option) => (
            <Chip
              key={option.id}
              data-testid={`work-field-${field.id}-option-${option.id}`}
              aria-pressed={activeOptionId === option.id}
              disabled={disabled}
              onClick={() => selectOption(option.id)}
            >
              {option.label}
            </Chip>
          ))}
          {field.allowCustomText && (
            <Chip
              data-testid={`work-field-${field.id}-custom-trigger`}
              aria-pressed={activeOptionId === CUSTOM_OPTION_VALUE}
              disabled={disabled}
              onClick={() => selectOption(CUSTOM_OPTION_VALUE)}
            >
              {'직접 입력…'}
            </Chip>
          )}
        </div>
      ) : (
        <select
          id={inputId}
          className="work-control-select"
          aria-label={field.label}
          aria-describedby={field.description ? descId : undefined}
          value={activeOptionId}
          disabled={disabled}
          onChange={(event) => selectOption(event.target.value)}
        >
          {field.options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
          {field.allowCustomText && <option value={CUSTOM_OPTION_VALUE}>{'직접 입력…'}</option>}
        </select>
      )}
      {field.allowCustomText && customMode && (
        <div className="work-control-custom-wrap">
          <input
            ref={customInputRef}
            type="text"
            className="work-control-input"
            data-testid={`work-field-${field.id}-custom-input`}
            aria-label={`${field.label} 직접 입력`}
            placeholder={field.customPlaceholder ?? '원하는 방향을 직접 입력해 주세요'}
            maxLength={customLimit}
            value={customDraft}
            disabled={disabled}
            onChange={(event) => handleCustomTextChange(event.target.value)}
            onBlur={() => {
              const trimmed = customDraft.trim().slice(0, customLimit);
              if (!trimmed) {
                setCustomMode(false);
                setCustomDraft('');
                onChange(fallbackOptionId);
              } else if (
                trimmed !== customDraft ||
                !isCustomValue ||
                value.customText !== trimmed
              ) {
                setCustomDraft(trimmed);
                onChange({ customText: trimmed });
              }
            }}
          />
        </div>
      )}
    </div>
  );
}

function WorkFieldRow({
  field,
  value,
  disabled,
  onChange,
}: {
  field: WorkField;
  value: WorkValue | undefined;
  disabled: boolean;
  onChange: (id: string, value: WorkValue) => void;
}) {
  const inputId = useId();
  const descId = useId();

  if (field.type === 'boolean') {
    return (
      <div className="work-control-field" data-testid={`work-field-${field.id}`}>
        <ToggleRow
          label={field.label}
          description={field.description}
          checked={value === true}
          disabled={disabled}
          onChange={(checked) => onChange(field.id, checked)}
        />
      </div>
    );
  }

  if (field.type === 'select') {
    return (
      <SelectWorkField
        field={field}
        value={value}
        disabled={disabled}
        onChange={(next) => onChange(field.id, next)}
      />
    );
  }

  if (field.type === 'multi') {
    const selected = Array.isArray(value) ? value : [];
    const selectedSet = new Set(selected);
    const maxSelected = field.maxSelected ?? field.options.length;
    const atLimit = selected.length >= maxSelected;
    return (
      <div className="work-control-field" data-testid={`work-field-${field.id}`}>
        <div className="work-control-head">
          <span className="work-control-label">{field.label}</span>
          {field.maxSelected !== undefined && (
            <span className="work-control-meta">
              {`${formatNumber(selected.length)}/${formatNumber(field.maxSelected)}`}
            </span>
          )}
        </div>
        {field.description && (
          <p className="work-control-description" id={descId}>
            {field.description}
          </p>
        )}
        <div
          className="work-control-chips"
          role="group"
          aria-label={field.label}
          aria-describedby={field.description ? descId : undefined}
        >
          {field.options.map((option) => {
            const active = selectedSet.has(option.id);
            return (
              <Chip
                key={option.id}
                data-testid={`work-field-${field.id}-option-${option.id}`}
                aria-pressed={active}
                disabled={disabled || (!active && atLimit)}
                onClick={() => {
                  const next = active
                    ? selected.filter((item) => item !== option.id)
                    : [...selected, option.id];
                  onChange(field.id, next);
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

  if (field.type === 'number') {
    const numValue =
      typeof value === 'number' && Number.isFinite(value) ? value : defaultWorkNumberValue(field);
    const hasRange = field.min !== undefined && field.max !== undefined && field.max > field.min;
    const clampNum = (raw: number) => {
      let next = Math.max(-WORK_NUMBER_ABS_MAX, Math.min(WORK_NUMBER_ABS_MAX, raw));
      if (field.min !== undefined && next < field.min) next = field.min;
      if (field.max !== undefined && next > field.max) next = field.max;
      return next;
    };
    return (
      <div className="work-control-field" data-testid={`work-field-${field.id}`}>
        <div className="work-control-head">
          <label className="work-control-label" htmlFor={inputId}>
            {field.label}
          </label>
          <span className="work-control-meta">
            {field.unit ? `${formatNumber(numValue)}${field.unit}` : formatNumber(numValue)}
          </span>
        </div>
        {field.description && (
          <p className="work-control-description" id={descId}>
            {field.description}
          </p>
        )}
        <div className="work-control-number-row">
          {hasRange && (
            <input
              type="range"
              className="work-control-range"
              aria-label={`${field.label} 슬라이더`}
              min={field.min}
              max={field.max}
              step={field.step ?? 1}
              value={numValue}
              disabled={disabled}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed)) onChange(field.id, clampNum(parsed));
              }}
            />
          )}
          <input
            id={inputId}
            type="number"
            className="work-control-input work-control-number-input"
            aria-describedby={field.description ? descId : undefined}
            min={field.min ?? -WORK_NUMBER_ABS_MAX}
            max={field.max ?? WORK_NUMBER_ABS_MAX}
            step={field.step ?? 'any'}
            value={numValue}
            disabled={disabled}
            onChange={(event) => {
              const parsed = Number(event.target.value);
              if (event.target.value.trim() !== '' && Number.isFinite(parsed)) {
                onChange(field.id, clampNum(parsed));
              }
            }}
          />
          {field.unit && <span className="work-control-unit">{field.unit}</span>}
        </div>
      </div>
    );
  }

  const textValue = typeof value === 'string' ? value : '';
  const limit = field.maxLength ?? WORK_TEXT_DEFAULT_MAX;
  return (
    <div className="work-control-field" data-testid={`work-field-${field.id}`}>
      <div className="work-control-head">
        <label className="work-control-label" htmlFor={inputId}>
          {field.label}
        </label>
        {textValue.length > 0 && (
          <span className="work-control-meta">
            {`${formatNumber(textValue.length)}/${formatNumber(limit)}`}
          </span>
        )}
      </div>
      {field.description && (
        <p className="work-control-description" id={descId}>
          {field.description}
        </p>
      )}
      {field.multiline ? (
        <textarea
          id={inputId}
          className="work-control-textarea"
          rows={3}
          aria-describedby={field.description ? descId : undefined}
          placeholder={field.placeholder}
          maxLength={limit}
          value={textValue}
          disabled={disabled}
          onChange={(event) => onChange(field.id, event.target.value)}
        />
      ) : (
        <input
          id={inputId}
          type="text"
          className="work-control-input"
          aria-describedby={field.description ? descId : undefined}
          placeholder={field.placeholder}
          maxLength={limit}
          value={textValue}
          disabled={disabled}
          onChange={(event) => onChange(field.id, event.target.value)}
        />
      )}
    </div>
  );
}

export function WorkControlFields({
  fields,
  values,
  disabled = false,
  onChange,
}: {
  fields: readonly WorkField[];
  values: WorkValues;
  disabled?: boolean;
  onChange: (id: string, value: WorkValue) => void;
}) {
  const defaults = useMemo(() => defaultWorkValues(fields), [fields]);
  const groups = useMemo(() => {
    const ordered: { title: string; fields: WorkField[] }[] = [];
    const byTitle = new Map<string, { title: string; fields: WorkField[] }>();
    for (const field of fields) {
      const key = field.group?.trim() ?? '';
      let bucket = byTitle.get(key);
      if (!bucket) {
        bucket = { title: key, fields: [] };
        byTitle.set(key, bucket);
        ordered.push(bucket);
      }
      bucket.fields.push(field);
    }
    return ordered;
  }, [fields]);

  const showGroupHeaders = groups.length > 1 || (groups.length === 1 && groups[0]!.title !== '');

  const groupIdPrefix = useId();

  return (
    <div className="work-controls-fields">
      {groups.map((group, groupIndex) => {
        const headingId = `${groupIdPrefix}-group-${groupIndex}`;
        const hasTitle = showGroupHeaders && Boolean(group.title);
        return (
          <div
            className="work-controls-group"
            role="group"
            aria-labelledby={hasTitle ? headingId : undefined}
            key={group.title || '__default__'}
          >
            {hasTitle && (
              <div id={headingId} className="work-controls-group-title">
                {group.title}
              </div>
            )}
            {group.fields.map((field) => (
              <WorkFieldRow
                key={field.id}
                field={field}
                value={values[field.id] ?? defaults[field.id]}
                disabled={disabled}
                onChange={onChange}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}
