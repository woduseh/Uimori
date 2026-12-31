import type { AcpPermissionRisk } from '../../core/acp.js';
import { evalFlag } from '../helper/agent-action-types.js';
import { agentPermissions } from '../helper/agent-permissions.js';
import { findAgentTool, findAgentToolSpec, isAgentToolDelete } from '../helper/agent-tools.js';
import type { Store } from '../store.js';
import {
  extractSearchTargetPath,
  extractUrlTarget,
  isAllowedAcpImageFilePath,
  isAllowedAcpReadPath,
  isAllowedAcpSearchPath,
  isAllowedAcpWritePath,
  isSafePublicHttpUrl,
  isUimoriMcpServerName,
  stripUimoriMcpToolPrefix,
  type PreToolUseAllowlistRoots,
} from './pretool-allowlist-hook.js';

export type AcpPermissionOption = {
  optionId: string;
  kind?: string;
  name?: string;
};

export type AcpPermissionWireParams = {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    title?: string;
    rawInput?: unknown;
  };
  options?: AcpPermissionOption[];
};

export type AcpPermissionDecision =
  | {
      outcome: 'allow';
      toolName: string;
      action?: string;
      title: string;
    }
  | {
      outcome: 'deny';
      toolName: string;
      action?: string;
      title: string;
      reason: string;
    }
  | {
      outcome: 'ask';
      toolName: string;
      action?: string;
      risk: AcpPermissionRisk;
      title: string;
      summary: string;
    };

export type ParsedRawInput =
  | { status: 'omitted'; value: Record<string, unknown> }
  | { status: 'valid'; value: Record<string, unknown> }
  | { status: 'invalid' };

const ALLOWED_BUILTIN_TOOLS = new Map<string, string>([
  ['search_web', '웹 검색'],
  ['update_steps', '진행 단계 정리'],
  ['update_focus', '작업 상태 갱신'],
  ['ask_question', '질문하기'],
  ['define_subagent', '서브에이전트 정의'],
  ['manage_subagents', '서브에이전트 관리'],
  ['manage_task', '작업 관리'],
]);

const SESSION_SEARCH_TOOLS = new Set(['find_by_name', 'grep_search', 'list_dir']);
const PUBLIC_URL_TOOLS = new Set(['read_url', 'read_url_content']);

export function parseRawInput(rawInput: unknown): ParsedRawInput {
  if (rawInput === undefined) {
    return { status: 'omitted', value: {} };
  }
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return { status: 'valid', value: rawInput as Record<string, unknown> };
  }
  if (typeof rawInput === 'string' && rawInput.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawInput);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { status: 'valid', value: parsed as Record<string, unknown> };
      }
    } catch {
      return { status: 'invalid' };
    }
  }
  return { status: 'invalid' };
}

export function normalizeRawInput(rawInput: unknown): Record<string, unknown> {
  const parsed = parseRawInput(rawInput);
  return parsed.status === 'invalid' ? {} : parsed.value;
}

export function stripUimoriPrefix(name: string): string | null {
  return stripUimoriMcpToolPrefix(name);
}

export function resolveOptionId(
  options: AcpPermissionOption[] | undefined,
  decision: 'allow' | 'deny'
): string {
  const list = Array.isArray(options) ? options : [];
  if (decision === 'allow') {
    const match =
      list.find((opt) => opt.kind === 'allow_once') ??
      list.find((opt) => opt.optionId === 'allow') ??
      list.find((opt) => opt.kind?.startsWith('allow'));
    return match?.optionId ?? 'allow';
  }
  const match =
    list.find((opt) => opt.kind === 'reject_once') ??
    list.find((opt) => opt.optionId === 'deny') ??
    list.find((opt) => opt.kind?.startsWith('reject'));
  return match?.optionId ?? 'deny';
}

