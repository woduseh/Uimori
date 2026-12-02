import type { ContextBudget } from '../../core/context-budget.js';
import { countTextTokens } from '../../core/text-tokens.js';
import type { Json, ProviderResult } from '../../core/transport.js';
import type { ToolEvent } from '../../core/types.js';
import { agentToolTraits } from './agent-tools.js';
import { fitsModelInput } from './helper-read-fit.js';

const MAX_EXACT_HELPER_READ_TOKENS = 4_000;
const MAX_HOT_HELPER_READ_TOKENS = 48_000;
const MAX_SINGLE_HOT_HELPER_READ_TOKENS = 32_000;

export const asJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

export function helperToolEvent(
  call: ProviderResult['toolCalls'][number],
  result: unknown,
  denied: boolean,
  errorKind?: ToolEvent['errorKind']
): ToolEvent {
  return {
    callId: call.id,
    name: call.name,
    args: call.arguments,
    result,
    denied,
    ...(errorKind ? { errorKind } : {}),
  };
}

export function fitsHelperRead(_name: string, event: ToolEvent, budget: ContextBudget) {
  return fitsModelInput(event, budget);
}

export function helperRead(event: ToolEvent) {
  return !event.denied && !event.errorKind && agentToolTraits(event.name, event.args).readOnly;
}

type ReadPage = { key: 'limit' | 'textLimit'; current: number; cap: number };

const page = (key: ReadPage['key'], current: number, cap: number): ReadPage => ({
  key,
  current,
  cap,
});

function readPages(name: string, args: Record<string, unknown>): ReadPage[] {
  const action = args.action;
  switch (name) {
    case 'resource_read':
      if (args.kind === 'image') return action === 'list' ? [page('limit', 10, 5)] : [];
      if (action === 'list' || action === 'guide') return [];
      return [page('limit', 20, 5), page('textLimit', 4000, 1000)];
    case 'story_edit':
      if (action === 'read' || action === 'versions') return [page('limit', 6000, 2000)];
      if (action === 'search') return [page('limit', 10, 5)];
      if (action === 'lore') return [page('limit', 50, 10)];
      return [];
    case 'outline_manage':
      return args.mode === 'detail' && (args.section ?? 'intent') === 'intent'
        ? [page('limit', 6000, 2000)]
        : [page('limit', 20, 10)];
    case 'db_query':
      return [page('limit', 50, 10)];
    case 'chat_manage':
      if (action === 'list') return [page('limit', 20, 5)];
      if (action === 'read') return [page('limit', 50, 10)];
      if (action === 'preview')
        return args.message === undefined
          ? [page('limit', 20, 5)]
          : [page('textLimit', 64_000, 4000)];
      return [];
    case 'context_notes':
      if (action !== 'variables_read') return [];
      return args.name === undefined ? [page('limit', 50, 10)] : [page('textLimit', 64_000, 4000)];
    case 'code_check':
      if (action === 'diagnose') return [page('limit', 50, 10)];
      if (action === 'references' || action === 'preset_validate') return [page('limit', 20, 5)];
      if (action === 'preview') return [page('limit', 8000, 2000)];
      return [];
    case 'illustration_manage':
      if (action === 'cuts_list' || action === 'scene_read') return [page('limit', 20, 5)];
      if (action === 'images_list') return [page('limit', 10, 5)];
      return [];
    case 'guide_read':
      return args.name === undefined ? [] : [page('limit', 8000, 2000)];
    case 'task_control':
      return action === 'list' ? [page('limit', 10, 5)] : [];
    default:
      return [];
  }
}

export function smallerHelperRead(
  name: string,
  args: Record<string, unknown>,
  chatId: string | undefined
): { name: string; arguments: Record<string, unknown> } | undefined {
  if (name === 'resource_read' && Array.isArray(args.items)) {
    return {
      name,
      arguments: {
        items: args.items.map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? { ...item, limit: 1, textLimit: 1000 }
            : item
        ),
      },
    };
  }
  const pages = readPages(name, args);
  if (!pages.length) return undefined;
  const smaller: Record<string, unknown> = {
    ...args,
    ...(chatId && agentToolTraits(name, args).chatScoped ? { chatId } : {}),
    ...(name === 'db_query' ? { maxCellChars: 500 } : {}),
  };
  for (const { key, current, cap } of pages) {
    const requested = Number(args[key] ?? current);
    smaller[key] = Math.max(1, Math.min(cap, Math.floor(requested / 2)));
  }
  return { name, arguments: smaller };
}

