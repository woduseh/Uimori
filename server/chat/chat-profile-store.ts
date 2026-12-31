import type { UpdateChatProfile } from '#contracts';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import { validateLoreContextPolicy } from '../../core/lore-context.js';
import { compileContentAttachment } from '../../core/package-runtime.js';
import {
  defaultProfile,
  workspaceModelRef,
  type ChatProfile,
  type ContentRef,
  type ModelRef,
  type ModelSnapshot,
  type ProfileSnapshot,
} from '../../core/product.js';
import type { RisuContent } from '../../core/risu-content.js';
import { stripDeprecatedRisuPresetFields } from '../../core/risu-deprecated-fields.js';
import type { Resource } from '../../core/types.js';
import type { WorkSession } from '../../core/work-fields.js';
import { AppError, assertRevision } from '../app-errors.js';
import {
  attachableContent,
  resolvePackageModules,
  resolvePackageProfile,
} from '../library/package-features.js';
import {
  currentModelRoutes,
  promptWorkspace,
  chatPromptWorkspace,
  freezeCurrentPrompts,
} from '../library/prompt-workspace.js';
import { assertModelSelection } from '../providers/provider-selection.js';
import { HttpError, parse } from '../request-validation.js';
import type { Store } from '../store.js';

type StoredProfile = Omit<ChatProfile, 'routes'>;
type ProfileChange = Omit<UpdateChatProfile, 'chatId'>;
type SnapshotRole = 'main' | 'translation' | 'image' | 'inspect';
const SNAPSHOT_CACHE_LIMIT = 32;
const NATIVE_RISU_CACHE_LIMIT = 128;

export class ChatProfileStore {
  private readonly store: Store;
  private readonly snapshotCache = new Map<string, ProfileSnapshot>();
  private readonly nativeRisuCache = new Map<string, boolean>();
  private cachedSnapshotEpoch = -1;

  constructor(store: Store) {
    this.store = store;
  }

  private currentEpoch(): number {
    const epoch = this.store.snapshotEpoch();
    if (epoch !== this.cachedSnapshotEpoch) {
      this.snapshotCache.clear();
      this.nativeRisuCache.clear();
      this.cachedSnapshotEpoch = epoch;
    }
    return epoch;
  }

  private saved(chatId: string): StoredProfile {
    const row = this.store.stmt('SELECT body FROM profiles WHERE chat_id=?').get(chatId);
    if (row) return parse(row.body) as StoredProfile;
    const { routes: _routes, ...initial } = defaultProfile(chatId);
    return initial;
  }

  private persist(chatId: string, profile: StoredProfile) {
    this.store
      .stmt(
        'INSERT INTO profiles VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET body=excluded.body'
      )
      .run(chatId, JSON.stringify(profile));
  }

