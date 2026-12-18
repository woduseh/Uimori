import { appearanceOperations, fontId, fontTitle } from '#contracts/operations';
import { MAX_FONT_BYTES } from '../../core/fonts.js';
import { HelperToolError } from '../app-errors.js';
import { parseInput } from '../endpoint.js';
import {
  deleteFont,
  downloadFont,
  fontCatalog,
  fontPreferences,
  registerFont,
  selectFonts,
} from '../library/fonts.js';
import {
  deletePalette,
  paletteCatalog,
  savePalette,
  selectTheme,
  themePreferences,
} from '../library/themes.js';
import { fields, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { decodeHelperBinaryInput } from './helper-asset-tools.js';

export function listFonts(store: Store, value: unknown = {}) {
  fields(record(value), []);
  return fontCatalog(store);
}

export function listPalettes(store: Store, value: unknown = {}) {
  fields(record(value), []);
  return { palettes: paletteCatalog(store), preferences: themePreferences(store) };
}

export async function prepareRegisterFont(
  store: Store,
  value: unknown,
  signal: AbortSignal
): Promise<{ bytes: Uint8Array; consumeStagedUpload?: () => void }> {
  const args = record(value);
  fields(args, ['title', 'url', 'base64', 'uploadId']);
  parseInput(fontTitle, args.title);
  if (args.base64 !== undefined || args.uploadId !== undefined) {
    if (args.url !== undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Pass either url or base64/uploadId for font registration, not both.'
      );
    }
    const decoded = decodeHelperBinaryInput(store, {
      base64: args.base64,
      uploadId: args.uploadId,
      maxBytes: MAX_FONT_BYTES,
      label: 'font',
    });
    return { bytes: decoded.bytes, consumeStagedUpload: decoded.consumeStagedUpload };
  }
  const downloaded = await downloadFont(
    text(args.url, 'font URL', 4000),
    AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  );
  return { bytes: downloaded };
}

export function registerHelperFont(
  store: Store,
  value: unknown,
  prepared?: { bytes: Uint8Array; consumeStagedUpload?: () => void }
) {
  const args = record(value);
  fields(args, ['title', 'url', 'base64', 'uploadId']);
  if (!prepared?.bytes) throw new HelperToolError(400, 'FONT_DOWNLOAD_REQUIRED');
  if (args.url !== undefined) text(args.url, 'font URL', 4000);
  const registered = registerFont(store, {
    title: parseInput(fontTitle, args.title),
    bytes: prepared.bytes,
  });
  prepared.consumeStagedUpload?.();
  return {
    ...registered,
    preferences: fontPreferences(store),
  };
}

export function selectHelperFonts(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['appFontId', 'readerFontId']);
  const current = fontPreferences(store);
  return selectFonts(
    store,
    parseInput(appearanceOperations.selectFonts.input, {
      appFontId: args.appFontId === undefined ? current.appFontId : args.appFontId,
      readerFontId: args.readerFontId === undefined ? current.readerFontId : args.readerFontId,
    })
  );
}

export function deleteHelperFont(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['id']);
  return deleteFont(store, parseInput(fontId, args.id));
}

export function saveHelperPalette(store: Store, value: unknown) {
  const args = record(value);
  return store.transaction(() => {
    const saved =
      args.id === undefined
        ? savePalette(store, parseInput(appearanceOperations.createPalette.input, args).model)
        : (() => {
            const existing = paletteCatalog(store).find((p) => p.id === args.id);
            const withRev =
              args.expectedRevision === undefined && existing && 'revision' in existing
                ? { ...args, expectedRevision: existing.revision }
                : args;
            const input = parseInput(appearanceOperations.updatePalette.input, withRev);
            return savePalette(store, input.model, input.id, input.expectedRevision);
          })();
    return { ...saved, preferencesRevision: themePreferences(store).revision };
  });
}

export function deleteHelperPalette(store: Store, value: unknown) {
  const args = record(value);
  const { id } = parseInput(appearanceOperations.deletePalette.input, args);
  return deletePalette(store, id);
}

export function selectHelperTheme(store: Store, args: Record<string, unknown>) {
  const input = parseInput(appearanceOperations.selectTheme.input, args);
  return selectTheme(store, input);
}
