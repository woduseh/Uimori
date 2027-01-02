import {
  excludedAssetGuidanceSet,
  isExcludedAssetGuidanceResource,
} from '../../core/bot-assets.js';
import { isNativeCreativeProgram } from '../../core/creative-preset.js';
import { compiledPackages } from '../../core/package-context.js';
import { isSemanticOriginPrompt, isSemanticProviderPrompt } from '../../core/provider-prompt.js';
import type { RequestLore } from '../../core/request-lore.js';
import { SEMANTIC_PROMPT_IR_VERSION } from '../../core/semantic-prompt-ir.js';
import type { Json, ProviderRequest, WireRecord } from '../../core/transport.js';
import type { RunSnapshot, ToolEvent } from '../../core/types.js';
import { roleResources } from '../../core/writer-tools.js';
import type { Store } from '../store.js';
import {
  serializeRisuLoreSources,
  type RisuContextSource,
} from '../../core/risu-context-source.js';
import {
  loreSelectionKey,
  loreSelectionLore,
  nativeWorkJevSupplements,
  nativeWorkSelectedLoreResources,
  projectLoreSelectionReceipt,
} from '../../core/lore-selection.js';

type LoreIdentity = {
  id: string;
  text?: string;
  title?: string;
  kind?: string;
  sourceKind?: string;
  risuSource?: RisuContextSource;
};
type PinnedSource = LoreIdentity & { text: string };
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);

function wireText(value: Json, result: string[] = []): string[] {
  if (typeof value === 'string') result.push(value);
  else if (Array.isArray(value)) for (const item of value) wireText(item, result);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) wireText(item, result);
  return result;
}

function hasLoreEntry(texts: readonly string[], item: PinnedSource): boolean {
  if (!item.risuSource?.entryId || !item.text.trim()) return false;
  const xml = serializeRisuLoreSources([item]);
  const start = xml.indexOf('<source ');
  const header = xml.slice(start, xml.indexOf('\n', start));
  const entry = xml.slice(xml.indexOf('<entry '), xml.lastIndexOf('</entry>') + '</entry>'.length);
  for (const encode of [(value: string) => value, escaped]) {
    const opening = encode(header),
      closing = encode('</source>'),
      body = encode(entry);
    for (const text of texts) {
      let at = text.indexOf(opening);
      while (at >= 0) {
        const end = text.indexOf(closing, at + opening.length);
        if (end >= 0 && text.slice(at, end).includes(body)) return true;
        at = text.indexOf(opening, at + opening.length);
      }
    }
  }
  return false;
}

