import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RunSnapshot, Usage } from '../../core/types.js';
import type { NativeRisuMessage } from '../../core/risu-native-execution.js';
import type { PromptHistoryMessage } from '../../core/risu-prompt.js';
import { validateChatVariableValues } from '../../core/chat-variables.js';
import {
  nativeRisuContext,
  nativeRisuMessages,
  nativeRisuSessionKey,
} from './risu-native-context.js';
import {
  executeRisuNative,
  disposeNativeRisuSession,
  type NativeRisuExecutionOptions,
} from './risu-native-runtime.js';
import { NATIVE_LUA_LIMITS } from './risu-native-lua-session.js';
import { captureLogicalHistory, captureManuscriptHistory } from '../library/prompt-snapshot.js';
import { updateSceneContext, type SceneContext } from '../chat/scene-context.js';
import { validateNativeImageMessageIdentity } from './risu-native-run.js';
import { REQUEST_IMAGE_MAX_COUNT, type RequestImage } from '../../core/request-images.js';
import type { NativeRisuAuthored } from '../../core/risu-native-execution.js';
import { chatVariableProfile } from '../chat/chat-variable-context.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { readChatVariables, writeChatVariablesInTransaction } from '../chat/chat-variables.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  readRunStatus,
  readSourceRunSnapshot,
  readSourceStoredSnapshot,
} from '../execution/run-projections.js';
import { settleSnapshot } from '../execution/execution-snapshot.js';
import { releaseCompletedRunInputs } from '../execution/execution-retention.js';
import { ByteBoundedCache } from '../byte-bounded-cache.js';
import { AppError } from '../app-errors.js';

const replayCodes: Partial<
  Record<
    string,
    | 'RISU_NATIVE_ACTION_FAILED'
    | 'RISU_NATIVE_ACTION_CANCELLED'
    | 'RISU_NATIVE_ACTION_INTERRUPTED'
    | 'RISU_NATIVE_ACTION_RUNNING'
  >
> = {
  failed: 'RISU_NATIVE_ACTION_FAILED',
  cancelled: 'RISU_NATIVE_ACTION_CANCELLED',
  interrupted: 'RISU_NATIVE_ACTION_INTERRUPTED',
  running: 'RISU_NATIVE_ACTION_RUNNING',
};
const zeroUsage = { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function nativeSourceIdentity(sourceId: string, snapshot: RunSnapshot): string {
  return snapshot.nativeRisuAuthored?.sourceIdentity ?? sourceId;
}

function formData(value: unknown): Record<string, string | string[]> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new HttpError(400, 'RISU_NATIVE_FORM_DATA_INVALID');
  const result: Record<string, string | string[]> = Object.create(null);
  let values = 0;
  const entries = Object.entries(value);
  if (entries.length > NATIVE_LUA_LIMITS.valueEntries)
    throw new HttpError(400, 'RISU_NATIVE_FORM_DATA_LIMIT');
  for (const [key, entry] of entries) {
    if (typeof entry === 'string') {
      result[key] = entry;
      values++;
    } else if (Array.isArray(entry)) {
      if (entry.length > NATIVE_LUA_LIMITS.valueEntries)
        throw new HttpError(400, 'RISU_NATIVE_FORM_DATA_LIMIT');
      if (!Array.from(entry).every((part) => typeof part === 'string'))
        throw new HttpError(400, 'RISU_NATIVE_FORM_DATA_INVALID');
      result[key] = [...entry];
      values += entry.length + 1;
    } else throw new HttpError(400, 'RISU_NATIVE_FORM_DATA_INVALID');
  }
  if (
    values > NATIVE_LUA_LIMITS.valueNodes ||
    Buffer.byteLength(JSON.stringify({ data: result })) > NATIVE_LUA_LIMITS.guestJsonBytes
  )
    throw new HttpError(400, 'RISU_NATIVE_FORM_DATA_LIMIT');
  return result;
}

function groupMessages(messages: NativeRisuMessage[]): NativeRisuMessage[][] {
  const groups: NativeRisuMessage[][] = [];
  let pending: NativeRisuMessage[] = [];
  for (const message of messages) {
    if (
      !['user', 'char'].includes(message.role) ||
      typeof message.data !== 'string' ||
      message.data.length > 2_000_000
    )
      throw new HttpError(400, 'RISU_NATIVE_MESSAGE_INVALID');
    pending.push({
      ...(message.id ? { id: message.id } : {}),
      role: message.role,
      data: message.data,
    });
    if (message.role === 'char') {
      groups.push(pending);
      pending = [];
    }
  }
  if (pending.length) groups.push(pending);
  return groups;
}

