import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, ...args] = process.argv.slice(2);
if (args.includes('--version')) {
  console.log(mode === 'old' ? '2.1.247 (Claude Code)' : '2.1.345 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  assert.deepEqual(args, ['auth', 'status', '--json']);
  console.log(
    JSON.stringify({
      loggedIn: mode !== 'signed-out',
      email: 'hidden@example.com',
      subscriptionType: mode !== 'signed-out' ? 'max' : null,
      planTier: mode !== 'signed-out' ? 'max_5x' : null,
    })
  );
  process.exit(mode === 'signed-out' ? 1 : 0);
}

if (args.includes('--no-session-persistence')) {
  const rl = (await import('node:readline')).createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      const models =
        mode === 'no-init-models'
          ? []
          : [
              {
                value: 'default',
                resolvedModel: 'claude-opus-5-5',
                displayName: 'Default (recommended)',
                description: 'Opus 5.5 · For complex work and everyday tasks',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
              {
                value: 'opus',
                resolvedModel: 'claude-opus-5-5',
                displayName: 'Opus 5.5',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
              {
                value: 'claude-fable-5-2',
                resolvedModel: 'claude-fable-5-2',
                displayName: 'Fable 5.2',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
              {
                value: 'sonnet',
                resolvedModel: 'claude-sonnet-5-5',
                displayName: 'Sonnet 5.5',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
              {
                value: 'haiku',
                resolvedModel: 'claude-haiku-5-5',
                displayName: 'Haiku 5.5',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
              {
                value: 'claude-opus-4-6',
                resolvedModel: 'claude-opus-4-6',
                displayName: 'Opus 4.6',
                overflow: true,
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'max'],
              },
              {
                value: 'claude-haiku-4-5-20251001',
                resolvedModel: 'claude-haiku-4-5-20251001',
                displayName: 'Haiku 4.5',
                overflow: true,
              },
            ];
      console.log(
        JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: { models },
          },
        })
      );
      process.exit(0);
    }
  }
  process.exit(0);
}

const arg = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const sid = arg('--session-id') ?? arg('--resume');
const send = (record) => console.log(JSON.stringify({ session_id: sid, ...record }));
const stream = (event) => send({ type: 'stream_event', event });
const bearer = process.env.UIMORI_MCP_BEARER;
assert.ok(bearer && !args.join(' ').includes(bearer));
const server = JSON.parse(arg('--mcp-config')).mcpServers.uimori;
assert.equal(server.headers.Authorization, `Bearer \${UIMORI_MCP_BEARER}`);
const auth = `Bearer ${bearer}`;
const rpc = async (method, params = {}) => {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.ok(value.result);
  return value.result;
};

const transcript = join(process.env.HOME, `${sid}.txt`);
if (mode === 'resume-missing' && args.includes('--resume')) {
  send({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['No conversation found: ' + sid],
  });
  process.exit(1);
}
assert.equal(existsSync(transcript), args.includes('--resume'));
writeFileSync(transcript, 'mock session');
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw);
assert.equal(input.session_id, sid);
assert.equal(input.type, 'user');
const text = input.message.content[0].text;
send({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'uimori', status: 'connected' }] });
if (mode === 'error') {
  console.error('private cli diagnostics', bearer);
  send({
    type: 'assistant',
    error: 'authentication_failed',
    message: { content: [{ type: 'text', text: bearer }] },
  });
  send({ type: 'result', subtype: 'success', is_error: true, result: bearer });
  process.exit(1);
}
if (mode === 'incomplete') process.exit(0);

let result;
if (mode === 'mcp') {
  const tools = (await rpc('tools/list')).tools.map(({ name }) => name);
  assert.ok(tools.includes('resource_read') && !tools.includes('image_studio'));
  const call = JSON.parse(text.split('[/UIMORI_CONTEXT]').at(-1));
  const reply = await rpc('tools/call', call);
  result = JSON.stringify({
    resumed: args.includes('--resume'),
    error: !!reply.isError,
    content: reply.content[0].text,
  });
} else {
  const report = {
    args,
    home: process.env.HOME,
    config: process.env.CLAUDE_CONFIG_DIR,
    cwd: process.cwd(),
    ambientKeys: Object.keys(process.env).filter((key) =>
      /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_OAUTH_|UIMORI_ACCESS_)/u.test(key)
    ),
    input,
    instructions: readFileSync(arg('--append-system-prompt-file'), 'utf8'),
  };
  result = JSON.stringify(report);
}
stream({
  type: 'message_start',
  message: {
    model: 'sonnet-test',
    usage: { input_tokens: 15, cache_read_input_tokens: 20, cache_creation_input_tokens: 12 },
  },
});
stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '작업 중' } });
send({
  type: 'stream_event',
  parent_tool_use_id: 'other',
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '다른 실행' } },
});
if (mode !== 'result-only') {
  stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: result.slice(0, 4) } });
  stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: result.slice(4) } });
}
send({ type: 'assistant', message: { content: [{ type: 'text', text: result }] } });
stream({ type: 'message_delta', usage: { output_tokens: 3 } });
send({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result,
  modelUsage: { 'sonnet-test': { contextWindow: 200_000, inputTokens: 5000 } },
});
