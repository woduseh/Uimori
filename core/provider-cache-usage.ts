export function providerCacheUsage(
  protocol: unknown,
  value: unknown
):
  | {
      readTokens: number | null;
      writeTokens: number | null;
      write5mTokens?: number | null;
      write1hTokens?: number | null;
    }
  | undefined {
  const record = (item: unknown): Record<string, unknown> =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? (item as Record<string, unknown>)
      : {};
  const token = (item: unknown): number | null =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ? item : null;
  const raw = record(value);
  if (protocol === 'deepseek-chat-v1')
    return { readTokens: token(raw.prompt_cache_hit_tokens), writeTokens: null };
  if (protocol === 'anthropic-messages-v1') {
    const creation = record(raw.cache_creation);
    return {
      readTokens: token(raw.cache_read_input_tokens),
      writeTokens: token(raw.cache_creation_input_tokens),
      write5mTokens: token(creation.ephemeral_5m_input_tokens),
      write1hTokens: token(creation.ephemeral_1h_input_tokens),
    };
  }
  if (protocol === 'openai-decisions-v1' || protocol === 'openai-compatible-decisions-v1')
    return { readTokens: token(record(raw.input_tokens_details).cached_tokens), writeTokens: null };
  if (protocol === 'openai-responses-v1') {
    const details = record(raw.input_tokens_details);
    return {
      readTokens: token(details.cached_tokens),
      writeTokens: token(details.cache_write_tokens),
    };
  }
  if (protocol === 'openai-chat-v1' || protocol === 'vercel-chat-v1')
    return {
      readTokens: token(record(raw.prompt_tokens_details).cached_tokens),
      writeTokens: token(
        protocol === 'vercel-chat-v1' && Object.hasOwn(raw, 'cache_creation_input_tokens')
          ? raw.cache_creation_input_tokens
          : record(raw.prompt_tokens_details).cache_write_tokens
      ),
    };
  if (protocol === 'vertex-gemini-v1' || protocol === 'google-gemini-v1') {
    if (Object.hasOwn(raw, 'total_cached_tokens') || Object.hasOwn(raw, 'total_input_tokens')) {
      return {
        readTokens:
          !Object.hasOwn(raw, 'total_cached_tokens') && token(raw.total_input_tokens) !== null
            ? 0
            : token(raw.total_cached_tokens),
        writeTokens: null,
      };
    }
    return {
      // https://protobuf.dev/programming-guides/json/#presence (2026-11-20): a field without
      // presence that holds its default value, such as an integer 0, is omitted from JSON.
      readTokens:
        !Object.hasOwn(raw, 'cachedContentTokenCount') && token(raw.promptTokenCount) !== null
          ? 0
          : token(raw.cachedContentTokenCount),
      writeTokens: null,
    };
  }
  return undefined;
}
