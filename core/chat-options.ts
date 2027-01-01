import type { MainWritingProgram } from './creative-preset.js';
import type { PromptControl, PromptValue } from './risu-prompt.js';

export type OptionValues = Record<string, PromptValue>;
export type OptionBinding = { owner: string; definitionHash: string };
export const promptOptionOwner = (prompt: { presetId?: string }): string =>
  prompt.presetId ? `preset:${prompt.presetId}` : 'workspace:main';

/** @deprecated One-off option staging (`chat_option_pending`) is scheduled for removal in v2.0. */
export type PendingChatOptions = {
  id: string;
  chatId: string;
  binding: OptionBinding;
  values: OptionValues;
  createdAt: string;
};
export type ChatOptionState = {
  chatId: string;
  revision: number;
  binding: OptionBinding;
  workspaceRevision: number;
  program: MainWritingProgram;
  controls?: PromptControl[];
  globalValues: OptionValues;
  fixedValues: OptionValues;
  pending: PendingChatOptions[];
  conflicts: ChatOptionConflict[];
};
export type ChatOptionConflict = 'fixed_definition_changed' | 'pending_definition_changed';
export type ChatOptionResolution = {
  binding: OptionBinding;
  revision: number;
  globalValues: OptionValues;
  fixedValues: OptionValues;
  oneoffValues: OptionValues;
  pendingIds: string[];
  values: OptionValues;
};
