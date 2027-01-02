import { formatNumber } from '../../lib/format.js';
import {
  editorChangeView,
  editorItemName,
  type EditorChangeKind,
  type EditorChangeView,
  type EditorFieldChange,
  type EditorListItem,
  type EditorListKind,
} from './editor-values.js';
import { promptBlockTypeLabels, type ChangedSection } from './studio-sections.js';
import { firstChangeOffset } from '../../ui/text-diff-rows.js';

const listItemFieldLabels: Record<'lore' | 'prompt' | 'terms', Record<string, string>> = {
  lore: {
    comment: '로어 이름',
    name: '로어 이름',
    content: '로어 본문',
    key: '로어 키워드',
    keys: '로어 키워드',
    secondkey: '보조 키워드',
    secondary_keys: '보조 키워드',
  },
  prompt: {
    name: '블록 이름',
    role: '메시지 역할',
    role2: '메시지 역할',
    text: '본문 (Risu CBS)',
  },
  terms: {
    source: '원문 표기',
    target: '사용할 표기',
    note: '조건과 설명',
  },
};
const NATIVE_PREFIX =
  /^\/(?:package\/nativeRisu\/(?:card|module)|program\/nativeRisuPreset\/preset)(?=\/|$)/u;

export type LabelPart = { text: string; identifier?: boolean };
export type ReviewCard<K extends string> = {
  id: string;
  section: K;
  change: EditorFieldChange;
  related: EditorFieldChange[];
  label: LabelPart[];
  name: string;
  badge: string | null;
  view: EditorChangeView;
  added: number;
  removed: number;
};
export type ReviewSection<K extends string> = ChangedSection<K> & { cards: ReviewCard<K>[] };
export type ReviewTotals = { sections: number; items: number; added: number; removed: number };
export type ChangeTarget<K extends string> = {
  section: K;
  item: number | null;
  field: string | null;
  path?: string;
  offset: number | null;
};

