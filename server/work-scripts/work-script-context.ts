import { botAssetsEnabled } from '../../core/chat-settings.js';
import type { RunSnapshot } from '../../core/types.js';
import { readEnabledSceneRequests } from '../chat/scene-context.js';
import { isSourceAuthoredOpening } from '../chat/authored-opening.js';
import { resolveWorkControlsAtRevision, resolveWorkStateAtRevision } from '../chat/scene-tree.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import type { Store } from '../store.js';
import { runWorkScriptProjectContext } from './work-script-runtime.js';

export function recentScriptTurns(store: Store, history: RunSnapshot['history']) {
  const recent = history.filter((entry) => entry.sceneContext?.sceneEnabled !== false).slice(-3);
  const requests = readEnabledSceneRequests(
    store,
    recent.map((entry) => entry.revision)
  );
  return recent.map((entry) => ({
    sourceId: entry.revision,
    requestText:
      entry.sceneContext?.requestEnabled === false ? '' : (requests.get(entry.revision) ?? ''),
    text: entry.text,
  }));
}

function resolvePersonaName(store: Store, snapshot: RunSnapshot): string {
  const personaRef = snapshot.profile?.packageAttachments?.find((a) => a.role === 'persona');
  if (!personaRef) return 'User';
  try {
    return (
      store.product.stored('content', personaRef.id, personaRef.revision).title?.trim() || 'User'
    );
  } catch {
    return 'User';
  }
}

/**
 * Evaluates a Native Work's optional `projectContext` hook and attaches its output strictly
 * to `snapshot.narrative.scriptContextMd` (rendered ONLY in Zone 5 `turnFrame.context`).
 * Zones 1–3 (`constitution`, `canon`, `workingMemory`) and Zone 4 (`immutableTranscript`)
 * are never touched, preserving prompt prefix cache immutability.
 */
export async function attachWorkScriptProjectContext(
  store: Store,
  snapshot: RunSnapshot
): Promise<RunSnapshot> {
  const nativeWork = snapshot.profile?.nativeWork;
  if (!nativeWork?.work.scripts?.modules.length) return snapshot;
  if (!snapshot.narrative) return snapshot;

  const isFlashback = snapshot.readScope?.mode === 'flashback';
  const readThroughRevision = isFlashback
    ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope!, {
        capturedSources: snapshot.capturedSources,
      }).readThroughRevision
    : snapshot.parentRevision;

  const workState = resolveWorkStateAtRevision(store, snapshot.chatId, readThroughRevision).values;
  const workControls =
    snapshot.workDirection?.values ??
    resolveWorkControlsAtRevision(store, snapshot.chatId, readThroughRevision) ??
    null;

  const history = snapshot.history ?? [];
  let openingId: string | null = null;
  let openingTitle: string | null = null;
  let openingCount = 0;
  if (history.length > 0 && isSourceAuthoredOpening(store, history[0]!.revision)) {
    openingCount = 1;
    const row = store.db
      .prepare(
        `SELECT json_extract(r.snapshot,'$.packageStart.startId') AS startId,
                json_extract(r.snapshot,'$.packageStart.title') AS title
         FROM sources s JOIN runs r ON r.id=s.run_id WHERE s.id=?`
      )
      .get(history[0]!.revision) as { startId: string | null; title: string | null } | undefined;
    openingId = row?.startId ?? null;
    openingTitle =
      row?.title ?? nativeWork.work.openings.find((o) => o.id === openingId)?.title ?? null;
  }

  const turnNumber = Math.max(0, history.length - openingCount) + 1;
  const recentTurns = recentScriptTurns(store, history);

  const projected = await runWorkScriptProjectContext(store, {
    content: nativeWork,
    chatId: snapshot.chatId,
    sourceId: readThroughRevision,
    workState,
    workControls,
    requestText: snapshot.request,
    turnNumber,
    sceneCount: history.length,
    userName: resolvePersonaName(store, snapshot),
    openingId,
    openingTitle,
    recentTurns,
    allowBotAssets: botAssetsEnabled(snapshot.settings),
  });

  const { scriptStateOwner } = projected;

  const sections: string[] = [];
  if (projected.briefingMd) sections.push(projected.briefingMd);
  if (projected.hintsMd) sections.push(`### 이번 턴 힌트\n${projected.hintsMd}`);
  const scriptContextMd = sections.length > 0 ? sections.join('\n\n') : undefined;

  let nextTurnFrameMd = snapshot.narrative.turnFrameMd;
  if (projected.suppressDefaultWorkState && nextTurnFrameMd) {
    nextTurnFrameMd = nextTurnFrameMd
      .replace(/^- 장면 상태값:[^\n]*\n?/gmu, '')
      .replace(/## 현재 장면 상태\n+(?=\n|##|$)/gu, '')
      .trim();
  }

  if (!scriptContextMd && nextTurnFrameMd === snapshot.narrative.turnFrameMd) {
    if (scriptStateOwner)
      return { ...snapshot, narrative: { ...snapshot.narrative, scriptStateOwner } };
    return snapshot;
  }

  const nextSnapshot: RunSnapshot = {
    ...snapshot,
    narrative: {
      ...snapshot.narrative,
      turnFrameMd: nextTurnFrameMd,
      ...(scriptStateOwner ? { scriptStateOwner } : {}),
      ...(scriptContextMd ? { scriptContextMd } : {}),
    },
  };
  delete nextSnapshot.promptCompilation;
  return nextSnapshot;
}