function truncate(text: string, max = 90): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function describeToolAction(
  store: Store,
  toolName: string,
  action: string | undefined,
  args: Record<string, unknown>
): { title: string; summary: string } {
  const key = action ? `${toolName}:${action}` : toolName;
  const chatId = typeof args.chatId === 'string' ? args.chatId : undefined;
  const lookupChatTitle = () => {
    if (!chatId) return undefined;
    try {
      return store.chat(chatId).title;
    } catch {
      return chatId;
    }
  };
  switch (key) {
    case 'chat_manage:delete': {
      const title = lookupChatTitle();
      return {
        title: '채팅 삭제',
        summary: title
          ? `"${truncate(title, 60)}" 채팅을 영구 삭제합니다.`
          : '선택한 채팅을 영구 삭제합니다.',
      };
    }
    case 'resource_save:delete': {
      const kind = typeof args.kind === 'string' ? args.kind : '자료';
      const id = typeof args.id === 'string' ? args.id : '';
      return {
        title: '서재 자료 삭제',
        summary: id
          ? `${kind} 항목(${truncate(id, 40)})을 서재에서 삭제합니다.`
          : '선택한 서재 자료를 삭제합니다.',
      };
    }
    case 'resource_save:asset_delete': {
      const assetKind = typeof args.assetKind === 'string' ? args.assetKind : '에셋';
      const target =
        typeof args.assetId === 'string'
          ? args.assetId
          : typeof args.assetName === 'string'
            ? args.assetName
            : typeof args.imageId === 'string'
              ? args.imageId
              : '';
      return {
        title: args.pruneUnused === true ? '미사용 에셋 정리' : '작품·테마 에셋 삭제',
        summary:
          args.pruneUnused === true
            ? `참조되지 않는 ${assetKind} 항목을 정리합니다.`
            : target
              ? `${assetKind} 항목(${truncate(target, 40)})을 삭제합니다.`
              : `선택한 ${assetKind} 항목을 삭제합니다.`,
      };
    }
    case 'story_edit:delete':
      return {
        title: '원고 장면 삭제',
        summary:
          args.scope === 'following'
            ? '선택한 장면과 그 하위 분기 장면들을 삭제합니다.'
            : '선택한 장면을 원고 트리에서 삭제합니다.',
      };
    case 'illustration_manage:cut_delete':
      return {
        title: '삽화 컷 삭제',
        summary: '선택한 장면의 삽화 컷을 삭제합니다.',
      };
    case 'settings_manage:model_delete':
      return {
        title: '모델 프리셋 삭제',
        summary: '저장된 모델 프리셋을 삭제합니다.',
      };
    case 'settings_manage:combination_delete':
      return {
        title: '프롬프트 조합 삭제',
        summary: '저장된 프롬프트 조합 프리셋을 삭제합니다.',
      };
    case 'settings_manage:presentation_delete':
      return {
        title: args.kind === 'palette' ? '팔레트 삭제' : '서체 삭제',
        summary:
          args.kind === 'palette'
            ? '저장된 색상 팔레트를 삭제합니다.'
            : '등록된 사용자 서체를 삭제합니다.',
      };
    case 'task_control:scene_request': {
      const prompt = typeof args.request === 'string' ? truncate(args.request, 80) : '';
      return {
        title: '새 장면 생성 요청',
        summary: prompt
          ? `본문 모델로 새 장면을 생성합니다: "${prompt}"`
          : '본문 모델로 새 장면을 생성합니다.',
      };
    }
    case 'task_control:scene_translate':
      return {
        title: '장면 번역 요청',
        summary: '번역 모델로 선택한 장면의 번역을 실행합니다.',
      };
    case 'task_control:retry':
      return {
        title: '작업 재시도',
        summary: '실패하거나 취소된 생성 작업을 다시 실행합니다.',
      };
    case 'context_notes:ledger_write':
      return {
        title: '서사 상태 기록 삭제',
        summary: '선택한 서사 상태 기록을 삭제합니다.',
      };
    case 'illustration_manage:generate':
      return {
        title: '삽화 생성',
        summary: '삽화 모델로 새 삽화를 생성합니다.',
      };
    case 'illustration_manage:cut_redraw':
      return {
        title: '삽화 다시 그리기',
        summary: '삽화 모델로 선택한 컷을 다시 생성합니다.',
      };
    case 'illustration_manage:cut_revise':
      return {
        title: '삽화 수정 생성',
        summary: '수정 지시를 반영해 삽화를 다시 생성합니다.',
      };
    case 'settings_manage:vertex_compare':
      return {
        title: 'Vertex 리전 응답 비교',
        summary: '여러 Vertex 리전에 테스트 호출을 보내 응답 속도를 비교합니다.',
      };
    default:
      return {
        title: action ? `${toolName} (${action})` : toolName,
        summary: '도구 실행을 계속할지 확인해 주세요.',
      };
  }
}

