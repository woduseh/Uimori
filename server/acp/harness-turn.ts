import { randomUUID } from 'node:crypto';
import type { AcpToolCallState, AcpImageAttachment, AcpUsageState } from '../../core/acp.js';
import type { AcpPermissionWireParams } from './permission-gate.js';
import {
  acpMcpToolDefinitions,
  type executeAcpMcpTool,
  type McpToolDefinition,
} from '../helper/mcp-tools.js';

export type HarnessTurn = {
  sessionId: string;
  remoteId: string | null;
  onRemoteId: (id: string) => void;
  modelId: string;
  thoughtLevel: string | null;
  instructions: string;
  text: string;
  images: AcpImageAttachment[];
  signal: AbortSignal;
  onText: (text: string) => void;
  onThought: (text: string) => void;
  onUsage: (usage: AcpUsageState) => void;
};

export type HarnessTools = {
  definitions: McpToolDefinition[];
  call: (name: string, args: unknown, signal: AbortSignal) => ReturnType<typeof executeAcpMcpTool>;
};

export class HarnessError extends Error {}

export function harnessTools(
  turn: HarnessTurn,
  execute: HarnessTools['call'],
  authorize: (wire: AcpPermissionWireParams, signal: AbortSignal) => Promise<'allow' | 'deny'>,
  finish: (id: string, status: AcpToolCallState['status']) => void
): HarnessTools {
  const definitions = acpMcpToolDefinitions().filter((tool) => tool.name !== 'image_studio');
  const rejected = (text: string) => ({
    content: [{ type: 'text' as const, text }],
    isError: true as const,
  });
  return {
    definitions,
    call: async (name, args, requestSignal) => {
      const signal = AbortSignal.any([turn.signal, requestSignal]);
      signal.throwIfAborted();
      if (!definitions.some((tool) => tool.name === name))
        return rejected('사용할 수 없는 도구예요.');
      const toolCallId = randomUUID();
      const chosen = await authorize(
        {
          sessionId: turn.sessionId,
          toolCall: { toolCallId, name: `mcp_uimori_${name}`, rawInput: args },
        },
        signal
      );
      signal.throwIfAborted();
      if (chosen !== 'allow')
        return rejected('도구 실행이 거절됐어요. 같은 작업을 다시 요청하지 마세요.');
      let success = false;
      try {
        const result = await execute(name, args, signal);
        success = !result.isError;
        return result;
      } finally {
        finish(toolCallId, success ? 'completed' : 'failed');
      }
    },
  };
}