export type HelperReadReference = {
  callId?: string;
  name: string;
  args: ToolEvent['args'];
  returned?: Json;
  hot?: true;
};

const READ_METADATA_VALUES = new Set([
  'contentId',
  'imageId',
  'width',
  'height',
  'frames',
  'mime',
  'id',
  'revision',
  'currentRevision',
  'requestIndex',
  'hash',
  'sourceHash',
  'contentHash',
  'reference',
  'field',
  'scope',
  'origin',
  'kind',
  'role',
  'title',
  'category',
  'sourceKind',
  'sceneNumber',
  'chatId',
  'headRevision',
  'headHash',
  'numbering',
  'atRevision',
  'atHash',
  'author',
  'start',
  'end',
  'unit',
  'offset',
  'textOffset',
  'limit',
  'total',
  'totalLength',
  'totalChars',
  'nextOffset',
  'nextIndex',
  'complete',
  'wholeField',
  'receiptId',
  'committed',
  'tool',
  'callId',
  'createdAt',
  'inspectedDocuments',
  'line',
  'truncatedCells',
  'fileHash',
  'entryId',
  'path',
  'target',
  'error',
  'status',
  'type',
  'exists',
  'count',
  'length',
  'nextCursor',
  'remaining',
  'truncated',
  'outputFile',
  'exitCode',
  'signal',
  'timedOut',
  'rangeSemantics',
  'activeRevision',
  'workspaceRevision',
  'checkpointId',
  'version',
  'expectedVersion',
  'mode',
  'nodeId',
  'parentId',
  'depth',
  'section',
  'scopeTotal',
  'returned',
  'excludedByDepth',
  'scopeResources',
  'nodeRef',
  'resourceCount',
  'intentCodePoints',
  'childCount',
  'previewTruncated',
  'sourceRevision',
  'available',
  'changedSinceTaskStart',
  'unavailableReason',
  'totalDiagnostics',
  'comparedWithPrevious',
  'toggleDeclarations',
  'selectedValues',
  'optionChanges',
  'cbsSyntax',
  'cbsComparisons',
  'variables',
]);

const READ_METADATA_GROUPS = new Set([
  'viewedImages',
  'images',
  'transmission',
  'ref',
  'read',
  'metadata',
  'matchRange',
  'importedOrigin',
  'fields',
  'source',
  'sceneScope',
  'range',
  'keptRanges',
  'excludedRanges',
  'continuation',
  'items',
  'contents',
  'prompts',
  'folders',
  'results',
  'result',
  'block',
  'checkpoint',
  'compacted',
  'retained',
  'attachments',
  'lore',
  'nodes',
  'workspace',
  'chat',
  'regions',
  'node',
  'coverage',
  'committedEffects',
  'scope',
  'previewRange',
]);

export function helperReadMetadata(value: unknown): Json | undefined {
  if (value === null) return null;
  if (Array.isArray(value))
    return value.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const metadata = helperReadMetadata(item);
      return metadata === undefined ? [] : [metadata];
    });
  if (!value || typeof value !== 'object')
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? value
      : undefined;
  const metadata: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      key === 'nextRead' &&
      item &&
      typeof item === 'object' &&
      countTextTokens(JSON.stringify(item)) <= 1000
    ) {
      metadata[key] = asJson(item);
    } else if (
      key === 'content' &&
      ['metadata-and-previews', 'intent-range', 'source-references-only', 'metadata-only'].includes(
        String(item)
      )
    ) {
      metadata[key] = String(item);
    } else if (key === 'omittedBodyPaths' && item && typeof item === 'object') {
      const paths = Object.fromEntries(
        ['text', 'innerFormat', 'defaultText'].flatMap((field) => {
          const path = (item as Record<string, unknown>)[field];
          return typeof path === 'string' && path.length <= 1024 ? [[field, path]] : [];
        })
      );
      if (Object.keys(paths).length) metadata[key] = paths;
    } else if (READ_METADATA_VALUES.has(key) && (item === null || typeof item !== 'object')) {
      if (item !== undefined) metadata[key] = item as Json;
    } else if (READ_METADATA_GROUPS.has(key)) {
      const projected = helperReadMetadata(item);
      if (projected !== undefined) metadata[key] = projected;
    }
  }
  return Object.keys(metadata).length ? metadata : undefined;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length ? value : undefined;

