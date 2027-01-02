import { isDeepStrictEqual } from 'node:util';
import {
  MAX_ILLUSTRATION_ACTIVE_REFERENCES,
  MAX_ILLUSTRATION_APPEARANCE_CHARS,
  MAX_ILLUSTRATION_DIRECT_REFERENCES,
} from '#contracts';
import { modelRefSchema } from '#contracts/operations';
import {
  defaultIllustrationSettings,
  ILLUSTRATION_MAX_AUTO_RETRIES,
  ILLUSTRATION_MAX_PER_SOURCE,
  ILLUSTRATION_REFERENCE_ROLES,
  IllustrationError,
  isAllowedComfyAuthorizationEnv,
  isValidIllustrationCropRect,
  normalizeIllustrationCropRect,
  normalizeIllustrationSettings,
  type FrozenIllustrationReference,
  type IllustrationCharacterProfile,
  type IllustrationCropRect,
  type IllustrationOutfitSlot,
  type IllustrationReference,
  type IllustrationReferenceRole,
  type IllustrationReferences,
  type IllustrationSettings,
  type IllustrationSettingsView,
} from '../../core/illustration.js';
import {
  ILLUSTRATION_CHARACTER_GENDERS,
  MAX_ILLUSTRATION_PROFILES,
  activeIllustrationReferenceKeys,
  illustrationProfileNameKey,
  inheritIllustrationProfiles,
  normalizeIllustrationProfile,
  validateIllustrationOutfits,
  type IllustrationCharacterGender,
} from '../../core/illustration-profiles.js';
import {
  collectArchivedOnlyImageIds,
  collectArchivedVisualImageIds,
} from '../../core/native-visuals.js';
import { visualAssetForImage } from '../../core/native-work-visuals.js';
import {
  NOVELAI_CHARACTER_REFERENCE_MODES,
  NOVELAI_EFFORTS,
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_REFERENCE_SELECTION_POLICIES,
  NOVELAI_SAMPLERS,
  NOVELAI_UC_PRESETS,
} from '../../core/novelai-settings.js';
import { packageImages } from '../../core/package-images.js';
import type { Asset, ModelRef } from '../../core/product.js';
import { AppError } from '../app-errors.js';
import { parseInput } from '../endpoint.js';
import { resolvePackageProfile } from '../library/package-features.js';
import {
  promoteLegacyIllustrationPromptModelIfNeeded,
  promptWorkspace,
} from '../library/prompt-workspace.js';
import { CredentialStore, apiKey } from '../providers/credentials.js';
import { assertModelSelection } from '../providers/provider-selection.js';
import { HttpError, fields, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { validateComfyBaseUrl } from './comfyui-client.js';
import { defaultIllustrationProfiles } from './illustration-profile-defaults.js';
import { readImage } from './image-storage.js';

export const NOVELAI_CREDENTIAL_ID = 'novelai';

type Row = Record<string, any>;
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: unknown) => (value == null ? null : JSON.parse(String(value)));
const nullableModelRefSchema = modelRefSchema.nullable();

function optionalModelRef(value: unknown): ModelRef | null {
  if (value === null || value === undefined) return null;
  return parseInput(nullableModelRefSchema, value);
}

const boolean = (value: unknown, name: string): boolean => {
  if (typeof value !== 'boolean') throw new HttpError(400, `Invalid ${name}`);
  return value;
};

