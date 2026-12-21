import { type ReactNode, useId } from 'react';

export interface FormFieldIdsOptions {
  invalid?: boolean;
  hasError?: boolean;
  hasHint?: boolean;
  describedBy?: string | readonly (string | null | undefined | false)[];
  id?: string;
  hintId?: string;
  errorId?: string;
}

export interface FormFieldControlProps {
  id: string;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

export interface FormFieldIds {
  inputId: string;
  hintId: string;
  errorId: string;
  controlProps: FormFieldControlProps;
}

export function useFormFieldIds(options: FormFieldIdsOptions = {}): FormFieldIds {
  const generatedId = useId();
  const inputId = options.id ?? generatedId;
  const hintId = options.hintId ?? `${generatedId}-hint`;
  const errorId = options.errorId ?? `${generatedId}-error`;
  const invalid = Boolean(options.invalid);
  const hasError = options.hasError ?? invalid;

  const describedByParts: string[] = [];
  if (options.hasHint) describedByParts.push(hintId);
  if (hasError) describedByParts.push(errorId);
  if (options.describedBy) {
    if (typeof options.describedBy === 'string') {
      const trimmed = options.describedBy.trim();
      if (trimmed) describedByParts.push(trimmed);
    } else {
      for (const entry of options.describedBy) {
        if (entry) {
          const trimmed = entry.trim();
          if (trimmed) describedByParts.push(trimmed);
        }
      }
    }
  }

  const controlProps: FormFieldControlProps = {
    id: inputId,
    ...(invalid ? { 'aria-invalid': true as const } : {}),
    ...(describedByParts.length > 0 ? { 'aria-describedby': describedByParts.join(' ') } : {}),
  };

  return { inputId, hintId, errorId, controlProps };
}

export function FieldError({
  id,
  children,
  live = 'alert',
  as = 'small',
  className,
}: {
  id: string;
  children?: ReactNode;
  live?: 'alert' | 'polite' | 'off';
  as?: 'small' | 'p' | 'span';
  className?: string;
}) {
  if (children === null || children === undefined || children === false || children === '') {
    return null;
  }
  const classes = className ? `error ${className}` : 'error';
  const liveProps =
    live === 'alert'
      ? ({ role: 'alert' } as const)
      : live === 'polite'
        ? ({ 'aria-live': 'polite' } as const)
        : {};
  const Element = as;
  return (
    <Element id={id} className={classes} {...liveProps}>
      {children}
    </Element>
  );
}
