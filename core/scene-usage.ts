import type { RequestLore } from './request-lore.js';
import type { ContextBudget } from './context-budget.js';
import type { EntityIndexTelemetry, TurnFrameTelemetry } from './entity-projection.js';
import { providerCacheUsage } from './provider-cache-usage.js';
import type { TokenizerProfileId } from './tokenizer-profiles.js';

export type WriterUsage = {
  phase: 'initial' | 'tools' | 'retry';
  index?: EntityIndexTelemetry & { workId: string; workRevision: number };
  /** Only the preceding tool round, before any host compaction. */
  tools?: {
    calls: number;
    denied: number;
    searches: number;
    reads: number;
    entityReads: number;
    entityItems: number;
    /** o200k estimate of entire result JSON for each read returning at least one entity. */
    entityResultTokens: number;
    entityOnly: boolean;
  };
};

export type ContextReceipt = {
  version: 1;
  model: { modelId: string; title: string; presetId?: string };
  prompt: { id: string; revision: number; title: string } | null;
  persona: { id: string; revision: number; title: string | null; name: string | null } | null;
  summary: {
    status: 'included' | 'absent' | 'unverified';
    coveredSources: number;
  } | null;
  // Read-only telemetry from v1 attempts.
  storyGuide?: { status: 'included' | 'unverified' };
  turnFrame?: TurnFrameTelemetry;
  writer?: WriterUsage;
};

export type SceneCacheSummary = {
  readTokens: number | null;
  writeTokens: number | null;
  write5mTokens?: number | null;
  write1hTokens?: number | null;
  inputTokens?: number | null;
  writingCalls?: number;
  firstReadTokens?: number | null;
  firstInputTokens?: number | null;
};

export type SceneUsageDetail = {
  cache: SceneCacheSummary | null;
  lore: RequestLore | null;
};

export type SceneCacheAttemptInput = {
  protocol: string | null;
  inputTokens: number | null;
  rawUsage: unknown;
};

const validTokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function aggregateSceneCacheUsage(
  attempts: readonly SceneCacheAttemptInput[]
): SceneCacheSummary | null {
  if (!attempts.length) return null;
  const parsed = attempts.map((attempt) => ({
    cache: providerCacheUsage(attempt.protocol, attempt.rawUsage),
    inputTokens: validTokenCount(attempt.inputTokens),
  }));
  const withCache = parsed.filter(
    (item): item is { cache: NonNullable<typeof item.cache>; inputTokens: number | null } =>
      item.cache !== undefined &&
      (item.cache.readTokens !== null || item.cache.writeTokens !== null)
  );
  if (!withCache.length) {
    return attempts.length === 1 ? (parsed[0]!.cache ?? null) : null;
  }
  const readItems = withCache.filter((item) => item.cache.readTokens !== null);
  const writeItems = withCache.filter((item) => item.cache.writeTokens !== null);
  const readTokens = readItems.length
    ? readItems.reduce((sum, item) => sum + item.cache.readTokens!, 0)
    : null;
  const inputTokens =
    readItems.length &&
    readItems.every(
      (item) => item.inputTokens !== null && item.cache.readTokens! <= item.inputTokens
    )
      ? readItems.reduce((sum, item) => sum + item.inputTokens!, 0)
      : null;
  const writeTokens = writeItems.length
    ? writeItems.reduce((sum, item) => sum + item.cache.writeTokens!, 0)
    : null;
  const splitItems = withCache.filter(
    (item) => item.cache.write5mTokens !== undefined || item.cache.write1hTokens !== undefined
  );
  const split = splitItems.length
    ? {
        write5mTokens: splitItems.every((item) => item.cache.write5mTokens != null)
          ? splitItems.reduce((sum, item) => sum + item.cache.write5mTokens!, 0)
          : null,
        write1hTokens: splitItems.every((item) => item.cache.write1hTokens != null)
          ? splitItems.reduce((sum, item) => sum + item.cache.write1hTokens!, 0)
          : null,
      }
    : {};
  const writingCalls = readItems.length || withCache.length;
  const firstAttempt = parsed[0];
  const firstRead =
    attempts.length > 1 &&
    readItems.length > 1 &&
    firstAttempt?.cache &&
    firstAttempt.cache.readTokens !== null &&
    firstAttempt.inputTokens !== null &&
    firstAttempt.inputTokens > 0 &&
    firstAttempt.cache.readTokens <= firstAttempt.inputTokens
      ? {
          firstReadTokens: firstAttempt.cache.readTokens,
          firstInputTokens: firstAttempt.inputTokens,
        }
      : {};
  return {
    readTokens,
    writeTokens,
    ...split,
    inputTokens,
    writingCalls,
    ...firstRead,
  };
}

export const MAIN_CONTEXT_PARTS = [
  'prompt',
  'botDescription',
  'persona',
  'lore',
  'authorNote',
  'storyGuide', // Read-only telemetry from v1 attempts.
  'summary',
  'history',
  'request',
  'appInstructions',
  'tools',
  'toolResults',
  'other',
] as const;
export type MainContextPart = (typeof MAIN_CONTEXT_PARTS)[number];
export type MainContextParts = Partial<Record<MainContextPart, number>>;

export type RequestContext = {
  estimatedInputTokens: number;
  inputTokenLimit: number;
  parts?: MainContextParts;
  estimator?: ContextBudget['estimator'];
  tokenizer?: TokenizerProfileId;
  tokenizerFallback?: boolean;
};

export type SceneUsageReceipt = {
  attemptId?: string;
  inputTokens: number | null;
  outputTokens: number | null;
  inputScope?: 'request' | 'turn';
  context: RequestContext | null;
  receipt?: ContextReceipt | null;
};