function readTargetKeys(event: ToolEvent, scopeChatId?: string): string[] {
  const args = asRecord(event.args) ?? {};
  const chat = str(args.chatId) ?? scopeChatId ?? '*';
  if (event.name === 'resource_read') {
    if (args.source === 'editor') return ['editor'];
    if (Array.isArray(args.items)) {
      const keys: string[] = [];
      for (const raw of args.items) {
        const item = asRecord(raw);
        const id = str(item?.id);
        if (!id) continue;
        const kind = str(item?.kind);
        keys.push(`resource:*:${id}`);
        if (kind) keys.push(`resource:${kind}:${id}`);
      }
      return keys;
    }
    const id = str(args.id) ?? str(args.contentId);
    if (!id) return ['library:list'];
    const kind = str(args.kind);
    return kind ? [`resource:${kind}:${id}`, `resource:*:${id}`] : [`resource:*:${id}`];
  }
  if (event.name === 'code_check') {
    const id = str(args.id);
    return id ? [`resource:*:${id}`] : [];
  }
  if (event.name === 'story_edit' || event.name === 'story.read' || event.name === 'story.search') {
    const sourceId = str(args.sourceId);
    return sourceId ? [`scene:${chat}:${sourceId}`] : [`scenes:${chat}`];
  }
  if (event.name === 'outline_manage') return [`outline:${chat}`];
  if (event.name === 'context_notes') return [`notes:${chat}`];
  if (event.name === 'chat_manage') return [`chat:${chat}`];
  if (event.name === 'settings_manage') return ['settings'];
  if (event.name === 'illustration_manage') return [`illustration:${chat}`];
  if (event.name === 'db_query') return ['db_live'];
  return [];
}

function mutationTargetKeys(event: ToolEvent, scopeChatId?: string): string[] {
  if (helperRead(event) || event.denied || event.errorKind) return [];
  const args = asRecord(event.args) ?? {};
  const chat = str(args.chatId) ?? scopeChatId ?? '*';
  const keys = ['db_live'];
  if (event.name === 'resource_patch' || event.name === 'resource_save') {
    if (Array.isArray(args.items)) {
      for (const raw of args.items) {
        const item = asRecord(raw);
        const id = str(item?.id);
        if (!id) continue;
        const kind = str(item?.kind);
        keys.push(`resource:*:${id}`);
        if (kind) keys.push(`resource:${kind}:${id}`);
      }
    }
    const id = str(args.id) ?? str(args.sourceId) ?? str(args.contentId);
    if (id) {
      const kind = str(args.kind);
      keys.push(`resource:*:${id}`);
      if (kind) keys.push(`resource:${kind}:${id}`);
    }
    keys.push('library:list');
    return keys;
  }
  if (event.name === 'story_edit') {
    keys.push(`scenes:${chat}`);
    const sourceId = str(args.sourceId);
    if (sourceId) keys.push(`scene:${chat}:${sourceId}`);
    if (Array.isArray(args.items)) {
      for (const raw of args.items) {
        const item = asRecord(raw);
        const itemSourceId = str(item?.sourceId);
        if (itemSourceId) keys.push(`scene:${chat}:${itemSourceId}`);
      }
    }
    if (args.action === 'bulk_replace_apply') keys.push(`scene:${chat}:*`);
    return keys;
  }
  if (event.name === 'outline_manage') {
    keys.push(`outline:${chat}`);
    return keys;
  }
  if (event.name === 'context_notes') {
    keys.push(`notes:${chat}`);
    return keys;
  }
  if (event.name === 'chat_manage') {
    keys.push(`chat:${chat}`, `scenes:${chat}`, `scene:${chat}:*`);
    return keys;
  }
  if (event.name === 'settings_manage') {
    keys.push('settings');
    return keys;
  }
  if (event.name === 'illustration_manage') {
    keys.push(`illustration:${chat}`);
    return keys;
  }
  return keys;
}

