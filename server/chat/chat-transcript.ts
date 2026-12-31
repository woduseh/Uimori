import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  CHAT_TRANSCRIPT_FORMAT,
  CHAT_TRANSCRIPT_VERSION,
  validateChatTranscript,
  type ChatTranscript,
} from '../../core/chat-transcript.js';
import { validateChatVariableValues } from '../../core/chat-variables.js';
import { isNativeWorkContent, type ChatProfile, type ContentRef } from '../../core/product.js';
import type { ContentAttachment } from '../../core/risu-content.js';
import type { RunSnapshot } from '../../core/types.js';
import { defaultWorkValues } from '../../core/work-fields.js';
import type { Chat, Source, Store } from '../store.js';
import type { ReferenceSource } from '../library/product-store.js';
import { HttpError } from '../request-validation.js';
import type { ImportChatTranscript } from '#contracts/operations';
import { successfulTranslationsBatch } from '../execution/translation-artifacts.js';
import { assertRequestImages } from '../execution/request-images.js';
import { updateSceneContext } from './scene-context.js';
import { visibleAuthorNotes, type AuthorNote } from '../../core/notes.js';
import {
  captureSceneCheckpointInTransaction,
  readSceneCheckpoint,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointWorkControlsInTransaction,
  type SceneStateCheckpoint,
} from './scene-tree.js';
import { AppError } from '../app-errors.js';
import { autoTranslationDefaults } from '../execution/auto-translation-defaults.js';
import { readChatRunCaptureFields, type CapturedRunFields } from './chat-copy-messages.js';

export type ExportChatTranscriptContext = {
  chat?: Chat;
  history?: RunSnapshot['history'];
  profile?: ChatProfile;
  sourcesById?: ReadonlyMap<string, Source>;
  getCheckpoint?: (checkpointId: string) => SceneStateCheckpoint | undefined;
  translationsBySourceHash?: ReadonlyMap<string, string>;
  runFieldsById?: ReadonlyMap<string, CapturedRunFields>;
};

export function exportChatTranscript(
  store: Store,
  chatId: string,
  throughSource?: string | null,
  context?: ExportChatTranscriptContext
): ChatTranscript {
  const chat = context?.chat ?? store.chat(chatId);
  const head = throughSource === undefined ? chat.headRevision : throughSource;
  const history = context?.history ?? store.history(head);
  const profile = context?.profile ?? store.profiles.get(chatId);
  const sourcesById =
    context?.sourcesById ??
    new Map(store.sourcesBatch(history.map((item) => item.revision)).map((s) => [s.id, s]));
  const sources = history.map((item) => {
    const source = sourcesById.get(item.revision);
    if (!source) throw new HttpError(404, 'Source not found');
    return source;
  });
  if (sources.some((source) => source.chatId !== chatId))
    throw new HttpError(400, 'Source outside chat');
  const runFieldsById = context?.runFieldsById ?? readChatRunCaptureFields(store, chatId);
  const translationsBySourceHash =
    context?.translationsBySourceHash ?? successfulTranslationsBatch(store, chatId);
  const entries = history.map((item, index) => {
    const source = sources[index]!;
    const run = source.runId ? runFieldsById.get(source.runId) : undefined;
    const images = run?.requestImages;
    const translation = translationsBySourceHash.get(`${source.id}\0${source.hash}`) ?? null;
    return {
      ...(images?.length ? { requestImages: structuredClone(images) } : {}),
      ...(item.sceneContext?.revision
        ? {
            sceneContext: {
              requestText: item.sceneContext.requestText,
              requestEnabled: item.sceneContext.requestEnabled,
              sceneEnabled: item.sceneContext.sceneEnabled,
            },
          }
        : {}),
      request: run ? run.request : String(source.requestText ?? ''),
      text: item.text,
      translation,
    };
  });
  const scope = { chatId, history };
  let visibleNotes = store.authorNotes.notes.entries(scope);
  if (head !== chat.headRevision) {
    const targetKey = head ?? ROOT_SCENE_CHECKPOINT_ID;
    const targetCheckpoint = context?.getCheckpoint
      ? context.getCheckpoint(targetKey)
      : readSceneCheckpoint(store, chatId, targetKey, {
          onCorrupt: 'report',
        });
    if (targetCheckpoint?.authorNotes !== undefined) {
      if (targetCheckpoint.authorNotes) {
        const parsed = JSON.parse(targetCheckpoint.authorNotes.notes) as AuthorNote[];
        visibleNotes = Array.isArray(parsed)
          ? visibleAuthorNotes(scope, parsed).filter((note) => !note.retired)
          : [];
      } else {
        visibleNotes = [];
      }
    }
  }
  const indexByRevision = new Map(history.map((item, idx) => [item.revision, idx]));
  const notes = visibleNotes.map((note) => ({
    text: note.text,
    author: note.declaration.author,
    atIndex: note.atRevision === null ? null : (indexByRevision.get(note.atRevision) ?? -1),
    ...(note.kind === 'imported-memory'
      ? { kind: note.kind, origin: note.origin }
      : { kind: note.kind }),
  }));
  return {
    format: CHAT_TRANSCRIPT_FORMAT,
    version: CHAT_TRANSCRIPT_VERSION,
    exportedAt: new Date().toISOString(),
    title: chat.title,
    packageAttachments: profile.packageAttachments ?? [],
    notes,
    entries,
  };
}

