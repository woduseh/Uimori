import { sha256Hex } from '../../core/sha256.js';
import { projectedLogicalHistory, selectLogicalHistory } from '../../core/context-projection.js';
import {
  projectVisibleLogicalHistory,
  visibleStoryHistory,
} from '../../core/narrative-visibility.js';
import { isSafeRegex } from '../../core/safe-regex.js';
import type { AttachmentPackage, ContentAttachment } from '../../core/risu-content.js';
import { validateLoreContextPolicy, retainsLoreBody } from '../../core/lore-context.js';
import { countTextTokens, textTokenExcerpt } from '../../core/text-tokens.js';
import {
  isNativeWorkEntityResourceId,
  LORE_SELECTION_LIMITS,
  loreSelectionKey,
  loreSelectionLore,
  nativeWorkJevCandidates,
  nativeWorkJevSupplements,
  nativeWorkSelectedLoreResources,
  type LoreSelectionEntry,
  type NativeJevSupplement,
} from '../../core/lore-selection.js';
import {
  createNativeJevBudget,
  entityJudgmentText,
  NATIVE_JEV_POLICY,
  supplementJudgmentInstructions,
} from '../../core/native-jev.js';
import type { Json } from '../../core/transport.js';
import { assetGuidanceLoreId, excludedAssetGuidanceSet } from '../../core/bot-assets.js';
import { compiledPackages } from '../../core/package-context.js';
import { emptyUsage, type Resource, type RunSnapshot, type Usage } from '../../core/types.js';
import type { MainHooks } from '../execution/model-runner.js';
import { estimateContextTokens } from '../../core/context-budget.js';
import { createCandidateSearch } from '../../core/candidate-search.js';
import {
  executeJudgment,
  JEV_MODEL,
  judgmentLimits,
  judgmentRequestFits,
  JudgmentError,
  type JudgmentHooks,
  type JudgmentRequest,
} from '../execution/judgment.js';
import {
  activateLore,
  type LoreActivationMessage,
} from '../../third_party/risuai/cad8595a/lore-activation.js';
import type { loreBook } from '../../third_party/risuai/cad8595a/types.js';
import { nativeRisuReadableLore } from '../risu/risu-native-lore.js';
import { resolveRisuGreetingSelection } from '../risu/risu-native-context.js';

export type LoreSelectionTarget = {
  snapshot: RunSnapshot;
  attachment: ContentAttachment;
  package: AttachmentPackage;
  nativeWork?: true;
  supplements?: NativeJevSupplement[];
};
const ENTITY_PREFETCH = {
  maxEntries: 8,
  maxTokens: 10_000,
  maxEntryTokens: 3_000,
  task: "Would the writer materially benefit from reading this entry's additional details to write the next reply? Consider continuity, characterization, relationships, and setting. Mere mention or possible appearance is insufficient.",
};
const NATIVE_PREFETCH_TIMEOUT_MS = 6_000;
const selectedLoreTokens = (entry: Candidate) =>
  entry.parts.reduce((sum, part) => sum + countTextTokens(part.text), 0);
export function selectedLoreReceiptTokens(snapshot: RunSnapshot, key: string): number {
  const pkgTokens = compiledPackages(snapshot, 'main')
    .filter((pkg) => loreSelectionKey(pkg.attachment) === key)
    .flatMap((pkg) => pkg.selectedLore)
    .reduce((sum, resource) => sum + countTextTokens(resource.text), 0);
  const nativeWork = snapshot.profile?.nativeWork;
  if (
    nativeWork &&
    loreSelectionKey({ id: nativeWork.id, revision: nativeWork.revision, role: 'bot' }) === key
  ) {
    return (
      pkgTokens +
      nativeWorkSelectedLoreResources(snapshot).reduce(
        (sum, resource) => sum + countTextTokens(resource.text),
        0
      )
    );
  }
  return pkgTokens;
}
export function loreSelectionTargets(snapshot: RunSnapshot): LoreSelectionTarget[] {
  const profile = snapshot.profile;
  const excluded = excludedAssetGuidanceSet(snapshot.settings);
  const targets: LoreSelectionTarget[] = [];
  for (const attachment of profile?.packageAttachments ?? []) {
    const pkg = profile?.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (
      !pkg ||
      !loreSelectionLore(pkg).some((entry) => !excluded.has(assetGuidanceLoreId(pkg.id, entry.id)))
    )
      continue;
    if (targets.length >= LORE_SELECTION_LIMITS.entries) return targets;
    targets.push({ snapshot, attachment, package: pkg });
  }
  const nativeWork = profile?.nativeWork;
  if (nativeWork && targets.length < LORE_SELECTION_LIMITS.entries) {
    const candidates = nativeWorkJevCandidates(snapshot);
    const supplements = nativeWorkJevSupplements(snapshot, candidates.length);
    if (candidates.length || supplements.length) {
      const attachment: ContentAttachment = {
        id: nativeWork.id,
        revision: nativeWork.revision,
        role: 'bot',
      };
      targets.push({
        snapshot,
        attachment,
        nativeWork: true,
        ...(supplements.length ? { supplements } : {}),
        package: {
          version: 2,
          id: nativeWork.id,
          revision: nativeWork.revision,
          title: nativeWork.title,
          description: nativeWork.description,
          loreActivation: { mode: 'model' },
          lore: candidates.map((res) => ({
            id: res.id,
            title: res.title,
            description: res.description,
            text: res.text,
            loading: 'discoverable',
          })),
        },
      });
    }
  }
  return targets;
}

