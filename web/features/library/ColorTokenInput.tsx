import { useId } from 'react';
import { isSafeThemeColor } from '../../../core/themes.js';

const HEX6_RE = /^#[0-9a-f]{6}$/i;
const HEX3_RE = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX8_RE = /^#([0-9a-f]{6})[0-9a-f]{2}$/i;

function normalizePickerHex(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? '';
  if (HEX6_RE.test(trimmed)) return trimmed.toLowerCase();
  const hex3 = HEX3_RE.exec(trimmed);
  if (hex3) {
    return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`.toLowerCase();
  }
  const hex8 = HEX8_RE.exec(trimmed);
  if (hex8) return `#${hex8[1]}`.toLowerCase();
  return fallback;
}

export function ColorTokenInput({
  label,
  tokenKey,
  value,
  fallbackHex = '#273046',
  placeholder = '#RRGGBB 또는 oklch(...)',
  disabled = false,
  onChange,
  onRemove,
  removeLabel,
}: {
  label: string;
  tokenKey?: string;
  value: string;
  fallbackHex?: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (nextValue: string) => void;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  const inputId = useId();
  const trimmed = value.trim();
  const pickerHex = normalizePickerHex(trimmed, fallbackHex);
  const swatchBg = trimmed && isSafeThemeColor(trimmed) ? trimmed : fallbackHex;
  const hasExplicitValue = trimmed.length > 0;

  return (
    <div className="studio-color-token-row">
      <div className="studio-color-token-meta">
        <label htmlFor={inputId} className="studio-color-token-label">
          {label}
        </label>
        {tokenKey && <code className="studio-color-token-key">{tokenKey}</code>}
      </div>
      <div className="studio-color-token-controls">
        <span
          className="studio-color-swatch"
          data-empty={!hasExplicitValue ? 'true' : undefined}
          style={{ backgroundColor: swatchBg }}
        >
          <input
            type="color"
            className="studio-color-native"
            aria-label={`${label} 색상 선택`}
            disabled={disabled}
            value={pickerHex}
            onChange={(event) => onChange(event.target.value)}
          />
        </span>
        <input
          id={inputId}
          type="text"
          className="studio-color-text"
          spellCheck={false}
          disabled={disabled}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        {onRemove && (
          <button
            type="button"
            className="ghost studio-color-remove"
            disabled={disabled}
            onClick={onRemove}
          >
            {'해제'}
            <span className="sr-only">{` (${removeLabel ?? label})`}</span>
          </button>
        )}
      </div>
    </div>
  );
}
