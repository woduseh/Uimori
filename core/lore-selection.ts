import { isNativeCreativeProgram } from './native-creative-program.js';
import type {
  NarrativeVisualJevCandidate,
  NarrativeVoiceJevCandidate,
} from './entity-projection.js';
import { PROMPT_COMPILER_VERSION } from './risu-prompt.js';
import {
  contentAttachmentKey,
  type AttachmentPackage,
  type ContentAttachment,
  type RisuLoreProjection,
} from './risu-content.js';
import type { Resource, RunSnapshot } from './types.js';

export type LoreSelectionEntry = {
  key: string;
  inputHash: string;
  budget: number;
  selected: string[];
  omitted: { id: string; reason: 'budget' | 'irrelevant' }[];
  judgment?: import('./judgment.js').JevJudgmentReceipt;
  model?: string;
  partial?: 'catalog';
  coverage: { total: number; evaluated: number };
  error?: string;
};
export type LoreSelectionReceipt = { version: 1; entries: LoreSelectionEntry[] };
export const LORE_SELECTION_LIMITS = {
  entries: 200,
  ids: 2000,
  historyMessages: 12,
  messageTokens: 6_000,
};

export function loreSelectionKey(attachment: ContentAttachment): string {
  return contentAttachmentKey(attachment);
}

export function loreSelectionLore(pkg: AttachmentPackage): RisuLoreProjection[] {
  if (pkg.loreActivation?.mode !== 'model' && pkg.loreActivation?.mode !== 'risu-keyword')
    return [];
  return pkg.lore.filter((lore) => lore.loading === 'discoverable');
}

export function projectLoreSelectionReceipt(
  receipt: LoreSelectionReceipt,
  key: string
): ReadonlySet<string> | undefined {
  const entry = receipt.entries.find((item) => item.key === key);
  if (!entry || entry.error !== undefined) return undefined;
  return new Set(entry.selected);
}

/** Match compileSnapshotPrompt's default for Native Work without an explicit preset. */
export function isSemanticIrSnapshot(snapshot: RunSnapshot): boolean {
  if (snapshot.promptCompilerVersion === PROMPT_COMPILER_VERSION) return false;
  const program = snapshot.profile?.promptPresets?.main?.program;
  if (program) return isNativeCreativeProgram(program);
  return Boolean(snapshot.profile?.nativeWork);
}

export function isNativeWorkEntityResourceId(id: string, workId: string): boolean {
  return id.startsWith(`entity:${workId}:`);
}

/** Only frozen, discoverable resources can be selected or replayed from a receipt. */
export function nativeWorkJevCandidates(snapshot: RunSnapshot): Resource[] {
  const nativeWork = snapshot.profile?.nativeWork;
  const narrative = snapshot.narrative;
  if (!nativeWork || !narrative) return [];
  const loaded = new Set(
    narrative.readerJevFrame?.loadedResourceIds ?? narrative.loadedResourceIds
  );
  const readable = narrative.readerVisibleResources
    ? new Set(narrative.readerVisibleResources.map((item) => item.id))
    : undefined;
  const docPrefix = `doc:${nativeWork.id}:`;
  const includeEntities =
    isSemanticIrSnapshot(snapshot) && narrative.effectivePolicy.context.preloadActiveCast !== false;
  const docs: Resource[] = [];
  const entities: Resource[] = [];
  for (const resource of narrative.visibleResources) {
    if (
      resource.kind !== 'lore' ||
      resource.loading !== 'discoverable' ||
      (readable && !readable.has(resource.id)) ||
      loaded.has(resource.id) ||
      !resource.text.trim()
    )
      continue;
    if (resource.id.startsWith(docPrefix)) docs.push(resource);
    else if (includeEntities && isNativeWorkEntityResourceId(resource.id, nativeWork.id))
      entities.push(resource);
  }
  // Keep document order and their slots under the shared catalog limit.
  return [...docs, ...entities];
}

function nativeWorkSelection(snapshot: RunSnapshot) {
  const nativeWork = snapshot.profile?.nativeWork;
  const selection = snapshot.loreSelection;
  if (!nativeWork || !selection) return undefined;
  const key = loreSelectionKey({ id: nativeWork.id, revision: nativeWork.revision, role: 'bot' });
  return projectLoreSelectionReceipt(selection, key);
}

export function nativeWorkSelectedLoreResources(snapshot: RunSnapshot): Resource[] {
  const chosen = nativeWorkSelection(snapshot);
  if (!chosen?.size) return [];
  const loaded = new Set(snapshot.narrative?.loadedResourceIds);
  return nativeWorkJevCandidates(snapshot).filter(
    (item) => chosen.has(item.id) && !loaded.has(item.id)
  );
}

export type NativeJevSupplement = NarrativeVisualJevCandidate | NarrativeVoiceJevCandidate;

// These are turn-local options, never Resource or retained-lore entries.
export function nativeWorkJevSupplements(
  snapshot: RunSnapshot,
  loreCount?: number
): NativeJevSupplement[] {
  const { narrative } = snapshot;
  if (
    !narrative?.isNativeWork ||
    (!narrative.visualJevCandidates?.length && !narrative.voiceJevCandidates?.length) ||
    snapshot.profile?.nativeWork?.id !== narrative.workId ||
    !isSemanticIrSnapshot(snapshot)
  )
    return [];
  const available =
    LORE_SELECTION_LIMITS.ids - (loreCount ?? nativeWorkJevCandidates(snapshot).length);
  return [
    ...(narrative.visualJevCandidates ?? []),
    ...(narrative.effectivePolicy.context.voice === 'situational'
      ? (narrative.voiceJevCandidates ?? [])
      : []),
  ].slice(0, Math.max(0, available));
}

function selectedSupplements<T extends NativeJevSupplement>(
  snapshot: RunSnapshot,
  candidates: readonly T[] | undefined
): T[] {
  if (
    !candidates?.length ||
    !snapshot.narrative?.isNativeWork ||
    snapshot.profile?.nativeWork?.id !== snapshot.narrative.workId ||
    !isSemanticIrSnapshot(snapshot)
  )
    return [];
  const chosen = nativeWorkSelection(snapshot);
  if (!chosen?.size) return [];
  const byId = new Map(
    candidates.filter((item) => chosen.has(item.id)).map((item) => [item.id, item])
  );
  return [...chosen].flatMap((id) => byId.get(id) ?? []);
}

export function nativeWorkSelectedVisualCandidates(
  snapshot: RunSnapshot
): NarrativeVisualJevCandidate[] {
  return selectedSupplements(snapshot, snapshot.narrative?.visualJevCandidates);
}

export function nativeWorkSelectedVoiceCandidates(
  snapshot: RunSnapshot
): NarrativeVoiceJevCandidate[] {
  return snapshot.narrative?.effectivePolicy.context.voice === 'situational'
    ? selectedSupplements(snapshot, snapshot.narrative.voiceJevCandidates)
    : [];
}
