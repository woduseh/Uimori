import {
  NATIVE_PROSE_SURFACES,
  NATIVE_PROSE_TYPEFACES,
  NATIVE_PROSE_FRAMES,
  NATIVE_PROSE_DIALOGUES,
  NATIVE_PROSE_DIVIDERS,
  type NativeProseStyle,
  NATIVE_STAGE_ASPECTS,
  NATIVE_STAGE_FRAMINGS,
  NATIVE_VISUAL_ATMOSPHERES,
  type NativeStageStyle,
  NATIVE_FIGURE_STYLES,
  NATIVE_FIGURE_SCALES,
  type NativeFigureStyle,
  type NativeVisualDefinition,
  type NativeReaderPresentation,
  type NativeWorkCssPresentation,
  type NativeWorkFont,
  type NativeWorkAudioDefinition,
  type NativeWorkPresentation,
  type ReaderWorkPresentation,
} from './native-work-model.js';
import {
  fail,
  plainObject,
  validId,
  trimmedText,
  choice,
  validBlobHash,
} from './native-work-validation.js';
import type { NativeCustomViewDefinition } from './custom-views.js';
import { MAX_WORK_CUSTOM_CSS_CHARS, MAX_WORK_FONTS, PACKAGE_FONT_MIMES } from './package-media.js';
import { isBuiltinThemeId, validateThemeColors, type ThemeDefinition } from './themes.js';
import type {
  ReaderWorkScriptBundle,
  WorkScriptEntitySummary,
  WorkScriptImageEntry,
  WorkScriptOpeningSummary,
} from './work-script-types.js';

