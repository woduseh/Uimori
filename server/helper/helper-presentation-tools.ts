import type { HelperTask } from '../../core/helper.js';
import type { Content } from '../../core/product.js';
import type { Store } from '../store.js';
import type { HelperWorkspace } from './helper-workspace.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import { appearanceOperations, fontId, fontTitle } from '#contracts/operations';
import { HelperToolError } from '../app-errors.js';
import { parseInput } from '../endpoint.js';
import { fields, record, text, HttpError } from '../request-validation.js';
import {
  fontCatalog,
  fontPreferences,
  registerFont,
  selectFonts,
  deleteFont,
  downloadFont,
} from '../library/fonts.js';
import {
  paletteCatalog,
  savePalette,
  deletePalette,
  readTheme,
  selectTheme,
  themePreferences,
} from '../library/themes.js';

export function listFonts(store: Store, value: unknown = {}) {
  fields(record(value), []);
  return fontCatalog(store);
}

export function listPalettes(store: Store, value: unknown = {}) {
  fields(record(value), []);
  return { palettes: paletteCatalog(store), preferences: themePreferences(store) };
}

export async function prepareRegisterFont(
  value: unknown,
  signal: AbortSignal
): Promise<Uint8Array> {
  const args = record(value);
  fields(args, ['title', 'url']);
  parseInput(fontTitle, args.title);
  return downloadFont(
    text(args.url, 'font URL', 4000),
    AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  );
}

export function registerHelperFont(store: Store, value: unknown, bytes?: Uint8Array) {
  const args = record(value);
  fields(args, ['title', 'url']);
  if (!bytes) throw new HelperToolError(400, 'FONT_DOWNLOAD_REQUIRED');
  text(args.url, 'font URL', 4000);
  return {
    ...registerFont(store, {
      title: parseInput(fontTitle, args.title),
      bytes,
    }),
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
  const saved =
    args.id === undefined
      ? savePalette(store, parseInput(appearanceOperations.createPalette.input, args).model)
      : (() => {
          const input = parseInput(appearanceOperations.updatePalette.input, args);
          return savePalette(store, input.model, input.id, input.expectedRevision);
        })();
  return { ...saved, preferencesRevision: themePreferences(store).revision };
}

export function deleteHelperPalette(store: Store, value: unknown) {
  const args = record(value);
  const { id, expectedRevision } = parseInput(appearanceOperations.deletePalette.input, args);
  return deletePalette(store, id, expectedRevision);
}

export function selectHelperTheme(
  store: Store,
  args: Record<string, unknown>,
  helper?: {
    workspace: HelperWorkspace;
    task: Pick<HelperTask, 'id' | 'conversationId'>;
    receiptId: string;
  }
) {
  const input = parseInput(appearanceOperations.selectTheme.input, args);
  if (input.dimension !== 'storyUi' || !helper) return selectTheme(store, input);
  const botId = input.targetId;
  const before = themePreferences(store).botStoryUiThemes?.[botId] ?? null;
  const result = selectTheme(store, input);
  const after = result.botStoryUiThemes?.[botId] ?? null;
  let beforeLabel: string | null = null;
  if (before) {
    try {
      beforeLabel = readTheme(store, before).title;
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
    }
  }
  recordHelperTaskResult(helper.workspace, helper.task, {
    receiptId: helper.receiptId,
    operation: 'theme.select',
    requestedTargets: 1,
    targets:
      before === after
        ? []
        : [
            {
              kind: 'settings',
              id: botId,
              title: store.product.stored<Content>('content', botId).title,
              revision: result.revision,
              setting: 'bot.storyUiTheme',
              before,
              after,
              beforeLabel,
              afterLabel: after ? readTheme(store, after).title : null,
            },
          ],
  });
  return result;
}