const UIMORI_TOOL_LABELS: Record<string, string> = {
  db_query: '데이터 조회',
  resource_read: '서재 자료 읽기',
  resource_patch: '서재 자료 수정',
  resource_save: '서재 자료 저장',
  entity_manage: '서사 그래프 관리',
  code_check: '스크립트 검사',
  chat_manage: '채팅 관리',
  story_edit: '장면 편집',
  context_notes: '컨텍스트와 사용자 메모',
  illustration_manage: '삽화 관리',
  image_studio: '이미지 작업실',
  script_run: '스크립트 실행',
  settings_manage: '설정 관리',
  guide_read: '가이드 읽기',
  task_control: '작업 제어',
};

function formatUimoriToolLabel(toolName: string, args: Record<string, unknown>): string {
  const action = typeof args.action === 'string' ? args.action : undefined;
  const base = UIMORI_TOOL_LABELS[toolName] ?? toolName;
  return action ? `${base} (${action})` : base;
}

export function formatToolCallLabel(rawName: string, rawInput?: unknown): string {
  const args = normalizeRawInput(rawInput);
  const builtinLabel = ALLOWED_BUILTIN_TOOLS.get(rawName);
  if (builtinLabel) return builtinLabel;
  if (rawName === 'invoke_subagent') {
    if (args.TypeName === 'image-generator') return '나노바나나 이미지 생성';
    if (args.TypeName === 'research') return '자료 조사 서브에이전트';
    return typeof args.Role === 'string' && args.Role.trim()
      ? `서브에이전트 (${truncate(args.Role, 32)})`
      : '서브에이전트 호출';
  }
  if (rawName === 'send_message') return '서브에이전트 메시지';
  if (rawName === 'generate_image') return '나노바나나 이미지 생성';
  if (rawName === 'read_file') {
    const filePath = typeof args.Path === 'string' ? args.Path : '';
    return /\.(png|jpe?g|webp|gif|avif)$/iu.test(filePath) ? '이미지 확인' : '세션 파일 읽기';
  }
  if (rawName === 'write_file') return '세션 파일 작성';
  if (rawName === 'edit_file') return '세션 파일 수정';
  if (SESSION_SEARCH_TOOLS.has(rawName)) return '세션 파일 검색';
  if (PUBLIC_URL_TOOLS.has(rawName)) return '웹 페이지 읽기';
  if (rawName === 'list_resources') return '리소스 목록 확인';
  if (rawName === 'read_resource') return '리소스 읽기';
  if (rawName === 'call_mcp_tool' && isUimoriMcpServerName(args.ServerName)) {
    const toolName = typeof args.ToolName === 'string' ? args.ToolName : '';
    const innerArgs = normalizeRawInput(args.Arguments);
    if (toolName) return formatUimoriToolLabel(toolName, innerArgs);
  }
  const stripped = stripUimoriPrefix(rawName);
  if (!stripped) return rawName;
  return formatUimoriToolLabel(stripped, args);
}