export type ChatTranscriptImport = {
  chat: Chat;
  created: boolean;
  skippedAttachments: (ContentRef | ContentAttachment)[];
};

export function importChatTranscript(
  store: Store,
  input: ImportChatTranscript,
  attachments: ReferenceSource,
  options: {
    initializeWorkSession?: boolean;
    createBackingRuns?: boolean;
    deferCheckpoints?: boolean;
  } = {}
): ChatTranscriptImport {
  const transcript = validateChatTranscript(input.transcript);
  const title = input.title ?? transcript.title;
  const authorNote = input.authorNote?.trim() ? input.authorNote : undefined;
  let initialVariables: Record<string, string> | undefined;
  if (input.variables && Object.keys(input.variables).length > 0) {
    try {
      initialVariables = validateChatVariableValues(input.variables);
    } catch {
      throw new AppError(400, 'INVALID_REQUEST');
    }
  }
  const key = `transcript:${input.idempotencyKey}`;
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        ...transcript,
        exportedAt: undefined,
        title,
        ...(authorNote ? { authorNote } : {}),
        ...(initialVariables ? { variables: initialVariables } : {}),
      })
    )
    .digest('hex');
  return store.transaction(() => {
    const saved = readImportReceipt<{
      chatId: string;
      skippedAttachments: ChatTranscriptImport['skippedAttachments'];
    }>(store, key, digest);
    if (saved) {
      return {
        chat: store.chat(saved.chatId),
        created: false,
        skippedAttachments: saved.skippedAttachments,
      };
    }
    const skippedAttachments: ChatTranscriptImport['skippedAttachments'] = [];
    const resolved = transcript.packageAttachments.flatMap((ref) => {
      try {
        const content = store.product.reference(attachments, 'content', ref.id);
        return [{ id: content.id, revision: content.revision, role: ref.role }];
      } catch {
        skippedAttachments.push(ref);
        return [];
      }
    });
    const bot = resolved.find((ref) => ref.role === 'bot');
    if (!bot) throw new AppError(400, 'CHAT_TRANSCRIPT_BOT_REQUIRED');
    const botContent = store.product.stored('content', bot.id, bot.revision);
    const workSession =
      options.initializeWorkSession !== false &&
      isNativeWorkContent(botContent) &&
      botContent.work.controls?.length
        ? {
            fields: structuredClone(botContent.work.controls),
            initialValues: defaultWorkValues(botContent.work.controls),
          }
        : undefined;
    const chat = store.createChatInTransaction(title, {
      botId: bot.id,
      persona: null,
      ...(workSession ? { workSession } : {}),
    });
    if (workSession) {
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        chat.id,
        ROOT_SCENE_CHECKPOINT_ID,
        workSession.initialValues,
        0
      );
    }
    const profile = store.profiles.get(chat.id);
    store.profiles.update(
      chat.id,
      {
        expectedRevision: profile.revision,
        packageAttachments: resolved,
        ...(authorNote ? { authorNote } : {}),
      },
      { packageAttachments: resolved }
    );
    if (initialVariables) {
      store.db
        .prepare(
          'INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,1,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json'
        )
        .run(chat.id, JSON.stringify(initialVariables));
      captureSceneCheckpointInTransaction(store, chat.id, ROOT_SCENE_CHECKPOINT_ID);
      store.event(chat.id, 'chat.variables.changed', chat.id);
    }
    const frozen = store.profiles.snapshot(chat.id);
    const notesByIndex = new Map<
      number | null,
      { index: number; note: (typeof transcript.notes)[number] }[]
    >();
    for (const [index, note] of transcript.notes.entries()) {
      const bucket = notesByIndex.get(note.atIndex);
      if (bucket) bucket.push({ index, note });
      else notesByIndex.set(note.atIndex, [{ index, note }]);
    }
    const notesAt = (at: number | null, head: string | null) => {
      const bucket = notesByIndex.get(at);
      if (!bucket) return;
      for (const { index, note } of bucket) {
        store.authorNotes.notes.write(chat.id, {
          text: note.text,
          author: note.author,
          kind: note.kind,
          ...(note.kind === 'imported-memory' ? { origin: note.origin } : {}),
          expectedRevision: store.authorNotes.notes.revision(chat.id),
          expectedHeadRevision: head,
          idempotencyKey: `import-note:${index}`,
        });
      }
    };
    notesAt(null, null);
    let head: string | null = null;
    const autoTranslateDefault = options.deferCheckpoints
      ? autoTranslationDefaults(store.db).autoTranslate
      : undefined;
    let headSyncedToDb = true;
    for (const [index, entry] of transcript.entries.entries()) {
      assertRequestImages(store, entry.requestImages ?? []);
      let source: import('../store.js').Source;
      if (options.createBackingRuns || (entry.requestImages?.length ?? 0) > 0) {
        if (options.deferCheckpoints) {
          const needsHeadNow = notesByIndex.has(index);
          source = store.runs.importCompletedInTransaction(
            chat.id,
            {
              request: entry.request,
              expectedRevision: head,
              expectedSettingsRevision: chat.settingsRevision,
              idempotencyKey: `import-message:${index}`,
            },
            {
              chatId: chat.id,
              parentRevision: head,
              settingsRevision: chat.settingsRevision,
              settings: chat.settings,
              request: entry.request,
              ...(entry.requestImages?.length ? { requestImages: entry.requestImages } : {}),
              history: [],
              resources: [],
              profile: frozen,
              transcriptImport: { index, storage: 'source-only-v1' },
            } satisfies RunSnapshot,
            entry.text,
            {
              modelCalls: 0,
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
            },
            { autoTranslateDefault, updateHead: needsHeadNow }
          );
          headSyncedToDb = needsHeadNow;
        } else {
          const { run } = store.createRunInTransaction(
            chat.id,
            {
              request: entry.request,
              expectedRevision: head,
              expectedSettingsRevision: chat.settingsRevision,
              idempotencyKey: `import-message:${index}`,
            },
            (state) =>
              ({
                chatId: chat.id,
                parentRevision: head,
                settingsRevision: state.settingsRevision,
                settings: state.settings,
                request: entry.request,
                ...(entry.requestImages?.length ? { requestImages: entry.requestImages } : {}),
                history: [],
                resources: [],
                profile: frozen,
                transcriptImport: { index, storage: 'source-only-v1' },
              }) satisfies RunSnapshot
          );
          store.stmt("UPDATE runs SET status='running' WHERE id=?").run(run.id);
          source = store.completeRunInTransaction(run.id, entry.text, {
            modelCalls: 0,
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
          });
        }
      } else {
        source = store.sources.createStandaloneInTransaction(chat.id, {
          text: entry.text,
          requestText: entry.request,
          parentRevision: head,
          isOpening:
            head === null && !entry.request.trim() && !entry.sceneContext?.requestText?.trim(),
          ...(options.deferCheckpoints ? { deferCheckpoints: true } : {}),
        });
      }
      head = source.id;
      if (entry.sceneContext)
        updateSceneContext(store, source.id, { expectedRevision: 0, ...entry.sceneContext });
      if (entry.translation !== null) {
        const id = randomUUID(),
          time = new Date().toISOString();
        store
          .stmt(
            "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,created_at,updated_at) VALUES(?,?,?,?,'translation','completed',1,1,?,?)"
          )
          .run(id, chat.id, source.id, source.hash, time, time);
        store.stmt('INSERT INTO job_results VALUES(?,?,?,?)').run(
          id,
          1,
          JSON.stringify({
            mock: false,
            manual: true,
            sourceRevision: source.id,
            sourceHash: source.hash,
            text: entry.translation,
          }),
          time
        );
        store.event(chat.id, 'job.completed', id);
      }
      notesAt(index, head);
    }
    if (!headSyncedToDb && head !== null) {
      store.stmt('UPDATE chats SET head_revision=? WHERE id=?').run(head, chat.id);
    }
    saveImportReceipt(store, key, digest, { chatId: chat.id, skippedAttachments });
    store.event(chat.id, 'chat.imported', chat.id);
    return { chat: store.chat(chat.id), created: true, skippedAttachments };
  });
}