function targetOverlaps(readKey: string, mutationKey: string): boolean {
  if (readKey === mutationKey) return true;
  if (mutationKey.endsWith(':*') && readKey.startsWith(mutationKey.slice(0, -1))) return true;
  return false;
}

export function demotedHotEvents(previous: HelperReadReference[]): ToolEvent[] {
  return previous.flatMap((item, index) =>
    item.hot && item.returned !== undefined
      ? [
          {
            callId: item.callId ?? `prior-hot:${index}`,
            name: item.name,
            args: structuredClone(item.args),
            result: structuredClone(item.returned),
            denied: false,
          },
        ]
      : []
  );
}

export type CompletedReadReferenceOptions = {
  hotBudgetTokens?: number;
  scopeChatId?: string;
  forceHotCallIds?: ReadonlySet<string>;
};

export function completedReadReferences(
  previous: HelperReadReference[],
  events: ToolEvent[],
  options: CompletedReadReferenceOptions = {}
): HelperReadReference[] {
  const demotedPrevious = previous.map((item): HelperReadReference => {
    if (!item.hot) return item;
    const metadata =
      item.returned && typeof item.returned === 'object'
        ? helperReadMetadata(item.returned)
        : undefined;
    return {
      name: item.name,
      args: structuredClone(item.args),
      ...(metadata !== undefined ? { returned: metadata } : {}),
    };
  });

  const hotCallIds = new Set<string>();
  if (options.forceHotCallIds !== undefined) {
    for (const event of events) {
      if (helperRead(event) && options.forceHotCallIds.has(event.callId))
        hotCallIds.add(event.callId);
    }
  } else {
    const hotBudget = options.hotBudgetTokens ?? MAX_HOT_HELPER_READ_TOKENS;
    if (hotBudget > 0) {
      const staleIndices = new Set<number>();
      const seenMutationKeys: string[] = [];
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]!;
        if (helperRead(event)) {
          const readKeys = readTargetKeys(event, options.scopeChatId);
          if (readKeys.some((rk) => seenMutationKeys.some((mk) => targetOverlaps(rk, mk)))) {
            staleIndices.add(i);
          }
        } else {
          seenMutationKeys.push(...mutationTargetKeys(event, options.scopeChatId));
        }
      }

      let usedHotTokens = 0;
      const singleCap = Math.min(MAX_SINGLE_HOT_HELPER_READ_TOKENS, hotBudget);
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]!;
        if (!helperRead(event) || staleIndices.has(i)) continue;
        if (!event.result || typeof event.result !== 'object') continue;
        const tokens = countTextTokens(JSON.stringify(event.result));
        const exactSmallResource =
          event.name === 'resource_read' &&
          (typeof event.args.path === 'string' ||
            Array.isArray(event.args.paths) ||
            Array.isArray(event.args.items)) &&
          tokens <= MAX_EXACT_HELPER_READ_TOKENS;
        if ((tokens <= singleCap || exactSmallResource) && usedHotTokens + tokens <= hotBudget) {
          hotCallIds.add(event.callId);
          usedHotTokens += tokens;
        }
      }
    }
  }

  const references = events.filter(helperRead).map((event): HelperReadReference => {
    const isHot = hotCallIds.has(event.callId);
    const returned =
      event.result && typeof event.result === 'object'
        ? isHot
          ? asJson(event.result)
          : helperReadMetadata(event.result)
        : undefined;
    return {
      ...(isHot ? { callId: event.callId, hot: true as const } : {}),
      name: event.name,
      args: structuredClone(event.args),
      ...(returned !== undefined ? { returned } : {}),
    };
  });
  return Array.from(
    new Map(
      [...demotedPrevious, ...references].map((item) => [
        JSON.stringify([item.name, item.args]),
        item,
      ])
    ).values()
  );
}