const fieldLabels: Partial<Record<EditorListKind, Record<string, string>>> = {
  ...listItemFieldLabels,
  documents: {
    title: '문서 제목',
    summary: '한 줄 요약',
    mode: '전달 방식',
    visibility: '공개 범위',
    tags: '태그',
    entityIds: '관련 인물과 항목',
    textMd: '문서 본문',
  },
  greetings: {
    title: '첫 장면 제목',
    textMd: '첫 장면 본문',
    hidden: '목록에서 숨김',
    visualPresetId: '시각 프리셋',
    card: '갤러리 카드',
    staging: '연출 설정',
  },
  controls: {
    id: '옵션 ID',
    label: '옵션 이름',
    type: '입력 형식',
    default: '기본값',
    description: '설명',
  },
  views: {
    tag: '태그 이름',
    title: '뷰 이름',
    description: '사용 지침',
    placement: '배치 방식',
    css: '뷰 전용 CSS',
    includeInPrompt: '프롬프트 포함',
  },
  scripts: {
    id: '모듈 경로',
    language: '언어',
    source: '소스 코드',
  },
  regex: {
    comment: '이름',
    type: '적용 단계',
    in: '찾을 표현식 (IN)',
    out: '바꿀 내용 (OUT)',
    ableFlag: '사용자 지정 플래그',
    flag: '플래그 소스',
  },
  triggers: { comment: '이름' },
};
const topFields: Record<string, string> = {
  '/title': '이름',
  '/description': '설명',
  '/work/premiseMd': '작품의 출발점',
  '/work/worldMd': '세계관',
  '/work/policy': '작품별 집필 설정',
  '/work/defaultOpeningId': '기본 첫 장면',
  '/work/documents': '참고 문서',
  '/work/controls': '작품 옵션',
  '/work/presentation': '표현과 UI',
  '/work/presentation/reader': '리더 기본 표현',
  '/work/presentation/css': '작품 전용 CSS',
  '/work/presentation/css/readerCss': '작품 리더 스테이지 CSS',
  '/work/presentation/css/viewCss': '커스텀 뷰 공통 CSS',
  '/work/portraitImageId': '대표 이미지',
  '/work/modules': '연결 모듈',
  '/work/defaultCastIds': '기본 등장 인물',
  '/work/protagonistIds': '주연 인물',
  '/work/defaultLocationId': '기본 장소',
  '/work/translationInstructionsMd': '번역 지침',
  '/work/extraTranslationTerms': '추가 번역 표기',
  '/work/visuals': '비주얼 설정',
  '/work/views': '커스텀 뷰',
  '/work/scripts': '작품 스크립트',
  '/work/fonts': '내장 글꼴',
  '/work/audio': '오디오',
  '/persona/profileMd': '페르소나 프로필',
  '/persona/note': '구분 메모',
  '/persona/documents': '추가 문서',
  '/persona/loreActivationMode': '문서 활성 방식',
  '/persona/appearanceProfiles': '기본 인물 외형',
  '/persona/translationGuide': '번역 지침',
  '/persona/portraitImageId': '대표 이미지',
  '/persona/images': '이미지',
  '/persona/modules': '연결 모듈',
  '/module/documents': '모듈 문서',
  '/module/loreActivationMode': '문서 활성 방식',
  '/module/appearanceProfiles': '기본 인물 외형',
  '/module/translationGuide': '번역 지침',
  '/module/portraitImageId': '대표 이미지',
  '/module/images': '이미지',
  '/module/modules': '연결 모듈',
  '/package/modules': '연결 모듈',
  '/program/defaultPolicy': '집필 방식 기본값',
  '/program/constitution': '핵심 원칙',
  '/program/direction': '집필 또는 번역 지침',
  '/program/controls': '옵션 정의',
  '/program/defaultControlValues': '기본 옵션값',
  '/package/nativeRisu/card/name': '이름',
  '/package/nativeRisu/module/name': '이름',
  '/package/nativeRisu/card/description': '카드 설명',
  '/package/nativeRisu/module/description': '모듈 설명',
  '/package/nativeRisu/card/first_mes': '기본 첫 메시지',
};
const policyFields: Record<string, string> = {
  mode: '집필 방식',
  'authorship/userCharacter': '유저 캐릭터 서술권',
  'authorship/actionOutcome': '행동 결과 판정',
  'authorship/responseUnit': '응답 단위',
  frame: '구도',
  form: '형식',
  'context/voice': '말투 예문 공급',
  'context/epistemicMode': '인식 경계',
  'context/preloadActiveCast': '관련 인물과 설정 자동 선택',
  'perspective/person': '기본 시점 인칭',
  'perspective/distance': '기본 시점 거리',
  'perspective/focalEntityId': '기본 초점 인물',
  'perspective/focalCharacterName': '기본 초점 인물 이름',
  'perspective/unreliableNarrator': '신뢰할 수 없는 서술자',
};
const badges: Partial<Record<EditorChangeKind, string>> = {
  added: '추가됨',
  removed: '삭제됨',
  moved: '순서 바뀜',
};
const CODE_FIELDS: Record<string, readonly string[]> = {
  basic: ['description', 'premiseMd', 'worldMd'],
  greetings: ['first_mes', 'alternate_greetings'],
  openings: ['textMd'],
  documents: ['textMd'],
  instructions: ['post_history_instructions', 'mes_example'],
  lore: ['content'],
  display: ['backgroundHTML', 'backgroundEmbedding'],
  views: ['css', 'readerCss', 'viewCss', 'source'],
  regex: ['in', 'out'],
  blocks: ['text', 'innerFormat', 'defaultText'],
};
const ITEM_BODY: Partial<Record<EditorListKind, string>> = {
  lore: 'content',
  documents: 'textMd',
  scripts: 'source',
  views: 'css',
  prompt: 'text',
  regex: 'in',
};

function itemLabel(item: EditorListItem): string {
  const name = editorItemName(item.value);
  const number = `#${formatNumber(item.index + 1)}`;
  switch (item.kind) {
    case 'greetings':
      return name || `대체 첫 메시지 ${formatNumber(Number(item.index + 1))}`;
    case 'lore':
      return name || '이름 없는 로어';
    case 'documents':
      return name || '이름 없는 참고 문서';
    case 'controls':
      return name || `작품 옵션 ${number}`;
    case 'views': {
      const tag = (item.value as { tag?: unknown } | null)?.tag;
      return name || (typeof tag === 'string' && tag ? `<ui:${tag}>` : `커스텀 뷰 ${number}`);
    }
    case 'scripts': {
      const id = (item.value as { id?: unknown } | null)?.id;
      return typeof id === 'string' && id ? id : name || `스크립트 모듈 ${number}`;
    }
    case 'regex':
      return name || '정규식';
    case 'prompt': {
      const value = item.value as { type?: unknown } | null;
      const type = typeof value?.type === 'string' ? value.type : '';
      return name || promptBlockTypeLabels()[type] || type || number;
    }
    default:
      return name || number;
  }
}

