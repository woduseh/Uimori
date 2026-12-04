import type { RisuContent } from '../../../core/risu-content.js';
import type { RisuPrompt } from '../../../core/risu-prompt.js';
import type { ContentEditModel, ResourceModel } from '../../../core/resource-editing.js';
import {
  nativeRisuBackground,
  nativeRisuExtension,
  nativeRisuLore,
  nativeRisuModuleBackground,
} from '../../../core/risu-native.js';
import { readTranslationGuide } from '../../../core/translation-guide.js';
import { readIllustrationAppearanceProfiles } from '../../../core/illustration-profiles.js';

export type StudioKind = 'bot' | 'persona' | 'module' | 'prompt';
export type StudioGroup = 'story' | 'presentation' | 'behavior' | 'source';
export type StudioSectionDefinition<Id extends string, Doc> = {
  id: Id;
  group?: StudioGroup;
  labelKey: string;
  kinds: readonly StudioKind[];
  defaultFor: readonly StudioKind[];
  available?: (doc: Doc) => boolean;
  hasData: (doc: Doc) => boolean;
  count?: (doc: Doc) => number;
  owns: (path: string) => boolean;
  drafts?: readonly string[];
  layout: 'list' | 'canvas';
};
export type StudioSection<K extends string> = {
  id: K;
  title: string;
  count?: number;
  group?: string;
  more?: boolean;
  changed?: boolean;
};

export type ContentSection =
  | 'basic'
  | 'greetings'
  | 'lore'
  | 'instructions'
  | 'assets'
  | 'appearances'
  | 'translation'
  | 'display'
  | 'variables'
  | 'triggers'
  | 'regex'
  | 'modules'
  | 'source';
export type PresetSection = 'blocks' | 'options' | 'variables' | 'regex';
export type PresetDocument = { program: RisuPrompt };

const CONTENT_KINDS = ['bot', 'persona', 'module'] as const;
const groupLabels: Record<StudioGroup, string> = {
  story: '이야기',
  presentation: '표현과 시각',
  behavior: '동작과 코드',
  source: '원본',
};
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const filled = (value: unknown) => !!text(value).trim();
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const matches = (pattern: RegExp) => (path: string) => pattern.test(path);

export function isStandaloneModule(content: RisuContent) {
  return !Object.keys(content.nativeRisu.card).length && !!content.nativeRisu.module;
}
const authoredSource = (content: RisuContent) =>
  isStandaloneModule(content) ? content.nativeRisu.module! : content.nativeRisu.card;
const greetingCount = (content: RisuContent) => {
  const items = [
    content.nativeRisu.card.first_mes,
    ...list(content.nativeRisu.card.alternate_greetings),
  ];
  return items.length === 1 && !filled(items[0]) ? 0 : items.length;
};
const scripts = (content: RisuContent, card: string, module: string) =>
  list(
    content.nativeRisu.module
      ? object(content.nativeRisu.module)[module]
      : nativeRisuExtension(content.nativeRisu)[card]
  );

export const contentSectionRegistry: readonly StudioSectionDefinition<
  ContentSection,
  RisuContent
