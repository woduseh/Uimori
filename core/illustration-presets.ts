import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import {
  DEFAULT_ALLOWED_ASPECTS,
  isIllustrationAspectSizeId,
  isIllustrationDirectingMode,
  type IllustrationAspectMode,
  type IllustrationAspectSizeId,
  type IllustrationDirectingMode,
} from './illustration-compiler.js';
import { parseComfyWorkflow } from './illustration-workflow.js';
import { isComfyPromptCodec, type ComfyPromptCodec } from './illustration-codecs.js';
import {
  NOVELAI_EFFORTS,
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_SAMPLERS,
  NOVELAI_UC_PRESETS,
  type NovelAIEffort,
  type NovelAINoiseSchedule,
  type NovelAIPresetRenderOverrides,
  type NovelAISampler,
  type NovelAIUcPreset,
} from './novelai-settings.js';
import { ValidationError } from './validation-error.js';

export type IllustrationPresetGenerator = 'codex' | 'comfyui' | 'novelai';
export type IllustrationPromptSlotConfig = {
  fixedPositivePrefix: string;
  fixedPositiveSuffix: string;
  fixedNegative: string;
  negativeGuidance: string;
  aspectMode: IllustrationAspectMode;
  allowedAspects: IllustrationAspectSizeId[];
};
export type IllustrationComfyPresetConfig = IllustrationPromptSlotConfig & {
  workflow: string;
  promptCodec: ComfyPromptCodec;
  ilxlPositivePrefix: string;
  ilxlNegative: string;
};
export type IllustrationPresetDefinition = {
  title: string;
  generator: IllustrationPresetGenerator;
  description: string;
  styleGuidance: string;
  directingMode?: IllustrationDirectingMode;
  comfyui: IllustrationComfyPresetConfig;
  novelai: IllustrationPromptSlotConfig & { renderOverrides?: NovelAIPresetRenderOverrides };
};
export type IllustrationPreset = IllustrationPresetDefinition & { id: string; revision: number };
export type IllustrationPresetStamp = Pick<IllustrationPreset, 'id' | 'revision' | 'title'>;
export type IllustrationPresetScope = { botId?: string; chatId?: string };
export type IllustrationPresetPreferences = {
  revision: number;
  defaultPresetId: string;
  botPresets: Record<string, string>;
  chatPresets: Record<string, string>;
};
export type IllustrationPresetCatalog = {
  presets: IllustrationPreset[];
  preferences: IllustrationPresetPreferences;
};
export const ILLUSTRATION_PRESET_FORMAT = 'uimori-illustration-preset';
export const ILLUSTRATION_PRESET_TITLE_MAX_CHARS = 100;
export const ILLUSTRATION_WORKFLOW_MAX_CHARS = 400_000;
export const ILLUSTRATION_PRESET_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_ILLUSTRATION_PRESET_ID = 'builtin:illustration-default';
export function emptyPromptSlotConfig(
  aspectMode: IllustrationAspectMode = 'auto'
): IllustrationPromptSlotConfig {
  return {
    fixedPositivePrefix: '',
    fixedPositiveSuffix: '',
    fixedNegative: '',
    negativeGuidance: '',
    aspectMode,
    allowedAspects: [...DEFAULT_ALLOWED_ASPECTS],
  };
}
export function emptyIllustrationPreset(title = '새 삽화 프리셋'): IllustrationPresetDefinition {
  return {
    title,
    generator: 'codex',
    description: '',
    styleGuidance: '',
    comfyui: {
      workflow: '',
      promptCodec: 'anima',
      ilxlPositivePrefix: '',
      ilxlNegative: '',
      ...emptyPromptSlotConfig('fixed'),
    },
    novelai: emptyPromptSlotConfig('auto'),
  };
}
export const BUILTIN_ILLUSTRATION_PRESET: IllustrationPreset = {
  ...emptyIllustrationPreset('기본'),
  id: DEFAULT_ILLUSTRATION_PRESET_ID,
  revision: 1,
  description: '추가 화풍 지침 없이 Codex로 장면과 캐릭터를 따라 그려요.',
};
export function defaultIllustrationPresetPreferences(): IllustrationPresetPreferences {
  return {
    revision: 0,
    defaultPresetId: DEFAULT_ILLUSTRATION_PRESET_ID,
    botPresets: {},
    chatPresets: {},
  };
}
export function illustrationPresetIds(
  p: IllustrationPresetPreferences,
  scope: IllustrationPresetScope
) {
  return [
    scope.chatId && p.chatPresets[scope.chatId],
    scope.botId && p.botPresets[scope.botId],
    p.defaultPresetId,
    DEFAULT_ILLUSTRATION_PRESET_ID,
  ].filter((id): id is string => !!id);
}
export function resolveIllustrationPreset(
  catalog: IllustrationPresetCatalog,
  scope: IllustrationPresetScope
): IllustrationPreset {
  for (const id of illustrationPresetIds(catalog.preferences, scope)) {
    const preset = catalog.presets.find((item) => item.id === id);
    if (preset) return preset;
  }
  return BUILTIN_ILLUSTRATION_PRESET;
}
export function illustrationPresetStamp(preset: IllustrationPreset): IllustrationPresetStamp {
  return { id: preset.id, revision: preset.revision, title: preset.title };
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_OBJECT_REQUIRED',
      'Expected an illustration preset object.'
    );
  return value as Record<string, unknown>;
}
function string(value: unknown, field: string, limit: number): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > limit)
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_FIELD_TOO_LONG',
      `${field}: expected a string of at most ${limit} characters.`,
      { field, limit }
    );
  return value;
}
function promptSlotConfig(
  raw: Record<string, unknown>,
  prefix: 'comfyui' | 'novelai',
  defaultAspectMode: IllustrationAspectMode
): IllustrationPromptSlotConfig {
  const rawMode = raw.aspectMode;
  const aspectMode: IllustrationAspectMode =
    rawMode === undefined
      ? defaultAspectMode
      : rawMode === 'fixed' || rawMode === 'auto'
        ? rawMode
        : (() => {
            throw new ValidationError(
              400,
              'ILLUSTRATION_PRESET_FIELD_INVALID',
              `${prefix}.aspectMode: expected fixed or auto.`
            );
          })();
  let allowedAspects: IllustrationAspectSizeId[] = [...DEFAULT_ALLOWED_ASPECTS];
  if (raw.allowedAspects !== undefined) {
    if (
      !Array.isArray(raw.allowedAspects) ||
      !raw.allowedAspects.length ||
      !raw.allowedAspects.every(isIllustrationAspectSizeId)
    ) {
      throw new ValidationError(
        400,
        'ILLUSTRATION_PRESET_FIELD_INVALID',
        `${prefix}.allowedAspects: expected a non-empty list of valid aspect size IDs.`
      );
    }
    allowedAspects = [...new Set(raw.allowedAspects)];
  }
  return {
    fixedPositivePrefix: string(raw.fixedPositivePrefix, `${prefix}.fixedPositivePrefix`, 4000),
    fixedPositiveSuffix: string(raw.fixedPositiveSuffix, `${prefix}.fixedPositiveSuffix`, 4000),
    fixedNegative: string(raw.fixedNegative, `${prefix}.fixedNegative`, 4000),
    negativeGuidance: string(
      raw.negativeGuidance,
      `${prefix}.negativeGuidance`,
      SOURCE_TEXT_MAX_CHARS
    ),
    aspectMode,
    allowedAspects,
  };
}
function parseNovelAIRenderOverrides(
  raw: unknown,
  strict: boolean
): NovelAIPresetRenderOverrides | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (!strict) return undefined;
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_FIELD_INVALID',
      'novelai.renderOverrides: expected an object.'
    );
  }
  const source = raw as Record<string, unknown>;
  const overrides: NovelAIPresetRenderOverrides = {};
  const fail = (field: string, detail: string): never => {
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_FIELD_INVALID',
      `novelai.renderOverrides.${field}: ${detail}`
    );
  };
  if (source.model !== undefined && source.model !== '') {
    if (
      typeof source.model === 'string' &&
      source.model.trim().length <= 100 &&
      /^[a-z0-9][a-z0-9._-]*$/u.test(source.model.trim())
    ) {
      overrides.model = source.model.trim();
    } else if (strict) fail('model', 'invalid NovelAI model id.');
  }
  if (source.steps !== undefined) {
    if (
      typeof source.steps === 'number' &&
      Number.isInteger(source.steps) &&
      source.steps >= 1 &&
      source.steps <= 50
    ) {
      overrides.steps = source.steps;
    } else if (strict) fail('steps', 'expected integer 1..50.');
  }
  if (source.scale !== undefined) {
    if (
      typeof source.scale === 'number' &&
      Number.isFinite(source.scale) &&
      source.scale >= 0 &&
      source.scale <= 10
    ) {
      overrides.scale = Math.round(source.scale * 10) / 10;
    } else if (strict) fail('scale', 'expected number 0..10.');
  }
  if (source.cfgRescale !== undefined) {
    if (
      typeof source.cfgRescale === 'number' &&
      Number.isFinite(source.cfgRescale) &&
      source.cfgRescale >= 0 &&
      source.cfgRescale <= 1
    ) {
      overrides.cfgRescale = Math.round(source.cfgRescale * 100) / 100;
    } else if (strict) fail('cfgRescale', 'expected number 0..1.');
  }
  if (source.sampler !== undefined && source.sampler !== '') {
    if (NOVELAI_SAMPLERS.includes(source.sampler as NovelAISampler)) {
      overrides.sampler = source.sampler as NovelAISampler;
    } else if (strict) fail('sampler', 'invalid NovelAI sampler.');
  }
  if (source.noiseSchedule !== undefined && source.noiseSchedule !== '') {
    if (NOVELAI_NOISE_SCHEDULES.includes(source.noiseSchedule as NovelAINoiseSchedule)) {
      overrides.noiseSchedule = source.noiseSchedule as NovelAINoiseSchedule;
    } else if (strict) fail('noiseSchedule', 'invalid NovelAI noise schedule.');
  }
  if (source.qualityToggle !== undefined) {
    if (typeof source.qualityToggle === 'boolean') overrides.qualityToggle = source.qualityToggle;
    else if (strict) fail('qualityToggle', 'expected boolean.');
  }
  if (source.ucPreset !== undefined) {
    if (NOVELAI_UC_PRESETS.includes(source.ucPreset as NovelAIUcPreset)) {
      overrides.ucPreset = source.ucPreset as NovelAIUcPreset;
    } else if (strict) fail('ucPreset', 'expected 0, 1, or 2.');
  }
  if (source.varietyPlus !== undefined) {
    if (typeof source.varietyPlus === 'boolean') overrides.varietyPlus = source.varietyPlus;
    else if (strict) fail('varietyPlus', 'expected boolean.');
  }
  if (source.effort !== undefined && source.effort !== '') {
    if (NOVELAI_EFFORTS.includes(source.effort as NovelAIEffort)) {
      overrides.effort = source.effort as NovelAIEffort;
    } else if (strict) fail('effort', 'expected high or medium.');
  }
  return Object.keys(overrides).length ? overrides : undefined;
}
export function normalizeIllustrationPreset(preset: IllustrationPreset): IllustrationPreset {
  const comfyRaw = (preset.comfyui ?? {}) as Record<string, unknown>;
  const novelaiRaw = (preset.novelai ?? {}) as Record<string, unknown>;
  const renderOverrides = parseNovelAIRenderOverrides(novelaiRaw.renderOverrides, false);
  const directingMode = isIllustrationDirectingMode(preset.directingMode)
    ? preset.directingMode
    : undefined;
  return {
    ...preset,
    ...(directingMode && directingMode !== 'standard' ? { directingMode } : {}),
    comfyui: {
      workflow: typeof comfyRaw.workflow === 'string' ? comfyRaw.workflow : '',
      promptCodec: isComfyPromptCodec(comfyRaw.promptCodec) ? comfyRaw.promptCodec : 'raw',
      ilxlPositivePrefix:
        typeof comfyRaw.ilxlPositivePrefix === 'string' ? comfyRaw.ilxlPositivePrefix : '',
      ilxlNegative: typeof comfyRaw.ilxlNegative === 'string' ? comfyRaw.ilxlNegative : '',
      ...emptyPromptSlotConfig('fixed'),
      ...(typeof comfyRaw.fixedPositivePrefix === 'string'
        ? { fixedPositivePrefix: comfyRaw.fixedPositivePrefix }
        : {}),
      ...(typeof comfyRaw.fixedPositiveSuffix === 'string'
        ? { fixedPositiveSuffix: comfyRaw.fixedPositiveSuffix }
        : {}),
      ...(typeof comfyRaw.fixedNegative === 'string'
        ? { fixedNegative: comfyRaw.fixedNegative }
        : {}),
      ...(typeof comfyRaw.negativeGuidance === 'string'
        ? { negativeGuidance: comfyRaw.negativeGuidance }
        : {}),
      ...(comfyRaw.aspectMode === 'auto' || comfyRaw.aspectMode === 'fixed'
        ? { aspectMode: comfyRaw.aspectMode }
        : {}),
      ...(Array.isArray(comfyRaw.allowedAspects) &&
      comfyRaw.allowedAspects.length &&
      comfyRaw.allowedAspects.every(isIllustrationAspectSizeId)
        ? { allowedAspects: [...new Set(comfyRaw.allowedAspects)] }
        : {}),
    },
    novelai: {
      ...emptyPromptSlotConfig('fixed'),
      ...(typeof novelaiRaw.fixedPositivePrefix === 'string'
        ? { fixedPositivePrefix: novelaiRaw.fixedPositivePrefix }
        : {}),
      ...(typeof novelaiRaw.fixedPositiveSuffix === 'string'
        ? { fixedPositiveSuffix: novelaiRaw.fixedPositiveSuffix }
        : {}),
      ...(typeof novelaiRaw.fixedNegative === 'string'
        ? { fixedNegative: novelaiRaw.fixedNegative }
        : {}),
      ...(typeof novelaiRaw.negativeGuidance === 'string'
        ? { negativeGuidance: novelaiRaw.negativeGuidance }
        : {}),
      ...(novelaiRaw.aspectMode === 'auto' || novelaiRaw.aspectMode === 'fixed'
        ? { aspectMode: novelaiRaw.aspectMode }
        : {}),
      ...(Array.isArray(novelaiRaw.allowedAspects) &&
      novelaiRaw.allowedAspects.length &&
      novelaiRaw.allowedAspects.every(isIllustrationAspectSizeId)
        ? { allowedAspects: [...new Set(novelaiRaw.allowedAspects)] }
        : {}),
      ...(renderOverrides ? { renderOverrides } : {}),
    },
  };
}
export function validateIllustrationPreset(value: unknown): IllustrationPresetDefinition {
  const v = object(value);
  const title = string(v.title, 'title', ILLUSTRATION_PRESET_TITLE_MAX_CHARS).trim();
  if (!title)
    throw new ValidationError(400, 'ILLUSTRATION_PRESET_TITLE_REQUIRED', 'title: enter a name.');
  const comfyui = v.comfyui === undefined ? {} : object(v.comfyui);
  const workflow = string(comfyui.workflow, 'comfyui.workflow', ILLUSTRATION_WORKFLOW_MAX_CHARS);
  if (workflow.trim()) parseComfyWorkflow(workflow);
  const promptCodec: ComfyPromptCodec =
    comfyui.promptCodec === undefined
      ? 'raw'
      : isComfyPromptCodec(comfyui.promptCodec)
        ? comfyui.promptCodec
        : (() => {
            throw new ValidationError(
              400,
              'ILLUSTRATION_PRESET_FIELD_INVALID',
              'comfyui.promptCodec: expected anima, anima-ilxl, ilxl, natural, or raw.'
            );
          })();
  const ilxlPositivePrefix = string(comfyui.ilxlPositivePrefix, 'comfyui.ilxlPositivePrefix', 4000);
  const ilxlNegative = string(comfyui.ilxlNegative, 'comfyui.ilxlNegative', 4000);
  const novelai = v.novelai === undefined ? {} : object(v.novelai);
  const renderOverrides = parseNovelAIRenderOverrides(novelai.renderOverrides, true);
  const generator =
    v.generator === undefined ? (workflow.trim() ? 'comfyui' : 'codex') : v.generator;
  if (generator !== 'codex' && generator !== 'comfyui' && generator !== 'novelai')
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_GENERATOR_INVALID',
      'generator: expected codex, comfyui or novelai.'
    );
  const directingMode =
    v.directingMode === undefined
      ? undefined
      : isIllustrationDirectingMode(v.directingMode)
        ? v.directingMode
        : (() => {
            throw new ValidationError(
              400,
              'ILLUSTRATION_PRESET_FIELD_INVALID',
              'directingMode: expected standard, pov, ensemble, or comic.'
            );
          })();
  return {
    title,
    generator,
    description: string(v.description, 'description', 2000),
    styleGuidance: string(v.styleGuidance, 'styleGuidance', SOURCE_TEXT_MAX_CHARS),
    ...(directingMode && directingMode !== 'standard' ? { directingMode } : {}),
    comfyui: {
      workflow,
      promptCodec,
      ilxlPositivePrefix,
      ilxlNegative,
      ...promptSlotConfig(comfyui, 'comfyui', 'fixed'),
    },
    novelai: {
      ...promptSlotConfig(novelai, 'novelai', 'fixed'),
      ...(renderOverrides ? { renderOverrides } : {}),
    },
  };
}
export function illustrationPresetDefinition(
  preset: IllustrationPreset
): IllustrationPresetDefinition {
  const { id: _id, revision: _revision, ...definition } = preset;
  return definition;
}
export function illustrationPresetFile(preset: IllustrationPresetDefinition) {
  return {
    format: ILLUSTRATION_PRESET_FORMAT,
    version: 2,
    preset: validateIllustrationPreset(preset),
  };
}
export function parseIllustrationPresetFile(value: unknown): IllustrationPresetDefinition {
  const file = object(value);
  if (
    file.format !== ILLUSTRATION_PRESET_FORMAT ||
    ![1, 2].includes(Number(file.version)) ||
    typeof file.version !== 'number'
  )
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_FILE_UNSUPPORTED',
      `Expected format "${ILLUSTRATION_PRESET_FORMAT}" with version 1 or 2.`
    );
  const preset = object(file.preset);
  if (file.version === 2 && preset.generator === undefined)
    throw new ValidationError(
      400,
      'ILLUSTRATION_PRESET_GENERATOR_REQUIRED',
      'preset.generator: a version 2 file needs codex, comfyui or novelai.'
    );
  return validateIllustrationPreset(
    file.version === 1 ? { ...preset, generator: undefined } : preset
  );
}
