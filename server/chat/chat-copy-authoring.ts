import type { ChatCopyAuthoring } from '../../core/chat-backup.js';
import { ChatOptionsStore } from './chat-options.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

export function captureChatAuthoring(store: Store, chatId: string): ChatCopyAuthoring {
  return {
    options: new ChatOptionsStore(store).get(chatId, 'preserve').fixedValues,
    lore: [],
  };
}

export function remapChatAuthoring(
  _authoring: ChatCopyAuthoring,
  _resources: ReadonlyMap<string, string>
): void {}

export function restoreChatAuthoring(
  store: Store,
  chatId: string,
  authoring: ChatCopyAuthoring
): void {
  const rawOptions = authoring.options;
  if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions))
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const options = new ChatOptionsStore(store).get(chatId, 'preserve');
  const controls = options.controls ?? [];
  const values = Object.fromEntries(
    Object.entries(rawOptions).filter(([key]) => controls.some((control) => control.id === key))
  );
  if (Object.keys(values).length)
    store.db
      .prepare('INSERT INTO chat_prompt_options VALUES(?,?,?)')
      .run(chatId, 1, JSON.stringify({ binding: options.binding, definitions: controls, values }));
}
