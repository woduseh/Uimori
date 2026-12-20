import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  CHAT_TRANSCRIPT_FORMAT,
  CHAT_TRANSCRIPT_VERSION,
  validateChatTranscript,
  type ChatTranscript,
} from '../../core/chat-transcript.js';
import { isNativeWorkContent, type ContentRef } from '../../core/product.js';
import type { ContentAttachment } from '../../core/risu-content.js';
import type { RunSnapshot } from '../../core/types.js';
import { defaultWorkValues } from '../../core/work-fields.js';
import type { Chat, Store } from '../store.js';
import type { ReferenceSource } from '../library/product-store.js';
import { HttpError } from '../request-validation.js';
import type { ImportChatTranscript } from '#contracts/operations';
import { successfulTranslation } from '../execution/translation-artifacts.js';
import { assertRequestImages } from '../execution/request-images.js';
import { updateSceneContext } from './scene-context.js';
import { visibleAuthorNotes, type AuthorNote } from '../../core/notes.js';
import {
  readSceneCheckpoint,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointWorkControlsInTransaction,
} from './scene-tree.js';
import { AppError } from '../app-errors.js';

export function exportChatTranscript(
  store: Store,
  chatId: string,
  throughSource?: string | null
): ChatTranscript {
  const chat = store.chat(chatId);
  const head = throughSource === undefined ? chat.headRevision : throughSource;
  const history = store.history(head);
  const profile = store.product.profile(chatId);
  const sources = history.map((item) => store.sourceMetadata(item.revision));
  if (sources.some((source) => source.chatId !== chatId))
    throw new HttpError(400, 'Source outside chat');
  const entries = history.map((item, index) => {
    const source = sources[index];
    const run = source.runId
      ? (store.db
          .prepare(
            "SELECT request,json_extract(snapshot,'$.requestImages') AS images FROM runs WHERE id=?"
          )
          .get(source.runId) as { request: unknown; images?: unknown } | undefined)
      : undefined;
    const images = typeof run?.images === 'string' ? JSON.parse(run.images) : undefined;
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
      request: run ? String(run.request) : String(source.requestText ?? ''),
      text: item.text,
      translation: successfulTranslation(store, source)?.result?.text ?? null,
    };
  });
  const scope = store.story.notes.scope(chatId, head);
  let visibleNotes = store.story.notes.entries(scope);
  if (head !== chat.headRevision) {
    const targetCheckpoint = readSceneCheckpoint(store, chatId, head ?? ROOT_SCENE_CHECKPOINT_ID, {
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
  const notes = visibleNotes.map((note) => ({
    text: note.text,
    author: note.declaration.author,
    atIndex:
      note.atRevision === null
        ? null
        : history.findIndex((item) => item.revision === note.atRevision),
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
  options: { initializeWorkSession?: boolean; createBackingRuns?: boolean } = {}
): ChatTranscriptImport {
  const transcript = validateChatTranscript(input.transcript);
  const title = input.title ?? transcript.title;
  const key = `transcript:${input.idempotencyKey}`;
  const digest = createHash('sha256')
    .update(JSON.stringify({ ...transcript, exportedAt: undefined, title }))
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
    const profile = store.product.profile(chat.id);
    store.product.updateProfile(
      chat.id,
      { expectedRevision: profile.revision, packageAttachments: resolved },
      { packageAttachments: resolved }
    );
    const frozen = store.product.snapshot(chat.id);
    const notesAt = (at: number | null, head: string | null) => {
      for (const [index, note] of transcript.notes.entries())
        if (note.atIndex === at)
          store.story.notes.write(chat.id, {
            text: note.text,
            author: note.author,
            kind: note.kind,
            ...(note.kind === 'imported-memory' ? { origin: note.origin } : {}),
            expectedRevision: store.story.notes.revision(chat.id),
            expectedHeadRevision: head,
            idempotencyKey: `import-note:${index}`,
          });
    };
    notesAt(null, null);
    let head: string | null = null;
    for (const [index, entry] of transcript.entries.entries()) {
      assertRequestImages(store, entry.requestImages ?? []);
      let source: import('../store.js').Source;
      if (options.createBackingRuns || (entry.requestImages?.length ?? 0) > 0) {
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
        store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
        source = store.completeRunInTransaction(run.id, entry.text, {
          modelCalls: 0,
          inputTokens: null,
          outputTokens: null,
          costUsd: null,
        });
      } else {
        source = store.sources.createStandaloneInTransaction(chat.id, {
          text: entry.text,
          requestText: entry.request,
          parentRevision: head,
          isOpening:
            head === null && !entry.request.trim() && !entry.sceneContext?.requestText?.trim(),
        });
      }
      head = source.id;
      if (entry.sceneContext)
        updateSceneContext(store, source.id, { expectedRevision: 0, ...entry.sceneContext });
      if (entry.translation !== null) {
        const id = randomUUID(),
          time = new Date().toISOString();
        store.db
          .prepare(
            "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,created_at,updated_at) VALUES(?,?,?,?,'translation','completed',1,1,?,?)"
          )
          .run(id, chat.id, source.id, source.hash, time, time);
        store.db.prepare('INSERT INTO job_results VALUES(?,?,?,?)').run(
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
    saveImportReceipt(store, key, digest, { chatId: chat.id, skippedAttachments });
    store.event(chat.id, 'chat.imported', chat.id);
    return { chat: store.chat(chat.id), created: true, skippedAttachments };
  });
}