export function validateIllustrationSettings(
  value: unknown,
  options: { revision: number; testMode?: boolean }
): IllustrationSettings {
  const b = record(value);
  fields(b, [
    'generator',
    'automatic',
    'maxPerSource',
    'automaticMaxTargets',
    'automaticCountMode',
    'automaticMinTargets',
    'maxAutoRetries',
    'refusalFallbackModel',
    'storyboardFallbackModel',
    'codex',
    'comfyui',
    'novelai',
  ]);
  if (b.generator !== undefined && b.generator !== 'fixture')
    throw new HttpError(400, 'Invalid generator');
  if (b.generator === 'fixture' && !options.testMode)
    throw new HttpError(400, 'Fixture generator requires test mode');
  const codex = record(b.codex);
  fields(codex, ['model', 'useReferences', 'refinePrompt']);
  const comfyui = record(b.comfyui);
  fields(comfyui, ['baseUrl', 'authorizationEnv', 'timeoutMs', 'pollIntervalMs']);
  const baseUrl = text(comfyui.baseUrl, 'ComfyUI address', 2000, true).trim();
  const authorizationEnv = text(
    comfyui.authorizationEnv,
    'ComfyUI credential env',
    128,
    true
  ).trim();
  if (!isAllowedComfyAuthorizationEnv(authorizationEnv))
    throw new HttpError(
      400,
      'Invalid ComfyUI credential env: must start with UIMORI_COMFYUI_, COMFYUI_, or COMFY_'
    );
  const novelai = record(b.novelai);
  fields(novelai, [
    'model',
    'width',
    'height',
    'steps',
    'scale',
    'cfgRescale',
    'sampler',
    'noiseSchedule',
    'qualityToggle',
    'ucPreset',
    'varietyPlus',
    'effort',
    'timeoutMs',
    'characterReference',
    'referenceMode',
    'referencePreferSameOutfit',
    'referenceStrength',
    'referenceFidelity',
    'referenceSelection',
  ]);
  const dimension = (value: unknown, name: string) => {
    const result = number(value, name, 64, 2048);
    if (result % 64) throw new HttpError(400, `Invalid ${name}: expected a multiple of 64`);
    return result;
  };
  if (
    typeof novelai.scale !== 'number' ||
    !Number.isFinite(novelai.scale) ||
    novelai.scale < 0 ||
    novelai.scale > 10
  )
    throw new HttpError(400, 'Invalid NovelAI guidance scale');
  const defaults = defaultIllustrationSettings().novelai;
  const cfgRescaleRaw = novelai.cfgRescale ?? defaults.cfgRescale;
  if (
    typeof cfgRescaleRaw !== 'number' ||
    !Number.isFinite(cfgRescaleRaw) ||
    cfgRescaleRaw < 0 ||
    cfgRescaleRaw > 1
  )
    throw new HttpError(400, 'Invalid NovelAI cfgRescale');
  if (!NOVELAI_SAMPLERS.includes(novelai.sampler))
    throw new HttpError(400, 'Invalid NovelAI sampler');
  const noiseSchedule = novelai.noiseSchedule ?? defaults.noiseSchedule;
  if (!NOVELAI_NOISE_SCHEDULES.includes(noiseSchedule))
    throw new HttpError(400, 'Invalid NovelAI noiseSchedule');
  const ucPreset = novelai.ucPreset ?? defaults.ucPreset;
  if (!NOVELAI_UC_PRESETS.includes(ucPreset)) throw new HttpError(400, 'Invalid NovelAI ucPreset');
  const effort = novelai.effort ?? defaults.effort;
  if (!NOVELAI_EFFORTS.includes(effort)) throw new HttpError(400, 'Invalid NovelAI effort');
  const referenceMode = novelai.referenceMode ?? defaults.referenceMode;
  if (!NOVELAI_CHARACTER_REFERENCE_MODES.includes(referenceMode))
    throw new HttpError(400, 'Invalid NovelAI referenceMode');
  const referenceSelection = novelai.referenceSelection ?? defaults.referenceSelection;
  if (!NOVELAI_REFERENCE_SELECTION_POLICIES.includes(referenceSelection))
    throw new HttpError(400, 'Invalid NovelAI referenceSelection');
  const referenceStrengthRaw = novelai.referenceStrength ?? defaults.referenceStrength;
  if (
    typeof referenceStrengthRaw !== 'number' ||
    !Number.isFinite(referenceStrengthRaw) ||
    referenceStrengthRaw < 0 ||
    referenceStrengthRaw > 5
  )
    throw new HttpError(400, 'Invalid NovelAI referenceStrength');
  const referenceFidelityRaw = novelai.referenceFidelity ?? defaults.referenceFidelity;
  if (
    typeof referenceFidelityRaw !== 'number' ||
    !Number.isFinite(referenceFidelityRaw) ||
    referenceFidelityRaw < 0 ||
    referenceFidelityRaw > 1
  )
    throw new HttpError(400, 'Invalid NovelAI referenceFidelity');
  const novelaiModel = text(novelai.model, 'NovelAI model', 100).trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(novelaiModel))
    throw new HttpError(400, 'Invalid NovelAI model');
  const automaticCountMode = b.automaticCountMode;
  if (!['fixed', 'auto'].includes(automaticCountMode))
    throw new HttpError(400, 'Invalid automaticCountMode');
  const automaticMaxTargets = number(
    b.automaticMaxTargets,
    'automaticMaxTargets',
    1,
    ILLUSTRATION_MAX_PER_SOURCE
  );
  const automaticMinTargets = number(
    b.automaticMinTargets,
    'automaticMinTargets',
    0,
    automaticMaxTargets
  );
  return {
    revision: options.revision,
    automaticCountMode,
    automaticMinTargets,
    ...(b.generator === 'fixture' ? { generator: 'fixture' as const } : {}),
    automatic: boolean(b.automatic, 'automatic'),
    automaticMaxTargets,
    maxPerSource: number(b.maxPerSource, 'maxPerSource', 1, ILLUSTRATION_MAX_PER_SOURCE),
    maxAutoRetries: number(b.maxAutoRetries, 'maxAutoRetries', 0, ILLUSTRATION_MAX_AUTO_RETRIES),
    refusalFallbackModel: optionalModelRef(b.refusalFallbackModel),
    storyboardFallbackModel: optionalModelRef(b.storyboardFallbackModel),
    codex: {
      model: optionalModelRef(codex.model),
      useReferences: boolean(codex.useReferences, 'useReferences'),
      refinePrompt: boolean(codex.refinePrompt, 'refinePrompt'),
    },
    comfyui: {
      baseUrl: baseUrl
        ? (() => {
            try {
              return validateComfyBaseUrl(baseUrl);
            } catch (error) {
              if (error instanceof IllustrationError)
                throw new AppError(400, 'COMFYUI_BASE_URL_INVALID');
              throw error;
            }
          })()
        : '',
      authorizationEnv,
      timeoutMs: number(comfyui.timeoutMs, 'ComfyUI timeout', 10_000, 1_800_000),
      pollIntervalMs: number(comfyui.pollIntervalMs, 'ComfyUI poll interval', 250, 10_000),
    },
    novelai: {
      model: novelaiModel,
      width: dimension(novelai.width, 'NovelAI width'),
      height: dimension(novelai.height, 'NovelAI height'),
      steps: number(novelai.steps, 'NovelAI steps', 1, 50),
      scale: Math.round(novelai.scale * 10) / 10,
      cfgRescale: Math.round(cfgRescaleRaw * 100) / 100,
      sampler: novelai.sampler,
      noiseSchedule,
      qualityToggle: boolean(
        novelai.qualityToggle ?? defaults.qualityToggle,
        'NovelAI qualityToggle'
      ),
      ucPreset,
      varietyPlus: boolean(novelai.varietyPlus ?? defaults.varietyPlus, 'NovelAI varietyPlus'),
      effort,
      timeoutMs: number(novelai.timeoutMs, 'NovelAI timeout', 10_000, 600_000),
      characterReference: boolean(novelai.characterReference, 'NovelAI character reference'),
      referenceMode,
      referencePreferSameOutfit: boolean(
        novelai.referencePreferSameOutfit ?? defaults.referencePreferSameOutfit,
        'NovelAI referencePreferSameOutfit'
      ),
      referenceStrength: Math.round(referenceStrengthRaw * 100) / 100,
      referenceFidelity: Math.round(referenceFidelityRaw * 100) / 100,
      referenceSelection,
    },
  };
}

