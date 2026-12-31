import { visibleStoryHistory } from './narrative-visibility.js';
import { sceneInContext } from './scene-context.js';
import { textTokenExcerpt } from './text-tokens.js';

export const TRANSLATION_READ_MAX_TOKENS = 12_000;
export const TRANSLATION_READ_MAX_CHARS = 32_768;

import type { RunSnapshot, ToolEvent } from './types.js';
import type { ToolAction } from './writer-tools.js';
import { sourceHash } from './source-history.js';
import type { TranslationContextMode } from './translation-settings.js';

export function translationSnapshot(
  snapshot: RunSnapshot,
  mode: TranslationContextMode
): RunSnapshot {
  if (mode === 'full') return snapshot;
  const profile = snapshot.profile;
  const preset = profile?.promptPresets?.translation;
  const controls = preset && profile?.promptControls?.[`${preset.id}@${preset.revision}`];
  return {
    chatId: snapshot.chatId,
    parentRevision: null,
    settingsRevision: snapshot.settingsRevision,
    settings: snapshot.settings,
    request: '',
    history: [],
    resources: [],
    ...(snapshot.translationGuide === undefined
      ? {}
      : { translationGuide: snapshot.translationGuide }),
    ...(profile
      ? {
          profile: {
            chatId: profile.chatId,
            revision: profile.revision,
            routes: { main: null, translation: profile.routes.translation },
            models: profile.models.translation ? { translation: profile.models.translation } : {},
            ...(preset ? { promptPresets: { translation: preset } } : {}),
            ...(preset && controls
              ? { promptControls: { [`${preset.id}@${preset.revision}`]: controls } }
              : {}),
          },
        }
      : {}),
  };
}

export const TRANSLATION_READ_NAMES = ['translation.search', 'translation.read'];
export type TranslationReference = {
  id: string;
  revision: number;
  sourceRevision: string;
  sourceHash: string;
  text: string;
  manual: boolean;
};
export function translationReader(
  snapshot: RunSnapshot,
  references: readonly TranslationReference[] | ((id?: string) => readonly TranslationReference[])
) {
  const visible = visibleStoryHistory(snapshot).filter(sceneInContext);
  const hashes = new Map(
    visible.map((item) => [item.revision, item.contentHash ?? sourceHash(item.text)])
  );
  const originals = new Map(visible.map((item) => [item.revision, item.text]));
  const inScope = (item: TranslationReference) =>
    hashes.get(item.sourceRevision) === item.sourceHash;
  const fixed =
    typeof references === 'function' ? undefined : structuredClone(references.filter(inScope));
  const scope =
    typeof references === 'function'
      ? (id?: string) => references(id).filter(inScope)
      : () => fixed!;
  return (action: ToolAction): ToolEvent => {
    const denied = (code: string): ToolEvent => ({
      callId: action.callId,
      name: action.name,
      args: {},
      result: { code },
      denied: true,
      ...(['INVALID_ARGUMENTS', 'RESOURCE_UNAVAILABLE'].includes(code)
        ? { errorKind: 'recoverable' as const }
        : {}),
    });
    const { args } = action;
    const search = action.name === 'translation.search';
    if (!TRANSLATION_READ_NAMES.includes(action.name)) return denied('TOOL_NOT_ALLOWED');
    if (
      Object.keys(args).some(
        (key) =>
          !(
            search ? ['query', 'offset', 'limit'] : ['id', 'offset', 'limit', 'maxTokens']
          ).includes(key)
      )
    )
      return denied('INVALID_ARGUMENTS');
    const maxTokens = args.maxTokens === undefined ? TRANSLATION_READ_MAX_TOKENS : args.maxTokens;
    if (
      !search &&
      (!Number.isSafeInteger(maxTokens) ||
        Number(maxTokens) < 1 ||
        Number(maxTokens) > TRANSLATION_READ_MAX_TOKENS)
    )
      return denied('INVALID_ARGUMENTS');
    const offset = args.offset ?? 0;
    const limit = args.limit ?? (search ? 20 : TRANSLATION_READ_MAX_CHARS);
    if (
      !Number.isSafeInteger(offset) ||
      Number(offset) < 0 ||
      !Number.isSafeInteger(limit) ||
      Number(limit) < 1 ||
      Number(limit) > (search ? 50 : TRANSLATION_READ_MAX_CHARS)
    )
      return denied('INVALID_ARGUMENTS');
    const metadata = ({ text, ...item }: TranslationReference) => ({
      ...item,
      translationHash: sourceHash(text),
      totalChars: text.length,
      use: 'wording-reference-only',
    });
    if (search) {
      const query = args.query === undefined ? '' : args.query;
      if (typeof query !== 'string' || query.length > 512) return denied('INVALID_ARGUMENTS');
      const terms = query.toLocaleLowerCase('en').split(/\s+/u).filter(Boolean);
      const found = scope().filter((item) => {
        if (!terms.length) return true;
        const searchable =
          `${originals.get(item.sourceRevision) ?? ''} ${item.text}`.toLocaleLowerCase('en');
        return terms.every((term) => searchable.includes(term));
      });
      const end = Number(offset) + Number(limit);
      return {
        ...action,
        denied: false,
        result: {
          items: found.slice(Number(offset), end).map(metadata),
          total: found.length,
          nextOffset: end < found.length ? end : null,
        },
      };
    }
    if (typeof args.id !== 'string' || args.id.length > 200) return denied('INVALID_ARGUMENTS');
    const item = scope(args.id).find((item) => item.id === args.id);
    if (!item || Number(offset) > item.text.length) return denied('RESOURCE_UNAVAILABLE');
    const available = item.text.slice(
      Number(offset),
      args.limit === undefined ? undefined : Number(offset) + Number(limit)
    );
    const excerpt =
      args.limit !== undefined && args.maxTokens === undefined
        ? available
        : textTokenExcerpt(available, Number(maxTokens)).text;
    if (!excerpt.length && Number(offset) < item.text.length) return denied('INVALID_ARGUMENTS');
    const end = Number(offset) + excerpt.length;
    return {
      ...action,
      denied: false,
      result: {
        source: metadata(item),
        text: excerpt,
        range: { start: offset, end, unit: 'utf16-code-unit' },
        nextOffset: end < item.text.length ? end : null,
      },
    };
  };
}
