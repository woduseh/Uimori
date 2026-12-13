import { captureIllustrations, restoreIllustrations } from '../illustration/illustration-copy.js';
import {
  captureIllustrationContinuity,
  restoreIllustrationContinuity,
} from '../illustration/illustration-continuity.js';
import {
  captureIllustrationReferences,
  restoreIllustrationReferences,
} from '../illustration/illustration-reference-copy.js';
import { captureBookmarks, restoreBookmarks } from './reading-state.js';
import { captureChatAuthoring, restoreChatAuthoring } from './chat-copy-authoring.js';
import {
  captureCopiedMessages,
  restoreCopiedMessages,
  mapCopiedMessageTexts,
} from './chat-copy-messages.js';
import { independentTextMedia } from './chat-media.js';
import { independentTranscriptMedia } from './chat-media.js';
import type { Store, Chat } from '../store.js';
import type { ChatCopy } from '../../core/chat-backup.js';
import { visibleAuthorNotes, type AuthorNote } from '../../core/notes.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
import { exportChatTranscript, importChatTranscript } from './chat-transcript.js';
import { readChatVariables } from './chat-variables.js';
import { HttpError } from '../request-validation.js';
import { sceneTitles, restoreSceneTitles } from './scene-titles.js';
import {
  captureSceneCheckpointInTransaction,
  readSceneCheckpoint,
  updateSceneCheckpointVariableStateInTransaction,
} from './scene-tree.js';
import { AppError } from '../app-errors.js';
import { z } from 'zod/v4';
import { CHAT_AUTHOR_NOTE_MAX_CHARS } from '#contracts';
import { pinnedProfile } from '#contracts/operations';

export function captureChatCopy(
  store: Store,
  chatId: string,
  sourceId?: string | null,
  binary = false
): ChatCopy {
  const chat = store.chat(chatId);
  const head = sourceId === undefined ? chat.headRevision : sourceId;
  if (head && store.source(head).chatId !== chatId) throw new HttpError(400, 'Source outside chat');
  const history = store.history(head);
  const transcript = independentTranscriptMedia(store, exportChatTranscript(store, chatId, head));
  const profile = store.product.profile(chatId);
  const checkpoints = history.map((source) => {
    const sceneCheckpoint = readSceneCheckpoint(store, chatId, source.revision);
    if (sceneCheckpoint?.variableState) {
      return validateChatVariableState(sceneCheckpoint.variableState);
    }
    const row = store.db
      .prepare('SELECT body FROM chat_variable_outputs WHERE source_id=?')
      .get(source.revision);
    return row ? validateChatVariableState(JSON.parse(String(row.body))) : null;
  });
  const variables =
    head === chat.headRevision
      ? readChatVariables(store, chatId)
      : (checkpoints.at(-1) ?? { revision: 0, values: {} });
  const messages = captureCopiedMessages(store, history);
  mapCopiedMessageTexts(messages, (text) => independentTextMedia(store, text));
  const illustrations = captureIllustrations(store, history, binary);
  const titles = sceneTitles(store, chatId);
  const storyGuide = store.storyGuide.get(chatId);
  return {
    transcript,
    state: {
      storyGuide: storyGuide.config,
      ...(storyGuide.cards.length ? { storyGuideCards: storyGuide.cards } : {}),
      illustrationContinuity: captureIllustrationContinuity(store, chatId, history),
      sceneTitles: history.flatMap((source, atIndex) => {
        const title = titles.get(source.revision);
        return title ? [{ atIndex, title }] : [];
      }),
      bookmarks: captureBookmarks(
        store,
        chatId,
        history.map((source) => source.revision)
      ),
      variables,
      checkpoints,
      messages,
      authoring: captureChatAuthoring(store, chatId),
      illustrationReferences: captureIllustrationReferences(store, chatId, binary),
      settings: chat.settings,
      profile: {
        loreContext: profile.loreContext,
        pinned: profile.pinned,
        authorNote: profile.authorNote,
      },
    },
    illustrations,
  };
}

const copiedProfile = z.strictObject({
  image: z.boolean().optional(),
  imageTranslation: z.boolean().optional(),
  loreContext: z.unknown().optional(),
  pinned: pinnedProfile.optional(),
  authorNote: z.string().max(CHAT_AUTHOR_NOTE_MAX_CHARS).optional(),
});