export function illustrationSettings(store: Store): IllustrationSettings {
  const row = store.db.prepare('SELECT body FROM illustration_settings WHERE id=1').get() as
    | Row
    | undefined;
  return row
    ? normalizeIllustrationSettings(parse(row.body) as Partial<IllustrationSettings>)
    : defaultIllustrationSettings();
}

export function resolveIllustrationPromptModel(store: Store): ModelRef | null {
  return promptWorkspace(store).illustrationPromptModel ?? null;
}

export function illustrationSettingsView(store: Store): IllustrationSettingsView {
  const settings = illustrationSettings(store);
  return {
    ...settings,
    novelaiTokenConfigured: new CredentialStore(store.db).status(NOVELAI_CREDENTIAL_ID).configured,
    promptModel: resolveIllustrationPromptModel(store),
  };
}

function assertCodexModel(store: Store, ref: ModelRef | null) {
  if (!ref) return;
  const model = store.product.stored('model', ref.id);
  const connection = store.product.stored('connection', model.connectionId);
  if (connection.protocol !== 'codex-app-server-v1')
    throw new AppError(400, 'ILLUSTRATION_CODEX_CONNECTION_REQUIRED');
}

export function updateIllustrationSettings(
  store: Store,
  value: unknown,
  testMode = false
): IllustrationSettings {
  const b = record(value);
  const {
    expectedRevision,
    novelaiToken,
    novelaiTokenConfigured: _configured,
    promptModel: _promptModel,
    ...rest
  } = b;
  const token = novelaiToken === undefined ? undefined : apiKey(novelaiToken);
  return store.transaction(() => {
    const prior = illustrationSettings(store);
    if (
      expectedRevision !== undefined &&
      prior.revision !== number(expectedRevision, 'illustration settings revision')
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    const next = validateIllustrationSettings(rest, { revision: prior.revision + 1, testMode });
    assertModelSelection(store.product, next.codex.model, prior.codex.model);
    assertCodexModel(store, next.codex.model);
    assertModelSelection(store.product, next.refusalFallbackModel, prior.refusalFallbackModel);
    assertModelSelection(
      store.product,
      next.storyboardFallbackModel,
      prior.storyboardFallbackModel
    );
    promoteLegacyIllustrationPromptModelIfNeeded(store);
    store.db.prepare('UPDATE illustration_settings SET body=? WHERE id=1').run(json(next));
    if (token !== undefined) new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, token);
    store.invalidated('illustration-settings');
    return next;
  });
}

