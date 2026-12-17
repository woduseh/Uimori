import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import { jsonPayloadHash } from '../json-hash.js';
import { HttpError, fields, isSha256Hex, number, record, text } from '../request-validation.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { isNativeWorkContent } from '../../core/content-model.js';
import type { ChatProfile } from '../../core/product.js';
import type { Run, RunSnapshot } from '../../core/types.js';
import {
  resolvePackageStart,
  validatePackageStartRef,
  validatePackageStarts,
  type PackageStartRef,
  type PackageStartSnapshot,
} from '../../core/package-start.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { chatVariableProfile } from '../chat/chat-variable-context.js';
import { compileAuthoredOpeningStoryUi } from '../story/story-ui-assets.js';
import { resolveNarrativeContext } from '../story/narrative-context.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';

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
  const profile = preloaded?.profile ?? store.product.profile(chatId, chat);
  const botAttachment = profile?.packageAttachments?.find(
    (item) => item.role === 'bot' && item.id === chat.botId
  );
  if (!botAttachment) return false;
  let startsCount = 0;
  try {
    const bot = store.product.stored('content', botAttachment.id, botAttachment.revision);
    startsCount = isNativeWorkContent(bot)
      ? bot.work.openings.length
      : (bot.package?.starts?.length ?? 0);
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
    store.db.prepare('UPDATE chats SET head_revision=NULL WHERE id=?').run(chatId);
    store.db
      .prepare('UPDATE context_heads SET revision=revision+1,checkpoint_id=NULL WHERE chat_id=?')
      .run(chatId);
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
): { run: Run; created: boolean };
export function createPackageStart(
  store: Store,
  chatId: string,
  value: unknown,
  queue?: PackageStartCancellation
): { run: Run | null; created: boolean };
export function createPackageStart(
  store: Store,
  chatId: string,
  value: unknown,
  queue?: PackageStartCancellation
): { run: Run | null; created: boolean } {
  const command = validatePackageStartCommand(value);
  if (command.startId === null) return clearPackageStart(store, chatId, command, queue);
  const start = { ...command, startId: command.startId };
  const result = store.transaction(() => createPackageStartInTransaction(store, chatId, start));
  if (result.created && result.run.status === 'completed' && start.expectedRevision)
    queue?.abortStaleSceneJobs(start.expectedRevision);
  return result;
}

export function createPackageStartInTransaction(
  store: Store,
  chatId: string,
  command: PackageStartCommand & { startId: string }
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
  let selected: PackageStartSnapshot;
  if (isNativeWorkContent(content)) {
    const opening = content.work.openings.find((item) => item.id === command.startId);
    if (!opening) throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
    selected = {
      packageId: content.id,
      packageRevision: content.revision,
      startId: opening.id,
      mode: 'authored',
      title: opening.title,
      text: opening.textMd,
      ...(opening.staging ? { staging: structuredClone(opening.staging) } : {}),
      ...(opening.visualPresetId ? { visualPresetId: opening.visualPresetId } : {}),
    };
  } else {
    if (!content.package) throw new HttpError(400, 'PACKAGE_START_REQUIRES_PACKAGE');
    const start = validatePackageStarts(content.package.starts ?? []).find(
      (item) => item.id === command.startId
    );
    if (!start) throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
    selected = resolvePackageStart(content.package, ref.startId);
  }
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
      resources: store.product.resources(chatId, profile),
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
    openingText.includes('<a2ui>') &&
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
    ? compileAuthoredOpeningStoryUi(openingText, openingSnapshot)
    : openingText;
  store.completeRunInTransaction(result.run.id, committedText, {
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });
  return { run: store.run(result.run.id), created: true };
}
