import type { CbsDiagnostic } from './cbs-analysis.js';

export const EDITOR_FOCUS_SELECTION_MAX_CHARS = 2000;
export const EDITOR_FOCUS_DIAGNOSTICS_MAX = 10;
export const EDITOR_FOCUS_LABEL_MAX_CHARS = 200;
export const EDITOR_FOCUS_NAME_MAX_CHARS = 100;
export const EDITOR_FOCUS_SECTIONS_MAX = 32;

export type EditorFocusLanguage = 'cbs' | 'html' | 'lua';
export type EditorFocusItem = { index: number; label: string; id?: string };
export type EditorFocusField = {
  section: string;
  item: number | null;
  field: string;
  label: string;
  language: EditorFocusLanguage;
  length: number;
  usesCbs?: true;
};
export type EditorFocusSelection = { from: number; to: number; text: string; truncated?: true };
export type EditorFocusDiagnostic = {
  code: CbsDiagnostic['code'];
  severity: CbsDiagnostic['severity'];
  from: number;
  to: number;
  line: number;
  column: number;
  name?: string;
};
export type EditorFocus = {
  section: string;
  item?: EditorFocusItem;
  field?: EditorFocusField;
  selection?: EditorFocusSelection;
  diagnostics?: EditorFocusDiagnostic[];
  diagnosticsOmitted?: number;
  diagnostic?: EditorFocusDiagnostic;
  unsavedSections?: string[];
};

export function editorFocusSelection(
  text: string,
  from: number,
  to: number
): EditorFocusSelection | undefined {
  const start = Math.max(0, Math.min(from, to, text.length));
  const end = Math.min(text.length, Math.max(from, to));
  if (end <= start) return undefined;
  const truncated = end - start > EDITOR_FOCUS_SELECTION_MAX_CHARS;
  return {
    from: start,
    to: end,
    text: text.slice(start, truncated ? start + EDITOR_FOCUS_SELECTION_MAX_CHARS : end),
    ...(truncated ? { truncated: true as const } : {}),
  };
}

export type EditorFocusFieldReport = EditorFocusField & {
  selection?: EditorFocusSelection;
  diagnostics?: EditorFocusDiagnostic[];
  diagnosticsOmitted?: number;
};

export function composeEditorFocus(
  section: string,
  item: EditorFocusItem | undefined,
  report: EditorFocusFieldReport | undefined,
  withSelection: boolean,
  diagnostic?: EditorFocusDiagnostic
): EditorFocus {
  const { selection, diagnostics, diagnosticsOmitted, ...field } = report ?? {};
  return {
    section,
    ...(item
      ? {
          item: {
            index: item.index,
            label: item.label.slice(0, EDITOR_FOCUS_LABEL_MAX_CHARS),
            ...(item.id && item.id.length <= EDITOR_FOCUS_NAME_MAX_CHARS ? { id: item.id } : {}),
          },
        }
      : {}),
    ...(report
      ? {
          field: {
            ...(field as EditorFocusField),
            label: (field as EditorFocusField).label.slice(0, EDITOR_FOCUS_LABEL_MAX_CHARS),
          },
          ...(withSelection && selection ? { selection } : {}),
          ...(diagnostics?.length
            ? { diagnostics, ...(diagnosticsOmitted ? { diagnosticsOmitted } : {}) }
            : {}),
        }
      : {}),
    ...(diagnostic ? { diagnostic } : {}),
  };
}
