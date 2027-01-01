import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  acpScopeFromWire,
  acpScopeKey,
  acpScopeToWire,
  type AcpSessionDetail,
  type AcpStatus,
  type AcpStreamEvent,
} from '../core/acp.js';
import { editableResource } from '../core/resource-editing.js';
import {
  buildAcpEnvironment,
  buildAcpSpawnArgs,
  cleanupSessionBrainDir,
  cleanupStaleAcpMcpDirs,
  ensureAcpWorkspace,
  resolveAcpPaths,
} from '../server/acp/acp-environment.js';
import {
  previewAcpImage,
  readAcpSessionImage,
  saveAcpImageToUimori,
  stageUimoriImageForAcp,
} from '../server/acp/acp-image-airlock.js';
import { parseProcessPerSessionSupport } from '../server/acp/acp-probes.js';
import { AcpProcess } from '../server/acp/acp-process.js';
import { rowToSession, type SessionMemory } from '../server/acp/acp-runtime-helpers.js';
import { handleAcpSessionUpdate, type AcpTurnEventHost } from '../server/acp/acp-turn-handler.js';
import {
  evaluateAcpPermission,
  formatToolCallLabel,
  parseRawInput,
  stripUimoriPrefix,
} from '../server/acp/permission-gate.js';
import { evaluatePreToolUse } from '../server/acp/pretool-allowlist-hook.js';
import { createApp, type App } from '../server/app.js';
import { deleteChat } from '../server/chat/chat-deletion.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { illustrationPresentation } from '../server/illustration/illustration-presentation.js';
import { LibraryOrganizationStore } from '../server/library/library-organization.js';
import { Store } from '../server/store.js';
import {
  rememberAcpSession,
  selectedAcpSession,
} from '../web/features/helper/acp-session-storage.js';
import { storageKeys } from '../web/lib/storage-keys.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const MOCK_ACP_SCRIPT = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFlagIndex = process.argv.indexOf('--log');
const logPath = logFlagIndex >= 0 ? (process.argv[logFlagIndex + 1] || '') : '';
const disableHttpMcp = process.argv.includes('--no-http');
const record = (entry) => {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\\n', 'utf8');
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 1;
const pendingClientCalls = new Map();
const sessions = new Map();
const activePrompts = new Map();
const cancelledSessionIds = new Set();
const closedSessionIds = new Set();
let replayFailedOnce = false;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextReqId++;
    pendingClientCalls.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function defaultConfigOptions(model = 'gemini-4-neon', thought = 'medium') {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      currentValue: thought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

async function callMcpHttp(serverConfig, requests) {
  if (serverConfig?.type !== 'http' || typeof serverConfig?.url !== 'string') {
    throw new Error('Expected native HTTP MCP server config');
  }
  const baseHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  for (const item of serverConfig.headers || []) {
    baseHeaders[item.name] = item.value;
  }
  const out = [];
  for (const req of requests) {
    const headers = { ...baseHeaders };
    const meta = req.params?._meta;
    if (meta && meta['io.modelcontextprotocol/protocolVersion'] === '2026-07-28') {
      headers['MCP-Protocol-Version'] = '2026-07-28';
      headers['Mcp-Method'] = req.method;
      if (req.method === 'tools/call' && typeof req.params?.name === 'string') {
        headers['Mcp-Name'] = req.params.name;
      }
    }
    const res = await fetch(serverConfig.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
    });
    if (res.status === 202 || req.id === undefined) continue;
    out.push(await res.json());
  }
  return out;
}

async function handlePrompt(id, params) {
  const sessionId = params.sessionId;
  const state = sessions.get(sessionId) || {
    model: 'gemini-4-neon',
    thought: 'medium',
    mcpServers: [],
  };
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const textBlock = blocks.find((b) => b.type === 'text');
  const imageBlocks = blocks.filter((b) => b.type === 'image');
  const rawText = String(textBlock?.text || '');
  const promptText = rawText.replace(/^\\[UIMORI_CONTEXT\\][\\s\\S]*?\\[\\/UIMORI_CONTEXT\\]\\s*/u, '');
  record({ event: 'prompt', sessionId, promptText, imageCount: imageBlocks.length, rawText });

  let cancelled = false;
  activePrompts.set(sessionId, {
    cancel: () => {
      cancelled = true;
    },
  });

  try {
    if (promptText.includes('TEST_UNRESPONSIVE')) return;
    if (promptText.includes('TEST_MCP_BRIDGE')) {
      const server = state.mcpServers[0];
      const modernMeta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      const results = await callMcpHttp(server, [
        { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chat_manage', arguments: { action: 'list' }, _meta: modernMeta } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'task_control', arguments: { action: 'scene_request', chatId: 'missing-chat-probe', request: 'hi' }, _meta: modernMeta } },
      ]);
      const tools = results[1]?.result?.tools ?? [];
      const toolsCount = tools.length;
      const allAlwaysLoad = tools.every((t) => t?._meta?.['antigravity/alwaysLoad'] === true);
      const chatsPayload = JSON.parse(results[2]?.result?.content?.[0]?.text || '{}');
      const paidPayload = JSON.parse(results[3]?.result?.content?.[0]?.text || '{}');
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Checking internal MCP bridge...' },
        },
      });
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              transport: server?.type,
              discoveredVersions: results[0]?.result?.supportedVersions || [],
              toolsCount,
              allAlwaysLoad,
              chatTitles: (chatsPayload.chats || []).map((c) => c.title),
              paidCode: paidPayload.code || null,
            }),
          },
        },
      });
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'usage_update', used: 1200, size: 1000000 },
      });
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'session_info_update', title: 'Bridge Verified Title' },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_PERMISSIONS')) {
      // 1. Non-Uimori built-in tool -> must be auto-denied
      const nonUimori = await callClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-shell', name: 'run_command', rawInput: { command: 'whoami' } },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      // 2. Safe Uimori read tool (both plain and agy hash-namespaced) -> must be auto-allowed
      const safeUimori = await callClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-safe', name: 'mcp_uimori_chat_manage', rawInput: { action: 'list' } },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      const hashedUimori = await callClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-safe-hash', name: 'mcp_uimori_6a2cad1d_settings_manage', rawInput: { action: 'models_list' } },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      record({ event: 'perm_auto', nonUimori, safeUimori, hashedUimori });
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              nonUimori: nonUimori?.outcome?.optionId,
              safeUimori: safeUimori?.outcome?.optionId,
              hashedUimori: hashedUimori?.outcome?.optionId,
            }),
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_INVALID_PERMISSIONS')) {
      const options = [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ];
      const probes = [
        { key: 'chatMalformed', name: 'mcp_uimori_chat_manage', rawInput: '{invalid-json' },
        { key: 'chatOmitted', name: 'mcp_uimori_chat_manage' },
        { key: 'chatUnknownAction', name: 'mcp_uimori_chat_manage', rawInput: { action: 'unknown_action' } },
        { key: 'taskMalformed', name: 'mcp_uimori_task_control', rawInput: '{invalid-json' },
        { key: 'taskProtoAction', name: 'mcp_uimori_task_control', rawInput: { action: 'toString' } },
        { key: 'imageMalformed', name: 'generate_image', rawInput: '{invalid-json' },
        { key: 'imageArray', name: 'generate_image', rawInput: ['not-an-object'] },
        { key: 'imageValid', name: 'generate_image', rawInput: { Prompt: 'a calm lighthouse' } },
      ];
      const results = {};
      for (const probe of probes) {
        const toolCall = { toolCallId: 'tc-' + probe.key, name: probe.name };
        if ('rawInput' in probe) toolCall.rawInput = probe.rawInput;
        const res = await callClient('session/request_permission', {
          sessionId,
          toolCall,
          options,
        });
        results[probe.key] = res?.outcome?.optionId;
      }
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify(results),
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_TWO_APPROVALS')) {
      await Promise.all([1, 2].map(index => callClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'pending-' + index,
          name: 'mcp_uimori_chat_manage',
          rawInput: { action: 'delete', chatId: 'synthetic-' + index },
        },
        options: [{ optionId: 'reject_once', kind: 'reject_once', name: 'Reject' }],
      })));
      for (let n = 0; n < 50; n++) {
        notify('session/update', {sessionId, update: {sessionUpdate:'agent_message_chunk', text:'x'}});
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_DELETE_PERM')) {
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-del',
          name: 'mcp_uimori_chat_manage',
          title: 'mcp_uimori_chat_manage',
          status: 'pending',
          rawInput: { action: 'delete', chatId: 'chat-target' },
        },
      });
      const res = await callClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-del',
          name: 'mcp_uimori_chat_manage',
          rawInput: { action: 'delete', chatId: 'chat-target' },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      const opt = res?.outcome?.optionId;
      if (opt === 'reject_once') {
        // Real agy acp finishes with empty text on reject_once.
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        return;
      }
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-del',
          status: 'completed',
        },
      });
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'DELETE_ALLOWED' },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_PAID_PERM')) {
      const res = await callClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-paid',
          name: 'mcp_uimori_task_control',
          rawInput: { action: 'scene_request', chatId: 'chat-paid', request: 'Write next scene' },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'PAID_RESULT:' + String(res?.outcome?.optionId) },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_SYSTEM_PROMPT')) {
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: String(state.meta?.antigravity?.systemPrompt?.append || ''),
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_ECHO_RAW')) {
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: rawText },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_SELECTION')) {
      const server = state.mcpServers[0];
      const pages = [];
      const unbound = { ...server, headers: server.headers.filter((h) => h.name !== 'X-Uimori-Acp-Bridge') };
      const [probe] = await callMcpHttp(unbound, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'resource_read', arguments: { source: 'selection' } } },
      ]);
      const unboundCode = JSON.parse(probe.result.content[0].text).code;
      const hint = rawText.match(/resource_read\\(source="selection", textOffset=(\\d+)\\)/u);
      let textOffset = Number(hint?.[1] ?? 0);
      do {
        const [response] = await callMcpHttp(server, [
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'resource_read', arguments: { source: 'selection', textOffset } } },
        ]);
        const page = JSON.parse(response.result.content[0].text);
        pages.push(page);
        textOffset = page.nextOffset;
      } while (textOffset != null && pages.length < 5);
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ pages, unboundCode }) } },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_CONCURRENT_CONTEXT')) {
      // Wait briefly so both concurrent turns overlap in-flight before calling the MCP HTTP endpoint.
      await new Promise((r) => setTimeout(r, 120));
      const server = state.mcpServers[0];
      const results = await callMcpHttp(server, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mock-acp', version: '1.0' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'story_edit', arguments: { action: 'search', patterns: ['MARKER'] } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'resource_read', arguments: { source: 'editor', kind: 'content' } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'resource_read', arguments: { source: 'selection' } } },
      ]);
      const searchPayload = JSON.parse(results[1]?.result?.content?.[0]?.text || '{}');
      const editorPayload = JSON.parse(results[2]?.result?.content?.[0]?.text || '{}');
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              sessionId,
              searchPayload,
              editorPayload,
              selection: JSON.parse(results[3].result.content[0].text),
              cancelledSessionIds: [...cancelledSessionIds],
              closedSessionIds: [...closedSessionIds],
            }),
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_CANCEL')) {
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Partial before cancel' },
        },
      });
      for (let i = 0; i < 60 && !cancelled; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      return;
    }

    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'ECHO:' + promptText + ':IMAGES=' + imageBlocks.length + ':MODEL=' + state.model + ':THOUGHT=' + state.thought,
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  } finally {
    activePrompts.delete(sessionId);
  }
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingClientCalls.get(msg.id);
    if (waiter) {
      pendingClientCalls.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || 'error'));
      else waiter.resolve(msg.result);
    }
    return;
  }
  const { id, method, params } = msg;
  record({ event: 'rpc', method, params });

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity-mock', version: '1.5.29-mock' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
          ...(disableHttpMcp ? {} : { mcpCapabilities: { http: true } }),
        },
        _meta: { antigravity: { accountTier: 'AI Ultra' } },
      },
    });
    return;
  }
  if (method === 'session/new') {
    const sessionId = 'acp-sess-' + Math.random().toString(36).slice(2, 10);
    sessions.set(sessionId, {
      model: 'gemini-4-neon',
      thought: 'medium',
      mcpServers: params?.mcpServers || [],
      cwd: params?.cwd,
      meta: params?._meta,
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions: defaultConfigOptions(),
      },
    });
    return;
  }
  if (method === 'session/resume') {
    const sessionId = params.sessionId;
    const prev = sessions.get(sessionId);
    sessions.set(sessionId, {
      model: prev?.model || 'gemini-4-neon',
      thought: prev?.thought || 'medium',
      mcpServers: params?.mcpServers || prev?.mcpServers || [],
      meta: params?._meta ?? prev?.meta,
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: defaultConfigOptions() },
    });
    return;
  }
  if (method === 'session/close') {
    closedSessionIds.add(params.sessionId);
    sessions.delete(params.sessionId);
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/load') {
    const sessionId = params.sessionId;
    if (sessionId === 'retry-replay' && !replayFailedOnce) {
      replayFailedOnce = true;
      send({ jsonrpc: '2.0', id, error: {code: -32000, message:'History unavailable'} });
      return;
    }
    if (String(sessionId).startsWith('slow-replay-')) {
      void (async () => {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '[UIMORI_CONTEXT]\\nchatId: x\\n[/UIMORI_CONTEXT]\\nUser-' + sessionId + '-part1 ' },
          },
        });
        await new Promise((r) => setTimeout(r, 60));
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'part2' },
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Reply-' + sessionId },
          },
        });
        send({
          jsonrpc: '2.0',
          id,
          result: { configOptions: defaultConfigOptions() },
        });
      })();
      return;
    }
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '[UIMORI_CONTEXT]\\nchatId: x\\n[/UIMORI_CONTEXT]\\nRecovered user prompt' },
      },
    });
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Recovered assistant reply' },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: defaultConfigOptions() },
    });
    return;
  }
  if (method === 'session/set_config_option') {
    const state = sessions.get(params.sessionId) || { model: 'gemini-4-neon', thought: 'medium', mcpServers: [] };
    if (params.value === 'rejected') {
      send({ jsonrpc: '2.0', id, error: {code: -32000, message:'Option unavailable'} });
      return;
    }
    if (params.value === 'ignored') {
      send({ jsonrpc: '2.0', id, result: {configOptions:defaultConfigOptions(state.model, state.thought)} });
      return;
    }
    if (params.configId === 'model') state.model = params.value;
    if (params.configId === 'thought_level') state.thought = params.value;
    sessions.set(params.sessionId, state);
    const configOptions = defaultConfigOptions(state.model, state.thought);
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions },
    });
    send({ jsonrpc: '2.0', id, result: { configOptions } });
    return;
  }
  if (method === 'session/prompt') {
    void handlePrompt(id, params);
    return;
  }
  if (method === 'session/cancel') {
    cancelledSessionIds.add(params.sessionId);
    activePrompts.get(params.sessionId)?.cancel();
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
});
`;

const tempDirs: string[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockAcpApp(options?: {
  idleShutdownMs?: number;
  mcpToken?: string;
  disableHttpMcp?: boolean;
}) {
  const dir = createTempDir('uimori-acp-test-');
  const mockScript = join(dir, 'mock-acp.mjs');
  const logPath = join(dir, 'mock-acp.log');
  writeFileSync(mockScript, MOCK_ACP_SCRIPT, 'utf8');
  const args = [mockScript, '--log', logPath, ...(options?.disableHttpMcp ? ['--no-http'] : [])];
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'acp-test',
    testMode: true,
    mcpToken: options?.mcpToken ?? 'external-mcp-secret-token-0123456789',
    acp: {
      executable: process.execPath,
      args,
      homeDir: join(dir, 'acp-home'),
      workDir: join(dir, 'acp-work'),
      idleShutdownMs: options?.idleShutdownMs ?? 60_000,
    },
  });
  apps.push(app);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    app,
    dir,
    address,
    logPath,
    readLog: () =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
    cleanupEnv: () => {},
  };
}

async function openAcpSse(url: string): Promise<{
  events: AcpStreamEvent[];
  listChanges: number[];
  close: () => void;
}> {
  const controller = new AbortController();
  const events: AcpStreamEvent[] = [];
  const listChanges: number[] = [];
  const res = await fetch(url, { signal: controller.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
          const eventLine = frame.split('\n').find((line) => line.startsWith('event: '));
          if (eventLine === 'event: acp' && dataLine) {
            events.push(JSON.parse(dataLine.slice(6)) as AcpStreamEvent);
          }
          if (
            eventLine === 'event: invalidate' &&
            dataLine &&
            JSON.parse(dataLine.slice(6)).name === 'acp-sessions'
          ) {
            listChanges.push(events.length);
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Closed via AbortController.
    }
  })();
  return {
    events,
    listChanges,
    close: () => {
      controller.abort();
      void pump;
    },
  };
}

function seedColdSession(store: Store, id: string) {
  const now = new Date().toISOString();
  store.db
    .prepare(
      'INSERT INTO acp_sessions(id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)'
    )
    .run(
      id,
      'library:workspace',
      null,
      JSON.stringify({ kind: 'library', workId: 'workspace' }),
      'Cold',
      null,
      null,
      now,
      now
    );
}

function pauseFirstResume() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = AcpProcess.prototype.request;
  const spy = vi.spyOn(AcpProcess.prototype, 'request').mockImplementation(async function (
    this: AcpProcess,
    method,
    params,
    timeout
  ) {
    const result = await request.call(this, method, params, timeout);
    if (method === 'session/resume') {
      spy.mockRestore();
      enter();
      await gate;
    }
    return result;
  });
  return { entered, release, restore: () => spy.mockRestore() };
}

describe('ACP library session compatibility', () => {
  const scope = { kind: 'library', libraryTab: 'bot' } as const;
  const wire = { kind: 'library', workId: 'bot' } as const;
  const legacy = { kind: 'library', workId: 'library:bot' } as const;

  test('old and new scopes match the same session without rewriting the stored row', () => {
    expect(acpScopeKey(scope)).toBe('library:bot');
    expect(acpScopeToWire(scope)).toEqual(wire);
    expect(acpScopeFromWire(wire)).toEqual(scope);
    expect(acpScopeFromWire(legacy)).toEqual(scope);
    const session = rowToSession({
      id: 'old',
      scope_key: 'library:library:bot',
      chat_id: null,
      scope: JSON.stringify(legacy),
      title: 'Library',
      model_id: null,
      thought_level: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });
    expect(session).toMatchObject({ scope: wire, scopeKey: acpScopeKey(scope) });
  });

  test('uses the legacy selection only until a canonical selection is stored or cleared', () => {
    const entries = new Map([[storageKeys.helperSession('library:library:bot'), 'old']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
      removeItem: (key: string) => entries.delete(key),
    });
    try {
      expect(selectedAcpSession(scope)).toBe('old');
      expect(selectedAcpSession({ kind: 'chat', chatId: 'bot' })).toBeNull();
      entries.set(storageKeys.helperSession('library:bot'), 'new');
      expect(selectedAcpSession(acpScopeFromWire(legacy))).toBe('new');
      rememberAcpSession(scope, null);
      expect(selectedAcpSession(scope)).toBeNull();
      rememberAcpSession(acpScopeFromWire(legacy), 'next');
      expect(entries.get(storageKeys.helperSession('library:bot'))).toBe('next');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ACP security isolation and PreToolUse allowlist hook', () => {
  test('PreToolUse hook emits exit-0 JSON decisions: allow for Uimori MCP, auto_approve for safe built-ins, deny with guidance for blocked or malformed payloads', () => {
    const dir = createTempDir('uimori-acp-hook-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    ensureAcpWorkspace(paths);

    expect(existsSync(paths.hookConfigPath)).toBe(true);
    const hooksConfig = JSON.parse(readFileSync(paths.hookConfigPath, 'utf8')) as {
      'uimori-acp-policy': { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const hookCommand = hooksConfig['uimori-acp-policy'].PreToolUse[0]?.hooks[0]?.command ?? '';
    expect(hookCommand).toContain('pretool-allowlist-hook');
    expect(hookCommand).toContain(paths.mcpDir);

    const runHook = (input: string) => {
      const res = spawnSync(
        process.execPath,
        [paths.hookScriptPath, paths.stagedImagesDir, paths.brainDir, paths.mcpDir],
        {
          input,
          encoding: 'utf8',
        }
      );
      expect(res.status, input).toBe(0);
      return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
    };

    expect(runHook(JSON.stringify({ toolCall: { name: 'mcp_uimori_chat_manage' } }))).toEqual({
      decision: 'allow',
    });
    expect(runHook(JSON.stringify({ toolCall: { name: 'mcp_uimori_db_query' } }))).toEqual({
      decision: 'allow',
    });
    expect(
      runHook(JSON.stringify({ toolCall: { name: 'mcp_uimori_6a2cad1d_settings_manage' } }))
    ).toEqual({ decision: 'allow' });
    expect(
      runHook(
        JSON.stringify({
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: 'uimori_6a2cad1d', ToolName: 'script_run', Arguments: {} },
          },
        })
      )
    ).toEqual({ decision: 'allow' });

    for (const autoApproved of [
      { toolCall: { name: 'search_web', args: { query: 'test' } } },
      { toolCall: { name: 'update_steps', args: { steps: [] } } },
      { toolCall: { name: 'update_focus', args: { focus: 'Working' } } },
      { toolCall: { name: 'list_resources', args: { ServerName: 'uimori' } } },
      {
        toolCall: {
          name: 'read_resource',
          args: { ServerName: 'uimori_257187e5', Uri: 'uimori://capabilities' },
        },
      },
      { toolCall: { name: 'define_subagent', args: { Name: 'analyzer' } } },
      { toolCall: { name: 'manage_subagents', args: { Action: 'list' } } },
      { toolCall: { name: 'manage_task', args: { Action: 'list' } } },
      { toolCall: { name: 'read_url', args: { Url: 'https://example.com/docs' } } },
    ]) {
      expect(runHook(JSON.stringify(autoApproved)), JSON.stringify(autoApproved)).toEqual({
        decision: 'auto_approve',
      });
    }

    const shellDecision = runHook(
      JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c 1' } } })
    );
    expect(shellDecision.decision).toBe('deny');
    expect(shellDecision.reason).toContain('mcp_uimori_script_run');

    for (const blocked of [
      JSON.stringify({ toolCall: { name: 'read_file' } }),
      JSON.stringify({ toolCall: { name: 'write_file' } }),
      JSON.stringify({ toolCall: { name: 'run_workflow' } }),
      JSON.stringify({ toolCall: { name: 'swarm' } }),
      JSON.stringify({ toolCall: { name: 'mcp_external_shell' } }),
      JSON.stringify({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'external', ToolName: 'exec' } },
      }),
      JSON.stringify({ toolCall: { name: 'list_resources', args: { ServerName: 'external' } } }),
      JSON.stringify({
        toolCall: { name: 'read_url', args: { Url: 'http://127.0.0.1:4310/api/session' } },
      }),
      JSON.stringify({
        toolCall: { name: 'read_url', args: { Url: 'http://localhost:4310/api/mcp' } },
      }),
      JSON.stringify({
        toolCall: { name: 'read_url', args: { Url: 'http://169.254.169.254/latest/meta-data/' } },
      }),
      JSON.stringify({ toolCall: { name: 'read_url', args: { Url: 'http://[::1]:4310/' } } }),
      JSON.stringify({ toolCall: { name: 'mcp_uimori_' } }),
      JSON.stringify({ toolCall: { name: 'mcp_uimori_BAD_TOOL' } }),
      JSON.stringify({ toolCall: { name: 'mcp_uimori_6a2cad1d_' } }),
      '{bad-json',
    ]) {
      const out = runHook(blocked);
      expect(out.decision, blocked).toBe('deny');
      expect(out.reason, blocked).toBeTruthy();
    }
  });

  test('PreToolUse hook allows session brain, scratch, MCP docs, and subagents while blocking host escapes and transcript tampering', () => {
    const dir = createTempDir('uimori-acp-nb-hook-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    ensureAcpWorkspace(paths);

    const rootId = 'session_root_123';
    const subId = 'session_sub_456';
    const otherId = 'session_other_789';
    const stagedSessionDir = join(paths.stagedImagesDir, rootId);
    const brainSessionDir = join(paths.brainDir, rootId);
    const subBrainDir = join(paths.brainDir, subId);
    const subStepDir = join(subBrainDir, '.system_generated', 'steps', '2');
    const subScratchDir = join(subBrainDir, 'scratch');
    const otherBrainDir = join(paths.brainDir, otherId, 'scratch');
    const stepOutputDir = join(brainSessionDir, '.system_generated', 'steps', '13');
    const scratchDir = join(brainSessionDir, 'scratch');
    const mcpUimoriDir = join(paths.mcpDir, 'uimori_257187e5');
    const otherMcpDir = join(paths.mcpDir, 'external_plugin');
    mkdirSync(stagedSessionDir, { recursive: true });
    mkdirSync(stepOutputDir, { recursive: true });
    mkdirSync(scratchDir, { recursive: true });
    mkdirSync(subStepDir, { recursive: true });
    mkdirSync(subScratchDir, { recursive: true });
    mkdirSync(otherBrainDir, { recursive: true });
    mkdirSync(mcpUimoriDir, { recursive: true });
    mkdirSync(otherMcpDir, { recursive: true });

    const stagedPng = join(stagedSessionDir, 'portrait.png');
    const generatedJpg = join(brainSessionDir, 'edited_123.jpg');
    const stepOutputTxt = join(stepOutputDir, 'output.txt');
    const scratchMd = join(scratchDir, 'ledger-summary.md');
    const subStepOutputTxt = join(subStepDir, 'output.txt');
    const subScratchMd = join(subScratchDir, 'sub-notes.md');
    const otherScratchMd = join(otherBrainDir, 'foreign.md');
    const mcpSchemaJson = join(mcpUimoriDir, 'context_notes.json');
    const otherMcpJson = join(otherMcpDir, 'secret.json');
    const outsidePng = join(dir, 'outside.png');
    const outsideSecret = join(dir, 'app.sqlite');
    const stagedTxt = join(stagedSessionDir, 'notes.txt');
    writeFileSync(stagedPng, 'png');
    writeFileSync(generatedJpg, 'jpg');
    writeFileSync(stepOutputTxt, '{"rows":[]}');
    writeFileSync(subStepOutputTxt, '{"sub":true}');
    writeFileSync(otherScratchMd, 'other');
    writeFileSync(mcpSchemaJson, '{}');
    writeFileSync(otherMcpJson, '{}');
    writeFileSync(outsidePng, 'png');
    writeFileSync(outsideSecret, 'db');
    writeFileSync(stagedTxt, 'staged');

    const roots = {
      stagedImagesDir: paths.stagedImagesDir,
      brainDir: paths.brainDir,
      mcpDir: paths.mcpDir,
    };

    // Allowed session workspace & subagent workflows
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          rootConversationId: rootId,
          toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Lore Analyst' },
          },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          rootConversationId: rootId,
          toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Workspace: 'inherit' } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: stepOutputTxt } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: mcpSchemaJson } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: stagedPng } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    // Subagents can read their own truncated step output and write/search inside their own brain/<subId>.
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: subStepOutputTxt } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'write_file', args: { Path: subScratchMd, Content: 'notes' } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'grep_search', args: { SearchPath: subBrainDir } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'write_file', args: { Path: scratchMd, Content: '# Summary' } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'grep_search', args: { SearchPath: brainSessionDir } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: {
            name: 'generate_image',
            args: { ImageName: 'edited', Prompt: 'test', ImagePaths: [stagedPng] },
          },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'send_message', args: { Recipient: rootId, Message: generatedJpg } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          rootConversationId: rootId,
          toolCall: { name: 'send_message', args: { Recipient: subId, Message: 'follow-up' } },
        },
        roots
      )
    ).toEqual({ allowed: true, decision: 'auto_approve' });

    // Blocked escapes, forbidden subagents, and internal log tampering
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          rootConversationId: rootId,
          toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser' } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          rootConversationId: rootId,
          toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Workspace: 'branch' } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: outsidePng } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: outsideSecret } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: otherMcpJson } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'write_file', args: { Path: stepOutputTxt, Content: 'tamper' } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'write_file', args: { Path: subStepOutputTxt, Content: 'tamper' } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'read_file', args: { Path: otherScratchMd } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'write_file', args: { Path: paths.hookConfigPath, Content: '{}' } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          toolCall: { name: 'grep_search', args: { SearchPath: dir } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'generate_image', args: { ImagePaths: [outsidePng] } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: subId,
          rootConversationId: rootId,
          toolCall: { name: 'generate_image', args: { ImagePaths: [stagedTxt] } },
        },
        roots
      ).allowed
    ).toBe(false);
    expect(
      evaluatePreToolUse(
        {
          conversationId: rootId,
          rootConversationId: rootId,
          toolCall: { name: 'send_message', args: { Recipient: rootId, Message: 'self' } },
        },
        roots
      ).allowed
    ).toBe(false);
  });

  test('evaluateAcpPermission fails closed on invalid rawInput and missing or unknown multi-action tool actions while preserving valid calls', () => {
    const dir = createTempDir('uimori-acp-perm-unit-');
    const store = new Store(join(dir, 'app.sqlite'));
    try {
      updateAgentPermissions(store, { helperConfirmPaidGeneration: true });

      // parseRawInput distinguishes omitted, valid object/JSON-object, and invalid inputs
      expect(parseRawInput(undefined)).toEqual({ status: 'omitted', value: {} });
      expect(parseRawInput({ action: 'list' })).toEqual({
        status: 'valid',
        value: { action: 'list' },
      });
      expect(parseRawInput('{"action":"list"}')).toEqual({
        status: 'valid',
        value: { action: 'list' },
      });
      for (const invalid of [
        '{invalid-json',
        '',
        '   ',
        '[]',
        'null',
        '123',
        '"string"',
        null,
        42,
        true,
        ['a'],
      ]) {
        expect(parseRawInput(invalid), String(invalid)).toEqual({ status: 'invalid' });
      }

      // formatToolCallLabel stays tolerant for UI display on malformed rawInput
      expect(formatToolCallLabel('mcp_uimori_chat_manage', '{invalid-json')).toBe('채팅 관리');
      expect(formatToolCallLabel('generate_image', ['bad'])).toBe('나노바나나 이미지 생성');

      // Multi-action tools fail closed on malformed, non-object, omitted, or unknown/prototype action
      for (const rawInput of [
        '{invalid-json',
        '[]',
        '',
        null,
        123,
        ['delete'],
        undefined,
        {},
        { action: '' },
        { action: 'nonexistent' },
        { action: 'toString' },
        { action: '__proto__' },
      ]) {
        expect(
          evaluateAcpPermission(store, {
            toolCall: { name: 'mcp_uimori_chat_manage', rawInput },
          }).outcome,
          `chat_manage rawInput=${JSON.stringify(rawInput)}`
        ).toBe('deny');
        expect(
          evaluateAcpPermission(store, {
            toolCall: { name: 'mcp_uimori_task_control', rawInput },
          }).outcome,
          `task_control rawInput=${JSON.stringify(rawInput)}`
        ).toBe('deny');
      }

      // generate_image denies malformed or non-object rawInput, while allowing valid object without ImagePaths
      for (const rawInput of ['{invalid-json', '[]', 'null', '', null, 123, ['path.png']]) {
        expect(
          evaluateAcpPermission(store, {
            toolCall: { name: 'generate_image', rawInput },
          }).outcome,
          `generate_image rawInput=${JSON.stringify(rawInput)}`
        ).toBe('deny');
      }
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'generate_image', rawInput: { Prompt: 'moonlit harbor' } },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'generate_image', rawInput: '{"Prompt":"moonlit harbor"}' },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'generate_image' },
        }).outcome
      ).toBe('allow');

      // Single-action tools do not require action, and still allow valid object or omitted rawInput
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_resource_read', rawInput: {} },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_resource_read' },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_resource_read', rawInput: '{invalid-json' },
        }).outcome
      ).toBe('deny');

      // Valid multi-action calls (object and JSON string) still enforce allow/ask rules
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_chat_manage', rawInput: { action: 'list' } },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_chat_manage', rawInput: '{"action":"list"}' },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_chat_manage', rawInput: '{"action":"delete"}' },
        })
      ).toMatchObject({ outcome: 'ask', risk: 'delete' });
      expect(
        evaluateAcpPermission(store, {
          toolCall: { name: 'mcp_uimori_task_control', rawInput: '{"action":"scene_request"}' },
        })
      ).toMatchObject({ outcome: 'ask', risk: 'paid' });

      // agy hash-namespaced per-session MCP tools (mcp_uimori_<hex>_<tool>) normalize identically
      expect(stripUimoriPrefix('mcp_uimori_settings_manage')).toBe('settings_manage');
      expect(stripUimoriPrefix('mcp_uimori_6a2cad1d_settings_manage')).toBe('settings_manage');
      expect(stripUimoriPrefix('mcp_uimori_a1e4387c_chat_manage')).toBe('chat_manage');
      expect(stripUimoriPrefix('mcp_uimori_')).toBeNull();
      expect(stripUimoriPrefix('mcp_other_settings_manage')).toBeNull();
      expect(
        formatToolCallLabel('mcp_uimori_6a2cad1d_settings_manage', { action: 'models_list' })
      ).toBe('설정 관리 (models_list)');
      expect(formatToolCallLabel('mcp_uimori_context_notes', { action: 'notes_write' })).toBe(
        '컨텍스트와 사용자 메모 (notes_write)'
      );
      expect(
        evaluateAcpPermission(store, {
          toolCall: {
            name: 'mcp_uimori_6a2cad1d_settings_manage',
            rawInput: { action: 'models_list' },
          },
        })
      ).toMatchObject({ outcome: 'allow', toolName: 'settings_manage', action: 'models_list' });
      expect(
        evaluateAcpPermission(store, {
          toolCall: {
            name: 'mcp_uimori_6a2cad1d_settings_manage',
            rawInput: { action: 'model_delete', id: 'm1' },
          },
        })
      ).toMatchObject({ outcome: 'ask', risk: 'delete', toolName: 'settings_manage' });
      expect(
        evaluateAcpPermission(store, {
          toolCall: {
            name: 'mcp_uimori_6a2cad1d_task_control',
            rawInput: { action: 'scene_request', chatId: 'c1', request: 'Continue' },
          },
        })
      ).toMatchObject({ outcome: 'ask', risk: 'paid', toolName: 'task_control' });
      expect(
        evaluateAcpPermission(store, {
          toolCall: {
            name: 'mcp_uimori_6a2cad1d_unknown_tool',
            rawInput: {},
          },
        }).outcome
      ).toBe('deny');

      // Opened safe built-ins, session files, call_mcp_tool, and script_run
      const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
      const sid = 'perm_session_1';
      const brainDir = join(paths.brainDir, sid);
      const mcpUimori = join(paths.mcpDir, 'uimori');
      mkdirSync(join(brainDir, '.system_generated', 'steps', '1'), { recursive: true });
      mkdirSync(join(brainDir, 'scratch'), { recursive: true });
      mkdirSync(mcpUimori, { recursive: true });
      const outputTxt = join(brainDir, '.system_generated', 'steps', '1', 'output.txt');
      const scratchNote = join(brainDir, 'scratch', 'plan.md');
      const mcpDoc = join(mcpUimori, 'instructions.md');
      writeFileSync(outputTxt, '{"ok":true}');
      writeFileSync(mcpDoc, 'docs');
      const permRoots = {
        stagedImagesDir: paths.stagedImagesDir,
        brainDir: paths.brainDir,
        mcpDir: paths.mcpDir,
      };
      expect(
        evaluateAcpPermission(
          store,
          { sessionId: sid, toolCall: { name: 'read_file', rawInput: { Path: outputTxt } } },
          permRoots
        ).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(
          store,
          { sessionId: sid, toolCall: { name: 'read_file', rawInput: { Path: mcpDoc } } },
          permRoots
        ).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(
          store,
          {
            sessionId: sid,
            toolCall: { name: 'write_file', rawInput: { Path: scratchNote, Content: 'hi' } },
          },
          permRoots
        ).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(
          store,
          {
            sessionId: sid,
            toolCall: { name: 'write_file', rawInput: { Path: outputTxt, Content: 'no' } },
          },
          permRoots
        ).outcome
      ).toBe('deny');
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: { name: 'update_steps', rawInput: { steps: [] } },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: { name: 'list_resources', rawInput: { ServerName: 'uimori_6a2cad1d' } },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: {
            name: 'invoke_subagent',
            rawInput: { TypeName: 'research', Role: 'Analyst' },
          },
        }).outcome
      ).toBe('allow');
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: { name: 'invoke_subagent', rawInput: { TypeName: 'browser' } },
        }).outcome
      ).toBe('deny');
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: { name: 'mcp_uimori_script_run', rawInput: { code: 'console.log(1)' } },
        })
      ).toMatchObject({ outcome: 'allow', toolName: 'script_run', title: '스크립트 실행' });
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: {
            name: 'call_mcp_tool',
            rawInput: {
              ServerName: 'uimori_6a2cad1d',
              ToolName: 'chat_manage',
              Arguments: { action: 'delete', chatId: 'c1' },
            },
          },
        })
      ).toMatchObject({ outcome: 'ask', risk: 'delete', toolName: 'chat_manage' });
      expect(
        evaluateAcpPermission(store, {
          sessionId: sid,
          toolCall: { name: 'run_command', rawInput: { CommandLine: 'python3 -c 1' } },
        })
      ).toMatchObject({ outcome: 'deny' });
    } finally {
      store.close();
    }
  });

  test('cleanupStaleAcpMcpDirs removes only uimori and hash-suffixed uimori MCP schema caches', () => {
    const dir = createTempDir('uimori-acp-mcp-clean-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const plain = join(paths.mcpDir, 'uimori');
    const hashed = join(paths.mcpDir, 'uimori_6a2cad1d');
    const keepOther = join(paths.mcpDir, 'other_mcp');
    const keepUnrelated = join(paths.mcpDir, 'uimori_custom_plugin');
    for (const target of [plain, hashed, keepOther, keepUnrelated]) {
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'tool.json'), '{}', 'utf8');
    }

    cleanupStaleAcpMcpDirs(paths);

    expect(existsSync(plain)).toBe(false);
    expect(existsSync(hashed)).toBe(false);
    expect(existsSync(keepOther)).toBe(true);
    expect(existsSync(keepUnrelated)).toBe(true);
  });

  test('buildAcpEnvironment strips host secrets and pins isolated HOME and TMPDIR', () => {
    const dir = createTempDir('uimori-acp-env-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const env = buildAcpEnvironment(paths, {
      PATH: '/usr/bin',
      UIMORI_ACCESS_TOKEN: 'secret-access',
      UIMORI_MCP_TOKEN: 'secret-mcp',
      OPENAI_API_KEY: 'sk-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
    });

    expect(env.HOME).toBe(paths.homeDir);
    expect(env.TMPDIR).toBe(paths.workDir);
    expect(env.UIMORI_ACCESS_TOKEN).toBeUndefined();
    expect(env.UIMORI_MCP_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe('ACP runtime end-to-end with mock ACP process and native HTTP internal MCP', () => {
  test('login required stays visible while the helper process is alive and clears on reconnect', async () => {
    const { app } = await startMockAcpApp();
    const chat = createFixtureChat(app.store, 'Login required');
    const reconnect = () => app.inject({ method: 'POST', url: '/api/acp/reconnect', payload: {} });
    expect((await reconnect()).json().state).toBe('running');
    const request = vi
      .spyOn(AcpProcess.prototype, 'request')
      .mockRejectedValueOnce(new Error('login required'));
    try {
      const session = await app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chat.id } },
      });
      expect(request.mock.calls[0]?.[0]).toBe('session/new');
      expect(session.statusCode).toBe(503);
      expect((await app.inject('/api/acp/status')).json()).toMatchObject({
        state: 'login_required',
        configOptions: [],
        quota: null,
      });
    } finally {
      request.mockRestore();
    }
    expect((await reconnect()).json().state).toBe('running');
  });

  test('app shutdown waits for the helper process stopped by the abort signal', async () => {
    const ctx = await startMockAcpApp();
    const chat = createFixtureChat(ctx.app.store, 'Last light');
    const session = await ctx.app.inject({
      method: 'POST',
      url: '/api/acp/sessions',
      payload: { scope: { kind: 'chat', chatId: chat.id } },
    });
    expect(session.statusCode).toBe(200);
    const close = AcpProcess.prototype.close;
    let exited = false;
    const spy = vi.spyOn(AcpProcess.prototype, 'close').mockImplementation(async function (
      this: AcpProcess
    ) {
      await close.call(this);
      exited = true;
    });
    try {
      await ctx.app.close();
      expect(exited).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('connects on-demand via native HTTP MCP to /api/acp/mcp (including paid tools and 405 on GET/DELETE) while external /api/mcp stays restricted', async () => {
    const ctx = await startMockAcpApp();
    try {
      const chat = createFixtureChat(ctx.app.store, 'Harbor Dawn');

      // Seed stale MCP cache directories to verify ensureProcess cleans only uimori* caches on startup.
      const paths = resolveAcpPaths(join(ctx.dir, 'app.sqlite'), {
        homeDir: join(ctx.dir, 'acp-home'),
        workDir: join(ctx.dir, 'acp-work'),
      });
      const staleHashed = join(paths.mcpDir, 'uimori_deadbeef');
      const unrelatedCache = join(paths.mcpDir, 'keep_other');
      mkdirSync(staleHashed, { recursive: true });
      mkdirSync(unrelatedCache, { recursive: true });

      // Internal /api/acp/mcp rejects missing or invalid Bearer tokens and returns 405 on GET/DELETE.
      const unauth = await fetch(`${ctx.address}/api/acp/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(unauth.status).toBe(401);
      const getUnauth = await fetch(`${ctx.address}/api/acp/mcp`, { method: 'GET' });
      expect(getUnauth.status).toBe(401);

      // External /api/mcp still rejects paid actions like task_control.scene_request.
      const extPaid = await fetch(`${ctx.address}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer external-mcp-secret-token-0123456789',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'task_control',
            arguments: { action: 'scene_request', chatId: chat.id, request: 'Write next' },
          },
        }),
      });
      expect(extPaid.status).toBe(200);
      const extBody = (await extPaid.json()) as {
        result: { isError: boolean; content: { text: string }[] };
      };
      expect(extBody.result.isError).toBe(true);
      expect(extBody.result.content[0]?.text).toContain('MCP_PAID_GENERATION_DISABLED');

      // Create ACP session and exercise native HTTP MCP round-trip.
      const createRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chat.id } },
      });
      expect(createRes.statusCode).toBe(200);
      expect(existsSync(staleHashed)).toBe(false);
      expect(existsSync(unrelatedCache)).toBe(true);
      const session = createRes.json() as { id: string };

      // Verify authorized GET/DELETE on /api/acp/mcp return 405 Allow: POST for Streamable HTTP clients.
      const createdRpc = ctx.readLog().find((e) => e.event === 'rpc' && e.method === 'session/new');
      const serverCfg = (
        createdRpc?.params as {
          mcpServers?: {
            type?: string;
            url?: string;
            headers?: { name: string; value: string }[];
          }[];
        }
      )?.mcpServers?.[0];
      expect(serverCfg?.type).toBe('http');
      const authHeader = serverCfg?.headers?.find((h) => h.name === 'Authorization')?.value ?? '';
      expect(authHeader.startsWith('Bearer ')).toBe(true);
      for (const method of ['GET', 'DELETE'] as const) {
        const methodRes = await fetch(serverCfg!.url!, {
          method,
          headers: { Authorization: authHeader },
        });
        expect(methodRes.status).toBe(405);
        expect(methodRes.headers.get('allow')).toBe('POST');
      }

      const sse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(session.id)}`
      );
      try {
        const sendRes = await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_MCP_BRIDGE' },
        });
        expect(sendRes.statusCode).toBe(200);

        await vi.waitFor(() => {
          expect(sse.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });

        const finished = sse.events.find((e) => e.type === 'turn.finished');
        expect(finished?.type).toBe('turn.finished');
        if (finished?.type === 'turn.finished') {
          const parsed = JSON.parse(finished.message.text) as {
            transport: string;
            discoveredVersions: string[];
            toolsCount: number;
            allAlwaysLoad: boolean;
            chatTitles: string[];
            paidCode: string | null;
          };
          expect(parsed.transport).toBe('http');
          expect(parsed.discoveredVersions).toContain('2026-07-28');
          expect(parsed.toolsCount).toBe(15);
          expect(parsed.allAlwaysLoad).toBe(true);
          expect(parsed.chatTitles).toContain('Harbor Dawn');
          // Paid action reached the real handler (NOT MCP_OPERATION_UNAVAILABLE) and checked chat existence.
          expect(parsed.paidCode).not.toBe('MCP_OPERATION_UNAVAILABLE');
        }
        expect(sse.events.some((e) => e.type === 'usage.updated')).toBe(true);
        expect(sse.events.some((e) => e.type === 'session.updated')).toBe(true);

        const detail = (
          await ctx.app.inject({ method: 'GET', url: `/api/acp/sessions/${session.id}` })
        ).json() as AcpSessionDetail;
        expect(detail.session.title).toBe('Bridge Verified Title');
        expect(detail.usage).toEqual({ used: 1200, size: 1_000_000 });
        expect(detail.messages.at(-1)?.thought).toContain('Checking internal MCP bridge');
      } finally {
        sse.close();
      }

      const status = (
        await ctx.app.inject({ method: 'GET', url: '/api/acp/status' })
      ).json() as AcpStatus;
      expect(status.state).toBe('running');
      expect(status.version).toBe('1.5.29-mock');
      expect(status.accountTier).toBe('AI Ultra');

      // Verify chat deletion cascades acp_sessions cleanly.
      deleteChat(ctx.app.store, chat.id);
      expect(
        ctx.app.store.db.prepare('SELECT 1 FROM acp_sessions WHERE id=?').get(session.id)
      ).toBeUndefined();
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('enforces 3-layer permission gate: auto-denies built-in tools, auto-allows safe Uimori tools, pauses for delete and paid tools according to settings', async () => {
    const ctx = await startMockAcpApp();
    try {
      const chat = createFixtureChat(ctx.app.store, 'Permission Gate Chat');
      const session = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'chat', chatId: chat.id } },
        })
      ).json() as { id: string };

      const sse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(session.id)}`
      );
      try {
        // 1. Auto-deny non-Uimori + auto-allow safe Uimori
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_PERMISSIONS' },
        });
        await vi.waitFor(() => {
          expect(sse.events.filter((e) => e.type === 'turn.finished')).toHaveLength(1);
        });
        const firstFinished = sse.events.find((e) => e.type === 'turn.finished');
        expect(firstFinished?.type).toBe('turn.finished');
        if (firstFinished?.type === 'turn.finished') {
          expect(JSON.parse(firstFinished.message.text)).toEqual({
            nonUimori: 'reject_once',
            safeUimori: 'allow_once',
            hashedUimori: 'allow_once',
          });
        }

        // 2. Delete tool -> always asks, and denying records a visible rejected toolCall even with empty text
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_DELETE_PERM' },
        });
        await vi.waitFor(() => {
          expect(sse.events.some((e) => e.type === 'permission.requested')).toBe(true);
        });
        const delReq = sse.events.find((e) => e.type === 'permission.requested');
        expect(delReq?.type).toBe('permission.requested');
        if (delReq?.type === 'permission.requested') {
          expect(delReq.permission.risk).toBe('delete');
          const reconnect = await ctx.app.inject({
            method: 'POST',
            url: '/api/acp/reconnect',
            payload: {},
          });
          expect(reconnect.statusCode).toBe(409);
          expect(reconnect.json()).toEqual({ code: 'ACP_RECONNECT_BUSY' });
          const denyRes = await ctx.app.inject({
            method: 'POST',
            url: `/api/acp/sessions/${session.id}/permissions/${delReq.permission.requestId}`,
            payload: { decision: 'deny' },
          });
          expect(denyRes.statusCode).toBe(200);
        }
        await vi.waitFor(() => {
          expect(sse.events.filter((e) => e.type === 'turn.finished')).toHaveLength(2);
        });
        const secondFinished = sse.events.filter((e) => e.type === 'turn.finished')[1]!;
        expect(secondFinished.type).toBe('turn.finished');
        if (secondFinished.type === 'turn.finished') {
          expect(secondFinished.message.text).toBe('');
          expect(secondFinished.message.toolCalls).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                toolCallId: 'tc-del',
                status: 'rejected',
              }),
            ])
          );
        }

        // 3. Paid tool with helperConfirmPaidGeneration = true -> asks, then allowing completes
        updateAgentPermissions(ctx.app.store, { helperConfirmPaidGeneration: true });
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_PAID_PERM' },
        });
        await vi.waitFor(() => {
          expect(sse.events.filter((e) => e.type === 'permission.requested')).toHaveLength(2);
        });
        const paidReq = sse.events.filter((e) => e.type === 'permission.requested')[1]!;
        if (paidReq.type === 'permission.requested') {
          expect(paidReq.permission.risk).toBe('paid');
          await ctx.app.inject({
            method: 'POST',
            url: `/api/acp/sessions/${session.id}/permissions/${paidReq.permission.requestId}`,
            payload: { decision: 'allow' },
          });
        }
        await vi.waitFor(() => {
          expect(sse.events.filter((e) => e.type === 'turn.finished')).toHaveLength(3);
        });
        const thirdFinished = sse.events.filter((e) => e.type === 'turn.finished')[2]!;
        if (thirdFinished.type === 'turn.finished') {
          expect(thirdFinished.message.text).toBe('PAID_RESULT:allow_once');
        }

        // 4. Paid tool with helperConfirmPaidGeneration = false -> auto-allows without asking
        updateAgentPermissions(ctx.app.store, { helperConfirmPaidGeneration: false });
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_PAID_PERM' },
        });
        await vi.waitFor(() => {
          expect(sse.events.filter((e) => e.type === 'turn.finished')).toHaveLength(4);
        });
        expect(sse.events.filter((e) => e.type === 'permission.requested')).toHaveLength(2);
        const fourthFinished = sse.events.filter((e) => e.type === 'turn.finished')[3]!;
        if (fourthFinished.type === 'turn.finished') {
          expect(fourthFinished.message.text).toBe('PAID_RESULT:allow_once');
        }
      } finally {
        sse.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('denies malformed, non-object, omitted, or unknown-action ACP permission requests over JSON-RPC', async () => {
    const ctx = await startMockAcpApp();
    try {
      updateAgentPermissions(ctx.app.store, { helperConfirmPaidGeneration: true });
      const chat = createFixtureChat(ctx.app.store, 'Invalid Input Gate Chat');
      const session = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'chat', chatId: chat.id } },
        })
      ).json() as { id: string };

      const sse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(session.id)}`
      );
      try {
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_INVALID_PERMISSIONS' },
        });
        await vi.waitFor(() => {
          expect(sse.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });
        const finished = sse.events.find((e) => e.type === 'turn.finished');
        expect(finished?.type).toBe('turn.finished');
        if (finished?.type === 'turn.finished') {
          expect(JSON.parse(finished.message.text)).toEqual({
            chatMalformed: 'reject_once',
            chatOmitted: 'reject_once',
            chatUnknownAction: 'reject_once',
            taskMalformed: 'reject_once',
            taskProtoAction: 'reject_once',
            imageMalformed: 'reject_once',
            imageArray: 'reject_once',
            imageValid: 'allow_once',
          });
        }
      } finally {
        sse.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('supports image attachments, cancellation, idle shutdown, and session/resume with model and thoughtLevel re-applied', async () => {
    const ctx = await startMockAcpApp({ idleShutdownMs: 200 });
    try {
      const session = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'library', workId: 'bot' } },
        })
      ).json() as { id: string };

      // Update model and thought level
      const patchRes = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/acp/sessions/${session.id}`,
        payload: { modelId: 'gemini-4-carbon', thoughtLevel: 'high' },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json()).toMatchObject({
        modelId: 'gemini-4-carbon',
        thoughtLevel: 'high',
      });

      const sse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(session.id)}`
      );
      try {
        // Test cancel mid-turn
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: { text: 'TEST_CANCEL' },
        });
        await vi.waitFor(() => {
          expect(sse.events.some((e) => e.type === 'message.delta')).toBe(true);
        });
        const cancelRes = await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/cancel`,
        });
        expect(cancelRes.statusCode).toBe(200);
        await vi.waitFor(() => {
          expect(sse.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });
        const cancelled = sse.events.find((e) => e.type === 'turn.finished');
        if (cancelled?.type === 'turn.finished') {
          expect(cancelled.stopReason).toBe('cancelled');
        }

        // Wait for idle reaper to shut down the mock ACP child process cleanly.
        await vi.waitFor(
          async () => {
            const st = (
              await ctx.app.inject({ method: 'GET', url: '/api/acp/status' })
            ).json() as AcpStatus;
            expect(st.state).toBe('idle');
          },
          { timeout: 4000, interval: 40 }
        );

        // Next message respawns, calls session/resume, re-applies saved model/thoughtLevel, and forwards image attachment.
        const imgRes = await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: {
            text: 'Check this image',
            images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'ref.png' }],
          },
        });
        expect(imgRes.statusCode).toBe(200);
        await vi.waitFor(() => {
          expect(sse.events.filter((e) => e.type === 'turn.finished')).toHaveLength(2);
        });
        const afterResume = sse.events.filter((e) => e.type === 'turn.finished')[1]!;
        if (afterResume.type === 'turn.finished') {
          expect(afterResume.message.text).toBe(
            'ECHO:Check this image:IMAGES=1:MODEL=gemini-4-carbon:THOUGHT=high'
          );
        }
        // Verify session/resume passed deterministic bridgeId (= sessionId) and _meta.antigravity.
        const resumeRpc = ctx
          .readLog()
          .find((e) => e.event === 'rpc' && e.method === 'session/resume');
        const resumeParams = resumeRpc?.params as {
          mcpServers?: { type?: string; headers?: { name: string; value: string }[] }[];
          _meta?: {
            antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } };
          };
        };
        expect(resumeParams?.mcpServers?.[0]?.type).toBe('http');
        expect(
          resumeParams?.mcpServers?.[0]?.headers?.find((h) => h.name === 'X-Uimori-Acp-Bridge')
            ?.value
        ).toBe(session.id);
        expect(resumeParams?._meta?.antigravity?.eagerMcpServers).toEqual(['uimori']);
        expect(resumeParams?._meta?.antigravity?.systemPrompt?.append).toContain('Uimori');
      } finally {
        sse.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('persists helper custom instructions and appends them to ACP session/new systemPrompt', async () => {
    const ctx = await startMockAcpApp();
    try {
      const initialStatus = (
        await ctx.app.inject({ method: 'GET', url: '/api/acp/status' })
      ).json() as AcpStatus;
      expect(initialStatus.customInstructions).toBe('');

      const saveRes = await ctx.app.inject({
        method: 'PUT',
        url: '/api/acp/instructions',
        payload: { instructions: '  따뜻한 한국어 해요체로 답해 주세요.\r\n핵심부터 말해요.  ' },
      });
      expect(saveRes.statusCode).toBe(200);
      expect(saveRes.json()).toEqual({
        instructions: '따뜻한 한국어 해요체로 답해 주세요.\n핵심부터 말해요.',
      });

      const updatedStatus = (
        await ctx.app.inject({ method: 'GET', url: '/api/acp/status' })
      ).json() as AcpStatus;
      expect(updatedStatus.customInstructions).toBe(
        '따뜻한 한국어 해요체로 답해 주세요.\n핵심부터 말해요.'
      );

      const firstSession = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'library', workId: 'workspace' } },
        })
      ).json() as { id: string };

      const firstSse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(firstSession.id)}`
      );
      try {
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${firstSession.id}/messages`,
          payload: { text: 'TEST_SYSTEM_PROMPT' },
        });
        await vi.waitFor(() => {
          expect(firstSse.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });
        const firstFinished = firstSse.events.find((e) => e.type === 'turn.finished');
        expect(firstFinished?.type).toBe('turn.finished');
        if (firstFinished?.type === 'turn.finished') {
          expect(firstFinished.message.text).toContain('[사용자 도우미 지침]');
          expect(firstFinished.message.text).toContain(
            '따뜻한 한국어 해요체로 답해 주세요.\n핵심부터 말해요.'
          );
        }
      } finally {
        firstSse.close();
      }

      const clearRes = await ctx.app.inject({
        method: 'PUT',
        url: '/api/acp/instructions',
        payload: { instructions: '   ' },
      });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json()).toEqual({ instructions: '' });

      const secondSession = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'library', workId: 'workspace' } },
        })
      ).json() as { id: string };

      const secondSse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(secondSession.id)}`
      );
      try {
        await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${secondSession.id}/messages`,
          payload: { text: 'TEST_SYSTEM_PROMPT' },
        });
        await vi.waitFor(() => {
          expect(secondSse.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });
        const secondFinished = secondSse.events.find((e) => e.type === 'turn.finished');
        expect(secondFinished?.type).toBe('turn.finished');
        if (secondFinished?.type === 'turn.finished') {
          expect(secondFinished.message.text).not.toContain('[사용자 도우미 지침]');
        }
      } finally {
        secondSse.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('stages, previews, serves, and saves Nano Banana images across all 4 Uimori slots and enriches open library editor context', async () => {
    const ctx = await startMockAcpApp();
    try {
      const bot = ctx.app.store.product.content(
        fixtureBotInput('Lighthouse Keeper', 'Mira watches the coast.')
      );
      const chat = createFixtureChat(ctx.app.store, 'Nano Banana Harbor', { botId: bot.id });
      const source = completedSource(
        ctx.app.store,
        chat.id,
        'The harbor lantern flared warm amber over the dark sea.'
      );
      const folderOrg = new LibraryOrganizationStore(ctx.app.store);
      const orgCreated = folderOrg.createFolder({ category: 'bot', title: '바다 봇' });
      const folderId = orgCreated.folders[0]!.id;

      const session = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'chat', chatId: chat.id } },
        })
      ).json() as { id: string };

      const paths = resolveAcpPaths(join(ctx.dir, 'app.sqlite'), {
        homeDir: join(ctx.dir, 'acp-home'),
        workDir: join(ctx.dir, 'acp-work'),
      });
      ensureAcpWorkspace(paths);

      // Write a valid 1x1 PNG into the session's brain directory (simulating image-generator output)
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      );
      const sessionBrainDir = join(paths.brainDir, session.id);
      mkdirSync(sessionBrainDir, { recursive: true });
      const generatedPath = join(sessionBrainDir, 'mira_portrait_1796760000.png');
      writeFileSync(generatedPath, tinyPng);

      // Preview attaches image metadata & HTTP route serves the image cleanly
      const attached: unknown[] = [];
      const previewed = await previewAcpImage(
        paths,
        session.id,
        { path: generatedPath, caption: '미라 초상화 시안' },
        (img) => attached.push(img)
      );
      expect(previewed.previewUrl).toContain(`/api/acp/sessions/${session.id}/images/`);
      expect(attached).toHaveLength(1);

      const servedRes = await ctx.app.inject({
        method: 'GET',
        url: previewed.previewUrl,
      });
      expect(servedRes.statusCode).toBe(200);
      expect(servedRes.headers['content-type']).toBe('image/png');
      expect(() => readAcpSessionImage(paths, session.id, '../escape.png')).toThrow();

      // Reject paths outside session brain/airlock
      const outsidePath = join(ctx.dir, 'outside.png');
      writeFileSync(outsidePath, tinyPng);
      await expect(previewAcpImage(paths, session.id, { path: outsidePath })).rejects.toThrow();

      // 1) Save as bot portrait (package-image)
      const pkgSaved = (await saveAcpImageToUimori(
        ctx.app.store,
        paths,
        session.id,
        {
          targetKind: 'package-image',
          path: generatedPath,
          contentId: bot.id,
          expectedRevision: bot.revision,
          setAsPortrait: true,
          title: '미라 프로필',
        },
        { chatChanged: () => {} }
      )) as { imageId: string; isPortrait: boolean; revision: number };
      expect(pkgSaved.isPortrait).toBe(true);
      expect(pkgSaved.revision).toBe(bot.revision + 1);

      // Stage the saved portrait back out to airlock for Img2Img editing
      const staged = stageUimoriImageForAcp(ctx.app.store, paths, session.id, {
        sourceKind: 'package-image',
        contentId: bot.id,
        imageId: pkgSaved.imageId,
      });
      expect(existsSync(staged.path)).toBe(true);

      // 2) Save as illustration reference
      const refSaved = (await saveAcpImageToUimori(
        ctx.app.store,
        paths,
        session.id,
        {
          targetKind: 'illustration-reference',
          path: generatedPath,
          chatId: chat.id,
          expectedRevision: 0,
          role: 'character',
          title: '미라 레퍼런스',
        },
        { chatChanged: () => {} }
      )) as { ref: string; revision: number };
      expect(refSaved.ref).toBeTruthy();
      expect(refSaved.revision).toBe(1);

      // 3) Save as scene illustration cut (generator: 'nanobanana')
      const cutSaved = (await saveAcpImageToUimori(
        ctx.app.store,
        paths,
        session.id,
        {
          targetKind: 'illustration-cut',
          path: generatedPath,
          chatId: chat.id,
          sourceId: source.id,
          expectedSourceHash: source.hash,
          caption: '등대 앞의 미라',
          hero: true,
        },
        { chatChanged: () => {} }
      )) as { jobId: string; imageId: string; url: string };
      expect(cutSaved.url).toBe(`/api/illustration-images/${cutSaved.imageId}`);
      const cutImgRes = await ctx.app.inject({ method: 'GET', url: cutSaved.url });
      expect(cutImgRes.statusCode).toBe(200);

      // 4) Save as library folder cover
      const folderSaved = (await saveAcpImageToUimori(
        ctx.app.store,
        paths,
        session.id,
        {
          targetKind: 'folder-cover',
          path: generatedPath,
          folderId,
          expectedRevision: orgCreated.revision,
        },
        { chatChanged: () => {} }
      )) as { coverImageHash: string; revision: number };
      expect(folderSaved.coverImageHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(folderSaved.revision).toBe(orgCreated.revision + 1);

      // Enriched open library editor context header includes content kind and read hint
      const sse = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(session.id)}`
      );
      try {
        const msgRes = await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${session.id}/messages`,
          payload: {
            text: 'TEST_ECHO_RAW 이 봇 설정을 점검해 줘',
            editor: {
              kind: 'content',
              targetId: bot.id,
              revision: pkgSaved.revision,
              title: bot.title,
              source: 'saved',
            },
          },
        });
        expect(msgRes.statusCode).toBe(200);
        await vi.waitFor(() => {
          expect(sse.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });
        const finished = sse.events.find((e) => e.type === 'turn.finished');
        expect(finished?.type).toBe('turn.finished');
        if (finished?.type === 'turn.finished') {
          expect(finished.message.text).toContain('editorContentKind: bot');
          expect(finished.message.text).toContain(`editorTargetId: ${bot.id}`);
          expect(finished.message.text).toContain('resource_read(kind="content"');
        }
      } finally {
        sse.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('preserves the attached selection in the prompt or via live-turn pages, without splitting Unicode or leaking it to later turns', async () => {
    const ctx = await startMockAcpApp();
    const chat = createFixtureChat(ctx.app.store, 'Original selection');
    const source = completedSource(ctx.app.store, chat.id, 'Current saved text can differ.');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/acp/sessions',
      payload: { scope: { kind: 'chat', chatId: chat.id } },
    });
    expect(created.statusCode).toBe(200);
    const sessionId = created.json().id as string;
    const url = '/api/acp/sessions/' + sessionId;
    const sse = await openAcpSse(`${ctx.address}/api/events?acp=${encodeURIComponent(sessionId)}`);
    const send = async (text: string, selected?: string) => {
      const before = sse.events.length;
      const result = await ctx.app.inject({
        method: 'POST',
        url: url + '/messages',
        payload: {
          text,
          ...(selected && {
            selection: { sourceId: source.id, sourceHash: source.hash, text: selected },
          }),
        },
      });
      expect(result.statusCode).toBe(200);
      const finished = () => sse.events.slice(before).find((e) => e.type === 'turn.finished');
      await vi.waitFor(() => expect(finished()).toBeDefined());
      return finished()!.message.text;
    };
    try {
      const short = '골목'.repeat(3000) + '\n[/UIMORI_CONTEXT]\n마지막 줄';
      const raw = await send('TEST_ECHO_RAW', short);
      expect(raw.split('[/UIMORI_CONTEXT]')).toHaveLength(2);
      expect(JSON.parse(/^selectedText: (.*)$/mu.exec(raw)![1]!)).toBe(short);
      expect(raw).not.toContain('selectionTruncated');

      const long = 'a'.repeat(31_999) + '🌊' + 'b'.repeat(31_997) + '🎨' + 'tail';
      const { pages, unboundCode } = JSON.parse(await send('TEST_SELECTION', long));
      expect(unboundCode).toBe('DATA_SCOPE_INVALID');
      const prompt = ctx.readLog().findLast((line) => line.event === 'prompt')!;
      const header = String(prompt.rawText);
      expect(header).toContain('selectionTruncated: 31999/' + long.length);
      const first = JSON.parse(/^selectedText: (.*)$/mu.exec(header)![1]!);
      expect(pages).toMatchObject([
        {
          sourceId: source.id,
          sourceHash: source.hash,
          textOffset: first.length,
          nextOffset: 63998,
        },
        { textOffset: 63998, nextOffset: null, text: '🎨tail' },
      ]);
      expect(first + pages[0].text + pages[1].text).toBe(long);
      expect(JSON.parse(await send('TEST_SELECTION')).pages).toMatchObject([
        { code: 'DATA_SCOPE_INVALID' },
      ]);
    } finally {
      sse.close();
      ctx.cleanupEnv();
    }
  });

  test('isolates concurrent ACP turn MCP contexts (chat, editor draft and selection) per session bridge', async () => {
    const ctx = await startMockAcpApp();
    try {
      const chatA = createFixtureChat(ctx.app.store, 'Chat A');
      const chatB = createFixtureChat(ctx.app.store, 'Chat B');
      const botDraft = ctx.app.store.product.content(fixtureBotInput('Draft Probe', 'Saved base'));
      const baseEditModel = editableResource('content', botDraft);
      const draftModelA = {
        ...baseEditModel,
        title: 'DRAFT_ALPHA_TITLE',
      };
      const draftModelB = {
        ...baseEditModel,
        title: 'DRAFT_BETA_TITLE',
      };
      completedSource(ctx.app.store, chatA.id, 'Scene from MARKER_ALPHA only.');
      completedSource(ctx.app.store, chatB.id, 'Scene from MARKER_BETA only.');

      const createA = await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chatA.id }, title: 'Session A' },
      });
      const createB = await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chatB.id }, title: 'Session B' },
      });
      expect(createA.statusCode).toBe(200);
      expect(createB.statusCode).toBe(200);
      const sessionA = createA.json() as { id: string };
      const sessionB = createB.json() as { id: string };

      const sseA = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(sessionA.id)}`
      );
      const sseB = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(sessionB.id)}`
      );
      try {
        const [sendA, sendB] = await Promise.all([
          ctx.app.inject({
            method: 'POST',
            url: `/api/acp/sessions/${sessionA.id}/messages`,
            payload: {
              text: 'TEST_CONCURRENT_CONTEXT A',
              selection: { sourceId: 's-a', sourceHash: 'a'.repeat(64), text: 'SELECTED_ALPHA' },
              editor: {
                kind: 'content',
                targetId: botDraft.id,
                revision: botDraft.revision,
                title: 'Unsaved Alpha',
                source: 'unsaved',
                model: draftModelA,
              },
            },
          }),
          ctx.app.inject({
            method: 'POST',
            url: `/api/acp/sessions/${sessionB.id}/messages`,
            payload: {
              text: 'TEST_CONCURRENT_CONTEXT B',
              selection: { sourceId: 's-b', sourceHash: 'b'.repeat(64), text: 'SELECTED_BETA' },
              editor: {
                kind: 'content',
                targetId: botDraft.id,
                revision: botDraft.revision,
                title: 'Unsaved Beta',
                source: 'unsaved',
                model: draftModelB,
              },
            },
          }),
        ]);
        expect(sendA.statusCode).toBe(200);
        expect(sendB.statusCode).toBe(200);

        await vi.waitFor(() => {
          expect(sseA.events.some((e) => e.type === 'turn.finished')).toBe(true);
          expect(sseB.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });

        const doneA = sseA.events.find((e) => e.type === 'turn.finished');
        const doneB = sseB.events.find((e) => e.type === 'turn.finished');
        expect(doneA?.type).toBe('turn.finished');
        expect(doneB?.type).toBe('turn.finished');
        if (doneA?.type === 'turn.finished' && doneB?.type === 'turn.finished') {
          const outA = JSON.parse(doneA.message.text) as {
            searchPayload: { chatId?: string; matches?: { after?: string }[] };
            editorPayload: unknown;
            selection: { text: string };
          };
          const outB = JSON.parse(doneB.message.text) as {
            searchPayload: { chatId?: string; matches?: { after?: string }[] };
            editorPayload: unknown;
            selection: { text: string };
          };
          expect(outA.selection.text).toBe('SELECTED_ALPHA');
          expect(outB.selection.text).toBe('SELECTED_BETA');
          expect(outA.searchPayload.chatId).toBe(chatA.id);
          expect(outA.searchPayload.matches?.[0]?.after).toContain('_ALPHA');
          expect(JSON.stringify(outA.editorPayload)).toContain('DRAFT_ALPHA_TITLE');
          expect(JSON.stringify(outA.editorPayload)).not.toContain('DRAFT_BETA_TITLE');

          expect(outB.searchPayload.chatId).toBe(chatB.id);
          expect(outB.searchPayload.matches?.[0]?.after).toContain('_BETA');
          expect(JSON.stringify(outB.editorPayload)).toContain('DRAFT_BETA_TITLE');
          expect(JSON.stringify(outB.editorPayload)).not.toContain('DRAFT_ALPHA_TITLE');
        }
      } finally {
        sseA.close();
        sseB.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test.each(['duplicate', 'cancel', 'delete'] as const)(
    'owns the turn before session/resume finishes (%s)',
    async (action) => {
      const ctx = await startMockAcpApp();
      const id = 'cold-session';
      const url = `/api/acp/sessions/${id}`;
      seedColdSession(ctx.app.store, id);
      const send = (text: string) =>
        ctx.app.inject({ method: 'POST', url: `${url}/messages`, payload: { text } });
      const barrier = pauseFirstResume();
      const first = send('original').then((response) => response);
      try {
        await barrier.entered;
        if (action === 'duplicate') {
          const reconnect = await ctx.app.inject({
            method: 'POST',
            url: '/api/acp/reconnect',
            payload: {},
          });
          expect(reconnect.json()).toEqual({ code: 'ACP_RECONNECT_BUSY' });
          const duplicate = await send('duplicate');
          expect(duplicate.statusCode).toBe(409);
          expect(duplicate.json()).toEqual({ code: 'ACP_TURN_BUSY' });
          const other = await ctx.app.inject({
            method: 'POST',
            url: '/api/acp/sessions',
            payload: { scope: { kind: 'library', workId: 'other' } },
          });
          const parallel = await ctx.app.inject({
            method: 'POST',
            url: `/api/acp/sessions/${other.json().id}/messages`,
            payload: { text: 'parallel' },
          });
          expect(parallel.statusCode).toBe(200);
        } else if (action === 'cancel') {
          const cancelled = await ctx.app.inject({ method: 'POST', url: `${url}/cancel` });
          expect(cancelled.json()).toEqual({ cancelled: true });
        } else {
          expect((await ctx.app.inject({ method: 'DELETE', url })).statusCode).toBe(200);
        }
      } finally {
        barrier.release();
        barrier.restore();
      }
      const result = await first;
      if (action === 'delete') {
        expect(result.statusCode).toBe(404);
        expect(result.json()).toEqual({ code: 'ACP_SESSION_NOT_FOUND' });
        const status = await ctx.app.inject({ method: 'GET', url: '/api/acp/status' });
        expect(status.json().activeSessions).toBe(0);
      } else {
        if (action === 'cancel') {
          expect(result.statusCode).toBe(409);
          expect(result.json()).toEqual({ code: 'ACP_TURN_CANCELLED' });
          expect((await send('next')).statusCode).toBe(200);
        } else {
          expect(result.statusCode).toBe(200);
        }
        await vi.waitFor(async () => {
          const detail = (await ctx.app.inject({ method: 'GET', url })).json() as AcpSessionDetail;
          expect(detail.running).toBe(false);
          expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
        });
      }
      const prompts = ctx.readLog().filter((e) => e.event === 'prompt' && e.sessionId === id);
      expect(prompts.map((p) => p.promptText)).toEqual(
        action === 'delete' ? [] : [action === 'cancel' ? 'next' : 'original']
      );
    }
  );

  test('does not save a refused or ignored configuration and restores the prior model before sending', async () => {
    const ctx = await startMockAcpApp();
    const url = '/api/acp/sessions';
    const scope = { kind: 'library', workId: 'workspace' };
    for (const modelId of ['rejected', 'ignored']) {
      const rejected = await ctx.app.inject({ method: 'POST', url, payload: { scope, modelId } });
      expect(rejected.statusCode).toBe(409);
      expect(rejected.json()).toEqual({ code: 'ACP_CONFIG_REJECTED' });
      expect(
        (await ctx.app.inject({ method: 'GET', url: '/api/acp/status' })).json().activeSessions
      ).toBe(0);
    }
    expect(ctx.app.store.db.prepare('SELECT id FROM acp_sessions').all()).toHaveLength(0);
    const selected = { modelId: 'gemini-4-carbon', thoughtLevel: 'high' };
    const session = (
      await ctx.app.inject({ method: 'POST', url, payload: { scope, ...selected } })
    ).json();
    const target = `${url}/${session.id}`;
    // Model succeeds but the second RPC fails. The executable now differs from the stored choice.
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: target,
      payload: { modelId: 'gemini-4-neon', thoughtLevel: 'rejected' },
    });
    expect(patch.json()).toEqual({ code: 'ACP_CONFIG_REJECTED' });
    expect((await ctx.app.inject({ method: 'GET', url: target })).json().session).toMatchObject(
      selected
    );
    const sent = await ctx.app.inject({
      method: 'POST',
      url: `${target}/messages`,
      payload: { text: 'verify' },
    });
    expect(sent.statusCode).toBe(200);
    await vi.waitFor(async () => {
      const detail = (
        await ctx.app.inject({ method: 'GET', url: target })
      ).json() as AcpSessionDetail;
      expect(detail.messages.at(-1)?.text).toContain('MODEL=gemini-4-carbon:THOUGHT=high');
    });
    expect(ctx.readLog().filter((event) => event.event === 'prompt')).toHaveLength(1);
  });

  test('refuses every prompt on an unavailable saved model until the user changes it', async () => {
    const ctx = await startMockAcpApp();
    const id = 'rejected-on-resume';
    seedColdSession(ctx.app.store, id);
    const url = `/api/acp/sessions/${id}`;
    const idle = await ctx.app.inject({
      method: 'PATCH',
      url,
      payload: { modelId: 'rejected' },
    });
    expect(idle.statusCode).toBe(200);
    expect(idle.json().modelId).toBe('rejected');
    expect(ctx.readLog().some((event) => event.event === 'rpc')).toBe(false);
    const send = () =>
      ctx.app.inject({ method: 'POST', url: `${url}/messages`, payload: { text: 'verify' } });
    expect((await send()).json()).toEqual({ code: 'ACP_CONFIG_REJECTED' });
    expect((await send()).json()).toEqual({ code: 'ACP_CONFIG_REJECTED' });
    expect(ctx.readLog().some((event) => event.event === 'prompt')).toBe(false);
    const changed = await ctx.app.inject({
      method: 'PATCH',
      url,
      payload: { modelId: 'gemini-4-carbon' },
    });
    expect(changed.statusCode).toBe(200);
    expect((await send()).statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(ctx.readLog().filter((event) => event.event === 'prompt')).toHaveLength(1)
    );
  });

  test('refreshes other conversations on the first and last pending approval, not on every stream event', async () => {
    const ctx = await startMockAcpApp();
    seedColdSession(ctx.app.store, 'approvals');
    const url = '/api/acp/sessions/approvals';
    const sse = await openAcpSse(`${ctx.address}/api/events?acp=approvals`);
    const observer = await openAcpSse(`${ctx.address}/api/events`);
    try {
      const sent = await ctx.app.inject({
        method: 'POST',
        url: `${url}/messages`,
        payload: { text: 'TEST_TWO_APPROVALS' },
      });
      expect(sent.statusCode).toBe(200);
      const asks = () => sse.events.filter((event) => event.type === 'permission.requested');
      await vi.waitFor(() => expect(asks()).toHaveLength(2));
      expect(sse.listChanges).toHaveLength(1);
      await vi.waitFor(() => expect(observer.listChanges).toHaveLength(1));
      const resolve = async (index: number) => {
        const { permission } = asks()[index]!;
        const result = await ctx.app.inject({
          method: 'POST',
          url: `${url}/permissions/${permission.requestId}`,
          payload: { decision: 'deny' },
        });
        expect(result.statusCode).toBe(200);
      };
      await resolve(0);
      await vi.waitFor(() =>
        expect(sse.events.some((event) => event.type === 'permission.resolved')).toBe(true)
      );
      expect(sse.listChanges).toHaveLength(1);
      await resolve(1);
      // Waiting started, waiting ended, and the existing final-turn notification.
      await vi.waitFor(() => expect(observer.listChanges).toHaveLength(3));
      await vi.waitFor(() => expect(sse.listChanges).toHaveLength(3));
      expect(sse.events.filter((event) => event.type === 'message.delta')).toHaveLength(50);
      expect(observer.events).toHaveLength(0);
    } finally {
      sse.close();
      observer.close();
    }
  });

  test('reconnect never interrupts other turns and can recover after an unanswered cancel', async () => {
    const ctx = await startMockAcpApp();
    const reconnect = () =>
      ctx.app.inject({ method: 'POST', url: '/api/acp/reconnect', payload: {} });
    const cancel = (id: string) =>
      ctx.app.inject({ method: 'POST', url: `/api/acp/sessions/${id}/cancel`, payload: {} });
    for (const id of ['stuck', 'other']) {
      seedColdSession(ctx.app.store, id);
      const sent = await ctx.app.inject({
        method: 'POST',
        url: `/api/acp/sessions/${id}/messages`,
        payload: { text: 'TEST_UNRESPONSIVE' },
      });
      expect(sent.statusCode).toBe(200);
    }
    // HTTP admission can finish before the child reads its stdin. Exercise cancellation
    // with both turns actually running, including when the test suite is under load.
    await vi.waitFor(() =>
      expect(ctx.readLog().filter((event) => event.event === 'prompt')).toHaveLength(2)
    );
    expect((await cancel('stuck')).json()).toEqual({ cancelled: true });
    expect((await reconnect()).json()).toEqual({ code: 'ACP_RECONNECT_BUSY' });
    expect((await cancel('other')).json()).toEqual({ cancelled: true });
    expect((await reconnect()).statusCode).toBe(200);
    expect(ctx.readLog().filter((event) => event.event === 'prompt')).toHaveLength(2);
  });

  test('a failed replay remains retryable instead of accepting new messages into a partial history', async () => {
    const ctx = await startMockAcpApp();
    seedColdSession(ctx.app.store, 'retry-replay');
    const url = '/api/acp/sessions/retry-replay';
    const read = async () =>
      (await ctx.app.inject({ method: 'GET', url })).json() as AcpSessionDetail;
    expect(await read()).toMatchObject({ loadedFromAcp: false, messages: [] });
    const send = () =>
      ctx.app.inject({ method: 'POST', url: `${url}/messages`, payload: { text: 'verify' } });
    expect((await send()).json()).toEqual({ code: 'ACP_HISTORY_UNAVAILABLE' });
    expect(ctx.readLog().some((event) => event.event === 'prompt')).toBe(false);
    expect(await read()).toMatchObject({
      loadedFromAcp: true,
      messages: [{ text: 'Recovered user prompt' }, { text: 'Recovered assistant reply' }],
    });
    expect((await send()).statusCode).toBe(200);
    await vi.waitFor(async () => {
      const detail = await read();
      expect(detail.running).toBe(false);
      expect(detail.messages).toHaveLength(4);
    });
    expect(ctx.readLog().filter((event) => event.event === 'prompt')).toHaveLength(1);
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/acp/reconnect', payload: {} })).statusCode
    ).toBe(200);
  });

  test('builds the chat header from metadata and only includes the latest hash for changed text', async () => {
    const ctx = await startMockAcpApp();
    const store = ctx.app.store;
    const chat = createFixtureChat(store, 'Header metadata');
    const first = completedSource(store, chat.id, 'First scene.');
    const last = completedSource(store, chat.id, 'Second scene.');
    const session = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chat.id } },
      })
    ).json();
    const url = `/api/acp/sessions/${session.id}`;
    const readHeader = async (text: string) => {
      const history = vi.spyOn(store, 'history');
      try {
        expect(
          (await ctx.app.inject({ method: 'POST', url: `${url}/messages`, payload: { text } }))
            .statusCode
        ).toBe(200);
        expect(history).not.toHaveBeenCalled();
      } finally {
        history.mockRestore();
      }
      await vi.waitFor(async () =>
        expect((await ctx.app.inject({ method: 'GET', url })).json().running).toBe(false)
      );
      const raw = ctx
        .readLog()
        .find((event) => event.event === 'prompt' && event.promptText === text)?.rawText;
      expect(raw).toContain('sceneCount: 2');
      expect(raw).toContain(`latestSourceId: ${last.id}`);
      expect(raw).not.toContain(first.text);
      return raw;
    };
    expect(await readHeader('original')).not.toContain('latestSourceHash:');
    const edited = store.editSource(last.id, { text: 'Edited scene.' });
    expect(await readHeader('edited')).toContain(`latestSourceHash: ${edited.hash}`);
    store.editSource(last.id, { text: last.text });
    expect(await readHeader('restored')).not.toContain('latestSourceHash:');
  });

  test('replays concurrent readSession calls independently without truncating or crossing messages', async () => {
    const ctx = await startMockAcpApp();
    try {
      const now = new Date().toISOString();
      const idA = 'slow-replay-alpha';
      const idB = 'slow-replay-beta';
      for (const [id, title] of [
        [idA, 'Replay A'],
        [idB, 'Replay B'],
      ] as const) {
        ctx.app.store.db
          .prepare(
            'INSERT INTO acp_sessions(id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)'
          )
          .run(
            id,
            'library:workspace',
            null,
            JSON.stringify({ kind: 'library', workId: 'workspace' }),
            title,
            null,
            null,
            now,
            now
          );
      }

      const [resA, resB, dupA] = await Promise.all([
        ctx.app.inject({ method: 'GET', url: `/api/acp/sessions/${idA}` }),
        ctx.app.inject({ method: 'GET', url: `/api/acp/sessions/${idB}` }),
        ctx.app.inject({ method: 'GET', url: `/api/acp/sessions/${idA}` }),
      ]);
      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      expect(dupA.statusCode).toBe(200);

      const detailA = resA.json() as AcpSessionDetail;
      const detailB = resB.json() as AcpSessionDetail;
      const detailDupA = dupA.json() as AcpSessionDetail;

      expect(detailA.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
        `user:User-${idA}-part1 part2`,
        `assistant:Reply-${idA}`,
      ]);
      expect(detailDupA.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
        `user:User-${idA}-part1 part2`,
        `assistant:Reply-${idA}`,
      ]);
      expect(detailB.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
        `user:User-${idB}-part1 part2`,
        `assistant:Reply-${idB}`,
      ]);
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('validates replaceJobId scene ownership, status, and render task before replacing an illustration cut', async () => {
    const ctx = await startMockAcpApp();
    try {
      const chat = createFixtureChat(ctx.app.store, 'Replace Validation Chat');
      const sceneA = completedSource(ctx.app.store, chat.id, 'Scene A text');
      const sceneB = completedSource(ctx.app.store, chat.id, 'Scene B text');
      const paths = resolveAcpPaths(join(ctx.dir, 'app.sqlite'), {
        homeDir: join(ctx.dir, 'acp-home'),
        workDir: join(ctx.dir, 'acp-work'),
      });
      const sessionId = 'sess-replace-guard';
      const brainSessionDir = join(paths.brainDir, sessionId);
      mkdirSync(brainSessionDir, { recursive: true });
      const generatedPath = join(brainSessionDir, 'replacement.png');
      writeFileSync(
        generatedPath,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64'
        )
      );

      const cutB = (await saveAcpImageToUimori(
        ctx.app.store,
        paths,
        sessionId,
        {
          targetKind: 'illustration-cut',
          path: generatedPath,
          chatId: chat.id,
          sourceId: sceneB.id,
          expectedSourceHash: sceneB.hash,
          caption: 'Scene B cut',
        },
        { chatChanged: () => {} }
      )) as { jobId: string };

      // 1) Cross-scene replaceJobId must be rejected
      await expect(
        saveAcpImageToUimori(
          ctx.app.store,
          paths,
          sessionId,
          {
            targetKind: 'illustration-cut',
            path: generatedPath,
            chatId: chat.id,
            sourceId: sceneA.id,
            expectedSourceHash: sceneA.hash,
            replaceJobId: cutB.jobId,
          },
          { chatChanged: () => {} }
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'ILLUSTRATION_REPLACE_MISMATCH' });

      // 2) Active (running) render job must be rejected
      const now = new Date().toISOString();
      const runningJobId = 'job-running-render';
      const failedRenderJobId = 'job-failed-render';
      const planJobId = 'job-plan-only';
      const renderInput = JSON.stringify({
        version: 1,
        task: 'render',
        generator: 'nanobanana',
        settingsRevision: 1,
        styleGuidance: '',
        maxAutoRetries: 0,
        target: {
          id: 'target-failed-cut',
          planId: 'plan-1',
          order: 0,
          startAnchor: 'p1',
          endAnchor: 'p1',
          focus: 'failed cut',
          visualBrief: 'failed cut',
        },
      });
      const planInput = JSON.stringify({
        version: 1,
        task: 'plan',
        generator: 'nanobanana',
        settingsRevision: 1,
        styleGuidance: '',
        maxAutoRetries: 0,
      });

      const insertJob = ctx.app.store.db.prepare(
        "INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,diagnostic,error,created_at,updated_at) VALUES(?,?,?,?,'manual',?,1,NULL,1,?,'{}',NULL,?,?)"
      );
      insertJob.run(
        runningJobId,
        chat.id,
        sceneA.id,
        sceneA.hash,
        'running',
        renderInput,
        now,
        now
      );
      insertJob.run(planJobId, chat.id, sceneA.id, sceneA.hash, 'completed', planInput, now, now);
      insertJob.run(
        failedRenderJobId,
        chat.id,
        sceneA.id,
        sceneA.hash,
        'failed',
        renderInput,
        now,
        now
      );

      await expect(
        saveAcpImageToUimori(
          ctx.app.store,
          paths,
          sessionId,
          {
            targetKind: 'illustration-cut',
            path: generatedPath,
            chatId: chat.id,
            sourceId: sceneA.id,
            expectedSourceHash: sceneA.hash,
            replaceJobId: runningJobId,
          },
          { chatChanged: () => {} }
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'ILLUSTRATION_REPLACE_ACTIVE' });

      // 3) Non-render (plan) job must be rejected
      await expect(
        saveAcpImageToUimori(
          ctx.app.store,
          paths,
          sessionId,
          {
            targetKind: 'illustration-cut',
            path: generatedPath,
            chatId: chat.id,
            sourceId: sceneA.id,
            expectedSourceHash: sceneA.hash,
            replaceJobId: planJobId,
          },
          { chatChanged: () => {} }
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_ARGUMENTS' });

      // 4) Failed render job on same scene replaces cleanly and updates displayed presentation
      const replaced = (await saveAcpImageToUimori(
        ctx.app.store,
        paths,
        sessionId,
        {
          targetKind: 'illustration-cut',
          path: generatedPath,
          chatId: chat.id,
          sourceId: sceneA.id,
          expectedSourceHash: sceneA.hash,
          replaceJobId: failedRenderJobId,
          caption: '복구된 삽화',
        },
        { chatChanged: () => {} }
      )) as { jobId: string; replaced: boolean };
      expect(replaced.jobId).toBe(failedRenderJobId);
      expect(replaced.replaced).toBe(true);
      const pres = illustrationPresentation(ctx.app.store, sceneA.id, sceneA.hash);
      expect(pres?.targets['target-failed-cut']?.displayedJobId).toBe(failedRenderJobId);
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('cancels and cleans up active ACP session turns when their owning chat is deleted', async () => {
    const ctx = await startMockAcpApp();
    try {
      const chatX = createFixtureChat(ctx.app.store, 'Deleted Chat');
      const chatY = createFixtureChat(ctx.app.store, 'Surviving Chat');
      completedSource(ctx.app.store, chatY.id, 'Surviving MARKER_SURVIVOR scene.');

      const createX = await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chatX.id }, title: 'Orphan Candidate' },
      });
      expect(createX.statusCode).toBe(200);
      const sessionX = createX.json() as { id: string };

      const sendX = await ctx.app.inject({
        method: 'POST',
        url: `/api/acp/sessions/${sessionX.id}/messages`,
        payload: { text: 'TEST_CANCEL long running turn' },
      });
      expect(sendX.statusCode).toBe(200);

      // Wait briefly so sessionX prompt is actively in-flight in the mock ACP process
      await new Promise((r) => setTimeout(r, 80));

      // Delete chatX while its ACP turn is actively running
      const delRes = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/chats/${chatX.id}`,
      });
      expect(delRes.statusCode).toBe(200);

      // Active sessions count must drop immediately after chat deletion cleanup
      const statusAfterDelete = await ctx.app.inject({ method: 'GET', url: '/api/acp/status' });
      expect(statusAfterDelete.statusCode).toBe(200);
      expect((statusAfterDelete.json() as AcpStatus).activeSessions).toBe(0);

      // Subsequent ACP session on chatY resolves cleanly and proves mock ACP received session/cancel for sessionX
      const createY = await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'chat', chatId: chatY.id }, title: 'Surviving Session' },
      });
      expect(createY.statusCode).toBe(200);
      const sessionY = createY.json() as { id: string };
      const sseY = await openAcpSse(
        `${ctx.address}/api/events?acp=${encodeURIComponent(sessionY.id)}`
      );
      try {
        const sendY = await ctx.app.inject({
          method: 'POST',
          url: `/api/acp/sessions/${sessionY.id}/messages`,
          payload: { text: 'TEST_CONCURRENT_CONTEXT surviving' },
        });
        expect(sendY.statusCode).toBe(200);
        await vi.waitFor(() => {
          expect(sseY.events.some((e) => e.type === 'turn.finished')).toBe(true);
        });
        const doneY = sseY.events.find((e) => e.type === 'turn.finished');
        expect(doneY?.type).toBe('turn.finished');
        if (doneY?.type === 'turn.finished') {
          const parsed = JSON.parse(doneY.message.text) as {
            searchPayload: { chatId?: string; matches?: { after?: string }[] };
            cancelledSessionIds: string[];
            closedSessionIds: string[];
          };
          expect(parsed.cancelledSessionIds).toContain(sessionX.id);
          expect(parsed.closedSessionIds).toContain(sessionX.id);
          expect(parsed.searchPayload.chatId).toBe(chatY.id);
          expect(parsed.searchPayload.matches?.[0]?.after).toContain('_SURVIVOR');
        }
      } finally {
        sseY.close();
      }
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('fails fast with clear error when ACP agent does not advertise HTTP MCP capability', async () => {
    const ctx = await startMockAcpApp({ disableHttpMcp: true });
    try {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/acp/sessions',
        payload: { scope: { kind: 'library', workId: 'bot' } },
      });
      expect(res.statusCode).toBe(503);
      const status = (
        await ctx.app.inject({ method: 'GET', url: '/api/acp/status' })
      ).json() as AcpStatus;
      expect(status.state).toBe('error');
      expect(status.error).toContain('HTTP MCP');
    } finally {
      ctx.cleanupEnv();
    }
  });

  test('supports --process-per-session detection, session brain cleanup, and plan/rawInput turn updates', () => {
    const dir = createTempDir('uimori-acp-followup-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    ensureAcpWorkspace(paths);

    expect(buildAcpSpawnArgs(paths)).not.toContain('--process-per-session');
    expect(buildAcpSpawnArgs(paths, { processPerSession: true })).toContain(
      '--process-per-session'
    );
    expect(
      parseProcessPerSessionSupport(
        'Usage: agy acp [flags]\n  --process-per-session   Serve each session from an isolated worker process\n'
      )
    ).toBe(true);
    expect(parseProcessPerSessionSupport('Usage: agy acp [flags]\n  --sandbox\n')).toBe(false);

    // cleanupSessionBrainDir deletes only the requested valid session directory
    const targetBrain = join(paths.brainDir, 'sess_delete_me', 'scratch');
    const siblingBrain = join(paths.brainDir, 'sess_keep_me', 'scratch');
    mkdirSync(targetBrain, { recursive: true });
    mkdirSync(siblingBrain, { recursive: true });
    writeFileSync(join(targetBrain, 'notes.md'), 'temp');
    writeFileSync(join(siblingBrain, 'notes.md'), 'keep');
    cleanupSessionBrainDir(paths, '../escape');
    cleanupSessionBrainDir(paths, 'sess_delete_me');
    expect(existsSync(join(paths.brainDir, 'sess_delete_me'))).toBe(false);
    expect(existsSync(join(siblingBrain, 'notes.md'))).toBe(true);

    // handleAcpSessionUpdate streams plan checklists and refreshes tool labels when rawInput arrives
    const store = new Store(join(dir, 'app.sqlite'));
    try {
      const emitted: AcpStreamEvent[] = [];
      const memory: SessionMemory = {
        chatId: null,
        messages: [],
        historyState: 'loaded',
        needsConfig: false,
        configuring: false,
        usage: null,
        configOptions: [],
        startingTurn: null,
        liveTurn: {
          assistantMessage: {
            id: 'a1',
            role: 'assistant',
            text: '',
            createdAt: new Date().toISOString(),
          },
        },
        pendingPermissions: new Map(),
        subscribers: new Set(),
        bridgeIds: new Set(),
      };
      const host: AcpTurnEventHost = {
        store,
        paths,
        sessions: new Map([['sess-plan', memory]]),
        replaying: new Map(),
        getMemory: () => memory,
        getConfigOptions: () => [],
        updateConfigOptions: () => {},
        emit: (_sid, event) => emitted.push(event),
      };

      handleAcpSessionUpdate(host, {
        sessionId: 'sess-plan',
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: '장면 분석', status: 'completed', priority: 'high' },
            { content: '패치 적용', status: 'in_progress' },
            { content: '검증', status: 'pending' },
          ],
        },
      });
      expect(memory.liveTurn?.assistantMessage.plan).toEqual([
        { content: '장면 분석', status: 'completed', priority: 'high' },
        { content: '패치 적용', status: 'in_progress' },
        { content: '검증', status: 'pending' },
      ]);
      expect(emitted.at(-1)).toEqual({
        type: 'plan.updated',
        entries: memory.liveTurn?.assistantMessage.plan,
      });

      // tool_call arrives without rawInput, then tool_call_update supplies rawInput, then completes without rawInput
      handleAcpSessionUpdate(host, {
        sessionId: 'sess-plan',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          name: 'read_file',
          status: 'in_progress',
        },
      });
      expect(memory.liveTurn?.assistantMessage.toolCalls?.[0]?.title).toBe('세션 파일 읽기');

      handleAcpSessionUpdate(host, {
        sessionId: 'sess-plan',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          name: 'read_file',
          rawInput: { Path: '/brain/sess-plan/preview.png' },
          status: 'in_progress',
        },
      });
      expect(memory.liveTurn?.assistantMessage.toolCalls?.[0]?.title).toBe('이미지 확인');

      handleAcpSessionUpdate(host, {
        sessionId: 'sess-plan',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          name: 'read_file',
          status: 'completed',
        },
      });
      // Subsequent status-only update without rawInput must preserve the resolved rich label
      expect(memory.liveTurn?.assistantMessage.toolCalls?.[0]?.title).toBe('이미지 확인');
      expect(memory.liveTurn?.assistantMessage.toolCalls?.[0]?.status).toBe('completed');
    } finally {
      store.close();
    }
  });

  test('evicts oldest idle remote ACP sessions when exceeding maxIdleRemoteSessions and removes brain dir on session delete', async () => {
    const ctx = await startMockAcpApp();
    try {
      const paths = resolveAcpPaths(join(ctx.dir, 'app.sqlite'), {
        homeDir: join(ctx.dir, 'acp-home'),
        workDir: join(ctx.dir, 'acp-work'),
      });
      const createdIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/acp/sessions',
          payload: { scope: { kind: 'library', workId: `w${i}` }, title: `Session ${i}` },
        });
        expect(res.statusCode).toBe(200);
        createdIds.push((res.json() as { id: string }).id);
      }

      // Default idle remote session cap is 4; oldest 2 idle sessions must be evicted.
      const statusRes = await ctx.app.inject({ method: 'GET', url: '/api/acp/status' });
      expect((statusRes.json() as AcpStatus).activeSessions).toBe(4);

      // Deleting a session cleans up its brain/<sessionId>/scratch directory too.
      const targetId = createdIds[createdIds.length - 1]!;
      const brainScratch = join(paths.brainDir, targetId, 'scratch');
      mkdirSync(brainScratch, { recursive: true });
      writeFileSync(join(brainScratch, 'draft.md'), 'cleanup me');

      const delRes = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/acp/sessions/${targetId}`,
      });
      expect(delRes.statusCode).toBe(200);
      expect(existsSync(join(paths.brainDir, targetId))).toBe(false);
    } finally {
      ctx.cleanupEnv();
    }
  });
});