  get(chatId: string, chat?: ReturnType<Store['chat']>): ChatProfile {
    if (!chat) this.store.chat(chatId);
    const saved = this.saved(chatId);
    const result: ChatProfile = {
      ...saved,
      routes: {
        ...currentModelRoutes(this.store),
        ...(saved.pinned?.mainModel ? { main: structuredClone(saved.pinned.mainModel) } : {}),
      },
    };
    if (!saved.packageAttachments?.length) return result;

    const ids = [...new Set(saved.packageAttachments.map((ref) => ref.id))];
    const rows = this.store
      .stmt(
        "SELECT id, revision FROM versions WHERE kind='content' AND id IN (SELECT value FROM json_each(?))"
      )
      .all(JSON.stringify(ids)) as ContentRef[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    result.packageAttachments = saved.packageAttachments.map((ref) => {
      const current = byId.get(ref.id);
      if (!current) throw new HttpError(404, 'content revision not found');
      return { ...ref, ...current };
    });
    return result;
  }

  update(
    chatId: string,
    change: ProfileChange,
    held?: Pick<ChatProfile, 'pinned' | 'packageAttachments'>
  ): ChatProfile {
    return this.store.transaction(() => {
      const chat = this.store.writableChat(chatId);
      const prior = this.get(chatId, chat);
      if (change.expectedRevision !== undefined) {
        assertRevision(prior.revision, change.expectedRevision);
      }
      const product = this.store.product;
      let requestedLore: ReturnType<typeof validateLoreContextPolicy> | undefined;
      try {
        requestedLore =
          change.loreContext === undefined
            ? undefined
            : validateLoreContextPolicy(change.loreContext);
      } catch {
        throw new HttpError(400, 'Invalid lore context policy');
      }
      const pinned = change.pinned ?? prior.pinned;
      const authorNote = change.authorNote ?? prior.authorNote ?? '';
      const baseline = held ?? prior;
      const prompt = pinned?.mainPromptPresetId;
      if (prompt && prompt !== prior.pinned?.mainPromptPresetId) {
        const preset = product.reference(
          prompt === baseline.pinned?.mainPromptPresetId ? 'preserve' : 'library',
          'prompt-preset',
          prompt
        );
        if (preset.role !== 'main') throw new AppError(400, 'PINNED_PROMPT_NOT_MAIN');
      }
      if (pinned?.mainModel?.id !== baseline.pinned?.mainModel?.id)
        assertModelSelection(product, pinned?.mainModel ?? null);
      const kept = baseline.packageAttachments ?? [];
      const packageAttachments =
        change.packageAttachments === undefined
          ? prior.packageAttachments
          : change.packageAttachments.map((r) => {
              const { id, revision } = attachableContent(product, r, kept);
              return { ...r, id, revision };
            });
      resolvePackageModules(product, packageAttachments ?? [], {
        latest: true,
      });
      this.store.organization.assertBotAttachments(chatId, packageAttachments);
      const result: ChatProfile = {
        ...((requestedLore ?? prior.loreContext)
          ? { loreContext: requestedLore ?? prior.loreContext }
          : {}),
        ...(prior.workSession ? { workSession: prior.workSession } : {}),
        chatId,
        revision: prior.revision + 1,
        ...(pinned && Object.keys(pinned).length ? { pinned } : {}),
        ...(authorNote ? { authorNote } : {}),
        routes: {
          ...promptWorkspace(this.store).modelRoutes,
          ...(pinned?.mainModel ? { main: structuredClone(pinned.mainModel) } : {}),
        },
        ...(packageAttachments !== undefined ? { packageAttachments } : {}),
      };
      const { routes: _routes, ...saved } = result;
      this.persist(chatId, saved);
      this.store.event(chatId, 'profile.updated', chatId);
      return result;
    });
  }

  setWorkSessionInTransaction(chatId: string, workSession: WorkSession): void {
    this.store.assertInTransaction();
    this.persist(chatId, { ...this.saved(chatId), workSession });
  }

  hasNativeRisuAttachments(chatId: string, profile?: ChatProfile): boolean {
    const epoch = this.currentEpoch();
    if (epoch >= 0) {
      const cached = this.nativeRisuCache.get(chatId);
      if (cached !== undefined) {
        this.nativeRisuCache.delete(chatId);
        this.nativeRisuCache.set(chatId, cached);
        return cached;
      }
    }
    let result: boolean;
    try {
      result = this.detectNativeRisu(chatId, profile ?? this.get(chatId));
    } catch {
      // If a reference cannot be resolved, retain the full Risu processing path.
      return true;
    }
    if (epoch >= 0) {
      this.nativeRisuCache.set(chatId, result);
      if (this.nativeRisuCache.size > NATIVE_RISU_CACHE_LIMIT)
        this.nativeRisuCache.delete(this.nativeRisuCache.keys().next().value!);
    }
    return result;
  }

  private detectNativeRisu(chatId: string, profile: ChatProfile): boolean {
    const ids = (profile.packageAttachments ?? []).map((item) => item.id);
    const attachmentIds = JSON.stringify(ids);
    if (
      ids.length &&
      this.store
        .stmt(`SELECT 1 FROM versions WHERE kind='content' AND id IN (SELECT value FROM json_each(?))
             AND json_type(body,'$.package.nativeRisu') IS NOT NULL LIMIT 1`)
        .get(attachmentIds)
    )
      return true;

    const ws = promptWorkspace(this.store);
    const usesRisu = (preset: typeof ws.main | typeof ws.translation) =>
      !isNativePromptProgram(preset.program) && !!preset.program.nativeRisuPreset;
    if (usesRisu(ws.main) || usesRisu(ws.translation)) return true;

    const presetIds = [
      profile.pinned?.mainPromptPresetId,
      ws.main.presetId,
      ws.translation.presetId,
    ].filter(Boolean);
    if (
      presetIds.length &&
      this.store
        .stmt(`SELECT 1 FROM versions WHERE kind='prompt-preset' AND id IN (SELECT value FROM json_each(?))
                 AND json_type(body,'$.program.nativeRisuPreset') IS NOT NULL LIMIT 1`)
        .get(JSON.stringify(presetIds))
    )
      return true;
    if (
      !ids.length ||
      !this.store
        .stmt(`SELECT 1 FROM versions WHERE kind='content' AND id IN (SELECT value FROM json_each(?))
                 AND (
                   COALESCE(json_array_length(body,'$.relatedIds'),0) > 0 OR
                   COALESCE(json_array_length(body,'$.work.modules'),0) > 0 OR
                   COALESCE(json_array_length(body,'$.persona.modules'),0) > 0 OR
                   COALESCE(json_array_length(body,'$.module.modules'),0) > 0
                 ) LIMIT 1`)
        .get(attachmentIds)
    )
      return false;

    const snap = this.snapshotReadOnly(chatId, 'inspect');
    return (
      !!snap.packages?.some((pkg) => pkg.nativeRisu) ||
      Object.values(snap.promptPresets ?? {}).some(
        (preset) =>
          preset && !isNativePromptProgram(preset.program) && preset.program.nativeRisuPreset
      )
    );
  }

  snapshotReadOnly(
    chatId: string,
    requiredRole: SnapshotRole = 'main',
    headRevision?: string | null
  ): ProfileSnapshot {
    const epoch = this.currentEpoch();
    const chat = headRevision === undefined ? this.store.chat(chatId) : undefined;
    const key =
      epoch >= 0 ? `${chatId}\0${requiredRole}\0${headRevision ?? chat?.headRevision ?? ''}` : null;
    if (key !== null) {
      const cached = this.snapshotCache.get(key);
      if (cached) {
        this.snapshotCache.delete(key);
        this.snapshotCache.set(key, cached);
        return cached;
      }
    }
    const built = this.buildSnapshot(this.get(chatId, chat), requiredRole);
    if (key !== null) {
      this.snapshotCache.set(key, built);
      if (this.snapshotCache.size > SNAPSHOT_CACHE_LIMIT)
        this.snapshotCache.delete(this.snapshotCache.keys().next().value!);
    }
    return built;
  }
  snapshot(
    chatId: string,
    requiredRole: SnapshotRole = 'main',
    headRevision?: string | null
  ): ProfileSnapshot {
    return structuredClone(this.snapshotReadOnly(chatId, requiredRole, headRevision));
  }
  openingProfile(
    attachments: NonNullable<ChatProfile['packageAttachments']>,
    incoming?: RisuContent
  ): ProfileSnapshot {
    const profile = { ...defaultProfile('opening'), packageAttachments: attachments };
    return this.buildSnapshot(profile, 'main', incoming);
  }

  private optionalModel(ref: ModelRef | null): ModelSnapshot | undefined {
    if (!ref) return;
    try {
      return this.store.product.modelSnapshot(ref.id, undefined, false);
    } catch (error) {
      if (!(error instanceof HttpError) || ![403, 404, 409].includes(error.statusCode)) throw error;
    }
  }

  private buildSnapshot(
    saved: ChatProfile,
    requiredRole: SnapshotRole,
    incoming?: RisuContent
  ): ProfileSnapshot {
    const { optionAdjustments: _notices, ...p } = saved;
    const workspace = (() => {
      if (requiredRole !== 'main' && requiredRole !== 'inspect')
        return chatPromptWorkspace(this.store, { mainModel: p.pinned?.mainModel });
      try {
        return chatPromptWorkspace(this.store, p.pinned);
      } catch (error) {
        if (
          requiredRole !== 'inspect' ||
          !(error instanceof AppError) ||
          error.code !== 'PINNED_PROMPT_UNAVAILABLE'
        )
          throw error;
        return chatPromptWorkspace(this.store, { mainModel: p.pinned?.mainModel });
      }
    })();
    const models: ProfileSnapshot['models'] = {};
    const routes = { ...p.routes };
    for (const role of ['main', 'translation'] as const) {
      const r = workspaceModelRef(workspace, role);
      if (!r) continue;
      try {
        models[role] = this.store.product.modelSnapshot(r.id, role, requiredRole !== 'inspect');
      } catch (error) {
        if (role === requiredRole) throw error;
        routes[role] = null;
      }
    }
    const frozen = freezeCurrentPrompts(workspace);
    const contextRef = workspaceModelRef(workspace, 'context');
    const selectionRevisionRef = workspaceModelRef(workspace, 'selectionRevision');
    const scriptRef = workspaceModelRef(workspace, 'script');
    const contextModel = this.optionalModel(contextRef);
    const selectionRevisionModel = this.optionalModel(selectionRevisionRef);
    const scriptModel = this.optionalModel(scriptRef);
    const profile: ProfileSnapshot = {
      ...p,
      routes,
      models,
      ...(incoming
        ? { packages: [incoming] }
        : resolvePackageProfile(this.store.product, p, { forSnapshot: true })),
      ...frozen,
      ...(contextModel ? { contextModel } : {}),
      ...(contextRef && !contextModel ? { contextModelUnavailable: true as const } : {}),
      ...(selectionRevisionModel ? { selectionRevisionModel } : {}),
      ...(selectionRevisionRef && !selectionRevisionModel
        ? { selectionRevisionModelUnavailable: true as const }
        : {}),
      ...(scriptModel ? { scriptModel } : {}),
      ...(scriptRef && !scriptModel ? { scriptModelUnavailable: true as const } : {}),
    };
    for (const preset of Object.values(profile.promptPresets ?? {}))
      if (!isNativePromptProgram(preset.program) && preset.program.nativeRisuPreset)
        stripDeprecatedRisuPresetFields(preset.program.nativeRisuPreset.preset);
    return profile;
  }

  resources(chatId: string, profile: ProfileSnapshot): Resource[] {
    return (profile.packageAttachments ?? []).flatMap((ref) => {
      if (profile.nativeWork?.id === ref.id && profile.nativeWork.revision === ref.revision)
        return [];
      const pkg = profile.packages!.find(
        (item) => item.id === ref.id && item.revision === ref.revision
      )!;
      return compileContentAttachment(pkg, ref, { chatId }).resources;
    });
  }
}
