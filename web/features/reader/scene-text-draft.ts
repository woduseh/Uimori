import { storyUiEditableText } from '#story-ui/scan';
import type { Job, Source } from '../../../core/types.js';
import { tryParseJson } from '../../lib/json.js';
import { draftValue } from '../../lib/draft-recovery.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type ReaderMode = 'original' | 'translation';

export function translationEditRevision(source: Source, translation?: Job) {
  return translation?.revision ?? source.translationRevision ?? (translation ? 1 : 0);
}

export type SceneTextDraft = {
  text: string;
  expectedRevision: number;
  expectedSourceHash: string;
  chatId?: string;
};

export function parseSceneTextDraft(raw: string | null): SceneTextDraft | null {
  if (!raw) return null;
  const value = tryParseJson(raw, null) as Partial<SceneTextDraft> | null;
  if (
    value &&
    typeof value.text === 'string' &&
    typeof value.expectedRevision === 'number' &&
    Number.isInteger(value.expectedRevision) &&
    typeof value.expectedSourceHash === 'string'
  ) {
    return {
      text: value.text,
      expectedRevision: value.expectedRevision,
      expectedSourceHash: value.expectedSourceHash,
      ...(typeof value.chatId === 'string' && value.chatId ? { chatId: value.chatId } : {}),
    };
  }
  return null;
}

export function readSceneTextDraft(sourceId: string, role: ReaderMode): SceneTextDraft | null {
  return parseSceneTextDraft(draftValue(storageKeys.textDraft(sourceId, role)));
}

export function hasUnsavedSceneTextDraft(
  sourceId: string,
  role: ReaderMode,
  savedText: string
): boolean {
  const saved = readSceneTextDraft(sourceId, role);
  // Most scenes have no local draft. Decode embedded Story UI only for a real comparison.
  return saved !== null && saved.text !== storyUiEditableText(savedText);
}
