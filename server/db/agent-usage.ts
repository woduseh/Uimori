// Keep the helper rollup and read-only SQL on the same per-attempt projection.
// Missing receipt fields stay NULL for old, inapplicable and detached calls.
export const AGENT_USAGE_SQL = `
  SELECT a.id,a.chat_id,a.run_id,a.job_id,a.role,a.model_id,a.status,a.input_tokens,a.output_tokens,
    a.cost_usd,a.estimate_status,a.estimated_usd,a.estimated_subtotal_usd,
    COALESCE(
      CASE WHEN a.cost_usd>=0 THEN a.cost_usd END,
      CASE WHEN a.estimate_status='estimated' AND a.estimated_usd>=0 THEN a.estimated_usd END,
      CASE WHEN a.estimate_status='partial' AND a.estimated_subtotal_usd>=0 THEN a.estimated_subtotal_usd END
    ) AS effective_usd,
    a.connection_id,
    a.usage_kind,
    a.started_at,
    COALESCE(json_extract(a.request,'$.executionMode'),'realtime') AS execution_mode,
    COALESCE(
      json_extract(a.raw_usage,'$.service_tier'),
      json_extract(a.raw_usage,'$.trafficType')
    ) AS service_tier,
    COALESCE(
      json_extract(a.raw_usage,'$.input_tokens_details.cached_tokens'),
      json_extract(a.raw_usage,'$.prompt_tokens_details.cached_tokens'),
      json_extract(a.raw_usage,'$.cache_read_input_tokens'),
      json_extract(a.raw_usage,'$.total_cached_tokens'),
      json_extract(a.raw_usage,'$.cachedContentTokenCount'),
      json_extract(a.raw_usage,'$.prompt_cache_hit_tokens'),
      CASE json_extract(a.raw_usage,'$.tokenUsageBasis')
        WHEN 'last' THEN json_extract(a.raw_usage,'$.tokenUsage.last.cachedInputTokens')
        ELSE json_extract(a.raw_usage,'$.tokenUsage.total.cachedInputTokens') END,
      CASE WHEN json_extract(a.request,'$.protocol') IN ('google-gemini-v1','vertex-gemini-v1')
        AND json_type(a.raw_usage,'$.total_cached_tokens') IS NULL
        AND json_type(a.raw_usage,'$.cachedContentTokenCount') IS NULL
        AND (json_type(a.raw_usage,'$.total_input_tokens')='integer'
          OR json_type(a.raw_usage,'$.promptTokenCount')='integer')
        THEN 0 END
    ) AS cache_read_tokens,
    COALESCE(
      json_extract(a.raw_usage,'$.input_tokens_details.cache_write_tokens'),
      json_extract(a.raw_usage,'$.prompt_tokens_details.cache_write_tokens'),
      json_extract(a.raw_usage,'$.cache_creation_input_tokens')
    ) AS cache_write_tokens,
    json_extract(a.response,'$.estimatedCost.notes') AS estimate_notes,
    a.is_synthetic,
    json_extract(a.request,'$.protocol') AS protocol,
    json_extract(a.response,'$.executionDiagnostic.elapsedMs') AS elapsed_ms,
    json_extract(a.response,'$.executionDiagnostic.firstTextMs') AS first_text_ms,
    COALESCE(
      json_extract(a.raw_usage,'$.output_tokens_details.reasoning_tokens'),
      json_extract(a.raw_usage,'$.output_tokens_details.thinking_tokens'),
      json_extract(a.raw_usage,'$.completion_tokens_details.reasoning_tokens'),
      json_extract(a.raw_usage,'$.total_thought_tokens'),
      json_extract(a.raw_usage,'$.thoughtsTokenCount'),
      CASE json_extract(a.raw_usage,'$.tokenUsageBasis')
        WHEN 'last' THEN json_extract(a.raw_usage,'$.tokenUsage.last.reasoningOutputTokens')
        ELSE json_extract(a.raw_usage,'$.tokenUsage.total.reasoningOutputTokens') END
    ) AS reasoning_tokens,
    json_extract(a.request,'$.requestContext.inputTokenLimit') AS input_token_limit,
    json_extract(a.request,'$.requestContext.estimatedInputTokens') AS estimated_input_tokens,
    json_extract(a.request,'$.requestReceipt.summary.coveredSources') AS summarized_scenes,
    json_extract(a.request,'$.requestReceipt.turnFrame.totalTokens') AS turn_frame_tokens,
    json_extract(a.request,'$.requestReceipt.turnFrame.sections.activeCast.tokens') AS active_cast_tokens,
    json_extract(a.request,'$.requestReceipt.turnFrame.counts.references') AS scene_references,
    json_extract(a.request,'$.requestReceipt.writer.phase') AS writer_phase,
    json_extract(a.request,'$.requestReceipt.writer.index.workId') AS work_id,
    json_extract(a.request,'$.requestReceipt.writer.index.workRevision') AS work_revision,
    json_extract(a.request,'$.requestReceipt.writer.index.mode') AS entity_index_mode,
    json_extract(a.request,'$.requestReceipt.writer.index.tokens') AS entity_index_tokens,
    json_extract(a.request,'$.requestReceipt.writer.index.entities') AS entity_count,
    json_extract(a.request,'$.requestReceipt.writer.index.indexed') AS indexed_entities,
    json_extract(a.request,'$.requestReceipt.writer.tools.calls') AS tool_calls,
    json_extract(a.request,'$.requestReceipt.writer.tools.denied') AS denied_tools,
    json_extract(a.request,'$.requestReceipt.writer.tools.searches') AS knowledge_searches,
    json_extract(a.request,'$.requestReceipt.writer.tools.reads') AS knowledge_reads,
    json_extract(a.request,'$.requestReceipt.writer.tools.entityReads') AS entity_reads,
    json_extract(a.request,'$.requestReceipt.writer.tools.entityItems') AS entity_items,
    json_extract(a.request,'$.requestReceipt.writer.tools.entityResultTokens') AS entity_result_tokens,
    json_extract(a.request,'$.requestReceipt.writer.tools.entityOnly') AS entity_only
  FROM attempts a
`;
