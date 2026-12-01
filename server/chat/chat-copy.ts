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
import { validateChatVariableState } from '../../core/chat-variables.js';
import { exportChatTranscript, importChatTranscript } from './chat-transcript.js';
import { readChatVariables } from './chat-variables.js';
import { HttpError } from '../request-validation.js';
import { sceneTitles, restoreSceneTitles } from './scene-titles.js';
import { sceneMemos, restoreSceneMemos } from './scene-memos.js';
import { captureWorldState, restoreWorldState } from '../story/world-state.js';
import {
  captureSceneCheckpointInTransaction,
  readSceneCheckpoint,
  updateSceneCheckpointVariableStateInTransaction,
} from './scene-tree.js';
import { emptyChatWorldState, type ChatWorldState } from '../../core/world-state.js';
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
  const memos = sceneMemos(store, chatId);
  const storyGuide = store.storyGuide.get(chatId);
  const worldState: ChatWorldState | undefined = (() => {
    if (head === chat.headRevision) return captureWorldState(store, chatId);
    if (!head) return undefined;
    const checkpoint = readSceneCheckpoint(store, chatId, head);
    if (!checkpoint) return captureWorldState(store, chatId);
    if (!checkpoint.worldState) return undefined;
    try {
      const parsed = JSON.parse(checkpoint.worldState.body) as Partial<ChatWorldState>;
      const base = emptyChatWorldState();
      return {
        ...base,
        ...parsed,
        revision: checkpoint.worldState.revision,
        updatedAt: checkpoint.worldState.updatedAt,
      };
    } catch {
      return undefined;
    }
  })();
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
      sceneMemos: history.flatMap((source, atIndex) => {
        const memo = memos.get(source.revision);
        return memo ? [{ atIndex, memo }] : [];
      }),
      ...(worldState ? { worldState } : {}),
      bookmarks: captureBookmarks(
        store,
        chatId,
        history.map((source) => source.revision)
      ),
      variables,
      checkpoints,
      messages,
      authoring: captureChatAuthoring(store, chatId, history),
      illustrationReferences: captureIllustrationReferences(store, chatId, binary),
      settings: chat.settings,
      profile: {
        image: profile.image,
        loreContext: profile.loreContext,
        pinned: profile.pinned,
        authorNote: profile.authorNote,
      },
    },
    illustrations,
  };
}

const copiedProfile = z.strictObject({
  image: z.boolean(),
  imageTranslation: z.boolean().optional(),
  loreContext: z.unknown().optional(),
  pinned: pinnedProfile.optional(),
  authorNote: z.string().max(CHAT_AUTHOR_NOTE_MAX_CHARS).optional(),
});

export function checkedCopyProfile(value: unknown) {
  const parsed = copiedProfile.safeParse(value);
  if (!parsed.success) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const { imageTranslation: _retired, ...profile } = parsed.data;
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
  for (const [index, source] of history.entries()) {
    const checkpoint = copy.state.checkpoints[index];
    if (checkpoint) {
      const validated = validateChatVariableState(checkpoint);
      store.db
        .prepare(
          'INSERT INTO chat_variable_outputs(source_id,body) VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET body=excluded.body'
        )
        .run(source.revision, JSON.stringify(validated));
      updateSceneCheckpointVariableStateInTransaction(store, chatId, source.revision, validated);
    }
  }
  store.db
    .prepare(`INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json`)
    .run(chatId, variables.revision, JSON.stringify(variables.values));
  if (copy.state.authoring) restoreChatAuthoring(store, chatId, history, copy.state.authoring);
  if (copy.state.illustrationReferences)
    restoreIllustrationReferences(store, chatId, copy.state.illustrationReferences, readBinary);
  if (copy.state.messages) restoreCopiedMessages(store, copy.state.messages, history);
  restoreSceneTitles(
    store,
    history.map((source) => source.revision),
    copy.state.sceneTitles
  );
  restoreSceneMemos(
    store,
    history.map((source) => source.revision),
    copy.state.sceneMemos
  );
  restoreWorldState(store, chatId, copy.state.worldState);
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
