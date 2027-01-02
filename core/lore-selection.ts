import { isNativeCreativeProgram } from './native-creative-program.js';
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
  const loaded = new Set(narrative.loadedResourceIds);
  const docPrefix = `doc:${nativeWork.id}:`;
  const includeEntities =
    isSemanticIrSnapshot(snapshot) && narrative.effectivePolicy.context.preloadActiveCast !== false;
  const docs: Resource[] = [];
  const entities: Resource[] = [];
  for (const resource of narrative.visibleResources) {
    if (
      resource.kind !== 'lore' ||
      resource.loading !== 'discoverable' ||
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

export function nativeWorkSelectedLoreResources(snapshot: RunSnapshot): Resource[] {
  const nativeWork = snapshot.profile?.nativeWork;
  const selection = snapshot.loreSelection;
  if (!nativeWork || !selection) return [];
  const key = loreSelectionKey({ id: nativeWork.id, revision: nativeWork.revision, role: 'bot' });
  const chosen = projectLoreSelectionReceipt(selection, key);
  if (!chosen?.size) return [];
  return nativeWorkJevCandidates(snapshot).filter((resource) => chosen.has(resource.id));
}