>[] = [
  {
    id: 'basic',
    group: 'story',
    labelKey: '기본 정보',
    kinds: CONTENT_KINDS,
    defaultFor: CONTENT_KINDS,
    hasData: (content) => filled(authoredSource(content).description) || !!content.portraitImageId,
    owns: (path) =>
      /^\/package\/portraitImageId$|^\/package\/nativeRisu\/(card|module)\/(name|description)$/u.test(
        path
      ) || isAuthoringPath(path),
    layout: 'canvas',
  },
  {
    id: 'greetings',
    group: 'story',
    labelKey: '첫 메시지',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot'],
    available: (content) => !isStandaloneModule(content),
    hasData: (content) => greetingCount(content) > 0,
    count: greetingCount,
    owns: matches(/\/(first_mes|alternate_greetings)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'lore',
    group: 'story',
    labelKey: '로어북',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) => nativeRisuLore(content.nativeRisu).length > 0,
    count: (content) => nativeRisuLore(content.nativeRisu).length,
    owns: matches(/^\/package\/loreActivation(\/|$)|\/(character_book|lorebook)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'instructions',
    group: 'story',
    labelKey: '추가 지침',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot'],
    available: (content) => !isStandaloneModule(content),
    hasData: (content) =>
      filled(content.nativeRisu.card.post_history_instructions) ||
      filled(content.nativeRisu.card.mes_example),
    owns: matches(/\/(system_prompt|post_history_instructions|depth_prompt|mes_example)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'assets',
    group: 'presentation',
    labelKey: '에셋',
    kinds: CONTENT_KINDS,
    defaultFor: CONTENT_KINDS,
    hasData: (content) => !!content.images?.length,
    count: (content) => content.images?.length ?? 0,
    owns: matches(/^\/package\/images(\/|$)|\/(assets|emotions)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'appearances',
    group: 'presentation',
    labelKey: '기본 인물 외형',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'persona'],
    hasData: (content) => readIllustrationAppearanceProfiles(authoredSource(content)).length > 0,
    owns: matches(/\/uimori\/illustrationProfiles(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'translation',
    group: 'presentation',
    labelKey: '번역 지침',
    kinds: CONTENT_KINDS,
    defaultFor: CONTENT_KINDS,
    hasData: (content) => {
      const guide = readTranslationGuide(authoredSource(content));
      return filled(guide.instructions) || guide.terms.length > 0;
    },
    owns: matches(/\/uimori\/translationGuide(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'display',
    group: 'presentation',
    labelKey: '배경 HTML과 CSS',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) =>
      filled(
        isStandaloneModule(content)
          ? nativeRisuModuleBackground(content.nativeRisu)
          : nativeRisuBackground(content.nativeRisu)
      ) || !!content.imageHandoff,
    owns: matches(
      /^\/package\/imageHandoff(\/|$)|\/(backgroundHTML|backgroundEmbedding|css)(\/|$)/u
    ),
    layout: 'canvas',
  },
  {
    id: 'variables',
    group: 'behavior',
    labelKey: '변수와 토글 초기값',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) =>
      isStandaloneModule(content)
        ? filled(content.nativeRisu.module?.defaultVariables) ||
          filled(content.nativeRisu.module?.customModuleToggle)
        : filled(nativeRisuExtension(content.nativeRisu).defaultVariables) ||
          filled(nativeRisuExtension(content.nativeRisu).toggles),
    owns: matches(/\/(defaultVariables|customModuleToggle|toggles)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'triggers',
    group: 'behavior',
    labelKey: '트리거 / Lua',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) => scripts(content, 'triggerscript', 'trigger').length > 0,
    count: (content) => scripts(content, 'triggerscript', 'trigger').length,
    owns: matches(/\/(triggerscript|trigger|lua)(\/|$)/u),
    drafts: ['package.native.triggers'],
    layout: 'canvas',
  },
  {
    id: 'regex',
    group: 'behavior',
    labelKey: '정규식',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) => scripts(content, 'customScripts', 'regex').length > 0,
    count: (content) => scripts(content, 'customScripts', 'regex').length,
    owns: matches(/\/(customScripts|regex)(\/|$)/u),
    drafts: ['package.native.regex'],
    layout: 'list',
  },
  {
    id: 'modules',
    group: 'behavior',
    labelKey: '함께 쓰는 모듈',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot'],
    hasData: (content) => !!content.modules?.length,
    count: (content) => content.modules?.length ?? 0,
    owns: matches(/^\/package\/modules(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'source',
    group: 'source',
    labelKey: 'JSON 소스',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot'],
    hasData: () => false,
    owns: () => false,
    drafts: ['package.native.source'],
    layout: 'canvas',
  },
];

const presetRegex = (doc: PresetDocument) =>
  list(
    doc.program.nativeRisuPreset.preset.regex ?? doc.program.nativeRisuPreset.preset.presetRegex
  );

export const presetSectionRegistry: readonly StudioSectionDefinition<
  PresetSection,
  PresetDocument
>[] = [
  {
    id: 'blocks',
    labelKey: '구성',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => list(doc.program.nativeRisuPreset.preset.promptTemplate).length > 0,
    count: (doc) => list(doc.program.nativeRisuPreset.preset.promptTemplate).length,
    owns: matches(/\/promptTemplate(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'options',
    labelKey: '기본 옵션',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: () => false,
    owns: () => false,
    layout: 'canvas',
  },
  {
    id: 'variables',
    labelKey: '변수와 토글',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: () => false,
    owns: matches(
      /\/(defaultVariables|templateDefaultVariables|customPromptTemplateToggle)(\/|$)/u
    ),
    drafts: ['prompt.native.toggles', 'prompt.native.defaults', 'prompt.native.pendingParts'],
    layout: 'canvas',
  },
  {
    id: 'regex',
    labelKey: '정규식',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => presetRegex(doc).length > 0,
    count: (doc) => presetRegex(doc).length,
    owns: matches(/\/(regex|presetRegex|customScripts)(\/|$)/u),
    drafts: ['prompt.native.regex'],
    layout: 'list',
  },
];

const definition = <Id extends string, Doc>(
  registry: readonly StudioSectionDefinition<Id, Doc>[],
  id: Id
) => registry.find((section) => section.id === id)!;

export const contentSectionLabelKey = (id: ContentSection) =>
  definition(contentSectionRegistry, id).labelKey;
export const presetSectionLabelKey = (id: PresetSection) =>
  definition(presetSectionRegistry, id).labelKey;

export function contentSection(path: string): ContentSection | null {
  return contentSectionRegistry.find((section) => section.owns(path))?.id ?? null;
}
export function presetSection(path: string): PresetSection | null {
  return presetSectionRegistry.find((section) => section.owns(path))?.id ?? null;
}
export function isAuthoringPath(path: string) {
  return /^\/package\/nativeRisu\/card\/(creator_notes|creator|character_version)(\/|$)/u.test(
    path
  );
}

export function availableSections<Id extends string, Doc>(
  registry: readonly StudioSectionDefinition<Id, Doc>[],
  doc: Doc
): Id[] {
  return registry
    .filter((section) => section.available?.(doc) ?? true)
    .map((section) => section.id);
}

export const MODULE_SECTION_ORDER: readonly ContentSection[] = [
  'lore',
  'triggers',
  'regex',
  'display',
  'variables',
  'assets',
  'translation',
  'basic',
];
const GROUP_ORDER: readonly StudioGroup[] = ['story', 'presentation', 'behavior', 'source'];

export function placeSections<Id extends string, Doc>(
  registry: readonly StudioSectionDefinition<Id, Doc>[],
  doc: Doc,
  kind: StudioKind,
  current: Id,
  pending: readonly string[] = [],
  order: readonly Id[] = []
): { id: Id; more: boolean }[] {
  const rank = (id: Id) => (order.includes(id) ? order.indexOf(id) : order.length);
  const groupRank = (group?: StudioGroup) =>
    Math.min(
      ...registry.filter((section) => section.group === group).map((section) => rank(section.id))
    );
  return registry
    .filter((section) => section.available?.(doc) ?? true)
    .sort(
      (a, b) =>
        groupRank(a.group) - groupRank(b.group) ||
        GROUP_ORDER.indexOf(a.group!) - GROUP_ORDER.indexOf(b.group!) ||
        rank(a.id) - rank(b.id)
    )
    .map((section) => ({
      id: section.id,
      more: !(
        section.defaultFor.includes(kind) ||
        section.id === current ||
        section.hasData(doc) ||
        !!section.drafts?.some((path) => pending.includes(path))
      ),
    }));
}

export function defaultContentSection(
  content: RisuContent,
  kind: Exclude<StudioKind, 'prompt'>
): ContentSection {
  const order = kind === 'module' ? MODULE_SECTION_ORDER : [];
  return (
    placeSections(contentSectionRegistry, content, kind, 'basic', [], order).find(({ id }) =>
      definition(contentSectionRegistry, id).defaultFor.includes(kind)
    )?.id ?? 'basic'
  );
}

function resolve<Id extends string, Doc>(
  section: StudioSectionDefinition<Id, Doc>,
  doc: Doc,
  title = section.labelKey
): StudioSection<Id> {
  return {
    id: section.id,
    title,
    ...(section.count ? { count: section.count(doc) } : {}),
    ...(section.group ? { group: groupLabels[section.group] } : {}),
  };
}

export function contentSections(
  content: RisuContent,
  kind: Exclude<StudioKind, 'prompt'>,
  current: ContentSection,
  pending: readonly string[] = []
): StudioSection<ContentSection>[] {
  return placeSections(
    contentSectionRegistry,
    content,
    kind,
    current,
    pending,
    kind === 'module' ? MODULE_SECTION_ORDER : []
  ).map(({ id, more }) => ({
    ...resolve(definition(contentSectionRegistry, id), content),
    ...(more ? { more } : {}),
  }));
}
export function presetSections(program: RisuPrompt): StudioSection<PresetSection>[] {
  const doc = { program };
  return presetSectionRegistry
    .filter((section) => section.available?.(doc) ?? true)
    .map((section) => resolve(section, doc));
}

export type ChangedSection<K extends string> = StudioSection<K> & { pending: boolean };

function sectionPlacer<Id extends string, Doc>(
  registry: readonly StudioSectionDefinition<Id, Doc>[],
  fallback: (path: string) => Id,
  shown: readonly StudioSection<Id>[]
) {
  const place = (id: Id) => (shown.some((section) => section.id === id) ? id : fallback(''));
  return {
    place,
    sectionOf: (path: string) =>
      place(registry.find((section) => section.owns(path))?.id ?? fallback(path)),
  };
}

function changedSections<Id extends string, Doc>(
  registry: readonly StudioSectionDefinition<Id, Doc>[],
  fallback: (path: string) => Id,
  shown: readonly StudioSection<Id>[],
  paths: readonly string[],
  drafts: readonly string[]
): ChangedSection<Id>[] {
  const { place, sectionOf } = sectionPlacer(registry, fallback, shown);
  const changed = new Set<Id>();
  const pending = new Set<Id>();
  for (const path of paths) changed.add(sectionOf(path));
  for (const key of drafts) {
    const owner = registry.find((section) =>
      section.drafts?.some((draft) => key === draft || key.startsWith(`${draft}.`))
    );
    if (owner) pending.add(place(owner.id));
  }
  if (drafts.length && !changed.size && !pending.size) pending.add(fallback(''));
  return shown
    .filter((section) => changed.has(section.id) || pending.has(section.id))
    .map((section) => ({ ...section, pending: pending.has(section.id) }));
}

const contentFallback = (path: string): ContentSection =>
  path.startsWith('/package/nativeRisu/') ? 'source' : 'basic';
const presetFallback = (): PresetSection => 'options';

export const contentChanges = (
  shown: readonly StudioSection<ContentSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
) => changedSections(contentSectionRegistry, contentFallback, shown, paths, drafts);
export const presetChanges = (
  shown: readonly StudioSection<PresetSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
) => changedSections(presetSectionRegistry, presetFallback, shown, paths, drafts);
export function authoredContentModel(model: ResourceModel): ResourceModel {
  const content = model as ContentEditModel;
  const {
    revision: _revision,
    title: _title,
    description: _description,
    body: _body,
    lore: _lore,
    loreFolders: _folders,
    ...authored
  } = content.package;
  return { ...content, package: authored as RisuContent };
}
export const contentChangeSection = (shown: readonly StudioSection<ContentSection>[]) =>
  sectionPlacer(contentSectionRegistry, contentFallback, shown).sectionOf;
export const presetChangeSection = (shown: readonly StudioSection<PresetSection>[]) =>
  sectionPlacer(presetSectionRegistry, presetFallback, shown).sectionOf;

export function promptBlockTypeLabels(): Record<string, string> {
  return {
    plain: '일반 텍스트',
    description: '캐릭터 설명',
    persona: '페르소나',
    lorebook: '로어북',
    chat: '대화 기록',
    authornote: '작가 노트',
    postEverything: '마지막 지침',
    cache: '캐시',
    chatML: 'ChatML',
  };
}
