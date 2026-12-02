import { useId } from 'react';
import { Switch } from './ui/BooleanControls.js';
import './toggle-row.css';

export function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <label className="toggle-row full">
      <span className="toggle-row-text">
        <span>{label}</span>
        {description && <small id={id}>{description}</small>}
      </span>
      <Switch
        aria-label={label}
        aria-describedby={description ? id : undefined}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}
