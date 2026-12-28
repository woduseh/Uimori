import type { UsagePeriod } from '#contracts/operations';
import { AGENT_USAGE_SQL } from '../db/agent-usage.js';
import { usageAggregates, usageDateBounds } from '../providers/usage-report.js';
import type { Store } from '../store.js';

// Agent-only breakdown. Each row counts provider attempts, not tool calls.
// Pair cache reads with their own input counts; missing usage is not a miss.
export function writingUsage(store: Store, period: UsagePeriod) {
  const { after, until } = usageDateBounds(period, period.timeZone);
  return store.db
    .prepare(`
    WITH writing AS (
      SELECT *,
        typeof(input_tokens)='integer' AND typeof(cache_read_tokens)='integer'
          AND cache_read_tokens BETWEEN 0 AND input_tokens AS measured,
        CASE WHEN entity_only=1 THEN 'entity-only'
             WHEN entity_reads>0 THEN 'mixed'
             WHEN tool_calls>0 THEN 'other' END AS tool_round
      FROM (${AGENT_USAGE_SQL})
      WHERE is_synthetic=0 AND usage_kind='writing' AND started_at>=? AND started_at<?
    )
    SELECT connection_id AS connectionId, model_id AS modelId, execution_mode AS executionMode,
      service_tier AS serviceTier, writer_phase AS phase, entity_index_mode AS indexMode,
      tool_round AS toolRound, COUNT(DISTINCT run_id) AS linkedRuns, ${usageAggregates},
      SUM(reasoning_tokens) AS reasoningTokens, COUNT(reasoning_tokens) AS reasoningSamples,
      COUNT(*) FILTER (WHERE measured) AS cacheSamples,
      SUM(input_tokens) FILTER (WHERE measured) AS cacheSampleInputTokens,
      SUM(cache_read_tokens) FILTER (WHERE measured) AS cacheReadTokens,
      ROUND(1.0 * SUM(cache_read_tokens) FILTER (WHERE measured) /
        SUM(input_tokens) FILTER (WHERE measured), 5) AS cacheReadFraction,
      SUM(cache_write_tokens) AS cacheWriteTokens, COUNT(cache_write_tokens) AS cacheWriteSamples,
      SUM(entity_index_tokens) AS indexTokens, SUM(turn_frame_tokens) AS turnFrameTokens,
      COUNT(turn_frame_tokens) AS turnFrameSamples,
      SUM(tool_calls) AS toolCalls, SUM(denied_tools) AS deniedTools,
      SUM(knowledge_searches) AS knowledgeSearches, SUM(knowledge_reads) AS knowledgeReads,
      SUM(entity_reads) AS entityReads, SUM(entity_items) AS entityItems,
      SUM(entity_result_tokens) AS entityResultTokens,
      ROUND(AVG(first_text_ms)) AS avgFirstTextMs, COUNT(first_text_ms) AS firstTextSamples,
      ROUND(AVG(elapsed_ms)) AS avgElapsedMs, COUNT(elapsed_ms) AS elapsedSamples
    FROM writing
    GROUP BY connection_id,model_id,execution_mode,service_tier,writer_phase,entity_index_mode,tool_round
    ORDER BY calls DESC,connection_id,model_id,execution_mode,service_tier,writer_phase,entity_index_mode,tool_round
  `)
    .all(after!, until!);
}