export function loreSelectionPending(snapshot: RunSnapshot): boolean {
  if (snapshot.loreSelection !== undefined) return false;
  if (snapshot.packageStart?.mode === 'authored' || snapshot.transcriptImport !== undefined)
    return false;
  return loreSelectionTargets(snapshot).length > 0;
}

type CandidatePart = Pick<Resource, 'id' | 'title' | 'description' | 'text'>;
type Candidate = {
  id: string;
  title: string;
  description: string;
  text: string;
  judgmentText?: string;
  entity?: { currentlyInTurnFrame: boolean; bodyHash: string; readerTokens?: number };
  writerLoaded?: true;
  supplement?: NativeJevSupplement;
  parts: CandidatePart[];
};

function candidateCatalog(
  target: LoreSelectionTarget,
  packages = compiledPackages(target.snapshot, 'main')
): {
  catalog: Candidate[];
  partial?: 'catalog';
} {
  const compiled = packages.find(
    (item) =>
      item.attachment.id === target.attachment.id &&
      item.attachment.revision === target.attachment.revision &&
      item.attachment.role === target.attachment.role
  );
  const rendered = new Map<string, CandidatePart[]>();
  for (const resource of compiled?.resources ?? []) {
    if (resource.sourceKind !== 'lore') continue;
    const marker = resource.id.lastIndexOf(':lore:');
    if (marker < 0) continue;
    const id = resource.id.slice(marker + ':lore:'.length);
    const parts = rendered.get(id) ?? [];
    parts.push({
      id: resource.id,
      title: resource.title,
      description: resource.description,
      text: resource.text,
    });
    rendered.set(id, parts);
  }
  const excluded = excludedAssetGuidanceSet(target.snapshot.settings);
  const narrative = target.nativeWork ? target.snapshot.narrative : undefined;
  // A one-turn reveal can add writer-only relationships to a sheet. Only the
  // frozen reader projection may supply its judgment card. The writer still
  // receives (and pays the selection budget for) the original visible body.
  const reader = narrative?.readerVisibleResources
    ? new Map(narrative.readerVisibleResources.map((item) => [item.id, item]))
    : undefined;
  const frameIds = narrative?.readerJevFrame?.entityIds ?? [
    ...(narrative?.cast.map((member) => member.entityId) ?? []),
    ...(narrative?.activeLocationId ? [narrative.activeLocationId] : []),
  ];
  const castIds = new Set(frameIds.map((id) => `entity:${target.package.id}:${id}`));
  const catalog = loreSelectionLore(target.package)
    .filter((lore) => !excluded.has(assetGuidanceLoreId(target.package.id, lore.id)))
    .slice(0, LORE_SELECTION_LIMITS.ids)
    .map((lore): Candidate | undefined => {
      if (target.nativeWork && isNativeWorkEntityResourceId(lore.id, target.package.id)) {
        const card = reader ? reader.get(lore.id) : lore;
        if (!card?.text.trim()) return undefined;
        return {
          id: lore.id,
          title: card.title,
          description: textTokenExcerpt(card.description, 32, { marker: '…' }).text,
          text: lore.text,
          parts: [lore],
          judgmentText: entityJudgmentText(card.text, {
            title: card.title,
            description: card.description,
          }),
          entity: {
            currentlyInTurnFrame: castIds.has(lore.id),
            bodyHash: sha256Hex(lore.text),
            ...(card.text !== lore.text ? { readerTokens: countTextTokens(card.text) } : {}),
          },
        };
      }
      let parts = rendered.get(lore.id);
      if (!parts) {
        const effective = compiled?.package.lore.find((entry) => entry.id === lore.id) ?? lore;
        parts = [
          {
            id: lore.id,
            title: effective.title,
            description: effective.description,
            text: effective.text,
          },
        ];
      }
      return {
        id: lore.id,
        title: [...new Set(parts.map((part) => part.title))].join(' / '),
        description: [...new Set(parts.map((part) => part.description))].filter(Boolean).join('\n'),
        text:
          parts.length === 1
            ? parts[0].text
            : parts
                .map((part) => [part.title, part.description, part.text].filter(Boolean).join('\n'))
                .join('\n\n'),
        parts,
      };
    })
    .filter((item) => item !== undefined)
    .filter((item) => !target.package.nativeRisu || item.parts.some((part) => part.text.length > 0))
    .filter((item) => {
      const readerRetained = target.snapshot.loreContext?.readerRetained;
      if (target.nativeWork && readerRetained) {
        const fullIds = new Set(readerRetained.retainedFullIds);
        return !item.parts.every((part) => fullIds.has(part.id));
      }
      return !item.parts.every((part) => {
        const ref = target.nativeWork && reader ? reader.get(part.id) : undefined;
        const text = ref ? ref.text : part.text;
        const hash = ref ? sha256Hex(ref.text) : (item.entity?.bodyHash ?? sha256Hex(part.text));
        return retainsLoreBody(target.snapshot.loreContext?.entries ?? [], {
          id: part.id,
          revision: target.package.revision,
          hash,
          text,
        });
      });
    });
  if (narrative?.readerJevFrame) {
    const loaded = new Set(narrative.loadedResourceIds);
    for (const item of catalog) if (loaded.has(item.id)) item.writerLoaded = true;
  }
  // Keep optional cues out of retention, package compilation and lore accounting.
  // Search only the same public metadata used in the questions.
  for (const supplement of target.supplements ?? []) {
    catalog.push({
      id: supplement.id,
      title: 'imageId' in supplement ? supplement.label : supplement.entityName,
      description:
        'imageId' in supplement
          ? [supplement.entityName, supplement.locationName, supplement.description]
              .filter(Boolean)
              .join(' ')
          : [supplement.seed.title.trim(), supplement.tags.join(' ')].filter(Boolean).join(' '),
      text: '',
      parts: [],
      supplement,
    });
  }
  return { catalog };
}