export function changeLabel(change: EditorFieldChange): LabelPart[] {
  if (change.item) {
    const parts: LabelPart[] = [{ text: itemLabel(change.item) }];
    const [field] = change.field;
    if (field !== undefined) {
      const key = fieldLabels[change.item.kind]?.[field];
      parts.push(
        key && change.field.length === 1
          ? { text: key }
          : { text: change.field.join('/'), identifier: true }
      );
    }
    return parts;
  }
  const policyField = /^\/(?:work\/policy|program\/defaultPolicy)\/(.+)$/u.exec(change.path);
  const known = policyField ? policyFields[policyField[1]!] : topFields[change.path];
  if (known) return [{ text: known }];
  const relative = change.path.replace(NATIVE_PREFIX, '').split('/').filter(Boolean);
  return [{ text: relative.join('/') || '/', identifier: true }];
}

const NATIVE_NAME = /^\/package\/nativeRisu\/(card|module)\/name$/u;
const NATIVE_NOTES = /^\/package\/nativeRisu\/(card\/creator_notes|module\/description)$/u;
const NATIVE_BODY = /^\/package\/nativeRisu\/card\/description$/u;
const NATIVE_GREETINGS = /^\/package\/nativeRisu\/card\/(first_mes|alternate_greetings)(\/|$)/u;
const NATIVE_LORE = /^\/package\/nativeRisu\/(card\/character_book|module\/lorebook)(\/|$)/u;
const NATIVE_DEFAULTS =
  /^\/package\/nativeRisu\/(card\/extensions\/risuai|module)\/defaultVariables(\/|$)/u;

const CONTENT_MIRRORS: readonly { mirror: string; source: RegExp }[] = [
  { mirror: '/title', source: NATIVE_NAME },
  { mirror: '/package/title', source: NATIVE_NAME },
  { mirror: '/package/identity/name', source: NATIVE_NAME },
  { mirror: '/description', source: NATIVE_NOTES },
  { mirror: '/package/description', source: NATIVE_NOTES },
  { mirror: '/text', source: NATIVE_BODY },
  { mirror: '/package/body', source: NATIVE_BODY },
  { mirror: '/package/starts', source: NATIVE_GREETINGS },
  { mirror: '/package/lore', source: NATIVE_LORE },
  { mirror: '/package/variableDefaults', source: NATIVE_DEFAULTS },
];

const mirrorOf = (path: string) =>
  CONTENT_MIRRORS.find(({ mirror }) => path === mirror || path.startsWith(`${mirror}/`));

function mirrorSources(changes: readonly EditorFieldChange[]) {
  const sources = new Map<EditorFieldChange, EditorFieldChange>();
  for (const change of changes) {
    const rule = mirrorOf(change.path);
    const source =
      rule &&
      changes.find(
        (other) => other !== change && !mirrorOf(other.path) && rule.source.test(other.path)
      );
    if (source) sources.set(change, source);
  }
  return sources;
}

export function reviewSections<K extends string>(
  sections: readonly ChangedSection<K>[],
  changes: readonly EditorFieldChange[],
  sectionOf: (path: string) => K
): ReviewSection<K>[] {
  const sources = mirrorSources(changes);
  const related = new Map<EditorFieldChange, EditorFieldChange[]>();
  const groups = new Map<K, EditorFieldChange[]>();
  for (const change of changes) {
    const source = sources.get(change);
    if (source) {
      related.set(source, [...(related.get(source) ?? []), change]);
      continue;
    }
    const id = sectionOf(change.path);
    groups.set(id, [...(groups.get(id) ?? []), change]);
  }
  return sections.map((section) => {
    const shown = groups.get(section.id) ?? [];
    const ids = new Set<string>();
    const cards = shown.map((change): ReviewCard<K> => {
      const label = changeLabel(change);
      const view = editorChangeView(change);
      const diff = view.type === 'text' && !('omitted' in view.diff) ? view.diff : null;
      let id = `${section.id}:${change.kind}:${change.path}`;
      while (ids.has(id)) id += "'";
      ids.add(id);
      return {
        id,
        section: section.id,
        change,
        related: related.get(change) ?? [],
        label,
        name: label.map((part) => part.text).join(' / '),
        badge: badges[change.kind] ?? null,
        view,
        added: diff?.added ?? 0,
        removed: diff?.removed ?? 0,
      };
    });
    return { ...section, cards };
  });
}

