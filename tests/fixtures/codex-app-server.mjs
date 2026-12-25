import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
if (process.argv.includes('--version')) {
  process.stdout.write(
    'codex-cli ' + (process.env.UIMORI_CODEX_FIXTURE_VERSION ?? '0.180.0') + '\n'
  );
  process.exit(0);
}
if (process.env.UIMORI_CODEX_FIXTURE_ARGS_LOG) {
  appendFileSync(
    process.env.UIMORI_CODEX_FIXTURE_ARGS_LOG,
    JSON.stringify(process.argv.slice(2)) + '\n'
  );
}
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const mode = process.env.UIMORI_CODEX_FIXTURE_MODE ?? 'normal';
const input = createInterface({ input: process.stdin });
let initialized = false;
let clientInfo;
let nextThread = 0;
let nextTurn = 0;
let loggedOut = mode === 'logged-out';
let native;
let hasDynamicTools = false;
let resumed = false;
const held = [];
function nativeTool(index) {
  const { threadId, turnId } = native;
  const callId = 'call-' + index;
  const tool = index === 1 ? 'uimori_data_search' : 'uimori_app_call';
  const args = index === 1 ? { query: 'saved draft' } : { id: 'draft-1', value: 'revised' };
  const item = { type: 'dynamicToolCall', id: callId, tool, arguments: args, status: 'inProgress' };
  send({ method: 'item/started', params: { threadId, turnId, item } });
  const params = { threadId, turnId, callId, namespace: 'uimori', tool, arguments: args };
  if (mode === 'agent-wrong-thread') params.threadId = 'other-thread';
  if (mode === 'agent-wrong-turn') params.turnId = 'other-turn';
  if (mode === 'agent-unknown-tool') params.tool = 'shell';
  if (mode === 'agent-wrong-namespace') params.namespace = 'functions';
  send({ id: 'tool-' + index, method: 'item/tool/call', params });
  if (mode === 'agent-duplicate') send({ id: 'tool-duplicate', method: 'item/tool/call', params });
}
function nativeResponse(request) {
  const { threadId, turnId } = native;
  if (request.error) return;
  const index = request.id === 'tool-1' ? 1 : 2;
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: {
        type: 'dynamicToolCall',
        id: 'call-' + index,
        tool: index === 1 ? 'uimori_data_search' : 'uimori_app_call',
        status: 'completed',
        ...(mode === 'agent-image-budget' ? { success: request.result.success } : request.result),
      },
    },
  });
  const total = { inputTokens: index * 100, outputTokens: index * 30 };
  send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage:
        mode === 'agent-helper'
          ? { total, last: { inputTokens: 90, outputTokens: index * 5 }, modelContextWindow: 16384 }
          : { total },
    },
  });
  send({
    method: 'thread/tokenUsage/updated',
    params: { threadId, turnId, tokenUsage: { total } },
  });
  if (index === 1) return nativeTool(2);
  if (mode === 'agent-exit-after-write') return process.exit(1);
  const item = { type: 'agentMessage', id: 'agent-final', phase: 'final_answer', text: '' };
  send({ method: 'item/started', params: { threadId, turnId, item } });
  for (const delta of ['Saved ', 'the draft.'])
    send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: item.id, delta },
    });
  send({
    method: 'item/completed',
    params: { threadId, turnId, item: { ...item, text: 'Saved the draft.' } },
  });
  send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed', error: null } },
  });
}
input.on('line', (line) => {
  const request = JSON.parse(line);
  if (process.env.UIMORI_CODEX_FIXTURE_LOG) {
    if (mode === 'agent-image-budget' && request.result?.contentItems) {
      const images = request.result.contentItems.filter((item) => item.type === 'inputImage');
      appendFileSync(
        process.env.UIMORI_CODEX_FIXTURE_LOG,
        JSON.stringify({
          id: request.id,
          imageCount: images.length,
          wireBytes: Buffer.byteLength(line),
        }) + '\n'
      );
    } else if (mode === 'image-reference-budget' && request.method === 'turn/start') {
      const logged = {
        ...request,
        params: {
          ...request.params,
          input: request.params.input.map((item) => {
            if (item.type !== 'image') return item;
            const bytes = Buffer.from(item.url.split(',')[1], 'base64');
            return {
              type: 'image',
              bytes: bytes.length,
              sha256: createHash('sha256').update(bytes).digest('hex'),
            };
          }),
        },
      };
      appendFileSync(process.env.UIMORI_CODEX_FIXTURE_LOG, JSON.stringify(logged) + '\n');
    } else appendFileSync(process.env.UIMORI_CODEX_FIXTURE_LOG, line + '\n');
  }
  const { id, method, params } = request;
  if (method === 'initialized') {
    initialized = true;
    return;
  }
  if (!method) {
    if (native) return nativeResponse(request);
    send({ method: 'fixture/clientResponse', params: request });
    return;
  }
  if (method === 'initialize') {
    clientInfo = params.clientInfo;
    if (mode === 'init-timeout') return;
    send({
      id,
      result: { userAgent: 'fixture', platformFamily: 'windows', platformOs: 'windows' },
    });
    return;
  }
  if (!initialized) {
    send({ id, error: { code: -1, message: 'not initialized' } });
    return;
  }
  if (method === 'fixture/clientInfo') {
    send({ id, result: clientInfo });
    return;
  }
  if (method === 'fixture/hang') return;
  if (method === 'fixture/malformed') {
    process.stdout.write('secret-token-not-json\n');
    return;
  }
  if (method === 'fixture/oversized') {
    process.stdout.write('x'.repeat(8 * 1024 * 1024 + 1));
    return;
  }
  if (method === 'fixture/invalidUtf8') {
    process.stdout.write(
      Buffer.concat([
        Buffer.from('{"id":' + id + ',"result":"'),
        Buffer.from([0xc3, 0x28]),
        Buffer.from('"}\n'),
      ])
    );
    return;
  }
  if (method === 'fixture/exit') {
    process.stderr.write('SECRET_AUTH_TOKEN\n');
    process.exit(1);
  }
  if (method === 'fixture/error') {
    send({ id, error: { code: -1, message: 'SECRET_AUTH_TOKEN' } });
    return;
  }
  if (method === 'fixture/approval') {
    send({
      id: 'approval-1',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'secret' },
    });
    send({ id, result: {} });
    return;
  }
  if (method === 'fixture/delay') {
    setTimeout(() => send({ id, result: params }), 80);
    return;
  }
  if (method === 'fixture/hold') {
    held.push({ id, params });
    return;
  }
  if (method === 'fixture/release') {
    for (const item of held.splice(0)) send({ id: item.id, result: item.params });
    send({ id, result: { released: true } });
    return;
  }
  if (method === 'account/read') {
    send({
      id,
      result: {
        account: loggedOut
          ? null
          : mode === 'api-key'
            ? { type: 'apiKey' }
            : { type: 'chatgpt', email: 'synthetic@example.invalid', planType: 'plus' },
        requiresOpenaiAuth: true,
      },
    });
    return;
  }
  if (method === 'account/login/start') {
    send({
      id,
      result: {
        type: 'chatgptDeviceCode',
        loginId: 'fixture-login',
        verificationUrl:
          process.env.UIMORI_CODEX_FIXTURE_LOGIN_URL ?? 'https://auth.openai.com/codex/device',
        userCode: 'TEST-1234',
      },
    });
    return;
  }
  if (method === 'account/login/cancel' || method === 'account/logout') {
    if (method === 'account/logout') loggedOut = true;
    send({ id, result: {} });
    return;
  }
  if (method === 'account/rateLimits/read') {
    const rateLimits = {
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: null,
      credits: process.env.UIMORI_CODEX_FIXTURE_CREDITS
        ? JSON.parse(process.env.UIMORI_CODEX_FIXTURE_CREDITS)
        : null,
      individualLimit: null,
      spendControlReached: null,
      planType: 'plus',
      rateLimitReachedType: null,
    };
    send({
      id,
      result: {
        rateLimits,
        rateLimitsByLimitId: mode === 'credits-legacy' ? {} : { codex: rateLimits },
        rateLimitResetCredits: null,
        accountId: null,
        rateLimitUpsell: null,
      },
    });
    return;
  }
  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            hidden: false,
            description: 'fixture',
            supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'low' }],
            defaultReasoningEffort: 'low',
            inputModalities: ['text'],
            supportsPersonality: false,
            isDefault: true,
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }
  if (method === 'thread/start') {
    if (mode === 'thread-hang') return;
    hasDynamicTools = Boolean(params.dynamicTools?.length);
    send({
      id,
      result: {
        thread: { id: 'fixture-thread-' + ++nextThread, ephemeral: params.ephemeral },
        model: mode === 'wrong-model' ? 'wrong-model' : params.model,
      },
    });
    return;
  }
  if (method === 'thread/resume') {
    const threadId = mode === 'agent-mismatch-resume' ? 'other-thread' : params.threadId;
    hasDynamicTools = true;
    resumed = true;
    send({ id, result: { thread: { id: threadId, ephemeral: false }, model: params.model } });
    return;
  }
  if (method === 'turn/steer') {
    if (!native || params.threadId !== native.threadId || params.expectedTurnId !== native.turnId) {
      send({ id, error: { code: -32600, message: 'active turn mismatch' } });
      return;
    }
    if (mode === 'agent-steer-exit') return process.exit(1);
    send({ id, result: { turnId: native.turnId } });
    send({
      method: 'item/completed',
      params: {
        threadId: native.threadId,
        turnId: native.turnId,
        item: { type: 'userMessage', id: 'steering-message', content: params.input },
      },
    });
    return;
  }
  if (method === 'turn/start') {
    const threadId = params.threadId;
    const turnId = 'fixture-turn-' + ++nextTurn;
    const reply = () =>
      send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } });
    if (resumed)
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId: 'previous-turn',
          tokenUsage: { total: {}, last: { inputTokens: 999 }, modelContextWindow: 4096 },
        },
      });
    send({ method: 'thread/status/changed', params: { threadId, status: { type: 'active' } } });
    send({
      method: 'turn/started',
      params: { threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } },
    });
    if (mode !== 'early-completion') reply();
    if (mode.startsWith('agent-') && hasDynamicTools) {
      native = { threadId, turnId };
      send({
        method: 'item/completed',
        params: {
          threadId,
          turnId,
          item: {
            type: 'agentMessage',
            id: 'commentary',
            phase: 'commentary',
            text: 'Checking the draft.',
          },
        },
      });
      nativeTool(1);
      return;
    }
    if (mode === 'turn-hang') return;
    if (mode === 'turn-exit') {
      process.stderr.write('SECRET_AUTH_TOKEN');
      process.exit(1);
    }
    if (mode === 'builtin') {
      send({
        method: 'item/started',
        params: {
          threadId,
          turnId,
          item: { type: 'commandExecution', id: 'denied-tool', command: 'never execute' },
        },
      });
      return;
    }
    if (mode === 'approval-during-turn') {
      send({
        id: 'turn-approval',
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, command: 'never execute' },
      });
      return;
    }
    setTimeout(() => {
      const text = process.env.UIMORI_CODEX_FIXTURE_OUTPUT ?? '{"ok":true}';
      const completedItem = (item) =>
        send({ method: 'item/completed', params: { threadId, turnId, item } });
      if (mode === 'story-guide-search') {
        completedItem({
          type: 'webSearch',
          id: 'guide-search',
          query: 'public work edition',
          action: { type: 'search' },
        });
        completedItem({
          type: 'webSearch',
          id: 'guide-page',
          action: { type: 'openPage', url: 'https://example.com/official' },
        });
      }
      if (
        [
          'native-tools',
          'phase-less-preamble',
          'native-without-final',
          'duplicate-final',
          'image-native',
        ].includes(mode)
      )
        completedItem({
          type: 'agentMessage',
          id: 'intermediate-message',
          text:
            mode === 'native-without-final' || mode === 'duplicate-final'
              ? text
              : 'INTERNAL_INTERMEDIATE_TEXT',
          phase: mode === 'duplicate-final' ? 'final_answer' : null,
        });
      if (['native-tools', 'native-without-final'].includes(mode)) {
        for (const item of [
          {
            type: 'webSearch',
            id: 'native-search',
            query: 'synthetic public fact',
            action: { type: 'search' },
          },
          {
            type: 'functionCallOutput',
            id: 'native-output',
            name: 'synthetic-calculation',
            namespace: null,
            output: 'INTERNAL_TOOL_OUTPUT',
          },
          { type: 'contextCompaction', id: 'native-compaction' },
          { type: 'plan', id: 'native-plan', text: 'INTERNAL_PLAN' },
        ]) {
          send({ method: 'item/started', params: { threadId, turnId, item } });
          completedItem(item);
        }
        completedItem({
          type: 'agentMessage',
          id: 'native-progress',
          text: 'INTERNAL_COMMENTARY',
          phase: 'commentary',
        });
      }
      if (!process.env.UIMORI_CODEX_FIXTURE_NO_USAGE)
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            turnId,
            tokenUsage: {
              total: {
                inputTokens: Number(process.env.UIMORI_CODEX_FIXTURE_INPUT_TOKENS ?? 100),
                outputTokens: 30,
              },
            },
          },
        });
      if (mode.startsWith('image')) {
        const png =
          process.env.UIMORI_CODEX_FIXTURE_IMAGE ??
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==';
        const itemId = 'fixture-image-' + turnId;
        send({
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: {
              type: 'imageGeneration',
              id: itemId,
              status: 'in_progress',
              revisedPrompt: null,
              result: '',
              failure: null,
            },
          },
        });
        if (mode === 'image-usage-limit')
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              item: {
                type: 'imageGeneration',
                id: itemId,
                status: 'failed',
                revisedPrompt: null,
                result: '',
                failure: { type: 'usageLimitExceeded', limitId: 'image_gen', resetsAt: 1800000000 },
              },
            },
          });
        else if (mode === 'image-saved-path') {
          const folder = join(process.env.CODEX_HOME, 'generated_images', threadId);
          const savedPath =
            process.env.UIMORI_CODEX_FIXTURE_SAVED_PATH ?? join(folder, itemId + '.png');
          if (!process.env.UIMORI_CODEX_FIXTURE_SAVED_PATH) {
            mkdirSync(folder, { recursive: true });
            writeFileSync(savedPath, Buffer.from(png, 'base64'));
          }
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              item: {
                type: 'imageGeneration',
                id: itemId,
                status: 'completed',
                revisedPrompt: 'fixture revised prompt (saved)',
                result: '',
                failure: null,
                savedPath,
              },
            },
          });
        } else if (mode !== 'image-none')
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              item: {
                type: 'imageGeneration',
                id: itemId,
                status: 'completed',
                revisedPrompt: 'fixture revised prompt',
                result: png,
                failure: null,
                ...(process.env.UIMORI_CODEX_FIXTURE_SAVED_PATH
                  ? { savedPath: process.env.UIMORI_CODEX_FIXTURE_SAVED_PATH }
                  : {}),
              },
            },
          });
      }
      if (mode !== 'native-without-final') {
        send({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: 'fixture-item-' + turnId, delta: text },
        });
        completedItem({
          type: 'agentMessage',
          id: 'fixture-item-' + turnId,
          text,
          phase: mode === 'phase-less-final' ? null : 'final_answer',
        });
      }
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: turnId,
            status: mode === 'turn-error' ? 'failed' : 'completed',
            items: [],
            error: mode === 'turn-error' ? { message: 'SECRET_AUTH_TOKEN' } : null,
          },
        },
      });
      if (mode === 'early-completion') reply();
    }, 20);
    return;
  }
  send({ id, result: params });
});