function fullVisibleConversation(
  snapshot: RunSnapshot,
  options: { ignoreCompaction?: boolean } = {}
): { role: string; text: string }[] {
  const base = options.ignoreCompaction ? { ...snapshot, contextPlan: undefined } : snapshot;
  return projectVisibleLogicalHistory(
    base,
    projectedLogicalHistory(base, selectLogicalHistory(base, visibleStoryHistory(base)), false)
  )
    .filter((message) => !message.current)
    .map(({ role, text }) => ({ role, text }));
}

function recentConversation(
  snapshot: RunSnapshot
): { role: string; text: string; truncated: boolean }[] {
  return fullVisibleConversation(snapshot, {
    ignoreCompaction: Boolean(snapshot.narrative?.isNativeWork),
  })
    .slice(-LORE_SELECTION_LIMITS.historyMessages)
    .map(({ role, text }) => {
      const excerpt = textTokenExcerpt(text, LORE_SELECTION_LIMITS.messageTokens, {
        side: 'end',
        marker: '…',
      });
      return { role, text: excerpt.text, truncated: excerpt.truncated };
    });
}

function fitJudgmentConversation(
  conversation: readonly { role: string; text: string; truncated: boolean }[],
  request: string,
  summary: { kind: 'derived-conversation-summary'; text: string } | undefined,
  targetStateBudget: number
): { role: string; text: string; truncated: boolean }[] {
  const buildState = (conv: readonly { role: string; text: string; truncated: boolean }[]) => ({
    conversation: conv,
    request,
    ...(summary ? { summary } : {}),
  });
  if (
    conversation.length === 0 ||
    estimateContextTokens(buildState(conversation)) <= targetStateBudget
  ) {
    return [...conversation];
  }
  const baseOverhead = estimateContextTokens(buildState([]));
  const convBudget = Math.max(0, targetStateBudget - baseOverhead);
  if (convBudget <= 0) return [];

  const proportional = Math.min(
    LORE_SELECTION_LIMITS.messageTokens,
    Math.floor(convBudget / conversation.length)
  );
  if (proportional >= 256) {
    const shrunk = conversation.map((msg) => {
      const excerpt = textTokenExcerpt(msg.text, proportional, { side: 'end', marker: '…' });
      return { role: msg.role, text: excerpt.text, truncated: msg.truncated || excerpt.truncated };
    });
    if (estimateContextTokens(buildState(shrunk)) <= targetStateBudget) return shrunk;
  }

  const kept: { role: string; text: string; truncated: boolean }[] = [];
  for (let i = conversation.length - 1; i >= 0; i--) {
    const msg = conversation[i]!;
    const candidate = [msg, ...kept];
    if (estimateContextTokens(buildState(candidate)) <= targetStateBudget) {
      kept.unshift(msg);
      continue;
    }
    const remaining = Math.max(0, targetStateBudget - estimateContextTokens(buildState(kept)) - 24);
    if (remaining >= 64) {
      const excerpt = textTokenExcerpt(msg.text, remaining, { side: 'end', marker: '…' });
      const trimmed = [
        { role: msg.role, text: excerpt.text, truncated: msg.truncated || excerpt.truncated },
        ...kept,
      ];
      if (estimateContextTokens(buildState(trimmed)) <= targetStateBudget) {
        kept.unshift(trimmed[0]!);
      }
    }
    break;
  }
  return kept;
}

function selectionInputs(
  target: LoreSelectionTarget,
  packages?: ReturnType<typeof compiledPackages>
) {
  const { catalog, partial } = candidateCatalog(target, packages);
  const policy = validateLoreContextPolicy(target.snapshot.profile?.loreContext);
  const conversation = recentConversation(target.snapshot);
  const request = target.snapshot.nativeRisuExecution?.request ?? target.snapshot.request ?? '';
  const summary =
    !target.snapshot.narrative?.isNativeWork &&
    target.snapshot.contextPlan?.status === 'ready' &&
    target.snapshot.contextPlan.summary
      ? { kind: 'derived-conversation-summary' as const, text: target.snapshot.contextPlan.summary }
      : undefined;
  const retained = target.snapshot.loreContext?.entries ?? [];
  const readerRetained = target.snapshot.loreContext?.readerRetained;
  const retainedTokens =
    readerRetained?.retainedTokens ??
    retained.reduce((sum, entry) => sum + countTextTokens(entry.text), 0);
  const retainedCount = readerRetained?.retainedEntries ?? retained.length;
  const payload = {
    budget: Math.max(0, policy.maxRetainedTokens - retainedTokens),
    maxEntries: Math.max(0, policy.maxRetainedEntries - retainedCount),
    catalog,
    conversation,
    request,
    ...(summary ? { summary } : {}),
  };
  // Keep the historical JEV version and model in the input hash. The runtime checks
  // the selected judgment provider and model separately against the recorded request.
  const inputHash = sha256Hex(
    JSON.stringify({
      version: 'lore-selection-jev-v6-retained-capacity',
      tokenEstimator: policy.tokenEstimator,
      judgment: policy.judgment,
      key: loreSelectionKey(target.attachment),
      package: { id: target.package.id, revision: target.package.revision },
      model: JEV_MODEL,
      ...payload,
      ...(target.supplements?.length
        ? {
            nativeOptions: NATIVE_JEV_POLICY,
            voiceMode: target.snapshot.narrative?.effectivePolicy.context.voice,
            voiceRemaining: target.snapshot.narrative?.voiceJevRemainingTokens,
            unavailable: target.snapshot.narrative?.unavailableJevCandidateIds,
          }
        : {}),
      ...(catalog.some((entry) => entry.entity)
        ? {
            entityPrefetch: ENTITY_PREFETCH,
            catalog: catalog.map((entry) => {
              if (!entry.entity) return entry;
              const { parts: _parts, text: _body, ...card } = entry;
              return card;
            }),
          }
        : {}),
    })
  );
  return { key: loreSelectionKey(target.attachment), payload, partial, policy, inputHash };
}