export function requestLore(
  snapshot: RunSnapshot,
  request: ProviderRequest,
  wire: WireRecord,
  options: {
    pinned: readonly PinnedSource[];
    sourceOnly?: boolean;
    completedToolHistory?: readonly ToolEvent[];
  }
): RequestLore {
  if (options.sourceOnly) return { status: 'complete', entries: [] };
  const resources = new Map<string, LoreIdentity>();
  for (const item of [
    ...snapshot.resources.filter((entry) => entry.chatId === snapshot.chatId),
    ...roleResources(snapshot, request.role === 'translation' ? 'translation' : 'main'),
    ...options.pinned,
  ])
    resources.set(item.id, { ...resources.get(item.id), ...item });
  let texts: string[] | undefined;
  const evidence = () => (texts ??= [...wireText(wire.body), JSON.stringify(wire.body)]);
  const contains = (value: unknown) => {
    const text = JSON.stringify(value);
    if (text === undefined) return false;
    const encoded = escaped(text);
    return evidence().some((part) => part.includes(text) || part.includes(encoded));
  };
  const entries: RequestLore['entries'] = [];
  const selected = new Set<string>();
  const sourceKey = (contentId: string, role: string, entryId: string) =>
    JSON.stringify([contentId, role, entryId]);
  for (const attachment of snapshot.profile?.packageAttachments ?? []) {
    const pkg = snapshot.profile?.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    const chosen =
      snapshot.loreSelection &&
      projectLoreSelectionReceipt(snapshot.loreSelection, loreSelectionKey(attachment));
    if (!pkg || !chosen) continue;
    for (const lore of loreSelectionLore(pkg))
      if (chosen.has(lore.id)) selected.add(sourceKey(pkg.id, attachment.role, lore.id));
  }
  const add = (
    identity: LoreIdentity,
    via: RequestLore['entries'][number]['via'],
    delivery: () => RequestLore['entries'][number]['delivery']
  ) => {
    const resource = { ...resources.get(identity.id), ...identity };
    if (
      resource.kind !== 'lore' ||
      (resource.sourceKind &&
        resource.sourceKind !== 'lore' &&
        resource.sourceKind !== 'narrative-entity')
    )
      return;
    const source = resource.risuSource;
    const id = resource.id;
    const entry: RequestLore['entries'][number] = {
      id,
      title: source?.title ?? resource.title ?? id,
      ...(source
        ? {
            source: {
              contentId: source.contentId,
              ...(source.entryId ? { entryId: source.entryId } : {}),
              sourceName: source.sourceName,
            },
          }
        : {}),
      via,
      delivery: delivery(),
    };
    if (
      !entries.some(
        (item) => item.id === id && item.via === via && item.delivery === entry.delivery
      )
    )
      entries.push(entry);
  };
  const isSemantic =
    isSemanticProviderPrompt(request.prompt) ||
    isSemanticOriginPrompt(request.prompt) ||
    snapshot.promptCompilation?.compilerVersion === SEMANTIC_PROMPT_IR_VERSION;
  const hasSemanticLore = (item: PinnedSource): boolean => {
    if (!item.text.trim()) return false;
    if (item.risuSource?.entryId) return hasLoreEntry(evidence(), item);
    const raw = item.text.trim();
    const enc = escaped(raw);
    return evidence().some((part) => part.includes(raw) || part.includes(enc));
  };
  for (const item of options.pinned) {
    if (!item.text.trim()) continue;
    const source = item.risuSource;
    const via =
      source?.entryId &&
      selected.has(sourceKey(source.contentId, source.sourceRole, source.entryId))
        ? 'selected'
        : 'pinned';
    add(item, via, () =>
      contains(item) || (isSemantic ? hasSemanticLore(item) : hasLoreEntry(evidence(), item))
        ? 'full'
        : 'unverified'
    );
  }
  const dynamicIds = new Set<string>();
  if (request.role === 'main' && isSemantic) {
    const mainProgram = snapshot.profile?.promptPresets?.main?.program;
    const includePositionedLore = Boolean(mainProgram && isNativeCreativeProgram(mainProgram));
    for (const pkg of compiledPackages(snapshot, 'main')) {
      for (const item of pkg.selectedLore) {
        if ((!includePositionedLore && item.nativeRisuPosition) || !item.text.trim()) continue;
        if (dynamicIds.has(item.id) || options.pinned.some((pinned) => pinned.id === item.id))
          continue;
        const source = item.risuSource;
        const via =
          source?.entryId &&
          selected.has(sourceKey(source.contentId, source.sourceRole, source.entryId))
            ? 'selected'
            : 'retained';
        dynamicIds.add(item.id);
        add(
          {
            id: item.id,
            title: item.title,
            text: item.text,
            kind: 'lore',
            ...(source ? { risuSource: source } : {}),
          },
          via,
          () => (hasSemanticLore(item) ? 'full' : 'unverified')
        );
      }
    }
    for (const item of nativeWorkSelectedLoreResources(snapshot)) {
      if (!item.text.trim() || dynamicIds.has(item.id)) continue;
      if (options.pinned.some((pinned) => pinned.id === item.id)) continue;
      dynamicIds.add(item.id);
      add(
        {
          id: item.id,
          title: item.title,
          text: item.text,
          kind: 'lore',
        },
        'selected',
        () => (hasSemanticLore(item) ? 'full' : 'unverified')
      );
    }
    for (const id of snapshot.narrative?.loadedResourceIds ?? []) {
      if (!id.startsWith('doc:') || dynamicIds.has(id)) continue;
      if (options.pinned.some((pinned) => pinned.id === id)) continue;
      const resource = resources.get(id);
      const docText = resource?.text;
      if (!resource || !docText?.trim()) continue;
      dynamicIds.add(id);
      const docItem: PinnedSource = {
        id: resource.id,
        title: resource.title,
        text: docText,
        kind: 'lore',
      };
      add(docItem, 'selected', () =>
        hasSemanticLore(docItem) || contains(docItem) ? 'full' : 'unverified'
      );
    }
  } else if (request.role === 'main') {
    const nativeSelectedIds = new Set(
      nativeWorkSelectedLoreResources(snapshot).map((item) => item.id)
    );
    for (const message of request.prompt?.messages ?? []) {
      if (!message.id.startsWith('lore-reference:')) continue;
      for (const part of message.content) {
        if (part.type !== 'text') continue;
        const start = part.text.indexOf('\n[');
        if (start < 0) continue;
        let references: unknown;
        try {
          references = JSON.parse(part.text.slice(start + 1));
        } catch {
          continue;
        }
        for (const value of array(references)) {
          const reference = object(value);
          if (reference?.retention !== 'selection' || typeof reference.id !== 'string') continue;
          const source = object(reference.risuSource);
          const via =
            (source &&
              selected.has(
                sourceKey(
                  String(source.contentId),
                  String(source.sourceRole),
                  String(source.entryId)
                )
              )) ||
            nativeSelectedIds.has(reference.id)
              ? 'selected'
              : 'retained';
          dynamicIds.add(reference.id);
          add({ ...reference, kind: 'lore' } as LoreIdentity, via, () =>
            contains(reference) ? 'full' : 'unverified'
          );
        }
      }
    }
  }
  const excludedGuidance = isSemantic
    ? excludedAssetGuidanceSet(snapshot.settings)
    : new Set<string>();
  if (request.role === 'main')
    for (const retained of snapshot.loreContext?.entries ?? []) {
      if (
        dynamicIds.has(retained.id) ||
        options.pinned.some((item) => item.id === retained.id) ||
        (isSemantic &&
          (isExcludedAssetGuidanceResource(retained.id, excludedGuidance) || !retained.text.trim()))
      )
        continue;
      const { lastUsed: _lastUsed, ...sent } = retained;
      add(
        {
          id: retained.id,
          title: retained.title,
          kind: 'lore',
          ...(retained.risuSource ? { risuSource: retained.risuSource } : {}),
        },
        'retained',
        () => {
          if (isSemantic) {
            if (!hasSemanticLore(retained)) return 'unverified';
            if (retained.retention === 'selection') return 'full';
          } else if (!contains(sent)) {
            return 'unverified';
          }
          return retained.start === 0 && retained.text === resources.get(retained.id)?.text
            ? 'full'
            : 'excerpt';
        }
      );
    }
  const source = object(request.input.source);
  const sourceHistory = array(object(source?.completedToolHistory)?.events);
  const events = [
    ...array(request.input.results),
    ...(sourceHistory.length ? sourceHistory : (options.completedToolHistory ?? [])),
  ];
  for (const raw of events) {
    const event = object(raw),
      result = object(event?.result);
    if (!event || event.denied || !result) continue;
    if (result.kind === 'host-compacted-reads') {
      let delivery: 'summary' | 'unverified' | undefined;
      for (const rawReference of array(result.references)) {
        const reference = object(rawReference);
        if (reference?.name !== 'knowledge.read') continue;
        for (const item of array(object(reference.returned)?.items)) {
          const identity = object(object(item)?.source);
          if (typeof identity?.id !== 'string') continue;
          add(
            identity as LoreIdentity,
            'tool-result',
            () => (delivery ??= contains(result) ? 'summary' : 'unverified')
          );
        }
      }
      continue;
    }
    if (event.name !== 'knowledge.read' && event.name !== 'knowledge.search') continue;
    for (const rawItem of array(result.items)) {
      const item = object(rawItem);
      if (item?.denied) continue;
      const read = object(event.name === 'knowledge.read' ? item?.read : item?.match);
      const identity =
        object(read?.source) ?? (event.name === 'knowledge.search' ? item : undefined);
      if (!read || typeof identity?.id !== 'string' || typeof read.text !== 'string' || !read.text)
        continue;
      const range = object(read.range);
      add(identity as LoreIdentity, 'tool-result', () =>
        contains(read)
          ? range?.start === 0 && range.end === read.totalChars
            ? 'full'
            : 'excerpt'
          : 'unverified'
      );
    }
  }
  return {
    status: entries.some((item) => item.delivery === 'unverified') ? 'partial' : 'complete',
    ...selectionCoverage(snapshot, request),
    entries,
  };
}