function restoreExcludedMessages(
  previous: NativeRisuMessage[][],
  next: NativeRisuMessage[][],
  originals: Map<string, PromptHistoryMessage>,
  controls: Map<string, SceneContext>
) {
  const byResponse = new Map(next.map((group, index) => [group.at(-1)?.id, index]));
  const hidden = new Map<number, NativeRisuMessage[][]>();
  // Excluded scenes stay after their closest surviving predecessor, including on deletion.
  let anchor = -1;
  for (const group of previous) {
    const id = group.at(-1)?.id;
    const source = id && originals.get(id)?.sourceRevision;
    if (!source) continue;
    const control = controls.get(source);
    if (control?.sceneEnabled === false) {
      const groups = hidden.get(anchor) ?? [];
      groups.push(group);
      hidden.set(anchor, groups);
      continue;
    }
    const index = byResponse.get(id);
    if (index === undefined) continue;
    anchor = index;
    if (!control || group.length < 2) continue;
    const edited = next[index];
    const requests = group.slice(0, -1);
    if (!control.requestEnabled) edited.unshift(...requests);
    else if (control.requestText !== null) {
      const at = edited.findIndex((message) => message.id === requests[0].id);
      controls.set(source, { ...control, requestText: edited[at]?.data ?? null });
      if (at >= 0) edited.splice(at, 1, ...requests);
    }
  }
  return [
    ...(hidden.get(-1) ?? []),
    ...next.flatMap((group, index) => [group, ...(hidden.get(index) ?? [])]),
  ];
}
type ChatHistory = {
  history: RunSnapshot['history'];
  logicalHistory: NonNullable<RunSnapshot['logicalHistory']>;
  digest?: string;
};
const sharedHistories = new WeakMap<Store, ByteBoundedCache<ChatHistory>>();

function readChatHistory(store: Store, head: string | null): ChatHistory {
  const history = store.history(head);
  const logicalHistory = captureLogicalHistory(store, { history } as RunSnapshot);
  return { history, logicalHistory };
}

function readerHistory(store: Store, chatId: string, head: string | null): ChatHistory {
  let cache = sharedHistories.get(store);
  if (!cache) {
    cache = new ByteBoundedCache({ maxBytes: 64 * 1024 * 1024, maxEntries: 8, ttlMs: 5000 });
    sharedHistories.set(store, cache);
  }
  const key = JSON.stringify([chatId, head, store.latestEventSequence(chatId)]);
  const cached = cache.get(key);
  if (cached) return cached;
  const history = store.history(head);
  const read: ChatHistory = { history, logicalHistory: captureManuscriptHistory(store, history) };
  read.digest = digest(read);
  cache.set(
    key,
    read,
    read.history.reduce((sum, entry) => sum + entry.text.length * 2, 0) +
      read.logicalHistory.reduce((sum, entry) => sum + entry.text.length * 2, 0)
  );
  return read;
}

export function sharedReaderHistory(
  store: Store,
  chatId: string,
  head: string | null
): ChatHistory {
  return readerHistory(store, chatId, head);
}

export function nativeSourceSnapshot(
  store: Store,
  chatId: string,
  sourceId: string,
  own?: RunSnapshot,
  purpose: 'reader' | 'action' = 'action'
) {
  const chat = store.chat(chatId);
  const {
    history,
    logicalHistory,
    digest: historyDigest,
  } = purpose === 'reader'
    ? readerHistory(store, chatId, chat.headRevision)
    : readChatHistory(store, chat.headRevision);
  if (!history.some((entry) => entry.revision === sourceId))
    throw new HttpError(409, 'RISU_NATIVE_SOURCE_OUTSIDE_CHAT');
  const source = store.source(sourceId);
  if (source.chatId !== chatId) throw new HttpError(404, 'Source not found');
  own ??= readSourceRunSnapshot(store, source);
  const profile = chatVariableProfile(store, chatId, own.profile);
  const authorNote = store.product.profile(chatId).authorNote;
  if (authorNote === undefined) delete profile.authorNote;
  else profile.authorNote = authorNote;
  const snapshot: RunSnapshot = {
    ...own,
    settings: resolveRunSettings(store.db, chat.settings),
    profile,
    history,
    parentRevision: chat.headRevision,
  };
  delete snapshot.nativeRisuExecution;
  snapshot.logicalHistory = logicalHistory;
  return { source, snapshot, historyDigest, variables: readChatVariables(store, chatId) };
}

