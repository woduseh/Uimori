import { readStoredRunSnapshot } from '../execution/run-projections.js';
import { messageChanges, type MessageChanges } from '../../core/message-changes.js';
import { projectVisibleLogicalHistory } from '../../core/narrative-visibility.js';
import type { PromptHistoryMessage } from '../../core/risu-prompt.js';
import type { RunSnapshot, Source } from '../../core/types.js';
import { captureLogicalHistory } from '../library/prompt-snapshot.js';
import type { Store } from '../store.js';

export type NativeMessageChangesStore = Pick<Store, 'db' | 'stmt'> & {
  sourceOriginal(id: string): Pick<Source, 'runId'>;
};

export function captureNativeMessageChanges(
  store: NativeMessageChangesStore,
  snapshot: RunSnapshot,
  source: Pick<Source, 'id' | 'hash' | 'text' | 'runId'>
): MessageChanges | undefined {
  const execution = snapshot.nativeRisuExecution;
  if (!execution?.output) return undefined;
  const rawHistory = snapshot.logicalHistory ?? captureLogicalHistory(store, snapshot);
  const history = projectVisibleLogicalHistory(snapshot, rawHistory);
  const nonVerbatimRevs = new Set(
    (snapshot.narrative?.visibleHistory ?? [])
      .filter((scene) => scene.kind !== 'verbatim')
      .map((scene) => scene.sourceId)
  );
  const provenance = {
    sourceRevision: source.id,
    sourceHash: source.hash,
    ...(source.runId ? { runId: source.runId } : {}),
  };
  const requestId = `request:${source.id}`,
    sourceId = `source:${source.id}`;
  const base: PromptHistoryMessage[] = [
    ...history,
    { id: requestId, role: 'user', text: snapshot.request ?? '', ...provenance },
    { id: sourceId, role: 'assistant', text: source.text, ...provenance },
  ];
  const byId = new Map(base.map((message) => [message.id, message]));
  const sourceMessages = new Set(
    base.filter((message) => message.id.startsWith('source:')).map((message) => message.id)
  );
  const authoredBySource = new Map<
    string,
    NonNullable<RunSnapshot['nativeRisuAuthored']> | undefined
  >();
  for (const message of history) {
    if (!message.id.startsWith('native:') || !message.sourceRevision) continue;
    if (!authoredBySource.has(message.sourceRevision)) {
      const owner = store.sourceOriginal(message.sourceRevision);
      authoredBySource.set(
        message.sourceRevision,
        owner.runId ? readStoredRunSnapshot(store, owner.runId).nativeRisuAuthored : undefined
      );
    }
    const authored = authoredBySource.get(message.sourceRevision);
    const index = Number(message.id.split(':').at(-1));
    if (authored?.messages[index]?.role === 'char') sourceMessages.add(message.id);
  }
  const after: PromptHistoryMessage[] = [
    ...history.filter((message) => message.sourceKind === 'authored-start'),
    ...execution.output.messages.map((message, index) => {
      const id =
        message.id === 'current-output'
          ? sourceId
          : message.id === 'current-input'
            ? requestId
            : message.id && byId.has(message.id)
              ? message.id
              : `native:${source.id}:${index}`;
      const existing = byId.get(id);
      return {
        ...(existing ?? provenance),
        id,
        role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
        text: id === sourceId ? source.text : message.data,
      };
    }),
  ];
  const changes = messageChanges(base, after, sourceMessages);
  if (!changes || nonVerbatimRevs.size === 0) return changes;
  const removed = changes.removed.filter((id) => {
    const rev = byId.get(id)?.sourceRevision;
    return !rev || !nonVerbatimRevs.has(rev);
  });
  const updated = changes.updated.filter(
    (entry) => !entry.message.sourceRevision || !nonVerbatimRevs.has(entry.message.sourceRevision)
  );
  if (!removed.length && !updated.length && !changes.order) return undefined;
  return {
    removed,
    updated,
    ...(changes.order ? { order: changes.order } : {}),
  };
}
