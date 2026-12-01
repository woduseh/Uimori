import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { nonBlank } from '#contracts/operations';
import type { Store } from '../store.js';
import { registerRawRoute } from '../endpoint.js';
import { HttpError, choice, fields, number, record, text } from '../request-validation.js';
import { AppError, HelperToolError, validationAppError } from '../app-errors.js';
import { ValidationError } from '../../core/validation-error.js';
import { assertAppearanceTargetLive } from '../library/appearance-scope.js';
import { forgetHelperConfirmationTargets } from '../helper/helper-argument-retention.js';
import {
  BUILTIN_ILLUSTRATION_PRESET,
  DEFAULT_ILLUSTRATION_PRESET_ID,
  ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS,
  ILLUSTRATION_PRESET_MAX_FOLDERS,
  illustrationPresetFile,
  illustrationPresetIds,
  normalizeIllustrationPreset,
  normalizeIllustrationPresetPreferences,
  orderIllustrationPresets,
  validateIllustrationPreset,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetFolder,
  type IllustrationPresetPreferences,
} from '../../core/illustration-presets.js';

const preferenceKey = 'illustration-preset-preferences';
export function illustrationPresetPreferences(store: Store): IllustrationPresetPreferences {
  const row = store.db.prepare('SELECT value FROM app_metadata WHERE key=?').get(preferenceKey);
  return normalizeIllustrationPresetPreferences(row ? JSON.parse(String(row.value)) : undefined);
}
function writePreferences(store: Store, p: IllustrationPresetPreferences) {
  const next = normalizeIllustrationPresetPreferences({ ...p, revision: p.revision + 1 });
  store.db
    .prepare(
      'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    )
    .run(preferenceKey, JSON.stringify(next));
  store.invalidated('illustration-presets');
  return next;
}
export function readIllustrationPreset(store: Store, id: string): IllustrationPreset {
  return id === DEFAULT_ILLUSTRATION_PRESET_ID
    ? BUILTIN_ILLUSTRATION_PRESET
    : normalizeIllustrationPreset(
        store.product.available('illustration-preset', id) as IllustrationPreset
      );
}
export function illustrationPresetCatalog(store: Store): IllustrationPresetCatalog {
  const preferences = illustrationPresetPreferences(store);
  const stored = (store.product.all('illustration-preset') as IllustrationPreset[]).map(
    normalizeIllustrationPreset
  );
  const rawPresets = preferences.hideBuiltinDefault
    ? stored
    : [BUILTIN_ILLUSTRATION_PRESET, ...stored];
  return {
    presets: orderIllustrationPresets(rawPresets, preferences),
    preferences,
  };
}
export function effectiveIllustrationPresetOrNull(
  store: Store,
  chatId: string
): IllustrationPreset | null {
  const chat = store.chat(chatId);
  const preferences = illustrationPresetPreferences(store);
  for (const id of illustrationPresetIds(preferences, {
    chatId,
    botId: chat.botId,
  })) {
    if (id === DEFAULT_ILLUSTRATION_PRESET_ID && preferences.hideBuiltinDefault) continue;
    try {
      return readIllustrationPreset(store, id);
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
    }
  }
  return null;
}
export function saveIllustrationPreset(
  store: Store,
  value: unknown,
  id?: string,
  expectedRevision?: number
): IllustrationPreset {
  if (id?.startsWith('builtin:'))
    throw new HelperToolError(
      400,
      'ILLUSTRATION_PRESET_BUILTIN_READONLY',
      'Save a copy under a new ID.'
    );
  let model: ReturnType<typeof validateIllustrationPreset>;
  try {
    model = validateIllustrationPreset(value);
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw new HelperToolError(400, 'ILLUSTRATION_PRESET_INVALID', (error as Error).message);
  }
  const saved = store.product.save(
    'illustration-preset',
    model,
    id,
    expectedRevision
  ) as IllustrationPreset;
  store.invalidated('illustration-presets');
  return saved;
}
export function selectIllustrationPreset(store: Store, value: unknown) {
  const b = record(value);
  fields(b, ['scope', 'targetId', 'presetId', 'expectedRevision']);
  const scope = choice(b.scope, ['global', 'bot', 'chat'], 'scope');
  const presetId = b.presetId === null ? null : text(b.presetId, 'preset ID', 100);
  const targetId = scope === 'global' ? '' : text(b.targetId, 'target ID', 100);
  const expected = number(b.expectedRevision, 'revision', 0);
  return store.transaction(() => {
    const p = illustrationPresetPreferences(store);
    if (p.revision !== expected) throw new AppError(409, 'REVISION_CONFLICT');
    if (presetId) {
      readIllustrationPreset(store, presetId);
      if (presetId === DEFAULT_ILLUSTRATION_PRESET_ID) p.hideBuiltinDefault = false;
    }
    assertAppearanceTargetLive(store, scope, targetId);
    if (scope === 'bot') store.organization.bot(targetId);
    if (scope === 'chat') store.chat(targetId);
    if (scope === 'global') p.defaultPresetId = presetId ?? '';
    else {
      const map = scope === 'bot' ? p.botPresets : p.chatPresets;
      if (presetId) map[targetId] = presetId;
      else delete map[targetId];
    }
    return writePreferences(store, p);
  });
}
const organizationInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('reorder-presets'),
    presetOrder: z.array(nonBlank(100)).max(2000),
  }),
  z.strictObject({
    action: z.literal('toggle-pin'),
    presetId: nonBlank(100),
    pinned: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('create-folder'),
    title: nonBlank(ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS),
  }),
  z.strictObject({
    action: z.literal('rename-folder'),
    folderId: nonBlank(100),
    title: nonBlank(ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS),
  }),
  z.strictObject({
    action: z.literal('reorder-folders'),
    folderIds: z.array(nonBlank(100)).max(ILLUSTRATION_PRESET_MAX_FOLDERS),
  }),
  z.strictObject({
    action: z.literal('delete-folder'),
    folderId: nonBlank(100),
  }),
  z.strictObject({
    action: z.literal('move-preset'),
    presetId: nonBlank(100),
    folderId: nonBlank(100).nullable(),
    presetOrder: z.array(nonBlank(100)).max(2000).optional(),
  }),
  z.strictObject({
    action: z.literal('set-builtin-hidden'),
    hidden: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('reset-order'),
  }),
]);
export type IllustrationPresetOrganizationInput = z.infer<typeof organizationInput>;
function livePresetIdSet(store: Store, hideBuiltinDefault: boolean): Set<string> {
  const ids = new Set(
    (store.product.all('illustration-preset') as IllustrationPreset[]).map((preset) => preset.id)
  );
  if (!hideBuiltinDefault) ids.add(DEFAULT_ILLUSTRATION_PRESET_ID);
  return ids;
}
export function updateIllustrationPresetOrganization(
  store: Store,
  input: IllustrationPresetOrganizationInput
): { preferences: IllustrationPresetPreferences; folder?: IllustrationPresetFolder } {
  return store.transaction(() => {
    const p = illustrationPresetPreferences(store);
    switch (input.action) {
      case 'reorder-presets': {
        const live = livePresetIdSet(store, p.hideBuiltinDefault);
        p.presetOrder = [...new Set(input.presetOrder.filter((id) => live.has(id)))];
        return { preferences: writePreferences(store, p) };
      }
      case 'toggle-pin': {
        if (input.presetId === DEFAULT_ILLUSTRATION_PRESET_ID && p.hideBuiltinDefault)
          throw new HttpError(404, 'Illustration preset not found');
        readIllustrationPreset(store, input.presetId);
        p.pinnedPresetIds = input.pinned
          ? [...new Set([...p.pinnedPresetIds, input.presetId])]
          : p.pinnedPresetIds.filter((id) => id !== input.presetId);
        return { preferences: writePreferences(store, p) };
      }
      case 'create-folder': {
        if (p.folders.length >= ILLUSTRATION_PRESET_MAX_FOLDERS)
          throw new HttpError(400, 'Maximum illustration preset folder count reached');
        const folder: IllustrationPresetFolder = {
          id: randomUUID(),
          title: input.title.trim(),
        };
        p.folders = [...p.folders, folder];
        return { preferences: writePreferences(store, p), folder };
      }
      case 'rename-folder': {
        const index = p.folders.findIndex((item) => item.id === input.folderId);
        if (index < 0) throw new HttpError(404, 'Illustration preset folder not found');
        const nextTitle = input.title.trim();
        p.folders = p.folders.map((item) =>
          item.id === input.folderId ? { ...item, title: nextTitle } : item
        );
        return { preferences: writePreferences(store, p), folder: p.folders[index] };
      }
      case 'reorder-folders': {
        const byId = new Map(p.folders.map((item) => [item.id, item]));
        const next: IllustrationPresetFolder[] = [];
        for (const id of input.folderIds) {
          const found = byId.get(id);
          if (found) {
            next.push(found);
            byId.delete(id);
          }
        }
        for (const remaining of byId.values()) next.push(remaining);
        p.folders = next;
        return { preferences: writePreferences(store, p) };
      }
      case 'delete-folder': {
        if (!p.folders.some((item) => item.id === input.folderId))
          throw new HttpError(404, 'Illustration preset folder not found');
        p.folders = p.folders.filter((item) => item.id !== input.folderId);
        for (const [presetId, folderId] of Object.entries(p.presetFolders)) {
          if (folderId === input.folderId) delete p.presetFolders[presetId];
        }
        return { preferences: writePreferences(store, p) };
      }
      case 'move-preset': {
        if (input.presetId === DEFAULT_ILLUSTRATION_PRESET_ID && p.hideBuiltinDefault)
          throw new HttpError(404, 'Illustration preset not found');
        readIllustrationPreset(store, input.presetId);
        if (input.folderId !== null) {
          if (!p.folders.some((item) => item.id === input.folderId))
            throw new HttpError(404, 'Illustration preset folder not found');
          p.presetFolders[input.presetId] = input.folderId;
        } else {
          delete p.presetFolders[input.presetId];
        }
        if (input.presetOrder) {
          const live = livePresetIdSet(store, p.hideBuiltinDefault);
          p.presetOrder = [...new Set(input.presetOrder.filter((id) => live.has(id)))];
        }
        return { preferences: writePreferences(store, p) };
      }
      case 'set-builtin-hidden': {
        p.hideBuiltinDefault = input.hidden;
        if (input.hidden) {
          if (p.defaultPresetId === DEFAULT_ILLUSTRATION_PRESET_ID) p.defaultPresetId = '';
          for (const map of [p.botPresets, p.chatPresets])
            for (const [key, selected] of Object.entries(map))
              if (selected === DEFAULT_ILLUSTRATION_PRESET_ID) delete map[key];
          delete p.presetFolders[DEFAULT_ILLUSTRATION_PRESET_ID];
          p.presetOrder = p.presetOrder.filter((id) => id !== DEFAULT_ILLUSTRATION_PRESET_ID);
          p.pinnedPresetIds = p.pinnedPresetIds.filter(
            (id) => id !== DEFAULT_ILLUSTRATION_PRESET_ID
          );
        }
        return { preferences: writePreferences(store, p) };
      }
      case 'reset-order': {
        p.presetOrder = [];
        return { preferences: writePreferences(store, p) };
      }
    }
  });
}
export function deleteIllustrationPreset(store: Store, id: string, expectedRevision: number) {
  if (id.startsWith('builtin:'))
    throw new HelperToolError(
      400,
      'ILLUSTRATION_PRESET_BUILTIN_READONLY',
      'Built-in presets stay.'
    );
  return store.transaction(() => {
    store.product.editable('illustration-preset', id, expectedRevision);
    const p = illustrationPresetPreferences(store);
    if (p.defaultPresetId === id)
      p.defaultPresetId = p.hideBuiltinDefault ? '' : DEFAULT_ILLUSTRATION_PRESET_ID;
    for (const map of [p.botPresets, p.chatPresets])
      for (const [key, selected] of Object.entries(map)) if (selected === id) delete map[key];
    delete p.presetFolders[id];
    p.presetOrder = p.presetOrder.filter((item) => item !== id);
    p.pinnedPresetIds = p.pinnedPresetIds.filter((item) => item !== id);
    writePreferences(store, p);
    store.db.prepare('DELETE FROM versions WHERE kind=? AND id=?').run('illustration-preset', id);
    store.db
      .prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=?')
      .run('illustration-preset', id);
    forgetHelperConfirmationTargets(store.db, [{ kind: 'illustration-preset', id }]);
    return { deleted: id };
  });
}
export function removeIllustrationPresetScope(store: Store, scope: 'bot' | 'chat', id: string) {
  const p = illustrationPresetPreferences(store);
  const map = scope === 'bot' ? p.botPresets : p.chatPresets;
  if (Object.hasOwn(map, id)) {
    delete map[id];
    writePreferences(store, p);
  }
}
export function illustrationPresetRoutes(app: FastifyInstance, store: Store) {
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/illustration-presets', cache: 'no-store' },
    () => illustrationPresetCatalog(store)
  );
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/illustration-presets/selection', cache: 'no-store-refusals' },
    (_input, request) => selectIllustrationPreset(store, request.body)
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustration-presets/organization',
      cache: 'no-store-refusals',
      input: organizationInput,
    },
    (input) => updateIllustrationPresetOrganization(store, input)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/illustration-presets/:id/export',
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(100) }),
    },
    ({ id }) => illustrationPresetFile(readIllustrationPreset(store, id))
  );
  registerRawRoute(
    app,
    {
      method: 'DELETE',
      url: '/api/illustration-presets/:id',
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(100), expectedRevision: z.int().min(1) }),
    },
    ({ id, expectedRevision }) => deleteIllustrationPreset(store, id, expectedRevision)
  );
}