function evaluateUimoriToolPermission(
  store: Store,
  rawName: string,
  toolName: string,
  parsedInput: Exclude<ParsedRawInput, { status: 'invalid' }>
): AcpPermissionDecision {
  const spec = findAgentToolSpec(toolName);
  const tool = findAgentTool(toolName);
  if (!spec || !tool) {
    return {
      outcome: 'deny',
      toolName: rawName,
      title: rawName,
      reason: '등록되지 않은 Uimori 도구예요.',
    };
  }
  const args = parsedInput.value;
  const action =
    typeof args.action === 'string' && args.action.length > 0 ? args.action : undefined;
  const label = formatUimoriToolLabel(toolName, args);

  if (tool.kind === 'multi') {
    if (parsedInput.status !== 'valid' || !action || !Object.hasOwn(tool.actions, action)) {
      return {
        outcome: 'deny',
        toolName,
        ...(action ? { action } : {}),
        title: label,
        reason: '실행할 도구 작업(action)이 지정되지 않았거나 올바르지 않아요.',
      };
    }
  }

  if (isAgentToolDelete(spec, args)) {
    const described = describeToolAction(store, toolName, action, args);
    return {
      outcome: 'ask',
      toolName,
      action,
      risk: 'delete',
      title: described.title,
      summary: described.summary,
    };
  }

  const actionEffects =
    tool.kind === 'single' ? tool.effects : action ? tool.actions[action]?.effects : undefined;
  const isPaidAction =
    (action !== undefined && (spec.paidActions?.includes(action) ?? false)) ||
    (actionEffects ? evalFlag(actionEffects.paid, args) : false);
  if (isPaidAction) {
    const confirmPaid = agentPermissions(store.db).helperConfirmPaidGeneration;
    if (confirmPaid) {
      const described = describeToolAction(store, toolName, action, args);
      return {
        outcome: 'ask',
        toolName,
        action,
        risk: 'paid',
        title: described.title,
        summary: described.summary,
      };
    }
    return { outcome: 'allow', toolName, action, title: label };
  }

  return { outcome: 'allow', toolName, action, title: label };
}

