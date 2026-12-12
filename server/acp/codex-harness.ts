import type { AcpConfigOption, AcpHarnessStatus } from '../../core/acp.js';
import { CODEX_ENDPOINT, HELPER_BASE_INSTRUCTIONS } from '../../core/codex-protocol.js';
import { PROTOCOL_OPTION_VALUES } from '../../core/model-capabilities.js';
import type { CodexRuntimeService } from '../providers/codex-runtime.js';
import { HarnessError, type HarnessTools, type HarnessTurn } from './harness-turn.js';

const effortLabels: Record<string, string> = {
  none: '없음',
  minimal: '최소',
  low: '낮음',
  medium: '중간',
  high: '높음',
  xhigh: '매우 높음',
  max: '최대',
};

function configOptions(
  models: Awaited<ReturnType<CodexRuntimeService['catalog']>>
): AcpConfigOption[] {
  const options: AcpConfigOption[] = [
    {
      id: 'model',
      name: '모델',
      currentValue: models[0].id,
      options: models.map(({ id, name }) => ({ value: id, name })),
    },
  ];
  for (const model of models) {
    const levels = model.options?.thinking;
    if (!levels?.length) continue;
    options.push({
      id: `thought_level:${model.id}`,
      category: 'thought_level',
      name: '사고 강도',
      currentValue: levels[0],
      options: PROTOCOL_OPTION_VALUES.reasoningEffort
        .filter((value) => levels.includes(value))
        .map((value) => ({ value, name: effortLabels[value] ?? value })),
    });
  }
  return options;
}

const loginHint = '설정 → 에이전트와 MCP에서 Codex에 로그인해 주세요.';

export class CodexHarness {
  private readonly runtime: CodexRuntimeService;

  constructor(runtime: CodexRuntimeService) {
    this.runtime = runtime;
  }

  async status(): Promise<AcpHarnessStatus> {
    const base: AcpHarnessStatus = {
      harness: 'codex',
      state: 'error',
      version: null,
      configOptions: [],
      loginCommand: '',
      error: null,
    };
    try {
      const status = await this.runtime.status();
      base.version = status.version ?? null;
      if (!status.available) {
        if (status.error === 'CODEX_DISABLED' || status.error === 'CODEX_NOT_INSTALLED')
          return {
            ...base,
            state: 'missing',
            error: '서버에서 Codex CLI를 설치하고 연결을 켜 주세요.',
          };
        return { ...base, error: '설정 → 에이전트와 MCP에서 Codex 연결 상태를 확인해 주세요.' };
      }
      if (!status.authenticated) return { ...base, state: 'login_required', error: loginHint };
      const models = await this.runtime.catalog({ forHelper: true });
      if (models.length) return { ...base, state: 'idle', configOptions: configOptions(models) };
    } catch {
      return { ...base, error: 'Codex 연결과 모델 목록을 확인하지 못했어요.' };
    }
    return { ...base, error: '사용할 수 있는 Codex 모델이 없어요.' };
  }

  async run(turn: HarnessTurn, tools: HarnessTools): Promise<void> {
    const effort = PROTOCOL_OPTION_VALUES.reasoningEffort.find(
      (value) => value === turn.thoughtLevel
    );
    if (turn.thoughtLevel && !effort)
      throw new HarnessError('Codex 사고 강도를 다시 선택해 주세요.');
    let streamed = false;
    const result = await this.runtime.executeAgent(
      { id: 'codex-helper', protocol: 'codex-app-server-v1', endpoint: CODEX_ENDPOINT },
      {
        role: 'helper',
        modelId: turn.modelId,
        reasoningEffort: effort,
        baseInstructions: HELPER_BASE_INSTRUCTIONS,
        developerInstructions: turn.instructions,
        text: turn.text,
        input: [
          { type: 'text', text: turn.text, text_elements: [] },
          ...turn.images.map((image) => ({
            type: 'image',
            url: `data:${image.mimeType};base64,${image.data}`,
          })),
        ],
        tools: tools.definitions,
      },
      {
        signal: turn.signal,
        helperThread: { id: turn.remoteId, onStarted: turn.onRemoteId, onUsage: turn.onUsage },
        onProgress: ({ text }) => {
          streamed = true;
          turn.onText(text);
        },
        onCommentary: (text) => turn.onThought(`${text}\n`),
        onToolCall: async (call, signal) => {
          const response = await tools.call(call.name, call.arguments, signal);
          return {
            success: !response.isError,
            text: response.content
              .flatMap((block) => (block.type === 'text' ? [block.text] : []))
              .join('\n'),
            images: response.content.flatMap((block) =>
              block.type === 'image' && block.mimeType === 'image/webp'
                ? [{ mime: 'image/webp' as const, base64: block.data }]
                : []
            ),
          };
        },
      }
    );
    turn.signal.throwIfAborted();
    if (result.status !== 'completed') {
      const code = result.error?.code;
      if (code === 'CODEX_LOGIN_REQUIRED' || code === 'CODEX_AUTH_CHANGED')
        throw new HarnessError(loginHint);
      if (turn.remoteId && (code === 'CODEX_INVALID_THREAD' || code === 'CODEX_REQUEST_FAILED'))
        throw new HarnessError(
          'Codex 대화를 이어가지 못했어요. 서버에 저장된 Codex 대화 기록과 연결을 확인해 주세요.'
        );
      if (code === 'TIMEOUT') throw new HarnessError('Codex 응답 시간이 초과됐어요.');
      throw new HarnessError('Codex 요청을 완료하지 못했어요. 연결과 사용 한도를 확인해 주세요.');
    }
    if (!streamed) turn.onText(result.text);
  }
}
