import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import { jsonPayloadHash } from '../json-hash.js';
import { HttpError, fields, isSha256Hex, number, record, text } from '../request-validation.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { isLegacyRisuContent, isNativeWorkContent } from '../../core/content-model.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { renderNativeOpeningTemplate } from '../../core/opening-template.js';
import { mapJsonStrings } from '../../core/portable-media-refs.js';
import type { ChatProfile, Content, ContentRef } from '../../core/product.js';
import type { Run, RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import { assertValidWorkState } from '../../core/work-state-actions.js';
import {
  resolvePackageStart,
  validatePackageStartRef,
  validatePackageStarts,
  type PackageStartRef,
  type PackageStartSnapshot,
} from '../../core/package-start.js';
import { chatGenerationDefaults, resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { chatVariableProfile } from '../chat/chat-variable-context.js';
import {
  resolveEffectiveSceneCheckpoint,
  resolveWorkControlsAtRevision,
  resolveWorkStateAtRevision,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointWorkControlsInTransaction,
  writeSceneCheckpointWorkStateInTransaction,
} from '../chat/scene-tree.js';
import { runWorkScriptRenderOpening } from '../work-scripts/work-script-runtime.js';
import {
  compileAuthoredOpeningStoryUi,
  prepareOpeningCbs,
  type PreparedOpeningCbs,
} from '../story/story-ui-assets.js';
import { resolveNarrativeContext } from '../story/narrative-context.js';
import type { Store } from '../store.js';
import { AppError, validationAppError } from '../app-errors.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';

export type RenderedNativeOpeningPayload = {
  textMd: string;
  statePatch?: Record<string, unknown>;
  bgm?: string | null;
};

export type PreparedOpening = {
  rendered?: RenderedNativeOpeningPayload;
  cbs?: PreparedOpeningCbs;
};

type OpeningTarget =
  | { chatId: string }
  | { incoming: true }
  | { persona?: ContentRef | null; modules?: ContentRef[]; storyUi?: boolean };

// Prepare from read-only inputs. In particular, importing a card must not create
// blobs or a temporary chat just to evaluate its first message.
export function preparePackageOpeningCbs(
  store: Store,
  content: Content,
  startId: string,
  target: OpeningTarget,
  rendered?: RenderedNativeOpeningPayload
) {
  const text =
    rendered?.textMd ??
    (isLegacyRisuContent(content)
      ? content.package?.starts?.find((o) => o.id === startId)?.text
      : undefined);
  if (!text?.includes('<story-ui')) return;
  const settings =
    'chatId' in target
      ? resolveRunSettings(store.db, store.chat(target.chatId).settings)
      : chatGenerationDefaults(store.db);
  const enabled = 'storyUi' in target ? (target.storyUi ?? settings.storyUi) : settings.storyUi;
  if (!enabled) return;

  return prepareOpeningCbs(text, () => {
    const profile = openingProfile(store, content, target);
    const now = Date.now();
    return {
      chatId: profile.chatId,
      parentRevision: null,
      settingsRevision: 1,
      settings,
      profile,
      request: '',
      resources: [],
      history: [],
      executionClock: { iso: new Date(now).toISOString(), unix: Math.floor(now / 1000) },
    };
  });
}

function openingProfile(store: Store, content: Content, target: OpeningTarget) {
  if ('chatId' in target) {
    const profile = chatVariableProfile(store, target.chatId);
    new ChatOptionsStore(store).freeze(profile, 'preview');
    return profile;
  }
  if ('incoming' in target) {
    if (!isLegacyRisuContent(content)) throw new AppError(400, 'RISU_IMPORT_INVALID_FILE');
    const pkg = content.package;
    return store.profiles.openingProfile(
      [{ id: pkg.id, revision: pkg.revision, role: 'bot' }],
      pkg
    );
  }
  return store.profiles.openingProfile(store.organization.initialAttachments(content.id, target));
}

function resolveChatPersonaName(store: Store, chatId: string, profile?: ChatProfile): string {
  const effectiveProfile = profile ?? store.profiles.get(chatId);
  const personaAttachment = effectiveProfile?.packageAttachments?.find(
    (item) => item.role === 'persona'
  );
  if (!personaAttachment) return 'User';
  try {
    const persona = store.product.stored(
      'content',
      personaAttachment.id,
      personaAttachment.revision
    );
    return persona.title?.trim() || 'User';
  } catch {
    return 'User';
  }
}

/**
 * Carries forward Turn-0 `workControls` and `workState` from a replaced/cleared opening source
 * onto `ROOT_SCENE_CHECKPOINT_ID` so user selections made before Turn 1 never vanish when
 * switching or resetting openings.
 */
function preserveTurnZeroStateToRootInTransaction(
  store: Store,
  chatId: string,
  fromRevision: string | undefined
): void {
  if (!fromRevision) return;
  const profile = store.profiles.get(chatId);
  const { checkpoint: fromCp } = resolveEffectiveSceneCheckpoint(store, chatId, fromRevision);
  const rootCp = resolveEffectiveSceneCheckpoint(store, chatId, null).checkpoint;

  const effectiveControls = resolveWorkControlsAtRevision(store, chatId, fromRevision, {
    profile,
    checkpoint: fromCp,
  });
  if (effectiveControls) {
    const rev = Math.max(fromCp.workControlsRevision ?? 0, rootCp.workControlsRevision ?? 0);
    writeSceneCheckpointWorkControlsInTransaction(
      store,
      chatId,
      ROOT_SCENE_CHECKPOINT_ID,
      effectiveControls,
      rev
    );
  }
  if (fromCp.workState && Object.keys(fromCp.workState).length > 0) {
    const rev = Math.max(fromCp.workStateRevision ?? 0, rootCp.workStateRevision ?? 0);
    writeSceneCheckpointWorkStateInTransaction(
      store,
      chatId,
      ROOT_SCENE_CHECKPOINT_ID,
      fromCp.workState,
      rev
    );
  }
}

type PackageStartCancellation = Pick<
  TaskQueuePort,
  'abortJob' | 'abortIllustration' | 'abortStaleSceneJobs'
>;

export type PackageStartCommand = Omit<PackageStartRef, 'startId'> & {
  startId: string | null;
  expectedSettingsRevision: number;
  expectedProfileRevision: number;
  idempotencyKey: string;
  expectedRevision?: string;
  expectedSourceHash?: string;
};
export function validatePackageStartCommand(value: unknown): PackageStartCommand {
  const body = record(value);
  fields(body, [
    'packageId',
    'packageRevision',
    'startId',
    'expectedSettingsRevision',
    'expectedProfileRevision',
    'idempotencyKey',
    'expectedRevision',
    'expectedSourceHash',
  ]);
  if (body.startId === null && body.expectedRevision === undefined)
    throw new HttpError(400, 'Source revision required');
  const replacing = body.expectedRevision !== undefined || body.expectedSourceHash !== undefined;
  if (replacing && !isSha256Hex(body.expectedSourceHash))
    throw new HttpError(400, 'Invalid source hash');
  return {
    ...(replacing
      ? {
          expectedRevision: text(body.expectedRevision, 'source revision', 200),
          expectedSourceHash: body.expectedSourceHash as string,
        }
      : {}),
    ...validatePackageStartRef({
      packageId: body.packageId,
      packageRevision: body.packageRevision,
      startId: body.startId === null ? 'start-0' : body.startId,
    }),
    ...(body.startId === null ? { startId: null } : {}),
    expectedSettingsRevision: number(body.expectedSettingsRevision, 'settings revision'),
    expectedProfileRevision: number(body.expectedProfileRevision, 'profile revision'),
    idempotencyKey: text(body.idempotencyKey, 'idempotency key', 120),
  };
}

export type CanChangePackageStartContext = {
  chat?: ReturnType<Store['chat']>;
  profile?: Pick<ChatProfile, 'packageAttachments'>;
  chain?: readonly string[];
};

export function canChangePackageStart(
  store: Store,
  chatId: string,
  preloaded?: CanChangePackageStartContext
): boolean {
  let chat: ReturnType<Store['chat']>;
  if (preloaded?.chat) {
    chat = preloaded.chat;
  } else {
    try {
      chat = store.chat(chatId);
    } catch {
      return false;
    }
  }
  if (chat.headRevision && preloaded?.chain && preloaded.chain.length > 1) return false;
  const profile = preloaded?.profile ?? store.profiles.get(chatId, chat);
  const botAttachment = profile?.packageAttachments?.find(
    (item) => item.role === 'bot' && item.id === chat.botId
  );
  if (!botAttachment) return false;
  let startsCount = 0;
  try {
    const bot = store.product.stored('content', botAttachment.id, botAttachment.revision);
    startsCount = isNativeWorkContent(bot)
      ? bot.work.openings.length
      : isLegacyRisuContent(bot)
        ? (bot.package?.starts?.length ?? 0)
        : 0;
  } catch {
    return false;
  }
  if (startsCount < 1) return false;

  if (!chat.headRevision) return true;

  const root = store.db
    .prepare(
      `SELECT 1 FROM sources s JOIN runs r ON r.id=s.run_id
      WHERE s.id=? AND s.chat_id=? AND s.parent_revision IS NULL
      AND json_extract(r.snapshot,'$.packageStart.mode')='authored'
      AND json_extract(r.snapshot,'$.packageStart.packageId')=?
      AND json_extract(r.snapshot,'$.packageStart.packageRevision')=?`
    )
    .get(chat.headRevision, chatId, botAttachment.id, botAttachment.revision);
  return !!root;
}

function clearPackageStart(
  store: Store,
  chatId: string,
  command: PackageStartCommand,
  queue?: PackageStartCancellation
) {
  const key = `transcript:package-start:${chatId}:${command.idempotencyKey}`;
  const digest = jsonPayloadHash(command);
  let cancelledJobs: string[] = [];
  let cancelledIllustrations: string[] = [];
  const result = store.transaction(() => {
    const prior = readImportReceipt<{ run: null }>(
      store,
      key,
      digest,
      'Idempotency key reused with different command'
    );
    if (prior) return { run: null, created: false };
    if (
      store.db
        .prepare('SELECT 1 FROM runs WHERE chat_id=? AND request_key=?')
        .get(chatId, command.idempotencyKey)
    )
      throw new HttpError(409, 'Idempotency key reused with different command');
    const chat = store.assertRunAdmission(chatId, {
      ...command,
      request: '',
      expectedRevision: command.expectedRevision!,
    });
    if (!canChangePackageStart(store, chatId))
      throw new AppError(409, 'PACKAGE_START_CONVERSATION_STARTED');
    const profile = chatVariableProfile(store, chatId);
    if (
      chat.botId !== command.packageId ||
      !profile?.packageAttachments?.some(
        (item) =>
          item.role === 'bot' &&
          item.id === command.packageId &&
          item.revision === command.packageRevision
      )
    )
      throw new AppError(409, 'PACKAGE_START_OWNER_CHANGED');
    preserveTurnZeroStateToRootInTransaction(store, chatId, command.expectedRevision);
    store.db.prepare('UPDATE chats SET head_revision=NULL WHERE id=?').run(chatId);
    for (const table of ['jobs', 'illustration_jobs'] as const) {
      const jobs = store.db
        .prepare(
          `SELECT id FROM ${table} WHERE source_revision=? AND status IN ('queued','running')`
        )
        .all(command.expectedRevision!);
      store.db
        .prepare(
          `UPDATE ${table} SET status='cancelled',generation=generation+1,owner=NULL,updated_at=? WHERE source_revision=? AND status IN ('queued','running')`
        )
        .run(new Date().toISOString(), command.expectedRevision!);
      const ids = jobs.map((job) => String(job.id));
      if (table === 'jobs') cancelledJobs = ids;
      else cancelledIllustrations = ids;
      for (const id of ids)
        store.event(chatId, table === 'jobs' ? 'job.cancelled' : 'illustration.cancelled', id);
    }
    store.event(chatId, 'source.updated', command.expectedRevision!);
    saveImportReceipt(store, key, digest, { run: null });
    return { run: null, created: true };
  });
  if (result.created) {
    for (const id of cancelledJobs) queue?.abortJob(id, 'Job cancelled');
    for (const id of cancelledIllustrations) queue?.abortIllustration(id, 'Illustration cancelled');
  }
  return result;
}

export function createPackageStart<T extends { startId: string }>(
  store: Store,
  chatId: string,
  value: T,
  queue?: PackageStartCancellation
): Promise<{ run: Run; created: boolean }>;
export function createPackageStart(
  store: Store,
  chatId: string,
  value: unknown,
  queue?: PackageStartCancellation
): Promise<{ run: Run | null; created: boolean }>;
export async function createPackageStart(
  store: Store,
  chatId: string,
  value: unknown,
  queue?: PackageStartCancellation
): Promise<{ run: Run | null; created: boolean }> {
  const command = validatePackageStartCommand(value);
  if (command.startId === null) return clearPackageStart(store, chatId, command, queue);
  const start = { ...command, startId: command.startId };
  const prior = store.db
    .prepare('SELECT 1 FROM runs WHERE chat_id=? AND request_key=?')
    .get(chatId, command.idempotencyKey);
  if (prior) return store.transaction(() => createPackageStartInTransaction(store, chatId, start));
  const content = store.product.stored('content', command.packageId, command.packageRevision);
  let renderedOpening: RenderedNativeOpeningPayload | undefined;
  try {
    if (isNativeWorkContent(content)) {
      const opening = content.work.openings.find((item) => item.id === command.startId);
      if (opening) {
        const chat = store.chat(chatId);
        const profile = store.profiles.get(chatId, chat);
        const sourceRef = command.expectedRevision ?? chat.headRevision;
        const workControls = resolveWorkControlsAtRevision(store, chatId, sourceRef, { profile });
        const workState = resolveWorkStateAtRevision(store, chatId, sourceRef).values;
        const userName = resolveChatPersonaName(store, chatId, profile);
        const allowBotAssets = botAssetsEnabled(resolveRunSettings(store.db, chat.settings));
        renderedOpening = await runWorkScriptRenderOpening(store, {
          content,
          opening,
          mode: 'apply',
          chatId,
          userName,
          workControls,
          workState,
          allowBotAssets,
        });
      }
    }
  } catch {
    // The transaction validates the requested revision and handles the template fallback.
  }
  const cbs = await preparePackageOpeningCbs(
    store,
    content,
    command.startId,
    { chatId },
    renderedOpening
  );
  const result = store.transaction(() =>
    createPackageStartInTransaction(store, chatId, start, { rendered: renderedOpening, cbs })
  );
  if (result.created && result.run.status === 'completed' && start.expectedRevision)
    queue?.abortStaleSceneJobs(start.expectedRevision);
  return result;
}

export async function previewNativeWorkOpening(
  store: Store,
  input: {
    id: string;
    revision?: number;
    openingId: string;
    userName?: string;
    workControls?: Record<string, unknown>;
    workState?: Record<string, unknown>;
    chatId?: string;
  }
): Promise<{
  openingId: string;
  title: string;
  textMd: string;
  usedScript: boolean;
  error?: string;
  logs: string[];
}> {
  const content = store.product.stored('content', input.id, input.revision);
  if (!isNativeWorkContent(content)) {
    throw new AppError(400, 'NATIVE_WORK_REQUIRED');
  }
  const opening = content.work.openings.find((item) => item.id === input.openingId);
  if (!opening) {
    throw new AppError(404, 'PACKAGE_START_NOT_FOUND');
  }

  let controls = input.workControls;
  let state = input.workState;
  let userName = input.userName;
  let allowBotAssets = true;
  if (input.chatId) {
    try {
      const chat = store.chat(input.chatId);
      const profile = store.profiles.get(input.chatId, chat);
      if (controls === undefined) {
        controls =
          resolveWorkControlsAtRevision(store, input.chatId, chat.headRevision, { profile }) ??
          undefined;
      }
      if (state === undefined) {
        state = resolveWorkStateAtRevision(store, input.chatId, chat.headRevision).values;
      }
      if (!userName) {
        userName = resolveChatPersonaName(store, input.chatId, profile);
      }
      allowBotAssets = botAssetsEnabled(resolveRunSettings(store.db, chat.settings));
    } catch {}
  }

  const rendered = await runWorkScriptRenderOpening(store, {
    content,
    opening,
    mode: 'preview',
    ...(input.chatId ? { chatId: input.chatId } : {}),
    userName: userName || 'User',
    workControls: controls ?? null,
    workState: state ?? null,
    allowBotAssets,
  });
  return {
    openingId: opening.id,
    title: opening.title,
    textMd: rendered.textMd,
    usedScript: rendered.usedScript,
    ...(rendered.error ? { error: rendered.error } : {}),
    logs: rendered.logs,
  };
}

export function createPackageStartInTransaction(
  store: Store,
  chatId: string,
  command: PackageStartCommand & { startId: string },
  { rendered: renderedOpening, cbs }: PreparedOpening = {}
) {
  const ref: PackageStartRef = {
    packageId: command.packageId,
    packageRevision: command.packageRevision,
    startId: command.startId,
  };
  if (
    store.db
      .prepare('SELECT 1 FROM import_operations WHERE key=?')
      .get(`transcript:package-start:${chatId}:${command.idempotencyKey}`)
  )
    throw new HttpError(409, 'Idempotency key reused with different command');
  const runCommand = (request: string) => ({
    request,
    expectedRevision: command.expectedRevision ?? null,
    ...(command.expectedSourceHash ? { expectedSourceHash: command.expectedSourceHash } : {}),
    expectedSettingsRevision: command.expectedSettingsRevision,
    expectedProfileRevision: command.expectedProfileRevision,
    idempotencyKey: command.idempotencyKey,
    packageStart: ref,
  });
  const prior = store.db
    .prepare('SELECT command FROM runs WHERE chat_id=? AND request_key=?')
    .get(chatId, command.idempotencyKey) as { command: string } | undefined;
  if (prior) {
    const request = text(
      record(JSON.parse(prior.command)).request,
      'request',
      REQUEST_TEXT_MAX_CHARS
    );
    return { run: store.findRunByCommand(chatId, runCommand(request))!, created: false };
  }
  const content = store.product.stored('content', command.packageId, command.packageRevision);
  const chat = store.chat(chatId);
  const profile = chatVariableProfile(store, chatId);
  const attachment = profile?.packageAttachments?.find(
    (item) =>
      item.role === 'bot' &&
      item.id === command.packageId &&
      item.revision === command.packageRevision
  );
  if (!profile || !attachment || chat.botId !== command.packageId)
    throw new AppError(409, 'PACKAGE_START_OWNER_CHANGED');
  if (command.expectedRevision) {
    preserveTurnZeroStateToRootInTransaction(store, chatId, command.expectedRevision);
  }
  let selected: PackageStartSnapshot;
  if (isNativeWorkContent(content)) {
    const opening = content.work.openings.find((item) => item.id === command.startId);
    if (!opening) throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
    const userName = resolveChatPersonaName(store, chatId, profile);
    const expandedText =
      renderedOpening?.textMd ?? renderNativeOpeningTemplate(opening.textMd, { userName });
    selected = {
      packageId: content.id,
      packageRevision: content.revision,
      startId: opening.id,
      mode: 'authored',
      title: opening.title,
      text: expandedText,
      ...(opening.staging ? { staging: structuredClone(opening.staging) } : {}),
      ...(opening.visualPresetId ? { visualPresetId: opening.visualPresetId } : {}),
    };
  } else {
    if (!isLegacyRisuContent(content) || !content.package) {
      throw new HttpError(400, 'PACKAGE_START_REQUIRES_PACKAGE');
    }
    const start = validatePackageStarts(content.package.starts ?? []).find(
      (item) => item.id === command.startId
    );
    if (!start) throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
    selected = resolvePackageStart(content.package, ref.startId);
  }
  const request = `[작성된 도입문] ${selected.title}`;
  const result = store.createRunInTransaction(chatId, runCommand(request), (chat) => {
    if (command.expectedRevision) {
      if (!canChangePackageStart(store, chatId))
        throw new AppError(409, 'PACKAGE_START_CONVERSATION_STARTED');
    } else if (store.history(chat.headRevision).length > 0)
      throw new AppError(409, 'PACKAGE_START_CONVERSATION_STARTED');
    if (chat.botId !== command.packageId) throw new AppError(409, 'PACKAGE_START_OWNER_CHANGED');
    const iso = new Date().toISOString();
    const snapshot: RunSnapshot = {
      chatId,
      parentRevision: null,
      ...(command.expectedRevision
        ? {
            replacement: {
              sourceRevision: command.expectedRevision,
              sourceHash: command.expectedSourceHash!,
            },
          }
        : {}),
      settingsRevision: chat.settingsRevision,
      settings: resolveRunSettings(store.db, chat.settings),
      request,
      resources: store.profiles.resources(chatId, profile),
      history: [],
      profile,
      packageStart: selected,
      executionClock: { iso, unix: Math.floor(Date.parse(iso) / 1000) },
    };
    return snapshot;
  });
  if (!result.created || result.run.snapshot.packageStart?.mode !== 'authored') return result;
  store.db
    .prepare("UPDATE runs SET status='running' WHERE id=? AND status='queued'")
    .run(result.run.id);
  const openingText = result.run.snapshot.packageStart.text;
  let openingSnapshot = result.run.snapshot;
  if (
    openingSnapshot.settings.storyUi &&
    openingText.includes('<story-ui') &&
    isNativeWorkContent(content) &&
    !openingSnapshot.narrative
  ) {
    const resolved = resolveNarrativeContext(store, openingSnapshot, {
      consumeDirection: false,
      audience: 'translator',
    });
    if (resolved) openingSnapshot = { ...openingSnapshot, narrative: resolved.narrative };
  }
  const committedText = openingSnapshot.settings.storyUi
    ? compileAuthoredOpeningStoryUi(openingText, openingSnapshot, cbs)
    : openingText;
  const committedSource = store.completeRunInTransaction(result.run.id, committedText, {
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });
  if (renderedOpening && (renderedOpening.statePatch || renderedOpening.bgm !== undefined)) {
    const inherited = resolveWorkStateAtRevision(store, chatId, committedSource.id);
    const nextState: Record<string, unknown> = structuredClone(inherited.values);
    let touched = false;
    if (renderedOpening.statePatch) {
      for (const [k, v] of Object.entries(renderedOpening.statePatch)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v === null || v === undefined) {
          if (k in nextState) {
            delete nextState[k];
            touched = true;
          }
        } else {
          nextState[k] = structuredClone(v);
          touched = true;
        }
      }
    }
    if (renderedOpening.bgm !== undefined) {
      if (renderedOpening.bgm === null) {
        if ('bgm' in nextState) {
          delete nextState.bgm;
          touched = true;
        }
      } else if (nextState.bgm !== renderedOpening.bgm) {
        nextState.bgm = renderedOpening.bgm;
        touched = true;
      }
    }
    if (touched) {
      const promotedState = mapJsonStrings(nextState, (value) =>
        independentTextMedia(store, value)
      );
      try {
        assertValidWorkState(promotedState);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chatId,
        committedSource.id,
        promotedState,
        inherited.revision + 1
      );
    }
  }
  return { run: store.run(result.run.id), created: true };
}
