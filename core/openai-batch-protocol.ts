import { ChatDecoder, encodeChat } from './openai-chat-protocol.js';
import {
  encodeResponses,
  openAIProtocol,
  OpenAIProtocolError,
  type OpenAITurn,
  ResponsesDecoder,
} from './openai-protocol.js';
import type { OpenAIProtocol } from './product.js';
import type { Json, ProviderRequest, ProviderResult } from './transport.js';

const { object } = openAIProtocol;

// Apply these exclusions after merging provider options. The JSONL line is a
// synchronous, non-streamed request. The outer batch controls scheduling.
export function encodeOpenAIBatch(request: ProviderRequest, protocol: OpenAIProtocol) {
  const responses = protocol === 'openai-responses-v1';
  const encoded = responses ? encodeResponses(request) : encodeChat(request, protocol);
  const body = encoded.body as Record<string, Json>;
  for (const key of [
    'stream',
    'stream_options',
    'service_tier',
    'background',
    'background_options',
  ])
    delete body[key];
  return { ...encoded, body, path: responses ? '/v1/responses' : '/v1/chat/completions' };
}

export function decodeOpenAIBatchBody(
  body: Record<string, Json>,
  context: OpenAITurn
): ProviderResult {
  if (context.version === 'openai-responses-turn-v2') {
    if (!['completed', 'incomplete', 'failed'].includes(String(body.status)))
      throw new OpenAIProtocolError('OPENAI_BATCH_INVALID_RESULT');
    const decoder = new ResponsesDecoder(context);
    decoder.accept({ type: 'response.' + body.status, response: body });
    return decoder.finish();
  }
  // A complete Chat message has positional tool calls. Re-use the streaming
  // decoder's validation, aliases, usage, and continuation state.
  const choices = body.choices;
  if (
    !Array.isArray(choices) ||
    choices.length !== 1 ||
    !object(choices[0]) ||
    !object(choices[0].message)
  )
    throw new OpenAIProtocolError('OPENAI_BATCH_INVALID_RESULT');
  const { message, ...choice } = choices[0];
  const delta = { ...message };
  // Strip response-only fields that OpenAI Chat Completions rejects if echoed
  // back in assistant messages on subsequent tool-call rounds.
  delete delta.annotations;
  delete delta.audio;
  if (delta.function_call === null) delete delta.function_call;
  if (Array.isArray(delta.tool_calls))
    delta.tool_calls = delta.tool_calls.map((call, index) => {
      if (!object(call)) throw new OpenAIProtocolError('INVALID_TOOL_CALLS');
      return { ...call, index };
    });
  const decoder = new ChatDecoder(context);
  decoder.accept({ ...body, choices: [{ ...choice, index: choice.index ?? 0, delta }] });
  decoder.accept('[DONE]');
  return decoder.finish();
}
