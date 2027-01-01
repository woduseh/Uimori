import {
  encodeResponses,
  OpenAIProtocolError,
  type OpenAITurn,
  ResponsesDecoder,
} from './openai-protocol.js';
import type { Json, ProviderRequest, ProviderResult } from './transport.js';

// Apply these exclusions after merging provider options. The JSONL line is a
// synchronous, non-streamed request. The outer batch controls scheduling.
export function encodeOpenAIBatch(request: ProviderRequest) {
  const encoded = encodeResponses(request);
  const body = encoded.body as Record<string, Json>;
  for (const key of [
    'stream',
    'stream_options',
    'service_tier',
    'background',
    'background_options',
  ])
    delete body[key];
  return { ...encoded, body };
}

export function decodeOpenAIBatchBody(
  body: Record<string, Json>,
  context: OpenAITurn
): ProviderResult {
  if (
    context.version !== 'openai-responses-turn-v2' ||
    !['completed', 'incomplete', 'failed'].includes(String(body.status))
  )
    throw new OpenAIProtocolError('OPENAI_BATCH_INVALID_RESULT');
  const decoder = new ResponsesDecoder(context);
  decoder.accept({ type: 'response.' + body.status, response: body });
  return decoder.finish();
}
