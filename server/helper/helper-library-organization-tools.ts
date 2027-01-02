import { z } from 'zod/v4';
import { libraryCategory, libraryOperations, nonBlank } from '#contracts/operations';
import {
  ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS,
  reorderIllustrationPresetIds,
  type IllustrationPresetFolder,
  type IllustrationPresetPreferences,
} from '../../core/illustration-presets.js';
import { assertRevision, HelperToolError } from '../app-errors.js';
import { parseInput } from '../endpoint.js';
import {
  illustrationPresetPreferences,
  updateIllustrationPresetOrganization,
} from '../illustration/illustration-presets.js';
import { HttpError, number, record } from '../request-validation.js';
import type { Store } from '../store.js';

const illustrationPresetFolderId = nonBlank(100);
const illustrationPresetFolderTitle = nonBlank(
  ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS
).transform((title) => title.trim());

const readIllustrationPresetFoldersInput = z.strictObject({
  category: z.literal('illustration-preset'),
});

const createIllustrationPresetFolderInput = z.strictObject({
  category: z.literal('illustration-preset'),
  title: illustrationPresetFolderTitle,
});

const updateIllustrationPresetFolderInput = z
  .strictObject({
    category: z.literal('illustration-preset'),
    folderId: illustrationPresetFolderId,
    title: illustrationPresetFolderTitle.optional(),
    beforeFolderId: illustrationPresetFolderId.nullable().optional(),
  })
  .refine((input) => input.title !== undefined || input.beforeFolderId !== undefined, {
    message: 'A folder update changes the title or the order',
    path: ['title'],
  });

const deleteIllustrationPresetFolderInput = z.strictObject({
  category: z.literal('illustration-preset'),
  folderId: illustrationPresetFolderId,
});

const moveIllustrationPresetsInput = z.strictObject({
  category: z.literal('illustration-preset'),
  folderId: illustrationPresetFolderId.nullable(),
  items: z
    .array(
      z.strictObject({
        kind: z.literal('illustration-preset'),
        id: illustrationPresetFolderId,
      })
    )
    .min(1)
    .max(1000)
    .refine((list) => new Set(list.map((item) => item.id)).size === list.length, {
      message: 'Each illustration preset is listed once',
    }),
});

function isIllustrationPresetCategory(body: unknown): boolean {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    (body as Record<string, unknown>).category === 'illustration-preset'
  );
}

function illustrationPresetFolderSnapshot(
  preferences: IllustrationPresetPreferences,
  folder?: IllustrationPresetFolder
) {
  return {
    category: 'illustration-preset' as const,
    revision: preferences.revision,
    ...(folder ? { folder } : {}),
    folders: preferences.folders,
    presetFolders: preferences.presetFolders,
    presetOrder: preferences.presetOrder,
    pinnedPresetIds: preferences.pinnedPresetIds,
  };
}

function organizeIllustrationPresetFolders(store: Store, action: unknown, rawBody: unknown) {
  if (action === 'read') {
    parseInput(readIllustrationPresetFoldersInput, rawBody);
    return illustrationPresetFolderSnapshot(illustrationPresetPreferences(store));
  }
  if (action === 'create-folder') {
    const input = parseInput(createIllustrationPresetFolderInput, rawBody);
    const { preferences, folder } = updateIllustrationPresetOrganization(store, {
      action: 'create-folder',
      title: input.title,
    });
    return illustrationPresetFolderSnapshot(preferences, folder);
  }
  if (action === 'update-folder') {
    const input = parseInput(updateIllustrationPresetFolderInput, rawBody);
    return store.transaction(() => {
      let preferences = illustrationPresetPreferences(store);
      if (!preferences.folders.some((item) => item.id === input.folderId))
        throw new HttpError(404, 'Illustration preset folder not found');
      if (
        input.beforeFolderId !== undefined &&
        input.beforeFolderId !== null &&
        !preferences.folders.some((item) => item.id === input.beforeFolderId)
      )
        throw new HttpError(404, 'Illustration preset folder not found');
      if (input.title !== undefined) {
        preferences = updateIllustrationPresetOrganization(store, {
          action: 'rename-folder',
          folderId: input.folderId,
          title: input.title,
        }).preferences;
      }
      if (input.beforeFolderId !== undefined) {
        const folderIds = reorderIllustrationPresetIds(
          preferences.folders.map((item) => item.id),
          input.folderId,
          input.beforeFolderId
        );
        preferences = updateIllustrationPresetOrganization(store, {
          action: 'reorder-folders',
          folderIds,
        }).preferences;
      }
      const folder = preferences.folders.find((item) => item.id === input.folderId);
      return illustrationPresetFolderSnapshot(preferences, folder);
    });
  }
  if (action === 'delete-folder') {
    const input = parseInput(deleteIllustrationPresetFolderInput, rawBody);
    const { preferences } = updateIllustrationPresetOrganization(store, {
      action: 'delete-folder',
      folderId: input.folderId,
    });
    return illustrationPresetFolderSnapshot(preferences);
  }
  if (action === 'move') {
    const input = parseInput(moveIllustrationPresetsInput, rawBody);
    return store.transaction(() => {
      let preferences = illustrationPresetPreferences(store);
      for (const item of input.items) {
        preferences = updateIllustrationPresetOrganization(store, {
          action: 'move-preset',
          presetId: item.id,
          folderId: input.folderId,
        }).preferences;
      }
      return illustrationPresetFolderSnapshot(preferences);
    });
  }
  throw new HelperToolError(400, 'INVALID_LIBRARY_ACTION');
}

export function organizeHelperLibrary(store: Store, args: Record<string, unknown>) {
  if (isIllustrationPresetCategory(args.body)) {
    if (args.expectedRevision !== undefined)
      assertRevision(
        illustrationPresetPreferences(store).revision,
        number(args.expectedRevision, 'revision', 0)
      );
    return organizeIllustrationPresetFolders(store, args.action, args.body);
  }
  const organization = store.libraryOrganization;
  if (args.action === 'read') {
    const preferences = illustrationPresetPreferences(store);
    return {
      ...organization.snapshot(),
      illustrationPresets: {
        revision: preferences.revision,
        folders: preferences.folders,
        presetFolders: preferences.presetFolders,
      },
    };
  }
  const input: Record<string, unknown> = {
    ...record(args.body),
    expectedRevision: args.expectedRevision,
  };
  if (args.action === 'create-folder')
    return organization.createFolder(parseInput(libraryOperations.createFolder.input, input));
  if (args.action === 'move')
    return organization.move(parseInput(libraryOperations.moveItems.input, input));
  if (args.action === 'update-folder' || args.action === 'delete-folder') {
    const { folderId, category, ...body } = input;
    const expectedCategory = parseInput(libraryCategory, category);
    return args.action === 'delete-folder'
      ? organization.deleteFolder(
          parseInput(libraryOperations.deleteFolder.input, { ...body, id: folderId }),
          expectedCategory
        )
      : organization.updateFolder(
          parseInput(libraryOperations.updateFolder.input, { ...body, id: folderId }),
          expectedCategory
        );
  }
  throw new HelperToolError(400, 'INVALID_LIBRARY_ACTION');
}