function selectionCoverage(
  snapshot: RunSnapshot,
  request: ProviderRequest
): Pick<RequestLore, 'selection'> {
  const receipts = snapshot.loreSelection?.entries;
  if (request.role !== 'main' || !receipts?.length) return {};
  let total = 0,
    evaluated = 0,
    selected = 0,
    failed = 0;
  const work = snapshot.profile?.nativeWork;
  const nativeKey = work && loreSelectionKey({ id: work.id, revision: work.revision, role: 'bot' });
  let hasLoreReceipt = false;
  for (const receipt of receipts) {
    // The native receipt also covers optional turn cues. Report only lore here.
    const cues =
      receipt.key === nativeKey
        ? new Set(nativeWorkJevSupplements(snapshot).map((item) => item.id))
        : undefined;
    if (cues?.size && receipt.coverage.total === cues.size) continue;
    hasLoreReceipt = true;
    total += receipt.coverage.total - (cues?.size ?? 0);
    evaluated +=
      receipt.coverage.evaluated -
      (cues?.size
        ? (receipt.judgment?.scores.filter((score) => cues.has(score.id)).length ?? 0)
        : 0);
    if (receipt.error !== undefined) failed++;
    else
      selected += cues?.size
        ? receipt.selected.filter((id) => !cues.has(id)).length
        : receipt.selected.length;
  }
  if (!hasLoreReceipt) return {};
  return { selection: { total, evaluated, selected, ...(failed ? { failed } : {}) } };
}

export function sceneRequestLore(
  store: Store,
  sourceId: string
): { attemptId: string | null; lore: RequestLore | null } {
  const row = store.db
    .prepare(`SELECT a.id,json_extract(a.request,'$.requestLore') AS lore
    FROM sources s JOIN attempts a ON a.run_id=s.run_id
    WHERE s.id=? AND a.usage_kind='writing' AND a.job_id IS NULL ORDER BY a.rowid DESC LIMIT 1`)
    .get(sourceId) as { id: string; lore: string | null } | undefined;
  return { attemptId: row?.id ?? null, lore: row?.lore ? JSON.parse(row.lore) : null };
}