export function clearIllustrationRefusalFallbackIfHidden(store: Store): boolean {
  const previous = illustrationSettings(store);
  if (
    !previous.refusalFallbackModel ||
    !store.product.isHidden('model', previous.refusalFallbackModel.id)
  )
    return false;
  const next: IllustrationSettings = {
    ...previous,
    revision: previous.revision + 1,
    refusalFallbackModel: null,
  };
  store.db.prepare('UPDATE illustration_settings SET body=? WHERE id=1').run(json(next));
  store.invalidated('illustration-settings');
  return true;
}

import { isVisibilityRuleAllowed } from '../../core/visibility-rule.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import { resolveVisibleContextForChat } from '../story/narrative-context.js';

export function illustrationReferenceCandidates(store: Store, chatId: string): Asset[] {
  store.chat(chatId);
  const profile = {
    chatId,
    ...resolvePackageProfile(store.product, store.profiles.get(chatId)),
  };
  let pkgImages = packageImages(profile);
  const nativeWork = profile.nativeWork;
  if (nativeWork) {
    const graph = readNarrativeGraph(store.db, nativeWork.id);
    const { archivedEntityIds, archivedOnlyImageIds } = collectArchivedOnlyImageIds(graph.entities);
    const archivedImageIds = new Set(
      collectArchivedVisualImageIds(nativeWork.work, archivedEntityIds, archivedOnlyImageIds)
    );
    const visibleCtx = resolveVisibleContextForChat(store, chatId, 'reader');
    const truthVisibleSet = new Set(visibleCtx?.visible.truthVisibleEpistemicIds ?? []);
    pkgImages = pkgImages.filter((asset) => {
      if (asset.packageOwner?.id !== nativeWork.id) return true;
      const imageId = asset.packageOwner.imageId;
      if (archivedImageIds.has(imageId)) return false;
      const meta = visualAssetForImage(nativeWork.work.visuals, imageId);
      if (meta?.use === 'hidden') return false;
      if (meta?.visibility && meta.visibility.kind !== 'public') {
        if (!visibleCtx) return false;
        if (!isVisibilityRuleAllowed(meta.visibility, visibleCtx.visible.scope, truthVisibleSet)) {
          return false;
        }
      }
      return true;
    });
  }
  return [...store.assets.list(chatId), ...pkgImages];
}

