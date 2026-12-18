import type { AcpPermissionRisk } from '../../core/acp.js';
import { evalFlag } from '../helper/agent-action-types.js';
import { agentPermissions } from '../helper/agent-permissions.js';
import { findAgentTool, findAgentToolSpec, isAgentToolDelete } from '../helper/agent-tools.js';
import type { Store } from '../store.js';
import {
  isAllowedAcpImageFilePath,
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

const PAID_TOOL_ACTIONS = new Set([
  'task_control:scene_request',
  'task_control:scene_translate',
  'task_control:retry',
  'context_notes:summary_compact',
  'illustration_manage:generate',
  'illustration_manage:cut_redraw',
  'illustration_manage:cut_revise',
  'settings_manage:vertex_compare',
]);

export type ParsedRawInput =
  | { status: 'omitted'; value: Record<string, unknown> }
  | { status: 'valid'; value: Record<string, unknown> }
  | { status: 'invalid' };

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
    case 'context_notes:summary_compact':
      return {
        title: '컨텍스트 요약 압축',
        summary: '요약 모델로 대화 컨텍스트를 새로 압축합니다.',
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

export function formatToolCallLabel(rawName: string, rawInput?: unknown): string {
  const args = normalizeRawInput(rawInput);
  if (rawName === 'search_web') return '웹 검색';
  if (rawName === 'invoke_subagent' && args.TypeName === 'image-generator') {
    return '나노바나나 이미지 생성';
  }
  if (rawName === 'generate_image') return '나노바나나 이미지 생성';
  if (rawName === 'read_file') return '이미지 확인';
  if (rawName === 'update_steps') return '진행 단계 정리';
  if (rawName === 'update_focus') return '작업 상태 갱신';
  const stripped = stripUimoriPrefix(rawName);
  if (!stripped) return rawName;
  const action = typeof args.action === 'string' ? args.action : undefined;
  const labels: Record<string, string> = {
    db_query: '데이터 조회',
    resource_read: '서재 자료 읽기',
    resource_patch: '서재 자료 수정',
    resource_save: '서재 자료 저장',
    code_check: '스크립트 검사',
    chat_manage: '채팅 관리',
    story_edit: '장면 편집',
    context_notes: '컨텍스트와 작가 노트',
    illustration_manage: '삽화 관리',
    image_studio: '이미지 작업실',
    settings_manage: '설정 관리',
    guide_read: '가이드 읽기',
    task_control: '작업 제어',
  };
  const base = labels[stripped] ?? stripped;
  return action ? `${base} (${action})` : base;
}

export function evaluateAcpPermission(
  store: Store,
  params: AcpPermissionWireParams,
  imageRoots?: PreToolUseAllowlistRoots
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
  if (rawName === 'search_web') {
    return { outcome: 'allow', toolName: rawName, title: '웹 검색' };
  }
  if (rawName === 'invoke_subagent' && args.TypeName === 'image-generator') {
    return { outcome: 'allow', toolName: rawName, title: '나노바나나 이미지 생성' };
  }
  if (rawName === 'generate_image') {
    const imagePaths = args.ImagePaths;
    const pathsOk =
      imagePaths === undefined ||
      (Array.isArray(imagePaths) &&
        imagePaths.every((item) => isAllowedAcpImageFilePath(item, imageRoots ?? {}, sessionId)));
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
  if (
    rawName === 'read_file' &&
    isAllowedAcpImageFilePath(args.Path, imageRoots ?? {}, sessionId)
  ) {
    return { outcome: 'allow', toolName: rawName, title: '이미지 확인' };
  }
  const toolName = stripUimoriPrefix(rawName);
  if (!toolName) {
    return {
      outcome: 'deny',
      toolName: rawName || 'unknown',
      title: rawName || '허용되지 않은 도구',
      reason: 'Uimori 내부 도구만 실행할 수 있어요.',
    };
  }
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
  const action =
    typeof args.action === 'string' && args.action.length > 0 ? args.action : undefined;
  const actionKey = action ? `${toolName}:${action}` : toolName;
  const label = formatToolCallLabel(rawName, args);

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
    PAID_TOOL_ACTIONS.has(actionKey) ||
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
