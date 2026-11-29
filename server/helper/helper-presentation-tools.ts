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

export const presentationReadOnly = (name: string) =>
  name === 'font.list' || name === 'palette.list';

export function applyHelperPresentationMutation(
  store: Store,
  workspace: HelperWorkspace,
  task: Pick<HelperTask, 'id' | 'conversationId'>,
  receiptId: string,
  name: string,
  args: Record<string, unknown>,
  bytes?: Uint8Array
): unknown {
  if (name !== 'theme.select') return invokePresentationTool(store, name, args, bytes);
  const input = parseInput(appearanceOperations.selectTheme.input, args);
  if (input.dimension !== 'storyUi') return selectTheme(store, input);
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
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: name,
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

export async function preparePresentationTool(
  name: string,
  value: unknown,
  signal: AbortSignal
): Promise<Uint8Array | undefined> {
  if (name !== 'font.register') return undefined;
  const args = record(value);
  fields(args, ['title', 'url']);
  parseInput(fontTitle, args.title);
  return downloadFont(
    text(args.url, 'font URL', 4000),
    AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  );
}
export function invokePresentationTool(
  store: Store,
  name: string,
  value: unknown,
  bytes?: Uint8Array
): unknown {
  const args = record(value);
  if (name === 'font.list') {
    fields(args, []);
    return fontCatalog(store);
  }
  if (name === 'palette.list') {
    fields(args, []);
    return { palettes: paletteCatalog(store), preferences: themePreferences(store) };
  }
  if (name === 'font.register') {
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
  if (name === 'font.select') {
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
  if (name === 'font.delete') {
    fields(args, ['id']);
    return deleteFont(store, parseInput(fontId, args.id));
  }
  if (name === 'palette.save') {
    const saved =
      args.id === undefined
        ? savePalette(store, parseInput(appearanceOperations.createPalette.input, args).model)
        : (() => {
            const input = parseInput(appearanceOperations.updatePalette.input, args);
            return savePalette(store, input.model, input.id, input.expectedRevision);
          })();
    return { ...saved, preferencesRevision: themePreferences(store).revision };
  }
  if (name === 'palette.delete') {
    const { id, expectedRevision } = parseInput(appearanceOperations.deletePalette.input, args);
    return deletePalette(store, id, expectedRevision);
  }
  if (name === 'theme.select')
    return selectTheme(store, parseInput(appearanceOperations.selectTheme.input, args));
  throw new HelperToolError(400, 'UNKNOWN_PRESENTATION_TOOL');
}
