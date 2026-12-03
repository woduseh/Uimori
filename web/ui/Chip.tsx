import type { ComponentPropsWithRef } from 'react';
import './chip.css';

export function Chip({
  className = '',
  type = 'button',
  ...props
}: ComponentPropsWithRef<'button'>) {
  return <button {...props} type={type} className={`ui-chip ${className}`.trimEnd()} />;
}
