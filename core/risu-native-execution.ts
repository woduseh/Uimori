import type { AttachmentPackage, ContentAttachment } from './risu-content.js';
import type { PromptHistoryMessage } from './risu-prompt.js';
import type { ProviderPrompt } from './risu-prompt.js';

export type NativeRisuMessage = { id?: string; role: 'user' | 'char'; data: string };

export type NativeRisuExecution = {
  version: 2;
  beforeVariableRevision: number;
  variables: Record<string, string>;
  fields: Record<string, Record<string, string>>;
  request: string;
  requestPresent?: boolean;
  messages: NativeRisuMessage[];
  history: PromptHistoryMessage[];
  issues: string[];
  historyRevision?: string;
  inputHistoryRevision?: string;
  requestEdits?: { inputHash: string; prompt: ProviderPrompt }[];
  output?: { text: string; variables: Record<string, string>; messages: NativeRisuMessage[] };
};

export type NativeRisuAuthored = {
  version: 1;
  action: string;
  messages: (NativeRisuMessage & {
    requestImageIndexes?: number[];
  })[];
  commandHash?: string;
  greeting?: boolean;
  sourceIdentity?: string;
};

export const nativeRisuFieldKey = (attachment: ContentAttachment) =>
  `${attachment.id}@${attachment.revision}:${attachment.role}`;

export function projectNativeRisuFields(
  pkg: AttachmentPackage,
  attachment: ContentAttachment,
  execution?: NativeRisuExecution
): AttachmentPackage {
  const fields = execution?.fields[nativeRisuFieldKey(attachment)];
  if (!pkg.nativeRisu || !fields) return pkg;
  return {
    ...pkg,
    body: fields.body ?? pkg.body,
    lore: pkg.lore.map((entry) => ({ ...entry, text: fields[`lore:${entry.id}`] ?? entry.text })),
    starts: pkg.starts?.map((entry) => ({
      ...entry,
      text: fields[`start:${entry.id}`] ?? entry.text,
    })),
  };
}
