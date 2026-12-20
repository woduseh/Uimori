import type { IllustrationPreset, IllustrationPresetDefinition } from './illustration-presets.js';
import { DEFAULT_MAIN_JUDGMENT_THRESHOLD } from './main-judgment-settings.js';
import type { Theme, ThemeDefinition } from './themes.js';
import type {
  Content,
  LegacyRisuContent,
  NativeModuleContent,
  NativePersonaContent,
  NativeWorkContent,
  PromptPreset,
  PromptWorkspace,
} from './product.js';

export type ResourceKind =
  | 'content'
  | 'prompt-preset'
  | 'prompt-workspace'
  | 'theme'
  | 'illustration-preset';
export type LegacyRisuContentEditModel = Omit<
  LegacyRisuContent,
  'id' | 'revision' | 'coverImage' | 'hasPackage'
>;
export type NativeWorkContentEditModel = Omit<
  NativeWorkContent,
  'id' | 'revision' | 'coverImage' | 'hasPackage'
>;
export type NativePersonaContentEditModel = Omit<
  NativePersonaContent,
  'id' | 'revision' | 'coverImage' | 'hasPackage'
>;
export type NativeModuleContentEditModel = Omit<
  NativeModuleContent,
  'id' | 'revision' | 'coverImage' | 'hasPackage'
>;
export type ContentEditModel =
  | LegacyRisuContentEditModel
  | NativeWorkContentEditModel
  | NativePersonaContentEditModel
  | NativeModuleContentEditModel;
export type PromptEditModel = Pick<PromptPreset, 'title' | 'role' | 'program' | 'values'>;
export type WorkspaceEditModel = Pick<PromptWorkspace, 'main' | 'translation'> &
  Partial<
    Pick<PromptWorkspace, 'translationPolicy' | 'mainJudgmentEnabled' | 'mainJudgmentThreshold'>
  >;
export type ResourceModel =
  | ContentEditModel
  | PromptEditModel
  | WorkspaceEditModel
  | ThemeDefinition
  | IllustrationPresetDefinition;
export type SavedResource = Content | PromptPreset | PromptWorkspace | Theme | IllustrationPreset;
export type EditorContext = {
  kind: ResourceKind;
  targetId: string | null;
  revision: number | null;
  title: string;
  model?: ResourceModel;
  focus?: import('./editor-focus.js').EditorFocus;
};
export type ResourceSaveResult = {
  saved: SavedResource;
  created: boolean;
  creationOrganizationRevision?: number;
  graphNotUndone?: boolean;
};
export function editableResource(kind: ResourceKind, resource: SavedResource): ResourceModel {
  if (kind === 'theme' || kind === 'illustration-preset') {
    const { id: _id, revision: _revision, ...model } = resource as Theme | IllustrationPreset;
    return model;
  }
  if (kind === 'prompt-workspace') {
    const workspace = resource as PromptWorkspace;
    return {
      main: workspace.main,
      translation: workspace.translation,
      translationPolicy: workspace.translationPolicy,
      mainJudgmentEnabled: workspace.mainJudgmentEnabled === true,
      mainJudgmentThreshold: workspace.mainJudgmentThreshold ?? DEFAULT_MAIN_JUDGMENT_THRESHOLD,
    };
  }
  if (kind === 'content') {
    const {
      id: _id,
      revision: _revision,
      coverImage: _cover,
      hasPackage: _has,
      ...model
    } = resource as Content;
    return model;
  }
  const { id: _id, revision: _revision, ...model } = resource as PromptPreset;
  return model;
}

export function nativeExtensionPath(segments: string[], field: string): boolean {
  return (
    segments.length === 6 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    ['card', 'module'].includes(segments[2]!) &&
    segments[3] === 'extensions' &&
    segments[4] === 'uimori' &&
    segments[5] === field
  );
}
export type ResourceListKind = 'lore' | 'terms' | 'prompt' | 'preset-regex' | 'regex' | 'trigger';
export function resourceListKind(segments: string[]): ResourceListKind | null {
  if (
    segments.length === 4 &&
    segments[0] === 'program' &&
    segments[1] === 'nativeRisuPreset' &&
    segments[2] === 'preset' &&
    segments[3] === 'promptTemplate'
  )
    return 'prompt';
  if (
    segments.length === 4 &&
    segments[0] === 'program' &&
    segments[1] === 'nativeRisuPreset' &&
    segments[2] === 'preset' &&
    (segments[3] === 'regex' || segments[3] === 'presetRegex')
  )
    return 'preset-regex';
  if (
    segments.length === 7 &&
    nativeExtensionPath(segments.slice(0, -1), 'translationGuide') &&
    segments[6] === 'terms'
  )
    return 'terms';
  if (
    segments.length === 4 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    segments[2] === 'module' &&
    segments[3] === 'lorebook'
  )
    return 'lore';
  if (
    segments.length === 5 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    segments[2] === 'card' &&
    segments[3] === 'character_book' &&
    segments[4] === 'entries'
  )
    return 'lore';
  if (
    segments.length === 4 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    segments[2] === 'module' &&
    segments[3] === 'regex'
  )
    return 'regex';
  if (
    segments.length === 6 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    segments[2] === 'card' &&
    segments[3] === 'extensions' &&
    segments[4] === 'risuai' &&
    segments[5] === 'customScripts'
  )
    return 'regex';
  if (
    segments.length === 4 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    segments[2] === 'module' &&
    segments[3] === 'trigger'
  )
    return 'trigger';
  if (
    segments.length === 6 &&
    segments[0] === 'package' &&
    segments[1] === 'nativeRisu' &&
    segments[2] === 'card' &&
    segments[3] === 'extensions' &&
    segments[4] === 'risuai' &&
    segments[5] === 'triggerscript'
  )
    return 'trigger';
  return null;
}
