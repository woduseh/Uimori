import { useEffect, useEffectEvent, useState } from 'react';
import { formatNumber } from '../../lib/format.js';
import { codeFieldName } from '../../ui/code-field-reveal.js';
import {
  editorChangeView,
  editorFieldChanges,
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
  '/work/defaultPolicy': '집필 정책 기본값',
  '/work/defaultOpeningId': '기본 첫 장면',
  '/work/documents': '참고 문서',
  '/work/controls': '작품 옵션',
  '/work/startSetup': '시작 설정',
  '/work/presentation': '표현과 UI',
  '/work/presentation/reader': '리더 기본 표현',
  '/work/presentation/storyUi': '이야기 UI 기본값',
  '/work/presentation/storyUi/guideMd': '이야기 UI 가이드',
  '/work/presentation/storyUi/starterPins': '시작 현황판',
  '/work/portraitImageId': '대표 이미지',
  '/package/nativeRisu/card/name': '이름',
  '/package/nativeRisu/module/name': '이름',
  '/package/nativeRisu/card/description': '카드 설명',
  '/package/nativeRisu/module/description': '모듈 설명',
  '/package/nativeRisu/card/first_mes': '기본 첫 메시지',
};
const badges: Partial<Record<EditorChangeKind, string>> = {
  added: '추가됨',
  removed: '삭제됨',
  moved: '순서 바뀜',
};
const CODE_FIELDS: Record<string, readonly string[]> = {
  basic: ['description'],
  greetings: ['first_mes', 'alternate_greetings'],
  instructions: ['post_history_instructions', 'mes_example'],
  lore: ['content'],
  display: ['backgroundHTML', 'backgroundEmbedding'],
  regex: ['in', 'out'],
  blocks: ['text', 'innerFormat', 'defaultText'],
};
const ITEM_BODY: Partial<Record<EditorListKind, string>> = {
  lore: 'content',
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
  const known = topFields[change.path];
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
  for (const section of sections)
    for (const card of section.cards) {
      items++;
      added += card.added;
      removed += card.removed;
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
    if (kind === 'greetings') return { item: index + 1, field: 'alternate_greetings' };
    const [first, second] = change.field;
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
    return { section, item: null, field: null, offset: null };
  const { item, field } = targetField(change);
  const code = isCodeField(section, field);
  const effect = change.item?.kind === 'triggers' && change.field.join('/') === 'effect';
  return {
    section,
    item,
    field: code ? field : null,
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
  /^\/(package|work)\/(portraitImageId|images)(\/|$)|\/(assets|emotions)(\/|$)/u;

export function canRevert(card: ReviewCard<string>, section: ChangedSection<string>): boolean {
  return !section.pending && card.view.type !== 'summary' && !UNSAFE_REVERT.test(card.change.path);
}

function itemFieldNames(change: EditorFieldChange): string[] {
  const item = change.item!;
  if (item.kind === 'greetings') return [''];
  const value = change.after;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const names = Object.keys(record).filter((key) => typeof record[key] === 'string');
  if (item.kind === 'triggers' && Array.isArray(record.effect))
    record.effect.forEach((effect, index) => {
      if (
        effect &&
        typeof effect === 'object' &&
        typeof (effect as { code?: unknown }).code === 'string'
      )
        names.push(`effect/${index}`);
    });
  return names;
}

const BASE_DELAY_MS = 300;

export function useCodeFieldBases(
  base: unknown,
  model: unknown,
  dirty: boolean,
  sectionOf: (path: string) => string
): ReadonlyMap<string, string> | null {
  const [bases, setBases] = useState<ReadonlyMap<string, string> | null>(null);
  const readSection = useEffectEvent(sectionOf);
  useEffect(() => {
    if (!dirty) {
      setBases(null);
      return;
    }
    const timer = setTimeout(
      () => setBases(codeFieldBases(editorFieldChanges(base, model), readSection)),
      BASE_DELAY_MS
    );
    return () => clearTimeout(timer);
  }, [base, model, dirty]);
  return bases;
}

export function codeFieldBases(
  changes: readonly EditorFieldChange[],
  sectionOf: (path: string) => string
): Map<string, string> {
  const bases = new Map<string, string>();
  const remember = (change: EditorFieldChange, section: string, before: string) => {
    const { item, field } = targetField(change);
    if (isCodeField(section, field)) bases.set(codeFieldName(section, item, field), before);
  };
  for (const change of changes) {
    if (change.kind === 'removed' || change.kind === 'moved') continue;
    const section = sectionOf(change.path);
    if (change.item && !change.field.length && change.kind === 'added') {
      for (const name of itemFieldNames(change))
        remember({ ...change, field: name ? name.split('/') : [] }, section, '');
      continue;
    }
    if (
      change.item?.kind === 'triggers' &&
      change.field.length === 1 &&
      change.field[0] === 'effect'
    ) {
      const effects = Array.isArray(change.after) ? change.after : [];
      effects.forEach((effect, index) => {
        const code =
          effect && typeof effect === 'object' ? (effect as { code?: unknown }).code : undefined;
        const before = effectCode(change.before, index);
        if (typeof code === 'string' && code !== before)
          bases.set(codeFieldName(section, change.item!.index, `effect.${index}`), before);
      });
      continue;
    }
    if (typeof change.after !== 'string') continue;
    remember(change, section, typeof change.before === 'string' ? change.before : '');
  }
  return bases;
}