export function loreSelectionInputHash(target: LoreSelectionTarget): string {
  return selectionInputs(target).inputHash;
}

function isCandidateEligible(
  entry: Candidate,
  payload: { budget: number; maxEntries: number },
  policy: ReturnType<typeof validateLoreContextPolicy>
): boolean {
  if (entry.supplement) return true;
  const entryTokenLimit = Math.min(policy.judgment.maxSelectedTokens, payload.budget);
  const tokens = selectedLoreTokens(entry);
  const questionCost = entry.entity?.readerTokens ?? tokens;
  return (
    entry.parts.length <= payload.maxEntries &&
    questionCost <= entryTokenLimit &&
    (!entry.entity || questionCost <= ENTITY_PREFETCH.maxEntryTokens)
  );
}

function targetHasEligibleCandidates(inputs: ReturnType<typeof selectionInputs>): boolean {
  return inputs.payload.catalog.some((entry) =>
    isCandidateEligible(entry, inputs.payload, inputs.policy)
  );
}

function batchJudgmentInputs(
  targets: LoreSelectionTarget[],
  precomputed?: ReturnType<typeof selectionInputs>[]
) {
  const packages = precomputed ? undefined : compiledPackages(targets[0].snapshot, 'main');
  const originals = precomputed ?? targets.map((target) => selectionInputs(target, packages));
  const mapping = new Map<string, { owner: number; entry: Candidate }>();
  const catalog = originals.flatMap((input, owner) =>
    input.payload.catalog.map((entry, index) => {
      const id = `entry_${owner}_${index}`;
      mapping.set(id, { owner, entry });
      return { ...entry, id, title: `${targets[owner].package.title}: ${entry.title}` };
    })
  );
  const inputHash = sha256Hex(
    JSON.stringify({
      version: 'lore-selection-jev-batch-v1',
      inputs: originals.map((input) => input.inputHash),
    })
  );
  return {
    originals,
    mapping,
    input: {
      ...originals[0],
      key: 'judgment-batch',
      inputHash,
      partial: originals.some((input) => input.partial) ? ('catalog' as const) : undefined,
      payload: { ...originals[0].payload, catalog },
    },
  };
}

export function loreSelectionAttemptInputHashes(snapshot: RunSnapshot): string[] {
  const targets = loreSelectionTargets(snapshot).filter(
    (target) => target.package.loreActivation?.mode !== 'risu-keyword'
  );
  if (!targets.length) return [];
  const packages = compiledPackages(snapshot, 'main');
  const prepared = targets.map((target) => ({ target, inputs: selectionInputs(target, packages) }));
  const active = prepared.filter(({ inputs }) => targetHasEligibleCandidates(inputs));
  if (active.length < 2) return prepared.map(({ inputs }) => inputs.inputHash);
  const batch = batchJudgmentInputs(
    active.map((item) => item.target),
    active.map((item) => item.inputs)
  );
  return [...prepared.map(({ inputs }) => inputs.inputHash), batch.input.inputHash];
}