// Chat slots need the owner-qualified ref. Short image IDs can collide across attached packages.
export function chatOutfitResolver(store: Store, chatId: string) {
  let refs: Map<string, string | null> | undefined;
  return (slot: IllustrationOutfitSlot, allowMissing = false): IllustrationOutfitSlot => {
    const { referenceImageId, ...rest } = slot;
    if (!referenceImageId) return slot;
    if (rest.referenceRef) return rest;
    if (!refs) {
      refs = new Map();
      for (const asset of illustrationReferenceCandidates(store, chatId)) {
        const id = asset.packageOwner?.imageId ?? asset.id;
        refs.set(id, refs.has(id) ? null : asset.id);
      }
    }
    const referenceRef = refs.get(referenceImageId);
    if (referenceRef) return { ...rest, referenceRef };
    if (allowMissing) return slot;
    if (referenceRef === null)
      throw new HttpError(400, 'Ambiguous outfit image ID. Supply referenceRef from images_list.');
    throw new AppError(400, 'ILLUSTRATION_REFERENCE_UNAVAILABLE');
  };
}

export function illustrationReferences(
  store: Store,
  chatId: string,
  options?: { throughSourceId?: string | null }
): IllustrationReferences {
  store.chat(chatId);
  const row = store.db
    .prepare('SELECT revision,body FROM illustration_references WHERE chat_id=?')
    .get(chatId) as Row | undefined;
  const saved: Pick<IllustrationReferences, 'references' | 'characterProfiles'> = row
    ? parse(row.body)
    : { references: [], characterProfiles: [] };
  const defaultCharacterProfiles = defaultIllustrationProfiles(
    store,
    chatId,
    options?.throughSourceId
  );
  const chatCharacterProfiles = saved.characterProfiles.map((profile) =>
    normalizeIllustrationProfile(profile)
  );
  const resolveOutfit = chatOutfitResolver(store, chatId);
  for (const profile of chatCharacterProfiles) {
    if (profile.outfits?.some((slot) => slot.referenceImageId)) {
      profile.outfits = profile.outfits.map((slot) => resolveOutfit(slot, true));
    }
  }
  return {
    chatId,
    revision: row ? Number(row.revision) : 0,
    references: saved.references,
    defaultCharacterProfiles,
    chatCharacterProfiles,
    characterProfiles: inheritIllustrationProfiles(defaultCharacterProfiles, chatCharacterProfiles),
  };
}

function optionalCropRect(value: unknown, name: string): IllustrationCropRect | undefined {
  if (value === undefined) return undefined;
  if (!isValidIllustrationCropRect(value)) throw new HttpError(400, `Invalid ${name}`);
  return normalizeIllustrationCropRect(value);
}

