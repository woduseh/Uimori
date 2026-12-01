import type { ContextBudget } from '../../core/context-budget.js';
import { countTextTokens } from '../../core/text-tokens.js';
import type { Json, ProviderResult } from '../../core/transport.js';
import type { ToolEvent } from '../../core/types.js';
import { agentToolTraits } from './agent-tools.js';
import { fitsModelInput } from './helper-read-fit.js';

const MAX_EXACT_HELPER_READ_TOKENS = 2_000;
const IN_TURN_EVICT_KEEP_RECENT = 6;
const IN_TURN_EVICT_MAX_TOKENS = 1_200;
const IN_TURN_EVICT_MIN_CHARS = 2_400;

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

export function smallerHelperRead(
  name: string,
  args: Record<string, unknown>,
  chatId: string | undefined
) {
  const withChat = chatId ? { chatId } : {};
  if (name === 'resource_read') {
    if (Array.isArray(args.items)) {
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
    return {
      name,
      arguments: {
        ...args,
        limit: Math.max(1, Math.min(5, Math.floor(Number(args.limit ?? 20) / 2))),
        textLimit: Math.max(1, Math.min(1000, Math.floor(Number(args.textLimit ?? 4000) / 2))),
      },
    };
  }
  if (name === 'story_edit') {
    return {
      name,
      arguments: {
        ...args,
        ...withChat,
        limit: Math.max(1, Math.min(2000, Math.floor(Number(args.limit ?? 6000) / 2))),
      },
    };
  }
  if (name === 'outline_manage') {
    return {
      name,
      arguments: {
        ...args,
        ...withChat,
        limit: Math.max(1, Math.min(2000, Math.floor(Number(args.limit ?? 4000) / 2))),
      },
    };
  }
  if (name === 'db_query') {
    return {
      name,
      arguments: {
        ...args,
        limit: Math.max(1, Math.min(10, Math.floor(Number(args.limit ?? 50) / 2))),
        maxCellChars: 500,
      },
    };
  }
  return {
    name,
    arguments: {
      ...args,
      ...withChat,
      limit: Math.max(1, Math.min(5, Math.floor(Number(args.limit ?? 20) / 2))),
    },
  };
}

export type HelperReadReference = { name: string; args: ToolEvent['args']; returned?: Json };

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

export function completedReadReferences(previous: HelperReadReference[], events: ToolEvent[]) {
  const references = events.filter(helperRead).map((event): HelperReadReference => {
    const exact =
      event.name === 'resource_read' &&
      (typeof event.args.path === 'string' ||
        Array.isArray(event.args.paths) ||
        Array.isArray(event.args.items));
    const returned =
      event.result && typeof event.result === 'object'
        ? exact && countTextTokens(JSON.stringify(event.result)) <= MAX_EXACT_HELPER_READ_TOKENS
          ? asJson(event.result)
          : helperReadMetadata(event.result)
        : undefined;
    return {
      name: event.name,
      args: structuredClone(event.args),
      ...(returned !== undefined ? { returned } : {}),
    };
  });
  return Array.from(
    new Map(
      [...previous, ...references].map((item) => [JSON.stringify([item.name, item.args]), item])
    ).values()
  );
}

export function evictStaleInTurnReads(
  events: readonly ToolEvent[],
  options: { keepRecent?: number; maxTokens?: number } = {}
): ToolEvent[] {
  const keepRecent = options.keepRecent ?? IN_TURN_EVICT_KEEP_RECENT;
  const maxTokens = options.maxTokens ?? IN_TURN_EVICT_MAX_TOKENS;
  const cutoff = events.length - keepRecent;
  if (cutoff <= 0) return [...events];
  return events.map((event, index) => {
    if (index >= cutoff || !helperRead(event)) return event;
    if (event.result === undefined || event.result === null) return event;
    if (
      typeof event.result === 'object' &&
      !Array.isArray(event.result) &&
      (event.result as Record<string, unknown>).evictedRead === true
    ) {
      return event;
    }
    const serialized = JSON.stringify(event.result);
    if (!serialized || serialized.length <= IN_TURN_EVICT_MIN_CHARS) return event;
    const tokens = countTextTokens(serialized);
    if (tokens <= maxTokens) return event;
    return {
      ...event,
      result: {
        evictedRead: true,
        tool: event.name,
        originalTokens: tokens,
        metadata: helperReadMetadata(event.result) ?? null,
        hint: 'Large earlier read compacted to save context; re-read a narrower range if exact text is needed again.',
      },
    };
  });
}