function selectByRisuKeyword(
  target: LoreSelectionTarget,
  inputs?: ReturnType<typeof selectionInputs>
): LoreSelectionEntry {
  const { key, payload, partial, policy } = inputs ?? selectionInputs(target);
  const fullConversation = fullVisibleConversation(target.snapshot);
  const inputHash = sha256Hex(
    JSON.stringify({
      version: 'lore-selection-risu-keyword-v2-full-scan',
      tokenEstimator: policy.tokenEstimator,
      judgment: policy.judgment,
      key,
      package: { id: target.package.id, revision: target.package.revision },
      budget: payload.budget,
      maxEntries: payload.maxEntries,
      catalog: payload.catalog,
      conversation: fullConversation,
      request: payload.request,
    })
  );
  const candidateIds = new Set(payload.catalog.map((entry) => entry.id));
  const nativeLore = target.package.nativeRisu
    ? (nativeRisuReadableLore(target.package.nativeRisu) as unknown as loreBook[])
    : [];
  const excluded = excludedAssetGuidanceSet(target.snapshot.settings);
  const indexToLoreId = new Map<number, string>();
  const entries: loreBook[] = [];
  const loreById = new Map(target.package.lore.map((item) => [item.id, item]));
  const usedLoreIds = new Set<string>();
  for (let i = 0; i < nativeLore.length; i++) {
    const loreId = `lore-${i}`;
    if (excluded.has(assetGuidanceLoreId(target.package.id, loreId))) continue;
    const projected = loreById.get(loreId);
    entries.push({
      ...nativeLore[i]!,
      ...(projected
        ? { alwaysActive: projected.loading === 'pinned' || nativeLore[i]!.alwaysActive }
        : {}),
    });
    indexToLoreId.set(entries.length - 1, loreId);
    if (projected) usedLoreIds.add(loreId);
  }
  for (const item of target.package.lore) {
    if (usedLoreIds.has(item.id) || excluded.has(assetGuidanceLoreId(target.package.id, item.id)))
      continue;
    entries.push({
      key: item.description,
      secondkey: '',
      insertorder: item.nativeRisuPosition?.order ?? item.loreContext?.order ?? 100,
      comment: item.title,
      content: item.text,
      mode: 'normal',
      alwaysActive: item.loading === 'pinned',
      selective: false,
      useRegex: false,
    });
    indexToLoreId.set(entries.length - 1, item.id);
  }
  const messages: LoreActivationMessage[] = [
    ...fullConversation.map((msg) => ({
      role: (msg.role === 'user' ? 'user' : msg.role === 'system' ? 'system' : 'char') as
        | 'user'
        | 'char'
        | 'system',
      data: msg.text,
    })),
    ...(payload.request ? [{ role: 'user' as const, data: payload.request }] : []),
  ];
  const book =
    target.package.nativeRisu?.card?.character_book &&
    typeof target.package.nativeRisu.card.character_book === 'object'
      ? (target.package.nativeRisu.card.character_book as Record<string, unknown>)
      : {};
  const scanDepth =
    typeof book.scan_depth === 'number' && book.scan_depth > 0 ? book.scan_depth : 5;
  const recursiveScanning =
    typeof book.recursive_scanning === 'boolean' ? book.recursive_scanning : true;
  const tokenBudget =
    typeof book.token_budget === 'number' && book.token_budget > 0
      ? Math.max(book.token_budget, policy.judgment.maxSelectedTokens)
      : policy.judgment.maxSelectedTokens;
  const maxEntries = Math.max(policy.maxRetainedEntries, 64);
  const variables =
    target.snapshot.nativeRisuExecution?.variables ??
    target.snapshot.profile?.variableState?.values ??
    {};
  const greetingSelection = resolveRisuGreetingSelection(
    target.snapshot,
    target.package.nativeRisu?.card
  );
  const activation = activateLore(
    {
      entries,
      messages,
      fmIndex: greetingSelection.fmIndex,
      settings: {
        scanDepth,
        tokenBudget,
        recursiveScanning,
        fullWordMatching: false,
      },
    },
    {
      estimateTokens: (text) => countTextTokens(text),
      random: Math.random,
      getChatVar: (varKey) => (Object.hasOwn(variables, varKey) ? variables[varKey]! : ''),
      isSafeRegex: (pattern) => isSafeRegex(pattern, { maxLength: 1024 }),
    }
  );
  const selected: string[] = [];
  const omitted: LoreSelectionEntry['omitted'] = [];
  let retainedCount = 0;
  for (const item of activation.activated) {
    const loreId = indexToLoreId.get(item.index);
    if (!loreId || !candidateIds.has(loreId)) continue;
    if (retainedCount >= maxEntries) {
      omitted.push({ id: loreId, reason: 'budget' });
      continue;
    }
    selected.push(loreId);
    retainedCount++;
  }
  const selectedSet = new Set(selected);
  for (const item of activation.omitted) {
    const loreId = indexToLoreId.get(item.index);
    if (!loreId || !candidateIds.has(loreId) || selectedSet.has(loreId)) continue;
    omitted.push({ id: loreId, reason: item.reason === 'budget' ? 'budget' : 'irrelevant' });
  }
  return {
    key,
    inputHash,
    budget: payload.budget,
    selected,
    omitted,
    model: 'risu-keyword',
    coverage: { total: payload.catalog.length, evaluated: payload.catalog.length },
    ...(partial ? { partial } : {}),
  };
}

type LoreJudgmentHooks = Pick<
  JudgmentHooks,
  'credential' | 'fetch' | 'pricingSnapshot' | 'settings' | 'target' | 'timeoutMs'
>;

function judgmentInstructions(entry: Candidate, hasSummary: boolean): Json {
  if (entry.supplement) return supplementJudgmentInstructions(entry.supplement, entry.id);
  return {
    task: entry.entity
      ? ENTITY_PREFETCH.task
      : `Is the information in \`entry\` needed to write the next reply to \`request\`, given \`conversation\`${hasSummary ? ' and earlier `summary`' : ''}? Judge relevance only.`,
    entry: {
      id: entry.id,
      title: entry.title,
      ...(entry.description ? { description: entry.description } : {}),
      text: entry.judgmentText ?? entry.text,
      ...(entry.entity ? { currentlyInTurnFrame: entry.entity.currentlyInTurnFrame } : {}),
    },
  };
}