export function checkedCopyProfile(value: unknown) {
  const parsed = copiedProfile.safeParse(value);
  if (!parsed.success) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const { image: _retiredImage, imageTranslation: _retired, ...profile } = parsed.data;
  return profile;
}

export function restoreChatCopy(
  store: Store,
  copy: ChatCopy,
  requestKey: string,
  title = copy.transcript.title,
  readBinary?: (reference: string) => Buffer
): Chat {
  const profile = checkedCopyProfile(copy.state.profile);
  return store.transaction(() => {
    const imported = importChatTranscript(
      store,
      { transcript: copy.transcript, title, idempotencyKey: requestKey },
      'preserve'
    );
    if (!imported.created) return imported.chat;
    try {
      return restoreCopiedState(store, copy, profile, imported.chat, readBinary);
    } catch (error) {
      if (error instanceof HttpError && !(error instanceof AppError) && error.statusCode === 400)
        throw new AppError(400, 'CHAT_BACKUP_INVALID');
      throw error;
    }
  });
}

function restoreCopiedState(
  store: Store,
  copy: ChatCopy,
  copied: ReturnType<typeof checkedCopyProfile>,
  chat: Chat,
  readBinary?: (reference: string) => Buffer
): Chat {
  const chatId = chat.id;
  const history = store.history(chat.headRevision);
  if (copy.state.checkpoints.length !== history.length)
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const variables = validateChatVariableState(copy.state.variables);
  const profile = store.product.profile(chatId);
  store.product.updateProfile(
    chatId,
    {
      ...copied,
      expectedRevision: profile.revision,
      packageAttachments: profile.packageAttachments,
    },
    { packageAttachments: profile.packageAttachments, pinned: copied.pinned }
  );
  store.settings(chatId, chat.settingsRevision, copy.state.settings);
  if (copy.state.storyGuide)
    store.storyGuide.update(chatId, { expectedRevision: 0, config: copy.state.storyGuide });
  if (copy.state.storyGuideCards?.length)
    store.storyGuide.saveCards(chatId, copy.state.storyGuideCards);
  restoreIllustrationContinuity(store, chatId, history, copy.state.illustrationContinuity);
  const restoredNotesRow = store.db
    .prepare(
      'SELECT revision, notes, updated_at AS updatedAt FROM chat_author_notes WHERE chat_id=?'
    )
    .get(chatId) as { revision: number; notes: string; updatedAt: string } | undefined;
  const restoredNotes: AuthorNote[] = restoredNotesRow
    ? (JSON.parse(String(restoredNotesRow.notes)) as AuthorNote[])
    : [];
  for (const [index, source] of history.entries()) {
    const checkpoint = copy.state.checkpoints[index];
    const validated = checkpoint ? validateChatVariableState(checkpoint) : null;
    if (validated) {
      store.db
        .prepare(
          'INSERT INTO chat_variable_outputs(source_id,body) VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET body=excluded.body'
        )
        .run(source.revision, JSON.stringify(validated));
    }
    const visibleAtScene = restoredNotesRow
      ? {
          revision: Number(restoredNotesRow.revision),
          notes: JSON.stringify(
            visibleAuthorNotes({ chatId, history: history.slice(0, index + 1) }, restoredNotes)
          ),
          updatedAt: String(restoredNotesRow.updatedAt),
        }
      : null;
    updateSceneCheckpointVariableStateInTransaction(
      store,
      chatId,
      source.revision,
      validated,
      visibleAtScene
    );
  }
  store.db
    .prepare(`INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json`)
    .run(chatId, variables.revision, JSON.stringify(variables.values));
  if (copy.state.authoring) restoreChatAuthoring(store, chatId, copy.state.authoring);
  if (copy.state.illustrationReferences)
    restoreIllustrationReferences(store, chatId, copy.state.illustrationReferences, readBinary);
  if (copy.state.messages) restoreCopiedMessages(store, copy.state.messages, history);
  restoreSceneTitles(
    store,
    history.map((source) => source.revision),
    copy.state.sceneTitles
  );
  restoreBookmarks(
    store,
    chatId,
    history.map((source) => source.revision),
    copy.state.bookmarks
  );
  restoreIllustrations(store, history, copy.illustrations, readBinary);
  if (chat.headRevision) captureSceneCheckpointInTransaction(store, chatId, chat.headRevision);
  return store.chat(chatId);
}
