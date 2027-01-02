import { isLegacyRisuContent } from '../../../core/content-model.js';
import {
  isNativeCreativeProgram,
  isNativeTranslationProgram,
  type MainWritingProgram,
  type NativeCreativeProgramV1,
  type NativeTranslationProgramV1,
} from '../../../core/native-creative-program.js';
import type { NativeModule } from '../../../core/native-module.js';
import type { NativePersona } from '../../../core/native-persona.js';
import type { NativeWork } from '../../../core/native-work.js';
import type { RisuContent } from '../../../core/risu-content.js';
import type { RisuPrompt } from '../../../core/risu-prompt.js';
import type { ContentEditModel, ResourceModel } from '../../../core/resource-editing.js';
import {
  nativeRisuBackground,
  nativeRisuExtension,
  nativeRisuLore,
  nativeRisuModuleBackground,
  nativeRisuSources,
} from '../../../core/risu-native.js';
import {
  hasTranslationGuideContent,
  readNativeTranslationGuide,
} from '../../../core/translation-guide.js';
import { readIllustrationAppearanceProfiles } from '../../../core/illustration-profiles.js';

export type StudioKind = 'bot' | 'persona' | 'module' | 'prompt';
export type StudioGroup = 'story' | 'presentation' | 'behavior' | 'source';
export type StudioSectionContext = {
  kind?: StudioKind;
  savedId?: string | null;
  narrativeCount?: number;
};
export type StudioSectionDefinition<Id extends string, Doc> = {
  id: Id;
  group?: StudioGroup;
  label: string;
  kinds: readonly StudioKind[];
  defaultFor: readonly StudioKind[];
  available?: (doc: Doc, ctx?: StudioSectionContext) => boolean;
  hasData: (doc: Doc, ctx?: StudioSectionContext) => boolean;
  count?: (doc: Doc, ctx?: StudioSectionContext) => number;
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
  | 'narrative'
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
  | 'source';
export type NativeWorkSection =
  | 'basic'
  | 'narrative'
  | 'documents'
  | 'openings'
  | 'controls'
  | 'presentation'
  | 'translation'
  | 'views'
  | 'assets'
  | 'source';
export type NativePersonaSection = 'basic' | 'documents' | 'appearances' | 'translation' | 'assets';
export type NativeModuleSection = 'documents' | 'basic' | 'translation' | 'appearances' | 'assets';
export type AnyContentSection =
  | ContentSection
  | NativeWorkSection
  | NativePersonaSection
  | NativeModuleSection;
export type PresetSection = 'blocks' | 'options' | 'variables' | 'regex';
export type NativePresetSection =
  | 'philosophy'
  | 'character'
  | 'prose'
  | 'preferences'
  | 'controls'
  | 'policy';
export type NativeTranslationPresetSection =
  | 'translation-principles'
  | 'translation-craft'
  | 'controls';
export type AnyPresetSection = PresetSection | NativePresetSection | NativeTranslationPresetSection;
export type PresetDocument = { program: RisuPrompt };
export type NativePresetDocument = { program: NativeCreativeProgramV1 };
export type NativeTranslationPresetDocument = { program: NativeTranslationProgramV1 };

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
    label: '기본 정보',
    kinds: CONTENT_KINDS,
    defaultFor: CONTENT_KINDS,
    hasData: (content) =>
      filled(authoredSource(content).description) ||
      !!content.portraitImageId ||
      Boolean(content.modules?.length),
    owns: (path) =>
      /^\/package\/(portraitImageId|modules)(\/|$)|^\/package\/nativeRisu\/(card|module)\/(name|description)$/u.test(
        path
      ) || isAuthoringPath(path),
    layout: 'canvas',
  },
  {
    id: 'greetings',
    group: 'story',
    label: '첫 메시지',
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
    label: '로어북',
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
    label: '추가 지침',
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
    id: 'narrative',
    group: 'story',
    label: '인물과 세계',
    kinds: ['bot'],
    defaultFor: [],
    available: (_doc, ctx) => ctx?.kind === 'bot' && Boolean(ctx?.savedId),
    hasData: (_doc, ctx) => (ctx?.narrativeCount ?? 0) > 0,
    count: (_doc, ctx) => ctx?.narrativeCount ?? 0,
    owns: () => false,
    layout: 'canvas',
  },
  {
    id: 'assets',
    group: 'presentation',
    label: '에셋',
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
    label: '기본 인물 외형',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'persona'],
    hasData: (content) => readIllustrationAppearanceProfiles(authoredSource(content)).length > 0,
    owns: matches(/\/uimori\/illustrationProfiles(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'translation',
    group: 'presentation',
    label: '번역 지침',
    kinds: CONTENT_KINDS,
    defaultFor: CONTENT_KINDS,
    hasData: (content) =>
      hasTranslationGuideContent(readNativeTranslationGuide(content.nativeRisu)),
    owns: matches(/\/uimori\/translationGuide(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'display',
    group: 'presentation',
    label: '배경 HTML과 CSS',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) =>
      filled(
        isStandaloneModule(content)
          ? nativeRisuModuleBackground(content.nativeRisu)
          : nativeRisuBackground(content.nativeRisu)
      ),
    owns: matches(/\/(backgroundHTML|backgroundEmbedding|css)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'variables',
    group: 'behavior',
    label: '변수와 토글 초기값',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) => {
      const sources = nativeRisuSources(content.nativeRisu);
      return filled(sources.defaultVariables.text) || filled(sources.toggles.text);
    },
    owns: matches(/\/(defaultVariables|customModuleToggle|toggles)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'triggers',
    group: 'behavior',
    label: '트리거 / Lua',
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
    label: '정규식',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot', 'module'],
    hasData: (content) => scripts(content, 'customScripts', 'regex').length > 0,
    count: (content) => scripts(content, 'customScripts', 'regex').length,
    owns: matches(/\/(customScripts|regex)(\/|$)/u),
    drafts: ['package.native.regex'],
    layout: 'list',
  },
  {
    id: 'source',
    group: 'source',
    label: 'JSON 소스',
    kinds: CONTENT_KINDS,
    defaultFor: ['bot'],
    hasData: () => false,
    owns: () => false,
    drafts: ['package.native.source'],
    layout: 'canvas',
  },
];

export const nativeWorkSectionRegistry: readonly StudioSectionDefinition<
  NativeWorkSection,
  NativeWork
>[] = [
  {
    id: 'basic',
    group: 'story',
    label: '기본 정보',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) =>
      filled(work.premiseMd) ||
      filled(work.worldMd) ||
      !!work.policy ||
      !!work.portraitImageId ||
      Boolean(work.modules?.length),
    owns: (path) =>
      /^\/(title|description)$|^\/work\/(premiseMd|worldMd|policy|portraitImageId|modules|defaultCastIds|protagonistIds|defaultLocationId)(\/|$)/u.test(
        path
      ),
    layout: 'canvas',
  },
  {
    id: 'narrative',
    group: 'story',
    label: '인물과 세계',
    kinds: ['bot'],
    defaultFor: ['bot'],
    available: (_work, ctx) => Boolean(ctx?.savedId),
    hasData: (_work, ctx) => (ctx?.narrativeCount ?? 0) > 0,
    count: (_work, ctx) => ctx?.narrativeCount ?? 0,
    owns: () => false,
    layout: 'canvas',
  },
  {
    id: 'documents',
    group: 'story',
    label: '참고 문서',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) => Boolean(work.documents?.length),
    count: (work) => work.documents?.length ?? 0,
    owns: matches(/^\/work\/documents(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'openings',
    group: 'story',
    label: '첫 장면',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) => work.openings.length > 0 || work.defaultOpeningId !== undefined,
    count: (work) => work.openings.length,
    owns: matches(/^\/work\/(openings|defaultOpeningId)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'controls',
    group: 'story',
    label: '작품 옵션',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) => Boolean(work.controls?.length),
    count: (work) => work.controls?.length ?? 0,
    owns: matches(/^\/work\/controls(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'presentation',
    group: 'presentation',
    label: '표현과 UI',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) =>
      Boolean(
        work.presentation?.reader ||
          work.visuals?.defaultDensity ||
          filled(work.visuals?.guideMd) ||
          work.visuals?.variants?.length ||
          Object.keys(work.visuals?.presets ?? {}).length ||
          Object.keys(work.visuals?.expressionAliases ?? {}).length
      ),
    owns: matches(
      /^\/work\/(presentation\/reader|visuals\/(defaultDensity|guideMd|variants|expressionAliases|presets))(\/|$)/u
    ),
    layout: 'canvas',
  },
  {
    id: 'translation',
    group: 'presentation',
    label: '번역 지침',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) =>
      filled(work.translationInstructionsMd) || Boolean(work.extraTranslationTerms?.length),
    count: (work) => work.extraTranslationTerms?.length ?? 0,
    owns: matches(/^\/work\/(translationInstructionsMd|extraTranslationTerms)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'views',
    group: 'presentation',
    label: '커스텀 뷰와 미디어',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) =>
      Boolean(
        work.views?.length ||
          work.scripts?.modules?.length ||
          work.fonts?.length ||
          work.audio?.tracks?.length ||
          filled(work.audio?.guideMd) ||
          filled(work.presentation?.css?.readerCss) ||
          filled(work.presentation?.css?.viewCss)
      ),
    count: (work) =>
      (work.views?.length ?? 0) +
      (work.scripts?.modules?.length ?? 0) +
      (work.fonts?.length ?? 0) +
      (work.audio?.tracks?.length ?? 0),
    owns: matches(/^\/work\/(views|scripts|fonts|audio|presentation\/css)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'assets',
    group: 'presentation',
    label: '에셋',
    kinds: ['bot'],
    defaultFor: ['bot'],
    hasData: (work) => work.images.length > 0,
    count: (work) => work.images.length,
    owns: matches(/^\/work\/(images|visuals\/assets)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'source',
    group: 'source',
    label: 'JSON 소스',
    kinds: ['bot'],
    defaultFor: [],
    hasData: () => false,
    owns: () => false,
    layout: 'canvas',
  },
];

export const nativePersonaSectionRegistry: readonly StudioSectionDefinition<
  NativePersonaSection,
  NativePersona
>[] = [
  {
    id: 'basic',
    group: 'story',
    label: '기본 정보',
    kinds: ['persona'],
    defaultFor: ['persona'],
    hasData: (persona) =>
      filled(persona.profileMd) ||
      filled(persona.note) ||
      Boolean(persona.portraitImageId) ||
      Boolean(persona.modules?.length),
    owns: matches(
      /^\/(title|description)$|^\/persona\/(profileMd|note|portraitImageId|modules)(\/|$)/u
    ),
    layout: 'canvas',
  },
  {
    id: 'documents',
    group: 'story',
    label: '추가 문서',
    kinds: ['persona'],
    defaultFor: [],
    hasData: (persona) => Boolean(persona.documents?.length),
    count: (persona) => persona.documents?.length ?? 0,
    owns: matches(/^\/persona\/(documents|loreActivationMode)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'appearances',
    group: 'presentation',
    label: '기본 인물 외형',
    kinds: ['persona'],
    defaultFor: ['persona'],
    hasData: (persona) => Boolean(persona.appearanceProfiles?.length),
    count: (persona) => persona.appearanceProfiles?.length ?? 0,
    owns: matches(/^\/persona\/appearanceProfiles(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'translation',
    group: 'presentation',
    label: '번역 지침',
    kinds: ['persona'],
    defaultFor: ['persona'],
    hasData: (persona) =>
      Boolean(persona.translationGuide && hasTranslationGuideContent(persona.translationGuide)),
    owns: matches(/^\/persona\/translationGuide(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'assets',
    group: 'presentation',
    label: '이미지',
    kinds: ['persona'],
    defaultFor: ['persona'],
    hasData: (persona) => persona.images.length > 0,
    count: (persona) => persona.images.length,
    owns: matches(/^\/persona\/images(\/|$)/u),
    layout: 'list',
  },
];

export const NATIVE_MODULE_SECTION_ORDER: readonly NativeModuleSection[] = [
  'documents',
  'basic',
  'translation',
  'appearances',
  'assets',
];

export const nativeModuleSectionRegistry: readonly StudioSectionDefinition<
  NativeModuleSection,
  NativeModule
>[] = [
  {
    id: 'documents',
    group: 'story',
    label: '문서',
    kinds: ['module'],
    defaultFor: ['module'],
    hasData: (mod) => mod.documents.length > 0,
    count: (mod) => mod.documents.length,
    owns: matches(/^\/module\/(documents|loreActivationMode)(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'basic',
    group: 'story',
    label: '기본 정보',
    kinds: ['module'],
    defaultFor: ['module'],
    hasData: (mod) => Boolean(mod.portraitImageId || mod.modules?.length),
    owns: matches(/^\/(title|description)$|^\/module\/(portraitImageId|modules)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'translation',
    group: 'presentation',
    label: '번역 지침',
    kinds: ['module'],
    defaultFor: ['module'],
    hasData: (mod) =>
      Boolean(mod.translationGuide && hasTranslationGuideContent(mod.translationGuide)),
    owns: matches(/^\/module\/translationGuide(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'appearances',
    group: 'presentation',
    label: '기본 인물 외형',
    kinds: ['module'],
    defaultFor: [],
    hasData: (mod) => Boolean(mod.appearanceProfiles?.length),
    count: (mod) => mod.appearanceProfiles?.length ?? 0,
    owns: matches(/^\/module\/appearanceProfiles(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'assets',
    group: 'presentation',
    label: '이미지',
    kinds: ['module'],
    defaultFor: [],
    hasData: (mod) => mod.images.length > 0,
    count: (mod) => mod.images.length,
    owns: matches(/^\/module\/images(\/|$)/u),
    layout: 'list',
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
    label: '구성',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => list(doc.program.nativeRisuPreset.preset.promptTemplate).length > 0,
    count: (doc) => list(doc.program.nativeRisuPreset.preset.promptTemplate).length,
    owns: matches(/\/promptTemplate(\/|$)/u),
    layout: 'list',
  },
  {
    id: 'options',
    label: '기본 옵션',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: () => false,
    owns: () => false,
    layout: 'canvas',
  },
  {
    id: 'variables',
    label: '변수와 토글',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: () => false,
    owns: matches(
      /\/(defaultVariables|templateDefaultVariables|customPromptTemplateToggle)(\/|$)/u
    ),
    drafts: ['prompt.native.toggles', 'prompt.native.pendingParts'],
    layout: 'canvas',
  },
  {
    id: 'regex',
    label: '정규식',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => presetRegex(doc).length > 0,
    count: (doc) => presetRegex(doc).length,
    owns: matches(/\/(regex|presetRegex|customScripts)(\/|$)/u),
    drafts: ['prompt.native.regex'],
    layout: 'list',
  },
];

export const nativePresetSectionRegistry: readonly StudioSectionDefinition<
  NativePresetSection,
  NativePresetDocument
>[] = [
  {
    id: 'philosophy',
    label: '집필 철학',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) =>
      filled(doc.program.constitution.welcomeMd) ||
      filled(doc.program.constitution.creativePrinciplesMd) ||
      filled(doc.program.constitution.modeContractMd),
    owns: matches(
      /^\/(title|role)$|^\/program\/(constitution\/(welcomeMd|creativePrinciplesMd|modeContractMd)|origin)(\/|$)/u
    ),
    layout: 'canvas',
  },
  {
    id: 'character',
    label: '인물과 세계',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => filled(doc.program.constitution.characterCraftMd),
    owns: matches(/^\/program\/constitution\/characterCraftMd(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'prose',
    label: '문체와 연출',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) =>
      filled(doc.program.constitution.proseCraftMd) ||
      filled(doc.program.direction.responseStyleMd),
    owns: matches(/^\/program\/(constitution\/proseCraftMd|direction\/responseStyleMd)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'preferences',
    label: '독자 취향',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) =>
      filled(doc.program.direction.readerPreferencesMd) || filled(doc.program.direction.handoffMd),
    owns: matches(/^\/program\/direction\/(readerPreferencesMd|handoffMd)(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'controls',
    label: '창작 옵션',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => (doc.program.controls?.length ?? 0) > 0,
    count: (doc) => doc.program.controls?.length ?? 0,
    owns: matches(/^\/program\/(controls|defaultControlValues)(\/|$)|^\/values(\/|$)/u),
    layout: 'canvas',
  },
  {
    id: 'policy',
    label: '집필 방식',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: () => true,
    owns: matches(/^\/program\/defaultPolicy(\/|$)/u),
    layout: 'canvas',
  },
];

export const nativeTranslationPresetSectionRegistry: readonly StudioSectionDefinition<
  NativeTranslationPresetSection,
  NativeTranslationPresetDocument
>[] = [
  {
    id: 'translation-principles',
    label: '번역 원칙',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) =>
      filled(doc.program.constitution.welcomeMd) || filled(doc.program.constitution.principlesMd),
    owns: matches(
      /^\/(title|role)$|^\/program\/(constitution\/(welcomeMd|principlesMd)|origin)(\/|$)/u
    ),
    layout: 'canvas',
  },
  {
    id: 'translation-craft',
    label: '문체와 출력 규칙',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) =>
      filled(doc.program.constitution.proseCraftMd) ||
      filled(doc.program.constitution.contractMd) ||
      filled(doc.program.direction.handoffMd),
    owns: matches(
      /^\/program\/(constitution\/(proseCraftMd|contractMd)|direction\/handoffMd)(\/|$)/u
    ),
    layout: 'canvas',
  },
  {
    id: 'controls',
    label: '번역 옵션',
    kinds: ['prompt'],
    defaultFor: ['prompt'],
    hasData: (doc) => (doc.program.controls?.length ?? 0) > 0,
    count: (doc) => doc.program.controls?.length ?? 0,
    owns: matches(/^\/program\/(controls|defaultControlValues)(\/|$)|^\/values(\/|$)/u),
    layout: 'canvas',
  },
];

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
  doc: Doc,
  ctx?: StudioSectionContext
): Id[] {
  return registry
    .filter((section) => section.available?.(doc, ctx) ?? true)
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
  order: readonly Id[] = [],
  ctx?: StudioSectionContext
): { id: Id; more: boolean }[] {
  const effectiveCtx: StudioSectionContext = { ...ctx, kind };
  const rank = (id: Id) => (order.includes(id) ? order.indexOf(id) : order.length);
  const groupRank = (group?: StudioGroup) =>
    Math.min(
      ...registry.filter((section) => section.group === group).map((section) => rank(section.id))
    );
  return registry
    .filter((section) => section.available?.(doc, effectiveCtx) ?? true)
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
        section.hasData(doc, effectiveCtx) ||
        !!section.drafts?.some((path) => pending.includes(path))
      ),
    }));
}

function definition<Id extends string, Doc>(
  registry: readonly StudioSectionDefinition<Id, Doc>[],
  id: Id
): StudioSectionDefinition<Id, Doc> {
  const match = registry.find((section) => section.id === id);
  if (!match) throw new Error(`Unknown studio section: ${id}`);
  return match;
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
  title = section.label,
  ctx?: StudioSectionContext
): StudioSection<Id> {
  return {
    id: section.id,
    title,
    ...(section.count ? { count: section.count(doc, ctx) } : {}),
    ...(section.group ? { group: groupLabels[section.group] } : {}),
  };
}

export function contentSections(
  content: RisuContent,
  kind: Exclude<StudioKind, 'prompt'>,
  current: ContentSection,
  pending: readonly string[] = [],
  ctx?: StudioSectionContext
): StudioSection<ContentSection>[] {
  const effectiveCtx: StudioSectionContext = { ...ctx, kind };
  return placeSections(
    contentSectionRegistry,
    content,
    kind,
    current,
    pending,
    kind === 'module' ? MODULE_SECTION_ORDER : [],
    effectiveCtx
  ).map(({ id, more }) => ({
    ...resolve(definition(contentSectionRegistry, id), content, undefined, effectiveCtx),
    ...(more ? { more } : {}),
  }));
}

export function nativeWorkSections(
  work: NativeWork,
  current: NativeWorkSection,
  ctx?: StudioSectionContext
): StudioSection<NativeWorkSection>[] {
  const effectiveCtx: StudioSectionContext = { ...ctx, kind: 'bot' };
  return placeSections(nativeWorkSectionRegistry, work, 'bot', current, [], [], effectiveCtx).map(
    ({ id, more }) => ({
      ...resolve(definition(nativeWorkSectionRegistry, id), work, undefined, effectiveCtx),
      ...(more ? { more } : {}),
    })
  );
}

export function nativePersonaSections(
  persona: NativePersona,
  current: NativePersonaSection,
  ctx?: StudioSectionContext
): StudioSection<NativePersonaSection>[] {
  const effectiveCtx: StudioSectionContext = { ...ctx, kind: 'persona' };
  return placeSections(
    nativePersonaSectionRegistry,
    persona,
    'persona',
    current,
    [],
    [],
    effectiveCtx
  ).map(({ id, more }) => ({
    ...resolve(definition(nativePersonaSectionRegistry, id), persona, undefined, effectiveCtx),
    ...(more ? { more } : {}),
  }));
}

export function nativeModuleSections(
  mod: NativeModule,
  current: NativeModuleSection,
  ctx?: StudioSectionContext
): StudioSection<NativeModuleSection>[] {
  const effectiveCtx: StudioSectionContext = { ...ctx, kind: 'module' };
  return placeSections(
    nativeModuleSectionRegistry,
    mod,
    'module',
    current,
    [],
    NATIVE_MODULE_SECTION_ORDER,
    effectiveCtx
  ).map(({ id, more }) => ({
    ...resolve(definition(nativeModuleSectionRegistry, id), mod, undefined, effectiveCtx),
    ...(more ? { more } : {}),
  }));
}
export function presetSections(program: MainWritingProgram): StudioSection<AnyPresetSection>[] {
  if (isNativeCreativeProgram(program)) {
    const doc = { program };
    return nativePresetSectionRegistry
      .filter((section) => section.available?.(doc) ?? true)
      .map((section) => resolve(section, doc));
  }
  if (isNativeTranslationProgram(program)) {
    const doc = { program };
    return nativeTranslationPresetSectionRegistry
      .filter((section) => section.available?.(doc) ?? true)
      .map((section) => resolve(section, doc));
  }
  const doc = { program };
  return presetSectionRegistry
    .filter((section) => section.available?.(doc) ?? true)
    .map((section) => resolve(section, doc));
}

export type ChangedSection<K extends string> = StudioSection<K> & {
  pending: boolean;
  summary?: string;
};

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
const nativeWorkFallback = (): NativeWorkSection => 'basic';
const nativePersonaFallback = (): NativePersonaSection => 'basic';
const nativeModuleFallback = (): NativeModuleSection => 'documents';
const presetFallback = (): PresetSection => 'options';
const nativePresetFallback = (): NativePresetSection => 'philosophy';
const nativeTranslationPresetFallback = (): NativeTranslationPresetSection =>
  'translation-principles';
const isNativePresetShown = (shown: readonly StudioSection<AnyPresetSection>[]) =>
  shown.some((section) => section.id === 'philosophy');
const isNativeTranslationPresetShown = (shown: readonly StudioSection<AnyPresetSection>[]) =>
  shown.some((section) => section.id === 'translation-principles');

export const contentChanges = (
  shown: readonly StudioSection<ContentSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
) => changedSections(contentSectionRegistry, contentFallback, shown, paths, drafts);
export const nativeWorkChanges = (
  shown: readonly StudioSection<NativeWorkSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
) => changedSections(nativeWorkSectionRegistry, nativeWorkFallback, shown, paths, drafts);
export const nativePersonaChanges = (
  shown: readonly StudioSection<NativePersonaSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
) => changedSections(nativePersonaSectionRegistry, nativePersonaFallback, shown, paths, drafts);
export const nativeModuleChanges = (
  shown: readonly StudioSection<NativeModuleSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
) => changedSections(nativeModuleSectionRegistry, nativeModuleFallback, shown, paths, drafts);
export const presetChanges = (
  shown: readonly StudioSection<AnyPresetSection>[],
  paths: readonly string[],
  drafts: readonly string[] = []
): ChangedSection<AnyPresetSection>[] =>
  isNativePresetShown(shown)
    ? changedSections(
        nativePresetSectionRegistry,
        nativePresetFallback,
        shown as readonly StudioSection<NativePresetSection>[],
        paths,
        drafts
      )
    : isNativeTranslationPresetShown(shown)
      ? changedSections(
          nativeTranslationPresetSectionRegistry,
          nativeTranslationPresetFallback,
          shown as readonly StudioSection<NativeTranslationPresetSection>[],
          paths,
          drafts
        )
      : changedSections(
          presetSectionRegistry,
          presetFallback,
          shown as readonly StudioSection<PresetSection>[],
          paths,
          drafts
        );
export function authoredContentModel(model: ResourceModel): ResourceModel {
  const content = model as ContentEditModel;
  if (!isLegacyRisuContent(content)) return content;
  const {
    revision: _revision,
    title: _title,
    description: _description,
    body: _body,
    lore: _lore,
    ...authored
  } = content.package;
  return { ...content, package: authored as RisuContent };
}
export const contentChangeSection = (shown: readonly StudioSection<ContentSection>[]) =>
  sectionPlacer(contentSectionRegistry, contentFallback, shown).sectionOf;
export const nativeWorkChangeSection = (shown: readonly StudioSection<NativeWorkSection>[]) =>
  sectionPlacer(nativeWorkSectionRegistry, nativeWorkFallback, shown).sectionOf;
export const nativePersonaChangeSection = (shown: readonly StudioSection<NativePersonaSection>[]) =>
  sectionPlacer(nativePersonaSectionRegistry, nativePersonaFallback, shown).sectionOf;
export const nativeModuleChangeSection = (shown: readonly StudioSection<NativeModuleSection>[]) =>
  sectionPlacer(nativeModuleSectionRegistry, nativeModuleFallback, shown).sectionOf;
export const presetChangeSection = (
  shown: readonly StudioSection<AnyPresetSection>[]
): ((path: string) => AnyPresetSection) =>
  isNativePresetShown(shown)
    ? sectionPlacer(
        nativePresetSectionRegistry,
        nativePresetFallback,
        shown as readonly StudioSection<NativePresetSection>[]
      ).sectionOf
    : isNativeTranslationPresetShown(shown)
      ? sectionPlacer(
          nativeTranslationPresetSectionRegistry,
          nativeTranslationPresetFallback,
          shown as readonly StudioSection<NativeTranslationPresetSection>[]
        ).sectionOf
      : sectionPlacer(
          presetSectionRegistry,
          presetFallback,
          shown as readonly StudioSection<PresetSection>[]
        ).sectionOf;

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
