import { createContext } from 'react';
import type { EditorFocus } from '../../../core/editor-focus.js';

export type EditorHelperOpener = (focus: EditorFocus) => void;
export const EditorHelperContext = createContext<EditorHelperOpener | null>(null);

type Subject = { label: (name: string) => string; code: boolean; prose: boolean };

const ITEM_SUBJECTS: Record<string, Subject> = {
  lore: { label: () => '이 로어 항목', code: false, prose: true },
  documents: { label: () => '이 참고 문서', code: false, prose: true },
  openings: { label: () => '이 첫 장면', code: false, prose: true },
  controls: { label: () => '이 작품 옵션', code: false, prose: false },
  views: { label: () => '이 커스텀 뷰', code: true, prose: false },
  presentation: { label: () => '이 시각 프리셋', code: false, prose: false },
  narrative: { label: () => '이 인물과 서사 항목', code: false, prose: true },
  regex: { label: () => '이 정규식', code: true, prose: false },
  triggers: { label: () => '이 트리거', code: true, prose: false },
  blocks: { label: () => '이 프롬프트 블록', code: true, prose: true },
  variables: { label: () => '이 토글', code: true, prose: false },
};
const CODE_SECTIONS = new Set(['regex', 'triggers', 'variables', 'views']);

function fieldLanguageLabel(language: NonNullable<EditorFocus['field']>['language'], name: string) {
  switch (language) {
    case 'lua':
      return '이 Lua 코드';
    case 'ts':
      return '이 TypeScript 코드';
    case 'js':
      return '이 JavaScript 코드';
    case 'css':
      return '이 CSS';
    case 'html':
      return '이 HTML';
    default:
      return name;
  }
}

function subject(focus: EditorFocus): Subject {
  const { field, item, section } = focus;
  const codeField =
    !!field &&
    ((field.language !== 'cbs' && field.language !== 'markdown') || CODE_SECTIONS.has(section));
  if (focus.selection) return { label: () => '선택한 부분', code: codeField, prose: !codeField };
  if (item && section === 'greetings')
    return {
      label: () => (item.index === 0 ? '첫 메시지' : '이 추가 인사말'),
      code: false,
      prose: true,
    };
  if (field && section === 'views' && ['ts', 'js', 'css', 'html'].includes(field.language)) {
    return {
      label: (name) => fieldLanguageLabel(field.language, name),
      code: true,
      prose: false,
    };
  }
  const known = item ? ITEM_SUBJECTS[section] : undefined;
  if (known) return known;
  if (field)
    return {
      label: (name) => fieldLanguageLabel(field.language, name),
      code: codeField,
      prose: !codeField,
    };
  return { label: () => '이 부분', code: false, prose: true };
}

export const EDITOR_HELPER_SUGGESTION_LIMIT = 4;

export function editorHelperSubject(focus: EditorFocus) {
  return subject(focus).label(focus.field?.label ?? focus.item?.label ?? '');
}

export function editorHelperSuggestions(focus: EditorFocus): string[] {
  const about = subject(focus);
  const target = editorHelperSubject(focus);
  const flagged = !!focus.diagnostic || !!focus.diagnostics?.length;
  const checkable = about.code || !!focus.field?.usesCbs;
  const requests = [
    focus.diagnostic ? '이 오류 고쳐 줘' : flagged ? `${target}의 오류 고쳐 줘` : '',
    focus.section === 'lore' && focus.item && !focus.selection
      ? `${target}의 키워드와 내용이 맞는지 봐 줘`
      : '',
    about.code ? `${target} 설명해 줘` : '',
    checkable && !flagged ? `${target}에 문제 없는지 점검해 줘` : '',
    about.prose ? `${target} 다듬어 줘` : '',
    about.prose ? `${target} 더 짧게 줄여 줘` : '',
    about.prose && !focus.selection ? `${target} 이어서 써 줘` : '',
  ];
  return requests.filter(Boolean).slice(0, EDITOR_HELPER_SUGGESTION_LIMIT);
}