export function validateNativeProseStyle(value: unknown): NativeProseStyle | undefined {
  const raw = plainObject(
    value,
    ['surface', 'typeface', 'frame', 'dialogue', 'divider', 'dropCap'],
    'NATIVE_WORK_PRESENTATION_PROSE_FIELDS'
  );
  const out: NativeProseStyle = {};
  if (raw.surface !== undefined) {
    out.surface = choice(
      raw.surface,
      NATIVE_PROSE_SURFACES,
      'NATIVE_WORK_PRESENTATION_PROSE_SURFACE'
    );
  }
  if (raw.typeface !== undefined) {
    out.typeface = choice(
      raw.typeface,
      NATIVE_PROSE_TYPEFACES,
      'NATIVE_WORK_PRESENTATION_PROSE_TYPEFACE'
    );
  }
  if (raw.frame !== undefined) {
    out.frame = choice(raw.frame, NATIVE_PROSE_FRAMES, 'NATIVE_WORK_PRESENTATION_PROSE_FRAME');
  }
  if (raw.dialogue !== undefined) {
    out.dialogue = choice(
      raw.dialogue,
      NATIVE_PROSE_DIALOGUES,
      'NATIVE_WORK_PRESENTATION_PROSE_DIALOGUE'
    );
  }
  if (raw.divider !== undefined) {
    out.divider = choice(
      raw.divider,
      NATIVE_PROSE_DIVIDERS,
      'NATIVE_WORK_PRESENTATION_PROSE_DIVIDER'
    );
  }
  if (raw.dropCap !== undefined) {
    if (typeof raw.dropCap !== 'boolean') {
      fail('NATIVE_WORK_PRESENTATION_PROSE_DROP_CAP');
    }
    out.dropCap = raw.dropCap;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateNativeStageStyle(value: unknown): NativeStageStyle | undefined {
  const raw = plainObject(
    value,
    ['aspect', 'framing', 'atmosphere'],
    'NATIVE_WORK_PRESENTATION_STAGE_FIELDS'
  );
  const out: NativeStageStyle = {};
  if (raw.aspect !== undefined) {
    out.aspect = choice(raw.aspect, NATIVE_STAGE_ASPECTS, 'NATIVE_WORK_PRESENTATION_STAGE_ASPECT');
  }
  if (raw.framing !== undefined) {
    out.framing = choice(
      raw.framing,
      NATIVE_STAGE_FRAMINGS,
      'NATIVE_WORK_PRESENTATION_STAGE_FRAMING'
    );
  }
  if (raw.atmosphere !== undefined) {
    out.atmosphere = choice(
      raw.atmosphere,
      NATIVE_VISUAL_ATMOSPHERES,
      'NATIVE_WORK_PRESENTATION_STAGE_ATMOSPHERE'
    );
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateNativeFigureStyle(value: unknown): NativeFigureStyle | undefined {
  const raw = plainObject(
    value,
    ['style', 'defaultScale'],
    'NATIVE_WORK_PRESENTATION_FIGURE_FIELDS'
  );
  const out: NativeFigureStyle = {};
  if (raw.style !== undefined) {
    out.style = choice(raw.style, NATIVE_FIGURE_STYLES, 'NATIVE_WORK_PRESENTATION_FIGURE_STYLE');
  }
  if (raw.defaultScale !== undefined) {
    out.defaultScale = choice(
      raw.defaultScale,
      NATIVE_FIGURE_SCALES,
      'NATIVE_WORK_PRESENTATION_FIGURE_SCALE'
    );
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateNativeReaderPresentation(
  value: unknown,
  colorPath = 'presentation.reader.colors'
): NativeReaderPresentation | undefined {
  const rawReader = plainObject(
    value,
    ['baseThemeId', 'colors', 'prose', 'stage', 'figure'],
    'NATIVE_WORK_PRESENTATION_READER_FIELDS'
  );
  const reader: NativeReaderPresentation = {};
  if (rawReader.baseThemeId !== undefined) {
    if (!isBuiltinThemeId(rawReader.baseThemeId)) {
      fail('NATIVE_WORK_PRESENTATION_BASE_THEME');
    }
    reader.baseThemeId = rawReader.baseThemeId;
  }
  if (rawReader.colors !== undefined) {
    let colors: ThemeDefinition['colors'];
    try {
      colors = validateThemeColors(rawReader.colors, colorPath);
    } catch (error) {
      fail(
        error instanceof Error
          ? `NATIVE_WORK_PRESENTATION_READER_COLORS: ${error.message}`
          : 'NATIVE_WORK_PRESENTATION_READER_COLORS'
      );
    }
    if (Object.keys(colors.light).length > 0 || Object.keys(colors.dark).length > 0) {
      reader.colors = colors;
    }
  }
  if (rawReader.prose !== undefined) {
    const prose = validateNativeProseStyle(rawReader.prose);
    if (prose) reader.prose = prose;
  }
  if (rawReader.stage !== undefined) {
    const stage = validateNativeStageStyle(rawReader.stage);
    if (stage) reader.stage = stage;
  }
  if (rawReader.figure !== undefined) {
    const figure = validateNativeFigureStyle(rawReader.figure);
    if (figure) reader.figure = figure;
  }
  return Object.keys(reader).length > 0 ? reader : undefined;
}

export function validateNativeWorkPresentation(value: unknown): NativeWorkPresentation | undefined {
  const raw = plainObject(value, ['reader', 'css'], 'NATIVE_WORK_PRESENTATION_FIELDS');
  const out: NativeWorkPresentation = {};
  if (raw.reader !== undefined) {
    const reader = validateNativeReaderPresentation(raw.reader);
    if (reader) out.reader = reader;
  }
  if (raw.css !== undefined) {
    const rawCss = plainObject(
      raw.css,
      ['readerCss', 'viewCss'],
      'NATIVE_WORK_PRESENTATION_CSS_FIELDS'
    );
    const css: NativeWorkCssPresentation = {};
    if (rawCss.readerCss !== undefined) {
      if (
        typeof rawCss.readerCss !== 'string' ||
        rawCss.readerCss.length > MAX_WORK_CUSTOM_CSS_CHARS
      ) {
        fail('NATIVE_WORK_PRESENTATION_READER_CSS');
      }
      if (rawCss.readerCss.trim()) css.readerCss = rawCss.readerCss;
    }
    if (rawCss.viewCss !== undefined) {
      if (typeof rawCss.viewCss !== 'string' || rawCss.viewCss.length > MAX_WORK_CUSTOM_CSS_CHARS) {
        fail('NATIVE_WORK_PRESENTATION_VIEW_CSS');
      }
      if (rawCss.viewCss.trim()) css.viewCss = rawCss.viewCss;
    }
    if (Object.keys(css).length > 0) out.css = css;
  }
  return out.reader || out.css ? out : undefined;
}

export function validateNativeWorkFonts(value: unknown): NativeWorkFont[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_WORK_FONTS) fail('NATIVE_WORK_FONTS_LIST');
  const seenIds = new Set<string>();
  const fonts: NativeWorkFont[] = value.map((item) => {
    const f = plainObject(
      item,
      ['id', 'family', 'title', 'blobHash', 'mime', 'weight', 'style', 'display'],
      'NATIVE_WORK_FONT_FIELDS'
    );
    const id = validId(f.id, 'NATIVE_WORK_FONT_ID');
    if (seenIds.has(id)) fail('NATIVE_WORK_FONT_DUPLICATE_ID');
    seenIds.add(id);
    const font: NativeWorkFont = {
      id,
      family: trimmedText(f.family, 100, 'NATIVE_WORK_FONT_FAMILY'),
      title: trimmedText(f.title, 120, 'NATIVE_WORK_FONT_TITLE'),
      blobHash: validBlobHash(f.blobHash, 'NATIVE_WORK_FONT_BLOB_HASH'),
      mime: choice(f.mime, PACKAGE_FONT_MIMES, 'NATIVE_WORK_FONT_MIME'),
    };
    if (f.weight !== undefined) {
      if (typeof f.weight !== 'string' || !/^[0-9 a-zA-Z-]{1,24}$/u.test(f.weight.trim())) {
        fail('NATIVE_WORK_FONT_WEIGHT');
      }
      font.weight = f.weight.trim();
    }
    if (f.style !== undefined) {
      if (f.style !== 'normal' && f.style !== 'italic') fail('NATIVE_WORK_FONT_STYLE');
      font.style = f.style;
    }
    if (f.display !== undefined) {
      if (!['swap', 'block', 'fallback', 'optional'].includes(String(f.display))) {
        fail('NATIVE_WORK_FONT_DISPLAY');
      }
      font.display = f.display as NonNullable<NativeWorkFont['display']>;
    }
    return font;
  });
  return fonts.length > 0 ? fonts : undefined;
}

export function toReaderWorkPresentation(
  presentation?: NativeWorkPresentation,
  visuals?: NativeVisualDefinition,
  extras?: {
    fonts?: NativeWorkFont[];
    audio?: NativeWorkAudioDefinition;
    views?: NativeCustomViewDefinition[];
    scripts?: ReaderWorkScriptBundle;
    openings?: WorkScriptOpeningSummary[];
    scriptImages?: WorkScriptImageEntry[];
    scriptEntities?: WorkScriptEntitySummary[];
  }
): ReaderWorkPresentation | undefined {
  // Project only reader-facing fields. Asset visibility rules and author guides stay in the work.
  const out: ReaderWorkPresentation = {};
  if (presentation?.reader) out.reader = presentation.reader;
  if (presentation?.css?.readerCss || presentation?.css?.viewCss) out.css = presentation.css;
  if (visuals?.defaultDensity !== undefined || visuals?.variants?.length) {
    out.visuals = {};
    if (visuals.defaultDensity !== undefined) out.visuals.defaultDensity = visuals.defaultDensity;
    if (visuals.variants?.length) out.visuals.variants = visuals.variants;
  }
  if (extras?.fonts?.length) out.fonts = extras.fonts;
  const audio = extras?.audio;
  const themes = audio?.themes;
  const hasThemes = themes && Object.keys(themes).length > 0;
  if (audio?.tracks?.length || hasThemes) {
    out.audio = {};
    if (audio?.tracks?.length) out.audio.tracks = audio.tracks;
    if (hasThemes) out.audio.themes = themes;
  }
  if (extras?.views?.length) out.views = extras.views;
  if (extras?.scripts?.modules.length) out.scripts = extras.scripts;
  if (extras?.openings?.length) out.openings = extras.openings;
  if (out.scripts && extras?.scriptImages?.length) out.scriptImages = extras.scriptImages;
  if (out.scripts && extras?.scriptEntities?.length) out.scriptEntities = extras.scriptEntities;
  return Object.keys(out).length > 0 ? out : undefined;
}