export function updateIllustrationReferences(
  store: Store,
  chatId: string,
  value: unknown,
  options: { allowUnavailableReferences?: boolean } = {}
): IllustrationReferences {
  const b = record(value);
  fields(b, ['expectedRevision', 'references', 'characterProfiles', 'chatCharacterProfiles']);
  if (!Array.isArray(b.references) || b.references.length > MAX_ILLUSTRATION_DIRECT_REFERENCES)
    throw new HttpError(400, 'Invalid illustration references');
  const references: IllustrationReference[] = b.references.map((entry) => {
    const item = record(entry);
    fields(item, ['ref', 'role', 'crop']);
    if (!ILLUSTRATION_REFERENCE_ROLES.includes(item.role))
      throw new HttpError(400, 'Invalid illustration reference role');
    const crop = optionalCropRect(item.crop, 'illustration reference crop');
    return {
      ref: text(item.ref, 'reference', 300),
      role: item.role,
      ...(crop ? { crop } : {}),
    };
  });
  if (new Set(references.map((item) => item.ref)).size !== references.length)
    throw new HttpError(400, 'Duplicate illustration reference');
  return store.transaction(() => {
    const prior = illustrationReferences(store, chatId);
    if (
      b.expectedRevision !== undefined &&
      prior.revision !== number(b.expectedRevision, 'reference revision', 0)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    const explicitOverrides = Object.hasOwn(b, 'chatCharacterProfiles');
    const rawProfiles = explicitOverrides
      ? b.chatCharacterProfiles
      : Object.hasOwn(b, 'characterProfiles')
        ? b.characterProfiles
        : prior.chatCharacterProfiles;
    if (!Array.isArray(rawProfiles) || rawProfiles.length > MAX_ILLUSTRATION_PROFILES)
      throw new HttpError(400, 'Invalid illustration character profiles');
    const characterProfiles: IllustrationCharacterProfile[] = rawProfiles.map((entry) => {
      const item = record(entry);
      fields(item, [
        'id',
        'name',
        'gender',
        'appearance',
        'referenceRef',
        'referenceCrop',
        'outfits',
        'activeOutfitId',
      ]);
      const gender =
        item.gender === undefined || item.gender === ''
          ? undefined
          : (ILLUSTRATION_CHARACTER_GENDERS as readonly string[]).includes(String(item.gender))
            ? (String(item.gender) as IllustrationCharacterGender)
            : (() => {
                throw new HttpError(400, 'Invalid character gender');
              })();
      const outfits =
        item.outfits === undefined ? undefined : validateIllustrationOutfits(item.outfits);
      const activeOutfitId =
        item.activeOutfitId === undefined
          ? undefined
          : text(item.activeOutfitId, 'active outfit id', 100, true).trim() || undefined;
      const referenceCrop = optionalCropRect(item.referenceCrop, 'character reference crop');
      return {
        id: text(item.id, 'character profile id', 100),
        name: text(item.name, 'character profile name', 200),
        ...(gender ? { gender } : {}),
        appearance: text(
          item.appearance,
          'character appearance',
          MAX_ILLUSTRATION_APPEARANCE_CHARS
        ),
        ...(item.referenceRef === undefined
          ? {}
          : { referenceRef: text(item.referenceRef, 'character reference', 300) }),
        ...(item.referenceRef !== undefined && referenceCrop ? { referenceCrop } : {}),
        ...(outfits?.length ? { outfits } : {}),
        ...(activeOutfitId ? { activeOutfitId } : {}),
      };
    });
    if (new Set(characterProfiles.map((item) => item.id)).size !== characterProfiles.length)
      throw new HttpError(400, 'Duplicate illustration character profile');
    const resolveOutfit = chatOutfitResolver(store, chatId);
    const candidates = new Set(
      illustrationReferenceCandidates(store, chatId).map((asset) => asset.id)
    );
    const previousRoles = new Map(prior.references.map((item) => [item.ref, item.role]));
    for (const item of references)
      if (
        !candidates.has(item.ref) &&
        previousRoles.get(item.ref) !== item.role &&
        !options.allowUnavailableReferences
      )
        throw new AppError(400, 'ILLUSTRATION_REFERENCE_UNAVAILABLE');
    const previous = new Map(prior.characterProfiles.map((item) => [item.id, item.referenceRef]));
    const previousOutfitRefs = new Map(
      prior.characterProfiles.map((item) => [
        item.id,
        new Map(
          (item.outfits ?? []).flatMap((slot) =>
            slot.referenceRef ? [[slot.id, slot.referenceRef] as const] : []
          )
        ),
      ])
    );
    for (const item of characterProfiles) {
      if (item.outfits?.some((slot) => slot.referenceImageId)) {
        const saved = prior.chatCharacterProfiles.find((profile) => profile.id === item.id);
        item.outfits = item.outfits.map((slot) =>
          resolveOutfit(
            slot,
            options.allowUnavailableReferences ||
              saved?.outfits?.some(
                (s) => s.id === slot.id && s.referenceImageId === slot.referenceImageId
              )
          )
        );
      }
      if (
        item.referenceRef &&
        !candidates.has(item.referenceRef) &&
        previous.get(item.id) !== item.referenceRef &&
        !options.allowUnavailableReferences
      )
        throw new AppError(400, 'ILLUSTRATION_REFERENCE_UNAVAILABLE');
      const priorOutfits = previousOutfitRefs.get(item.id);
      for (const slot of item.outfits ?? []) {
        if (
          slot.referenceRef &&
          !candidates.has(slot.referenceRef) &&
          priorOutfits?.get(slot.id) !== slot.referenceRef &&
          !options.allowUnavailableReferences
        )
          throw new AppError(400, 'ILLUSTRATION_REFERENCE_UNAVAILABLE');
      }
    }
    const sharedProfiles = prior.defaultCharacterProfiles;
    const overrides = characterProfiles
      .filter(
        (profile) =>
          explicitOverrides ||
          !Object.hasOwn(b, 'characterProfiles') ||
          !sharedProfiles.some(
            (shared) =>
              shared.id === profile.id &&
              shared.name === profile.name &&
              shared.gender === profile.gender &&
              shared.appearance === profile.appearance &&
              shared.referenceRef === profile.referenceRef &&
              isDeepStrictEqual(shared.referenceCrop, profile.referenceCrop) &&
              shared.activeOutfitId === profile.activeOutfitId &&
              isDeepStrictEqual(shared.outfits, profile.outfits)
          )
      )
      .map((profile, _index, sent) => {
        if (prior.chatCharacterProfiles.some((item) => item.id === profile.id)) return profile;
        const shared =
          sharedProfiles.find((item) => item.id === profile.id) ??
          sharedProfiles.find(
            (item) =>
              illustrationProfileNameKey(item.name) === illustrationProfileNameKey(profile.name) &&
              !sent.some((other) => other.id === item.id)
          );
        return shared ? { ...profile, id: shared.id } : profile;
      });
    if (new Set(overrides.map((item) => item.id)).size !== overrides.length)
      throw new HttpError(400, 'Duplicate illustration character profile');
    const effectiveProfiles = inheritIllustrationProfiles(sharedProfiles, overrides);
    const activeEntries = activeIllustrationReferenceKeys(references, effectiveProfiles);
    if (activeEntries.size > MAX_ILLUSTRATION_ACTIVE_REFERENCES)
      throw new AppError(400, 'ILLUSTRATION_REFERENCES_TOO_MANY', {
        limit: MAX_ILLUSTRATION_ACTIVE_REFERENCES,
      });
    store.db
      .prepare(
        'INSERT INTO illustration_references(chat_id,revision,body) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,body=excluded.body'
      )
      .run(
        chatId,
        prior.revision + 1,
        json({
          references,
          characterProfiles: overrides,
        })
      );
    store.event(chatId, 'illustration-references.updated', chatId);
    return illustrationReferences(store, chatId);
  });
}

export function promoteIllustrationToReference(
  store: Store,
  jobId: string,
  options: {
    imageId?: string;
    role: IllustrationReferenceRole;
    profileId?: string;
    outfitId?: string;
    crop?: IllustrationCropRect;
  }
): { asset: Asset; references: IllustrationReferences } {
  return store.transaction(() => {
    const jobRow = store.db
      .prepare('SELECT id, chat_id FROM illustration_jobs WHERE id=?')
      .get(jobId) as { id: string; chat_id: string } | undefined;
    if (!jobRow) throw new AppError(404, 'ILLUSTRATION_NOT_FOUND');
    const chatId = jobRow.chat_id;
    store.writableChat(chatId);
    const imageRow = (
      options.imageId
        ? store.db
            .prepare('SELECT id, mime, hash, body FROM illustration_images WHERE job_id=? AND id=?')
            .get(jobId, options.imageId)
        : store.db
            .prepare(
              'SELECT id, mime, hash, body FROM illustration_images WHERE job_id=? ORDER BY position LIMIT 1'
            )
            .get(jobId)
    ) as { id: string; mime: string; hash: string; body: string } | undefined;
    if (!imageRow) throw new AppError(404, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    const body = (parse(imageRow.body) ?? {}) as Record<string, unknown>;
    const caption = typeof body.caption === 'string' ? body.caption : '';
    const asset = store.assets.reuseIllustration(chatId, {
      hash: imageRow.hash,
      mime: imageRow.mime,
      caption,
    });
    const crop = options.crop ? normalizeIllustrationCropRect(options.crop) : undefined;
    const current = illustrationReferences(store, chatId);
    let nextReferences = [...current.references];
    let nextProfiles = current.characterProfiles;
    if (options.profileId) {
      const targetProfile = current.characterProfiles.find(
        (profile) => profile.id === options.profileId
      );
      if (!targetProfile) throw new HttpError(404, 'Unknown illustration profile');
      if (options.outfitId) {
        const targetOutfit = targetProfile.outfits?.find((slot) => slot.id === options.outfitId);
        if (!targetOutfit) throw new HttpError(404, 'Unknown illustration outfit');
        nextProfiles = current.characterProfiles.map((profile) =>
          profile.id !== options.profileId
            ? profile
            : {
                ...profile,
                outfits: (profile.outfits ?? []).map((slot) => {
                  if (slot.id !== options.outfitId) return slot;
                  const { referenceCrop: _oldCrop, ...restSlot } = slot;
                  return {
                    ...restSlot,
                    referenceRef: asset.id,
                    ...(crop ? { referenceCrop: crop } : {}),
                  };
                }),
              }
        );
        nextReferences = nextReferences.filter(
          (item) => !(item.ref === asset.id && item.role === 'outfit')
        );
      } else {
        nextProfiles = current.characterProfiles.map((profile) => {
          if (profile.id !== options.profileId) return profile;
          const { referenceCrop: _oldCrop, ...restProfile } = profile;
          return {
            ...restProfile,
            referenceRef: asset.id,
            ...(crop ? { referenceCrop: crop } : {}),
          };
        });
        nextReferences = nextReferences.filter(
          (item) => !(item.ref === asset.id && item.role === 'style')
        );
      }
    } else {
      const existingIndex = nextReferences.findIndex((item) => item.ref === asset.id);
      const entry: IllustrationReference = {
        ref: asset.id,
        role: options.role,
        ...(crop ? { crop } : {}),
      };
      if (existingIndex >= 0) {
        nextReferences[existingIndex] = entry;
      } else {
        nextReferences.push(entry);
      }
    }
    const saved = updateIllustrationReferences(store, chatId, {
      expectedRevision: current.revision,
      references: nextReferences,
      characterProfiles: nextProfiles,
    });
    return { asset, references: saved };
  });
}

export function frozenIllustrationReferences(
  store: Store,
  chatId: string
): FrozenIllustrationReference[] {
  const candidates = new Map(
    illustrationReferenceCandidates(store, chatId).map((asset) => [asset.id, asset])
  );
  const current = illustrationReferences(store, chatId);
  const entries: IllustrationReference[] = [...current.references];
  for (const profile of current.characterProfiles) {
    if (profile.referenceRef) {
      const ref = profile.referenceRef;
      const existingIndex = entries.findIndex((item) => item.ref === ref && item.role !== 'outfit');
      const existing = existingIndex >= 0 ? entries[existingIndex] : undefined;
      const crop = profile.referenceCrop ?? existing?.crop;
      const next: IllustrationReference = {
        ref,
        role: 'character',
        ...(crop ? { crop } : {}),
      };
      if (existingIndex >= 0) entries[existingIndex] = next;
      else entries.push(next);
    }
    const activeOutfit = profile.outfits?.find((slot) => slot.id === profile.activeOutfitId);
    if (activeOutfit?.referenceRef) {
      const ref = activeOutfit.referenceRef;
      const existingIndex = entries.findIndex((item) => item.ref === ref && item.role === 'outfit');
      const existing = existingIndex >= 0 ? entries[existingIndex] : undefined;
      const crop = activeOutfit.referenceCrop ?? existing?.crop;
      const next: IllustrationReference = {
        ref,
        role: 'outfit',
        ...(crop ? { crop } : {}),
      };
      if (existingIndex >= 0) entries[existingIndex] = next;
      else entries.push(next);
    }
  }
  return entries.flatMap((item) => {
    const asset = candidates.get(item.ref);
    if (!asset) return [];
    return [{ ...item, title: asset.title, mime: asset.mime, hash: asset.hash, url: asset.url }];
  });
}

export function loadIllustrationReference(
  store: Store,
  reference: FrozenIllustrationReference
): { mime: string; bytes: Buffer } | undefined {
  try {
    if (reference.ref.startsWith('package:')) {
      const hash = /^\/api\/package-image-blobs\/([a-f0-9]{64})$/u.exec(reference.url)?.[1];
      if (!hash || hash !== reference.hash) return undefined;
      const { mime, bytes } = readImage(store.db, hash);
      return { mime, bytes };
    }
    const { asset, bytes } = store.assets.get(reference.ref);
    if (asset.hash !== reference.hash) return undefined;
    return { mime: asset.mime, bytes };
  } catch {
    return undefined;
  }
}
