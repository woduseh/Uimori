import { extractContinuitySummary } from '../../core/illustration-compiler.js';
import type { NovelAICharacterPrompt } from '../../core/novelai-settings.js';
import { captureSceneCheckpointInTransaction } from '../chat/scene-tree.js';
import type { Store } from '../store.js';

type AutoContinuityState = {
  sourceId: string;
  summary: string;
  updatedAt: string;
};
type State = { autoState?: AutoContinuityState };

function load(store: Store, chatId: string): State {
  const row = store.db
    .prepare('SELECT body FROM illustration_continuity WHERE chat_id=?')
    .get(chatId);
  if (!row) return {};
  const parsed = JSON.parse(String(row.body)) as { autoState?: AutoContinuityState };
  return parsed?.autoState ? { autoState: parsed.autoState } : {};
}

function write(store: Store, chatId: string, state: State) {
  if (!state.autoState) {
    store.db.prepare('DELETE FROM illustration_continuity WHERE chat_id=?').run(chatId);
    return;
  }
  store.db
    .prepare(
      'INSERT INTO illustration_continuity(chat_id,body) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET body=excluded.body'
    )
    .run(chatId, JSON.stringify({ autoState: state.autoState }));
}

function isStrictAncestorSource(
  store: Store,
  chatId: string,
  ancestorId: string,
  targetId: string
): boolean {
  if (!ancestorId || !targetId || ancestorId === targetId) return false;
  return !!store.db
    .prepare(
      `WITH RECURSIVE ancestors(parent) AS (
        SELECT parent_revision FROM sources WHERE id=? AND chat_id=?
        UNION ALL
        SELECT s.parent_revision FROM ancestors a JOIN sources s ON s.id=a.parent WHERE a.parent IS NOT NULL AND s.chat_id=?
      )
      SELECT 1 FROM ancestors WHERE parent=? LIMIT 1`
    )
    .get(targetId, chatId, chatId, ancestorId);
}

export function sceneAppearanceNotes(
  store: Store,
  chatId: string,
  sourceId: string,
  autoCutoffSourceId?: string | null
): string[] {
  const { autoState } = load(store, chatId);
  const allowAuto =
    Boolean(autoState?.summary) &&
    (autoCutoffSourceId === undefined
      ? isStrictAncestorSource(store, chatId, autoState!.sourceId, sourceId)
      : autoCutoffSourceId !== null &&
        (autoState!.sourceId === autoCutoffSourceId ||
          isStrictAncestorSource(store, chatId, autoState!.sourceId, autoCutoffSourceId)));
  if (!allowAuto || !autoState?.summary) return [];
  return [
    `Previous cut sticky continuity (carry forward setting, time, weather, attire, and physical state unless current scene changes them; keep camera framing, gaze, and facial expressions fresh): ${autoState.summary}`,
  ];
}

export function recordAutoIllustrationContinuity(
  store: Store,
  chatId: string,
  sourceId: string,
  promptText: string,
  caption: string,
  characters?: readonly NovelAICharacterPrompt[]
): void {
  const summary = extractContinuitySummary(promptText, caption, characters);
  if (!summary) return;
  write(store, chatId, {
    autoState: {
      sourceId,
      summary,
      updatedAt: new Date().toISOString(),
    },
  });
  const head = store.chat(chatId).headRevision;
  if (head && head === sourceId) {
    captureSceneCheckpointInTransaction(store, chatId, head);
  }
}

export function removeDeletedContinuityScenes(store: Store, chatId: string, removed: Set<string>) {
  const { autoState } = load(store, chatId);
  if (!autoState || !removed.has(autoState.sourceId)) return;
  write(store, chatId, {});
}

export function remapContinuityScenes(
  store: Store,
  chatId: string,
  absorbed: ReadonlySet<string>,
  survivorId: string
) {
  const { autoState } = load(store, chatId);
  if (!autoState || !absorbed.has(autoState.sourceId)) return;
  write(store, chatId, {
    autoState: { ...autoState, sourceId: survivorId },
  });
}
