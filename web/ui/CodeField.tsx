import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { lineFeedRange, type CbsRange } from '../../core/cbs-analysis.js';
import {
  editorFocusSelection,
  type EditorFocusDiagnostic,
  type EditorFocusFieldReport,
  type EditorFocusSelection,
} from '../../core/editor-focus.js';
import { PanelErrorBoundary } from './deferredPanel.js';
import { CODE_FIELD_REVEAL, codeFieldParts } from './code-field-reveal.js';
import { IconButton } from './IconButton.js';
import { HelperIcon } from './ui-icons.js';

import './code-field.css';

export type CodeLanguage = 'cbs' | 'html' | 'lua';
export type CbsNames = { chat: string[]; temp: string[]; global: string[]; toggles: string[] };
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
export const CbsNamesContext = createContext<CbsNames | null>(null);
export const CodeFieldBaseContext = createContext<ReadonlyMap<string, string> | null>(null);
export const CodeFieldActiveContext = createContext<boolean>(true);
export const CodeFieldEditorContext = createContext<CodeFieldEditorBridge | null>(null);

export type CodeFieldProps = {
  value: string;
  onChange: (value: string) => void;
  language?: CodeLanguage;
  className?: string;
  rows?: number;
  disabled?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  spellCheck?: boolean;
  font?: 'body' | 'mono';
  name: string;
  base?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
};

export type CodeFieldHandoff = {
  focused: boolean;
  selectionStart: number;
  selectionEnd: number;
};

export type CodeFieldSnapshot = {
  length: number;
  usesCbs: boolean;
  selection?: EditorFocusSelection;
  diagnostics: EditorFocusDiagnostic[];
  diagnosticsOmitted: number;
  diagnostic?: EditorFocusDiagnostic;
};
export type CodeFieldController = { snapshot: (diagnostic?: CbsRange) => CodeFieldSnapshot };
export type CodeFieldHelper = {
  controller: RefObject<CodeFieldController | null>;
  report: (snapshot: CodeFieldSnapshot) => void;
  pending: (flush: (() => void) | null) => void;
  askDiagnostic: (range: CbsRange) => void;
  action: ReactNode;
};
export const CODE_FIELD_ASK_DIAGNOSTIC = 'code-field-ask-diagnostic';

const CodeMirrorField = lazy(() => import('./CodeMirrorField.js'));

function plainSnapshot(element: HTMLTextAreaElement): CodeFieldSnapshot {
  const text = element.value;
  const selection = editorFocusSelection(text, element.selectionStart, element.selectionEnd);
  return {
    length: text.length,
    usesCbs: text.includes('{{'),
    ...(selection ? { selection } : {}),
    diagnostics: [],
    diagnosticsOmitted: 0,
  };
}

export function PlainCodeField({
  value,
  onChange,
  className,
  rows,
  disabled,
  readOnly,
  placeholder,
  spellCheck,
  font,
  handoff,
  helper,
  name,
  base: _base,
  language: _language,
  ...aria
}: CodeFieldProps & { handoff?: RefObject<CodeFieldHandoff>; helper?: CodeFieldHelper | null }) {
  const field = useRef<HTMLTextAreaElement>(null);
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
  useEffect(() => {
    if (!helper) return;
    helper.controller.current = {
      snapshot: () =>
        field.current
          ? plainSnapshot(field.current)
          : { length: 0, usesCbs: false, diagnostics: [], diagnosticsOmitted: 0 },
    };
  }, [helper]);
  const remember = (element: HTMLTextAreaElement, focused: boolean) => {
    if (focused) helper?.report(plainSnapshot(element));
    if (!handoff) return;
    handoff.current = {
      focused,
      selectionStart: element.selectionStart,
      selectionEnd: element.selectionEnd,
    };
  };
  const textarea = (
    <textarea
      {...aria}
      ref={field}
      data-code-field={helper ? undefined : name}
      className={helper ? undefined : className}
      rows={rows}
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
  return helper ? (
    <div
      className={className ? `code-field ${className}` : 'code-field'}
      data-code-field={name}
      data-font={font}
      data-editor-helper
    >
      {textarea}
      {helper.action}
    </div>
  ) : (
    textarea
  );
}

function useCodeFieldHelper(props: CodeFieldProps): CodeFieldHelper | null {
  const editor = useContext(CodeFieldEditorContext);
  const ask = editor?.ask ?? null;
  const field = editor?.field;
  const controller = useRef<CodeFieldController | null>(null);
  const [selection, setSelection] = useState<{ name: string; value: string } | null>(null);
  const selected = selection?.name === props.name && selection.value === props.value;
  if (selection && !selected) setSelection(null);
  const parts = codeFieldParts(props.name);
  if (!ask || !field || !parts) return null;
  const label = props['aria-label'] ?? parts.field;
  const language = props.language ?? 'cbs';
  const describe = ({ diagnostic: _diagnostic, ...snapshot }: CodeFieldSnapshot) => ({
    ...parts,
    label,
    language,
    length: snapshot.length,
    ...(snapshot.usesCbs ? { usesCbs: true as const } : {}),
    ...(snapshot.selection ? { selection: snapshot.selection } : {}),
    ...(snapshot.diagnostics.length ? { diagnostics: snapshot.diagnostics } : {}),
    ...(snapshot.diagnosticsOmitted ? { diagnosticsOmitted: snapshot.diagnosticsOmitted } : {}),
  });
  const askAbout = (range?: CbsRange) => {
    const snapshot = controller.current?.snapshot(range);
    if (!snapshot) return;
    ask({
      section: parts.section,
      field: describe(snapshot),
      ...(snapshot.diagnostic ? { diagnostic: snapshot.diagnostic } : {}),
    });
  };
  const name = selected ? `${label}에서 선택한 부분 도우미에게 묻기` : `${label} 도우미에게 묻기`;
  return {
    controller,
    report: (snapshot) => {
      setSelection(snapshot.selection ? { name: props.name, value: props.value } : null);
      field.publish(describe(snapshot));
    },
    pending: field.pending,
    askDiagnostic: askAbout,
    action: (
      <IconButton
        className="code-field-helper"
        data-selection={selected || undefined}
        label={name}
        icon={HelperIcon}
        size={16}
        onClick={() => askAbout()}
      />
    ),
  };
}

export function CodeField(props: CodeFieldProps) {
  const handoff = useRef<CodeFieldHandoff>({ focused: false, selectionStart: 0, selectionEnd: 0 });
  const active = useContext(CodeFieldActiveContext);
  const [activated, setActivated] = useState(active);
  if (active && !activated) setActivated(true);
  const names = useContext(CbsNamesContext);
  const bases = useContext(CodeFieldBaseContext);
  const helper = useCodeFieldHelper(props);
  const plain = <PlainCodeField {...props} handoff={handoff} helper={helper} />;
  if (!activated) return plain;
  return (
    <PanelErrorBoundary fallback={plain}>
      <Suspense fallback={plain}>
        <CodeMirrorField
          {...props}
          base={props.base ?? bases?.get(props.name)}
          handoff={handoff}
          names={names}
          helper={helper}
        />
      </Suspense>
    </PanelErrorBoundary>
  );
}