async function selectOne(
  target: LoreSelectionTarget,
  hooks: MainHooks,
  usage: Usage,
  reserveCalls: number,
  judgmentHooks?: LoreJudgmentHooks,
  inputs?: ReturnType<typeof selectionInputs>
): Promise<LoreSelectionEntry> {
  if (target.package.loreActivation?.mode === 'risu-keyword') {
    return selectByRisuKeyword(target, inputs);
  }
  const { key, payload, partial, policy, inputHash } = inputs ?? selectionInputs(target);
  const base: LoreSelectionEntry = {
    key,
    inputHash,
    budget: payload.budget,
    selected: [],
    omitted: [],
    coverage: { total: payload.catalog.length, evaluated: 0 },
    ...(partial ? { partial } : {}),
  };
  const abandoned = (error: string): LoreSelectionEntry => ({ ...base, error });
  {
    if (hooks.signal.aborted) return abandoned('LORE_SELECTION_CANCELLED');
    const entryTokenLimit = Math.min(policy.judgment.maxSelectedTokens, payload.budget);
    const textTokens = new Map<string, number>();
    const eligible = payload.catalog.filter((entry) => {
      if (entry.supplement) return true;
      const tokens = selectedLoreTokens(entry);
      const questionCost = entry.entity?.readerTokens ?? tokens;
      if (
        entry.parts.length <= payload.maxEntries &&
        questionCost <= entryTokenLimit &&
        (!entry.entity || questionCost <= ENTITY_PREFETCH.maxEntryTokens)
      ) {
        textTokens.set(entry.id, tokens);
        return true;
      }
      base.omitted.push({ id: entry.id, reason: 'budget' });
      return false;
    });
    if (!eligible.length) return base;
    if (usage.modelCalls >= target.snapshot.settings.maxCalls - reserveCalls)
      return abandoned('LORE_SELECTION_CALL_LIMIT');
    const questions = new Map(
      eligible.map((entry) => [
        entry.id,
        {
          type: 'noul' as const,
          instructions: judgmentInstructions(entry, Boolean(payload.summary)),
        },
      ])
    );
    const longContext = judgmentHooks?.settings?.longContext === true;
    const limits = judgmentLimits(judgmentHooks?.target, longContext);
    const model = judgmentHooks?.target?.modelId ?? JEV_MODEL;
    const errorPrefix =
      judgmentHooks?.target && judgmentHooks.target.provider !== 'typesafe' ? 'JUDGMENT' : 'JEV';
    const maxQuestions = Math.min(LORE_SELECTION_LIMITS.ids, limits.maxQuestions);
    const requestLimit = Math.min(policy.judgment.maxInputTokens, limits.requestTokens);
    const questionLimit = limits.questionTokens;
    const questionTokens = new Map(
      eligible.map((entry) => [entry.id, estimateContextTokens(questions.get(entry.id)!)])
    );
    const minQuestionCost = Math.min(...eligible.map((entry) => questionTokens.get(entry.id)!));
    const maxQuestionCost = Math.max(...eligible.map((entry) => questionTokens.get(entry.id)!));
    const allQuestionsCost = eligible.reduce(
      (sum, entry) => sum + questionTokens.get(entry.id)!,
      0
    );
    let conversationForState = payload.conversation;
    let state = {
      conversation: conversationForState,
      request: payload.request,
      ...(payload.summary ? { summary: payload.summary } : {}),
    };
    let stateTokens = estimateContextTokens(state);
    if (
      stateTokens + maxQuestionCost > questionLimit ||
      stateTokens + allQuestionsCost > requestLimit
    ) {
      const singleQuestionCeiling =
        questionLimit - Math.min(maxQuestionCost, Math.floor(questionLimit * 0.5));
      const allQuestionsCeiling =
        requestLimit - Math.min(allQuestionsCost, Math.floor(requestLimit * 0.5));
      const targetStateBudget = Math.max(
        0,
        Math.min(
          singleQuestionCeiling,
          allQuestionsCeiling,
          questionLimit - minQuestionCost,
          requestLimit - minQuestionCost
        )
      );
      if (stateTokens > targetStateBudget) {
        conversationForState = fitJudgmentConversation(
          payload.conversation,
          payload.request,
          payload.summary,
          targetStateBudget
        );
        state = {
          conversation: conversationForState,
          request: payload.request,
          ...(payload.summary ? { summary: payload.summary } : {}),
        };
        stateTokens = estimateContextTokens(state);
      }
    }
    const makeRequest = (catalog: Candidate[]): JudgmentRequest => ({
      state,
      questions: Object.fromEntries(
        catalog.map((entry, index) => [`entry_${index}`, questions.get(entry.id)!])
      ),
    });
    const fitsQuestion = (entry: Candidate) =>
      stateTokens + questionTokens.get(entry.id)! <= questionLimit;
    const totalTokens = eligible.reduce(
      (sum, entry) => sum + questionTokens.get(entry.id)!,
      stateTokens
    );
    let catalog: Candidate[];
    if (
      eligible.length <= maxQuestions &&
      totalTokens <= requestLimit &&
      eligible.every(fitsQuestion)
    ) {
      catalog = eligible;
    } else {
      const search = createCandidateSearch(
        eligible.map((entry) => ({
          id: entry.id,
          title: entry.title,
          text: `${entry.description}\n${entry.judgmentText ?? entry.text}`,
        }))
      );
      const ids = search.rank([
        { text: payload.request, weight: 3 },
        ...(payload.summary ? [{ text: payload.summary.text, weight: 0.5 }] : []),
        ...payload.conversation.map((message, index) => ({
          text: message.text,
          weight:
            (2 * (index + 1)) /
            Math.max(1, payload.conversation.length * (payload.conversation.length + 1)),
        })),
      ]);
      const byId = new Map(eligible.map((entry) => [entry.id, entry]));
      catalog = [];
      let available = requestLimit - stateTokens;
      // Under input pressure: (1) protect package/doc lore, (2) reserve a small
      // relevance-ranked slice for visual/voice cues so large entity casts cannot
      // starve them to zero, (3) fill ranked entities, (4) fill leftover cues.
      const primaryLoreIds: string[] = [];
      const supplementIds: string[] = [];
      const entityIds: string[] = [];
      for (const id of ids) {
        const entry = byId.get(id)!;
        if (entry.supplement) supplementIds.push(id);
        else if (entry.entity) entityIds.push(id);
        else primaryLoreIds.push(id);
      }
      const admit = (id: string): boolean => {
        if (catalog.length >= maxQuestions || available <= 0) return false;
        const entry = byId.get(id)!;
        const cost = questionTokens.get(id)!;
        if (!fitsQuestion(entry) || cost > available) return false;
        catalog.push(entry);
        available -= cost;
        return true;
      };
      for (const id of primaryLoreIds) admit(id);
      const supplementReserveTokens = Math.min(4_000, Math.floor(available * 0.2));
      const supplementReserveCount = 16;
      const admittedSupplements = new Set<string>();
      let supplementTokensUsed = 0;
      for (const id of supplementIds) {
        if (admittedSupplements.size >= supplementReserveCount) break;
        const cost = questionTokens.get(id)!;
        if (supplementTokensUsed + cost > supplementReserveTokens) continue;
        if (admit(id)) {
          admittedSupplements.add(id);
          supplementTokensUsed += cost;
        }
      }
      for (const id of entityIds) admit(id);
      for (const id of supplementIds) {
        if (!admittedSupplements.has(id)) admit(id);
      }
    }
    if (
      !catalog.length ||
      !judgmentRequestFits(makeRequest(catalog), judgmentHooks?.target, requestLimit, longContext)
    )
      return abandoned(`${errorPrefix}_INPUT_BUDGET`);
    try {
      const result = await executeJudgment(
        makeRequest(catalog),
        inputHash,
        policy.judgment.maxInputTokens,
        {
          signal: hooks.signal,
          onAttemptStart: hooks.onAttemptStart,
          onAttemptFinish: hooks.onAttemptFinish,
          ...judgmentHooks,
          onStarted: () => {
            usage.modelCalls++;
          },
        }
      );
      for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
        usage[key] =
          usage[key] === null || result.usage[key] === null
            ? null
            : usage[key]! + result.usage[key]!;
      if (hooks.signal.aborted) return { ...base, model, error: `${errorPrefix}_CANCELLED` };
      const ranked = catalog
        .map((entry, index) => ({ entry, probability: result.scores[`entry_${index}`]!, index }))
        .sort((a, b) => b.probability - a.probability || a.index - b.index);
      const selected: string[] = [],
        omitted: LoreSelectionEntry['omitted'] = [...base.omitted];
      const supplements: string[] = [];
      const admitSupplement = createNativeJevBudget(target.snapshot.narrative);
      const actualRetained = target.snapshot.loreContext?.entries ?? [];
      const actualRetainedTokens = actualRetained.reduce(
        (sum, entry) => sum + countTextTokens(entry.text),
        0
      );
      const writerTokenLimit = Math.min(
        entryTokenLimit,
        Math.max(0, policy.maxRetainedTokens - actualRetainedTokens)
      );
      const writerMaxEntries = Math.min(
        payload.maxEntries,
        Math.max(0, policy.maxRetainedEntries - actualRetained.length)
      );
      let selectedTokens = 0,
        retainedCount = 0,
        entityTokens = 0,
        entityCount = 0;
      for (const { entry, probability } of ranked) {
        if (probability < policy.judgment.threshold) {
          omitted.push({ id: entry.id, reason: 'irrelevant' });
          continue;
        }
        if (entry.supplement) {
          if (admitSupplement(entry.supplement)) supplements.push(entry.id);
          else omitted.push({ id: entry.id, reason: 'budget' });
          continue;
        }
        const tokens = textTokens.get(entry.id)!;
        if (
          entry.writerLoaded ||
          selectedTokens + tokens > writerTokenLimit ||
          retainedCount + entry.parts.length > writerMaxEntries ||
          (entry.entity &&
            (tokens > ENTITY_PREFETCH.maxEntryTokens ||
              entityCount >= ENTITY_PREFETCH.maxEntries ||
              entityTokens + tokens > ENTITY_PREFETCH.maxTokens))
        ) {
          omitted.push({ id: entry.id, reason: 'budget' });
          continue;
        }
        selected.push(entry.id);
        selectedTokens += tokens;
        retainedCount += entry.parts.length;
        if (entry.entity) {
          entityCount++;
          entityTokens += tokens;
        }
      }
      return {
        ...base,
        model,
        // run-executor pops from the end and remeasures the complete writer prompt.
        selected: [...selected, ...supplements],
        omitted,
        coverage: { total: payload.catalog.length, evaluated: catalog.length },
        ...(catalog.length < eligible.length ? { partial: 'catalog' as const } : {}),
        judgment: {
          threshold: policy.judgment.threshold,
          maxSelectedTokens: policy.judgment.maxSelectedTokens,
          selectedTokens,
          scores: ranked.map(({ entry, probability }) => ({ id: entry.id, probability })),
          attemptId: result.attemptId,
        },
      };
    } catch (error) {
      if (error instanceof JudgmentError && error.usage)
        for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
          usage[key] =
            usage[key] === null || error.usage[key] === null
              ? null
              : usage[key]! + error.usage[key]!;
      return {
        ...base,
        model,
        error: error instanceof JudgmentError ? error.code : `${errorPrefix}_EXECUTION_FAILED`,
      };
    }
  }
}