export async function applyNativeRisuAction(
  store: Store,
  chatId: string,
  sourceId: string,
  value: unknown,
  options: {
    createHost?: (
      runId: string,
      snapshot: RunSnapshot,
      usage: Usage
    ) => NativeRisuExecutionOptions['host'];
    signal?: AbortSignal;
    now?: number;
  } = {}
) {
  const body = record(value);
  fields(body, [
    'kind',
    'name',
    'expectedHeadRevision',
    'expectedHeadHash',
    'expectedVariableRevision',
    'idempotencyKey',
    'data',
    'triggerId',
  ]);
  const kind = body.kind;
  if (kind !== 'trigger' && kind !== 'button' && kind !== 'form')
    throw new HttpError(400, 'RISU_NATIVE_ACTION_KIND');
  if (
    (kind !== 'form' && Object.hasOwn(body, 'data')) ||
    (kind !== 'trigger' && Object.hasOwn(body, 'triggerId'))
  )
    throw new HttpError(400, 'RISU_NATIVE_ACTION_FIELDS');
  const data = kind === 'form' ? formData(body.data) : undefined;
  const triggerId = Object.hasOwn(body, 'triggerId')
    ? text(body.triggerId, 'trigger ID', 1000, true) || undefined
    : undefined;
  const name = text(body.name, 'action name', 1000);
  const key = `native-action:${text(body.idempotencyKey, 'request key', 120)}`;
  const expectedHeadRevision = text(body.expectedHeadRevision, 'head revision', 100);
  const expectedHeadHash = text(body.expectedHeadHash, 'head hash', 64);
  const expectedVariableRevision = number(body.expectedVariableRevision, 'variables revision', 0);
  const commandHash = digest({
    sourceId,
    kind,
    name,
    expectedHeadRevision,
    expectedHeadHash,
    expectedVariableRevision,
    ...(data !== undefined ? { data } : {}),
    ...(triggerId !== undefined ? { triggerId } : {}),
  });
  const prior = store.db
    .prepare('SELECT id FROM runs WHERE chat_id=? AND request_key=?')
    .get(chatId, key);
  if (prior) {
    const run = store.run(String(prior.id));
    if (run.snapshot.nativeRisuAuthored?.commandHash !== commandHash)
      throw new HttpError(409, 'RISU_NATIVE_ACTION_REPLAY_CONFLICT');
    if (run.status !== 'completed') {
      const code = replayCodes[run.status];
      throw code
        ? new AppError(409, code)
        : new HttpError(409, `RISU_NATIVE_ACTION_${run.status.toUpperCase()}`);
    }
    return { created: false, runId: run.id };
  }
  const check = () => {
    const chat = store.chat(chatId);
    if (
      chat.headRevision !== expectedHeadRevision ||
      store.source(expectedHeadRevision).hash !== expectedHeadHash ||
      readChatVariables(store, chatId).revision !== expectedVariableRevision
    )
      throw new AppError(409, 'REVISION_CONFLICT');
  };
  check();
  const captured = nativeSourceSnapshot(store, chatId, sourceId);
  const current = store.product.snapshot(chatId, 'inspect', captured.snapshot.parentRevision);
  const profile = captured.snapshot.profile;
  if (profile) {
    profile.routes = { ...profile.routes, ...current.routes };
    profile.models = { ...profile.models };
    for (const role of ['main', 'translation'] as const) {
      if (current.models[role]) profile.models[role] = current.models[role];
      else delete profile.models[role];
    }
    if (current.contextModel) profile.contextModel = current.contextModel;
    else delete profile.contextModel;
    if (current.scriptModel) profile.scriptModel = current.scriptModel;
    else delete profile.scriptModel;
    if (current.contextModelUnavailable) profile.contextModelUnavailable = true;
    else delete profile.contextModelUnavailable;
    if (current.scriptModelUnavailable) profile.scriptModelUnavailable = true;
    else delete profile.scriptModelUnavailable;
  }
  const context = nativeRisuContext(captured.snapshot);
  if (!context) throw new HttpError(400, 'RISU_NATIVE_CARD_REQUIRED');
  const actionNow = options.now ?? Date.now();
  const actionClock = {
    iso: new Date(actionNow).toISOString(),
    unix: Math.floor(actionNow / 1000),
  };
  const reserved = store.transaction(() => {
    check();
    const chat = store.chat(chatId);
    const result = store.createRunInTransaction(
      chatId,
      {
        request: '',
        expectedRevision: captured.snapshot.parentRevision,
        expectedSettingsRevision: chat.settingsRevision,
        expectedProfileRevision: store.product.profile(chatId).revision,
        idempotencyKey: key,
      },
      () => ({
        ...captured.snapshot,
        request: '',
        nativeRisuAuthored: { version: 1, action: name, commandHash, messages: [] },
        packageStart: undefined,
        promptCompilation: undefined,
        contextPlan: undefined,
      })
    );
    store.startRun(result.run.id);
    return result.run;
  });
  const usage: Usage = structuredClone(zeroUsage);
  const sessionOwner = {};
  try {
    const result = await executeRisuNative(
      {
        ...context,
        now: actionNow,
        event: kind === 'trigger' ? 'manual' : kind,
        argument: name,
        ...(data !== undefined ? { meta: { data } } : {}),
        ...(triggerId !== undefined ? { triggerId } : {}),
      },
      {
        sessionKey: nativeRisuSessionKey(captured.snapshot),
        sessionOwner,
        signal: options.signal,
        host: options.createHost?.(reserved.id, reserved.snapshot, usage),
      }
    );
    validateChatVariableValues(result.variables);
    validateNativeImageMessageIdentity(
      { ...captured.snapshot, requestImages: undefined },
      result.messages
    );
    const visible = groupMessages(context.messages);
    const edited = groupMessages(result.messages);
    if (usage.modelCalls === 0 && isDeepStrictEqual(visible, edited)) {
      return store.transaction(() => {
        check();
        if (readRunStatus(store, reserved.id) !== 'running')
          throw new AppError(409, 'RISU_NATIVE_ACTION_CANCELLED');
        writeChatVariablesInTransaction(store, chatId, {
          expectedRevision: expectedVariableRevision,
          expectedSourceHash: expectedHeadHash,
          idempotencyKey: `${key}:variables`,
          values: result.variables,
        });
        store.db
          .prepare(
            "UPDATE runs SET status='completed',source_revision=?,snapshot=?,partial_text=NULL,usage=?,updated_at=? WHERE id=?"
          )
          .run(
            expectedHeadRevision,
            JSON.stringify(settleSnapshot(reserved.snapshot)),
            JSON.stringify(usage),
            new Date().toISOString(),
            reserved.id
          );
        releaseCompletedRunInputs(store.db, reserved.id);
        store.event(chatId, 'run.completed', reserved.id);
        return {
          created: true,
          runId: reserved.id,
          notifications: result.effects.notifications ?? [],
        };
      });
    }
    const { history } = captured.snapshot;
    if (!isDeepStrictEqual(store.history(expectedHeadRevision), history))
      throw new AppError(409, 'REVISION_CONFLICT');
    const controls = new Map<string, SceneContext>();
    for (const entry of history)
      if (entry.sceneContext) controls.set(entry.revision, entry.sceneContext);
    const manuscript = controls.size
      ? captureManuscriptHistory(store, history)
      : captured.snapshot.logicalHistory!;
    const originals = new Map(manuscript.map((message) => [message.id, message]));
    const previous = controls.size
      ? groupMessages(nativeRisuMessages({ ...captured.snapshot, logicalHistory: manuscript }))
      : visible;
    const next = controls.size
      ? restoreExcludedMessages(previous, edited, originals, controls)
      : edited;
    const opening = manuscript.find((message) => message.sourceKind === 'authored-start');
    const greeting = history.find((entry) => entry.revision === opening?.sourceRevision);
    const messageSources = history.filter((entry) => entry !== greeting);
    const greetingOnly = !next.length;
    if (greetingOnly) next.push([{ role: 'char', data: greeting?.text ?? '' }]);
    let first = 0;
    while (
      first < previous.length &&
      first < next.length &&
      controls.get(messageSources[first]?.revision)?.requestText ===
        messageSources[first]?.sceneContext?.requestText &&
      isDeepStrictEqual(previous[first], next[first])
    )
      first++;
    first = Math.min(first, next.length - 1);
    const append = first === previous.length;
    if (
      !append &&
      (previous.length !== messageSources.length ||
        !previous.every((group, index) =>
          group.every(
            (message) =>
              message.id &&
              originals.get(message.id)?.sourceRevision === messageSources[index].revision
          )
        ))
    )
      first = 0;
    const retained = greetingOnly
      ? null
      : append
        ? expectedHeadRevision
        : first
          ? (messageSources[first - 1]?.revision ?? null)
          : (greeting?.revision ?? null);
    const authoredGroups = next.slice(first).map((messages) => {
      const original = greetingOnly
        ? greeting?.revision
        : messages
            .filter((message) => message.role === 'char')
            .concat(messages.filter((message) => message.role !== 'char'))
            .map((message) => (message.id ? originals.get(message.id)?.sourceRevision : undefined))
            .find((revision) => revision !== undefined);
      const identity = original
        ? nativeSourceIdentity(original, readSourceStoredSnapshot(store, store.source(original)))
        : undefined;
      const requestImages: RequestImage[] = [];
      const authored: NativeRisuAuthored['messages'] = messages.map((message) => {
        const images =
          message.role === 'user' && message.id
            ? (originals.get(message.id)?.requestImages ?? [])
            : [];
        const requestImageIndexes = images.map((image) => {
          requestImages.push(image);
          return requestImages.length - 1;
        });
        return {
          ...message,
          ...(requestImageIndexes.length ? { requestImageIndexes } : {}),
        };
      });
      if (requestImages.length > REQUEST_IMAGE_MAX_COUNT)
        throw new AppError(400, 'RISU_NATIVE_ACTION_IMAGES_TOO_MANY', {
          limit: REQUEST_IMAGE_MAX_COUNT,
        });
      return {
        messages: authored,
        requestImages,
        sourceIdentity: identity,
        control: original ? controls.get(original) : undefined,
      };
    });
    return store.transaction(() => {
      check();
      if (readRunStatus(store, reserved.id) !== 'running')
        throw new AppError(409, 'RISU_NATIVE_ACTION_CANCELLED');
      store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(retained, chatId);
      let head = retained;
      let lastRunId = reserved.id;
      for (const [index, group] of authoredGroups.entries()) {
        const { messages, requestImages, sourceIdentity, control } = group;
        const request = messages
          .filter((entry) => entry.role === 'user')
          .map((entry) => entry.data)
          .join('\n\n');
        const output = messages.find((entry) => entry.role === 'char')?.data ?? '';
        const chat = store.chat(chatId);
        const snapshot: RunSnapshot = {
          chatId,
          parentRevision: head,
          settingsRevision: chat.settingsRevision,
          settings: resolveRunSettings(store.db, chat.settings),
          request,
          ...(requestImages.length ? { requestImages } : {}),
          history: store.history(head),
          resources: captured.snapshot.profile
            ? store.product.resources(chatId, captured.snapshot.profile)
            : [],
          profile: captured.snapshot.profile,
          nativeRisuAuthored: {
            version: 1,
            action: name,
            messages,
            commandHash,
            ...(greetingOnly ? { greeting: true } : {}),
            ...(sourceIdentity ? { sourceIdentity } : {}),
          },
          executionClock: actionClock,
        };
        let id: string;
        if (index === 0) {
          id = reserved.id;
          store.db
            .prepare('UPDATE runs SET parent_revision=?,request=?,snapshot=? WHERE id=?')
            .run(head, request, JSON.stringify(snapshot), id);
        } else {
          const added = store.createRunInTransaction(
            chatId,
            {
              request,
              expectedRevision: head,
              expectedSettingsRevision: chat.settingsRevision,
              idempotencyKey: `${key}:${index + first}`,
            },
            () => snapshot
          );
          id = added.run.id;
          store.startRun(id);
        }
        if (index === authoredGroups.length - 1)
          writeChatVariablesInTransaction(store, chatId, {
            expectedRevision: expectedVariableRevision,
            expectedSourceHash: head ? store.source(head).hash : null,
            idempotencyKey: `${key}:variables`,
            values: result.variables,
          });
        const source = store.completeRunInTransaction(id, output, index === 0 ? usage : zeroUsage);
        if (control)
          updateSceneContext(store, source.id, {
            expectedRevision: 0,
            sceneEnabled: control.sceneEnabled,
            requestEnabled: control.requestEnabled,
            requestText: control.requestText,
          });
        head = source.id;
        lastRunId = id;
      }
      return { created: true, runId: lastRunId, notifications: result.effects.notifications ?? [] };
    });
  } catch (error) {
    disposeNativeRisuSession(nativeRisuSessionKey(captured.snapshot), sessionOwner);
    if (readRunStatus(store, reserved.id) === 'running')
      store.finishRun(
        reserved.id,
        'failed',
        error instanceof Error ? error.message : 'RISU_NATIVE_ACTION_FAILED',
        undefined,
        usage
      );
    else if (readRunStatus(store, reserved.id) === 'cancelled')
      store.settleCancelledUsage(reserved.id, usage);
    throw error;
  }
}