export function evaluateAcpPermission(
  store: Store,
  params: AcpPermissionWireParams,
  roots?: PreToolUseAllowlistRoots
): AcpPermissionDecision {
  const rawName = params.toolCall?.name ?? params.toolCall?.title ?? '';
  const parsedInput = parseRawInput(params.toolCall?.rawInput);
  if (parsedInput.status === 'invalid') {
    return {
      outcome: 'deny',
      toolName: rawName || 'unknown',
      title: rawName ? formatToolCallLabel(rawName) : '잘못된 도구 입력',
      reason: '도구 입력 형식이 올바르지 않아 실행을 차단했어요.',
    };
  }
  const args = parsedInput.value;
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
  const allowRoots = roots ?? {};

  const builtinLabel = ALLOWED_BUILTIN_TOOLS.get(rawName);
  if (builtinLabel) {
    return { outcome: 'allow', toolName: rawName, title: builtinLabel };
  }

  if (rawName === 'list_resources' || rawName === 'read_resource') {
    if (isUimoriMcpServerName(args.ServerName)) {
      return { outcome: 'allow', toolName: rawName, title: formatToolCallLabel(rawName, args) };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: formatToolCallLabel(rawName, args),
      reason: 'Uimori MCP 서버의 리소스만 읽을 수 있어요.',
    };
  }

  if (rawName === 'invoke_subagent') {
    const typeName = typeof args.TypeName === 'string' ? args.TypeName.trim() : '';
    const workspace = typeof args.Workspace === 'string' ? args.Workspace.trim() : '';
    if (typeName && typeName !== 'browser' && (!workspace || workspace === 'inherit')) {
      return { outcome: 'allow', toolName: rawName, title: formatToolCallLabel(rawName, args) };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: formatToolCallLabel(rawName, args),
      reason:
        typeName === 'browser'
          ? '브라우저 서브에이전트는 도우미 모드에서 사용할 수 없어요.'
          : '서브에이전트 형식이 올바르지 않거나 지원되지 않는 워크스페이스 모드예요.',
    };
  }

  if (rawName === 'send_message') {
    const recipient = typeof args.Recipient === 'string' ? args.Recipient.trim() : '';
    if (recipient) {
      return { outcome: 'allow', toolName: rawName, title: '서브에이전트 메시지' };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: '서브에이전트 메시지',
      reason: '메시지 수신자 ID가 비어 있어요.',
    };
  }

  if (rawName === 'generate_image') {
    const imagePaths = args.ImagePaths;
    const pathsOk =
      imagePaths === undefined ||
      (Array.isArray(imagePaths) &&
        imagePaths.every((item) => isAllowedAcpImageFilePath(item, allowRoots, sessionId)));
    if (pathsOk) {
      return { outcome: 'allow', toolName: rawName, title: '나노바나나 이미지 생성' };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: '이미지 생성',
      reason: '허용된 이미지 경로만 편집 입력으로 사용할 수 있어요.',
    };
  }

  if (rawName === 'read_file') {
    if (isAllowedAcpReadPath(args.Path, allowRoots, sessionId)) {
      return { outcome: 'allow', toolName: rawName, title: formatToolCallLabel(rawName, args) };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: formatToolCallLabel(rawName, args),
      reason: '현재 세션 작업 폴더와 Uimori MCP 문서 범위의 파일만 읽을 수 있어요.',
    };
  }

  if (rawName === 'write_file' || rawName === 'edit_file') {
    if (isAllowedAcpWritePath(args.Path, allowRoots, sessionId)) {
      return { outcome: 'allow', toolName: rawName, title: formatToolCallLabel(rawName, args) };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: formatToolCallLabel(rawName, args),
      reason: '현재 세션 작업 폴더(scratch) 안에서만 파일을 작성·수정할 수 있어요.',
    };
  }

  if (SESSION_SEARCH_TOOLS.has(rawName)) {
    if (isAllowedAcpSearchPath(extractSearchTargetPath(args), allowRoots, sessionId)) {
      return { outcome: 'allow', toolName: rawName, title: '세션 파일 검색' };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: '세션 파일 검색',
      reason: '현재 세션 작업 폴더 범위 안에서만 파일을 검색할 수 있어요.',
    };
  }

  if (PUBLIC_URL_TOOLS.has(rawName)) {
    if (isSafePublicHttpUrl(extractUrlTarget(args))) {
      return { outcome: 'allow', toolName: rawName, title: '웹 페이지 읽기' };
    }
    return {
      outcome: 'deny',
      toolName: rawName,
      title: '웹 페이지 읽기',
      reason: '공개 http/https 웹 주소만 읽을 수 있어요.',
    };
  }

  if (rawName === 'call_mcp_tool') {
    if (!isUimoriMcpServerName(args.ServerName) || typeof args.ToolName !== 'string') {
      return {
        outcome: 'deny',
        toolName: rawName,
        title: rawName,
        reason: 'Uimori 내부 도구만 실행할 수 있어요.',
      };
    }
    const innerParsed = parseRawInput(args.Arguments);
    if (innerParsed.status === 'invalid') {
      return {
        outcome: 'deny',
        toolName: args.ToolName,
        title: formatUimoriToolLabel(args.ToolName, {}),
        reason: '도구 입력 형식이 올바르지 않아 실행을 차단했어요.',
      };
    }
    return evaluateUimoriToolPermission(store, rawName, args.ToolName, innerParsed);
  }

  const toolName = stripUimoriPrefix(rawName);
  if (!toolName) {
    return {
      outcome: 'deny',
      toolName: rawName || 'unknown',
      title: rawName || '허용되지 않은 도구',
      reason:
        rawName === 'run_command'
          ? '호스트 셸 대신 격리된 스크립트 실행 도구(script_run)를 사용해 주세요.'
          : 'Uimori 도우미에서 허용된 도구만 실행할 수 있어요.',
    };
  }
  return evaluateUimoriToolPermission(store, rawName, toolName, parsedInput);
}