export function reviewTotals(sections: readonly ReviewSection<string>[]): ReviewTotals {
  let items = 0;
  let added = 0;
  let removed = 0;
  for (const section of sections) {
    if (section.summary) items++;
    for (const card of section.cards) {
      items++;
      added += card.added;
      removed += card.removed;
    }
  }
  return { sections: sections.length, items, added, removed };
}

function changedEffect(before: unknown, after: unknown) {
  if (!Array.isArray(after)) return undefined;
  const old = Array.isArray(before) ? before : [];
  const index = after.findIndex(
    (effect, position) => JSON.stringify(effect) !== JSON.stringify(old[position])
  );
  return index < 0 ? undefined : String(index);
}

function targetField(change: EditorFieldChange): { item: number | null; field: string } {
  if (change.item) {
    const { kind, index } = change.item;
    const [first, second] = change.field;
    if (kind === 'greetings') {
      if (change.path.startsWith('/work/openings')) {
        return { item: index, field: first ?? 'textMd' };
      }
      return { item: index + 1, field: 'alternate_greetings' };
    }
    if (first === undefined) return { item: index, field: ITEM_BODY[kind] ?? '' };
    if (kind === 'triggers' && first === 'effect') {
      const effect = second ?? changedEffect(change.before, change.after);
      if (effect !== undefined) return { item: index, field: `effect.${effect}` };
    }
    if (kind === 'regex' && (first === 'find' || first === 'replace'))
      return { item: index, field: first === 'find' ? 'in' : 'out' };
    return { item: index, field: first };
  }
  const key = change.path.split('/').at(-1) ?? '';
  return key === 'first_mes' ? { item: 0, field: key } : { item: null, field: key };
}

const isCodeField = (section: string, field: string) =>
  !!CODE_FIELDS[section]?.includes(field) ||
  (section === 'triggers' && /^effect\.\d+$/u.test(field));

const effectCode = (effects: unknown, index: number) => {
  const effect = Array.isArray(effects) ? effects[index] : undefined;
  const code =
    effect && typeof effect === 'object' ? (effect as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : '';
};

function effectOffset(change: EditorFieldChange, field: string) {
  const index = Number(field.slice('effect.'.length));
  const before = effectCode(change.before, index);
  const after = effectCode(change.after, index);
  if (before === after) return null;
  let offset = 0;
  while (offset < before.length && before[offset] === after[offset]) offset++;
  return Math.min(offset, after.length);
}

export function changeTarget<K extends string>(card: ReviewCard<K>): ChangeTarget<K> {
  const { change, section, view } = card;
  if (change.kind === 'removed' && change.item && !change.field.length)
    return { section, item: null, field: null, path: change.path, offset: null };
  const { item, field } = targetField(change);
  const code = isCodeField(section, field);
  const effect = change.item?.kind === 'triggers' && change.field.join('/') === 'effect';
  return {
    section,
    item,
    field: code ? field : null,
    path: change.path,
    offset: !code
      ? null
      : effect
        ? effectOffset(change, field)
        : view.type === 'text' && 'hunks' in view.diff
          ? firstChangeOffset(view.diff.hunks)
          : null,
  };
}

const UNSAFE_REVERT =
  /^\/(package|work|persona|module)\/(portraitImageId|images)(\/|$)|^\/work\/(fonts|audio\/tracks)(\/|$)|\/(assets|emotions)(\/|$)/u;

export function canRevert(card: ReviewCard<string>, section: ChangedSection<string>): boolean {
  return !section.pending && card.view.type !== 'summary' && !UNSAFE_REVERT.test(card.change.path);
}