async function hasJudgmentCredential(judgment?: LoreJudgmentHooks): Promise<boolean> {
  const target = judgment?.target;
  try {
    const key = await (
      judgment?.credential ??
      (() => (!target || target.provider === 'typesafe' ? process.env.TYPESAFE_API_KEY : undefined))
    )();
    return Boolean(key && !/[\r\n]/u.test(key));
  } catch {
    return false;
  }
}

export async function prepareLoreSelection(
  snapshot: RunSnapshot,
  hooks: MainHooks,
  options: {
    reserveCalls: number;
    judgment?: LoreJudgmentHooks;
  }
): Promise<{ snapshot: RunSnapshot; usage: Usage }> {
  const usage = emptyUsage();
  if (!loreSelectionPending(snapshot)) return { snapshot, usage };
  const entries: LoreSelectionEntry[] = [];
  const targets = loreSelectionTargets(snapshot);
  const keywordTargets = targets.filter(
    (target) => target.package.loreActivation?.mode === 'risu-keyword'
  );
  let modelTargets = targets.filter(
    (target) => target.package.loreActivation?.mode !== 'risu-keyword'
  );
  if (
    modelTargets.some((target) => target.nativeWork) &&
    !(await hasJudgmentCredential(options.judgment))
  ) {
    modelTargets = modelTargets.filter((target) => !target.nativeWork);
  }
  for (const target of keywordTargets) entries.push(selectByRisuKeyword(target));
  if (modelTargets.length === 0) {
    return {
      snapshot: { ...snapshot, loreSelection: { version: 1, entries } },
      usage,
    };
  }
  const packages = compiledPackages(snapshot, 'main');
  const prepared = modelTargets.map((target) => ({
    target,
    inputs: selectionInputs(target, packages),
  }));
  const activeIndices: number[] = [];
  const modelEntries = new Array<LoreSelectionEntry>(prepared.length);
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i]!;
    if (targetHasEligibleCandidates(item.inputs)) {
      activeIndices.push(i);
    } else {
      // Settle empty or all-over-budget targets locally without triggering JEV or inheriting batch errors.
      modelEntries[i] = await selectOne(
        item.target,
        hooks,
        usage,
        options.reserveCalls,
        options.judgment,
        item.inputs
      );
    }
  }
  if (activeIndices.length > 1) {
    const activePrepared = activeIndices.map((idx) => prepared[idx]!);
    const batch = batchJudgmentInputs(
      activePrepared.map((item) => item.target),
      activePrepared.map((item) => item.inputs)
    );
    const selected = await selectOne(
      activePrepared[0]!.target,
      hooks,
      usage,
      options.reserveCalls,
      options.judgment,
      batch.input
    );
    for (const [owner, original] of batch.originals.entries()) {
      const selectedIds = selected.selected.flatMap((id) => {
        const mapped = batch.mapping.get(id);
        return mapped?.owner === owner ? [mapped.entry.id] : [];
      });
      modelEntries[activeIndices[owner]!] = {
        ...selected,
        key: original.key,
        inputHash: original.inputHash,
        selected: selectedIds,
        coverage: {
          total: original.payload.catalog.length,
          evaluated:
            selected.judgment?.scores.filter(
              (score) => batch.mapping.get(score.id)?.owner === owner
            ).length ?? 0,
        },
        omitted: selected.omitted.flatMap((omission) => {
          const mapped = batch.mapping.get(omission.id);
          return mapped?.owner === owner ? [{ ...omission, id: mapped.entry.id }] : [];
        }),
        ...(selected.judgment
          ? {
              judgment: {
                ...selected.judgment,
                selectedTokens: original.payload.catalog
                  .filter((entry) => selectedIds.includes(entry.id))
                  .reduce((sum, entry) => sum + selectedLoreTokens(entry), 0),
                scores: selected.judgment.scores.flatMap((score) => {
                  const mapped = batch.mapping.get(score.id);
                  return mapped?.owner === owner ? [{ ...score, id: mapped.entry.id }] : [];
                }),
              },
            }
          : {}),
      };
    }
  } else if (activeIndices.length === 1) {
    const idx = activeIndices[0]!;
    const { target, inputs } = prepared[idx]!;
    const judgment = target.nativeWork
      ? {
          ...options.judgment,
          timeoutMs: Math.min(options.judgment?.timeoutMs ?? Infinity, NATIVE_PREFETCH_TIMEOUT_MS),
        }
      : options.judgment;
    modelEntries[idx] = await selectOne(
      target,
      hooks,
      usage,
      options.reserveCalls,
      judgment,
      inputs
    );
  }
  entries.push(...modelEntries);
  return { snapshot: { ...snapshot, loreSelection: { version: 1, entries } }, usage };
}
