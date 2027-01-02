import {
  createContext,
  useContext,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { lineFeedRange, type CbsRange } from '../../core/cbs-analysis.js';
import {
  editorFocusSelection,
  type EditorFocusDiagnostic,
  type EditorFocusFieldReport,
  type EditorFocusLanguage,
  type EditorFocusSelection,
} from '../../core/editor-focus.js';
import { CODE_FIELD_REVEAL, codeFieldParts } from './code-field-reveal.js';
import { IconButton } from './IconButton.js';
import { HelperIcon } from './ui-icons.js';

import './code-field.css';

export type CodeLanguage = EditorFocusLanguage;
export type CodeFieldEditorBridge = {
  ask:
    | ((target: {
        section: string;
        field: EditorFocusFieldReport;
        diagnostic?: EditorFocusDiagnostic;
      }) => void)
    | null;
  field: {
    publish: (report: EditorFocusFieldReport) => void;
    pending: (flush: (() => void) | null) => void;
  };
};
export const CodeFieldEditorContext = createContext<CodeFieldEditorBridge | null>(null);

export type CodeFieldProps = {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  language?: CodeLanguage;
  className?: string;
  rows?: number;
  maxLength?: number;
  disabled?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  spellCheck?: boolean;
  font?: 'body' | 'mono';
  name: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
  'data-testid'?: string;
};

type PlainFieldSnapshot = {
  length: number;
  usesCbs: boolean;
  selection?: EditorFocusSelection;
};

function plainSnapshot(element: HTMLTextAreaElement): PlainFieldSnapshot {
  const text = element.value;
  const selection = editorFocusSelection(text, element.selectionStart, element.selectionEnd);
  return {
    length: text.length,
    usesCbs: text.includes('{{'),
    ...(selection ? { selection } : {}),
  };
}

export function CodeField({
  id,
  value,
  onChange,
  className,
  rows,
  maxLength,
  disabled,
  readOnly,
  placeholder,
  spellCheck,
  font,
  name,
  language = 'cbs',
  ...aria
}: CodeFieldProps) {
  const editor = useContext(CodeFieldEditorContext);
  const ask = editor?.ask ?? null;
  const fieldBridge = editor?.field;
  const field = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<{ name: string; value: string } | null>(null);
  const selected = selection?.name === name && selection.value === value;
  if (selection && !selected) setSelection(null);
  const parts = codeFieldParts(name);
  const helperActive = Boolean(ask && fieldBridge && parts);

  const revealRange = useEffectEvent((element: HTMLTextAreaElement, range: CbsRange) => {
    const { from, to } = lineFeedRange(value, range);
    element.focus();
    element.setSelectionRange(from, to);
  });
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    const reveal = (event: Event) => revealRange(element, (event as CustomEvent<CbsRange>).detail);
    const target = element.closest('[data-code-field]')!;
    target.addEventListener(CODE_FIELD_REVEAL, reveal);
    return () => target.removeEventListener(CODE_FIELD_REVEAL, reveal);
  }, []);

  const label = aria['aria-label'] ?? parts?.field ?? name;
  const describe = (snapshot: PlainFieldSnapshot): EditorFocusFieldReport => ({
    ...parts!,
    label,
    language,
    length: snapshot.length,
    ...(snapshot.usesCbs ? { usesCbs: true as const } : {}),
    ...(snapshot.selection ? { selection: snapshot.selection } : {}),
  });

  const remember = (element: HTMLTextAreaElement, focused: boolean) => {
    if (!focused || !helperActive || !fieldBridge) return;
    const snapshot = plainSnapshot(element);
    setSelection(snapshot.selection ? { name, value } : null);
    fieldBridge.publish(describe(snapshot));
  };

  const askAbout = () => {
    if (!ask || !parts) return;
    const snapshot = field.current
      ? plainSnapshot(field.current)
      : { length: value.length, usesCbs: value.includes('{{') };
    ask({ section: parts.section, field: describe(snapshot) });
  };

  const textarea = (
    <textarea
      {...aria}
      id={id}
      ref={field}
      data-code-field={helperActive ? undefined : name}
      className={helperActive ? undefined : className}
      rows={rows}
      maxLength={maxLength}
      disabled={disabled}
      readOnly={readOnly}
      placeholder={placeholder}
      spellCheck={spellCheck}
      data-font={font}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onFocus={(event) => remember(event.currentTarget, true)}
      onSelect={(event) => remember(event.currentTarget, true)}
      onBlur={(event) => remember(event.currentTarget, false)}
    />
  );

  if (!helperActive) return textarea;
  const helperLabel = selected
    ? `${label}에서 선택한 부분 도우미에게 묻기`
    : `${label} 도우미에게 묻기`;
  return (
    <div
      className={className ? `code-field ${className}` : 'code-field'}
      data-code-field={name}
      data-font={font}
      data-readonly={readOnly || undefined}
      data-disabled={disabled || undefined}
      data-editor-helper
    >
      {textarea}
      <IconButton
        className="code-field-helper"
        data-selection={selected || undefined}
        label={helperLabel}
        icon={HelperIcon}
        size={16}
        onClick={askAbout}
      />
    </div>
  );
}
