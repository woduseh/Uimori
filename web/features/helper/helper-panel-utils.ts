import { ACP_MAX_IMAGE_BASE64_CHARS, ACP_MESSAGE_BODY_LIMIT } from '#contracts';
import {
  type AcpEditorPayload,
  type AcpImageAttachment,
  type AcpImageMimeType,
  type AcpSessionSummary,
  type AcpStatus,
  acpThoughtOption,
} from '../../../core/acp.js';
import {
  BranchIcon,
  HistoryIcon,
  LibraryIcon,
  LoreIcon,
  PersonaIcon,
  PromptIcon,
} from '../../ui/ui-icons.js';
import {
  captureActiveEditorContext,
  type ActiveEditorContext,
} from '../library/active-editor-bridge.js';
import { readAcpModelPreference } from './acp-session-storage.js';
import { acpModelOption } from './acp-status.js';

export const ACP_MESSAGE_TOO_LARGE = `이미지를 포함한 메시지는 ${ACP_MESSAGE_BODY_LIMIT / 1024 / 1024}MiB까지 보낼 수 있어요. 이미지 수나 크기를 줄여 주세요.`;

const SUPPORTED_IMAGE_MIME = new Set<AcpImageMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const CHAT_STARTERS = [
  [HistoryIcon, '지금까지의 전개 요약', '지금까지 전개를 핵심 사건 중심으로 정리해 줘.'],
  [BranchIcon, '다음 장면 제안', '다음 장면에서 자연스럽게 이어갈 전개 후보를 세 가지 제안해 줘.'],
  [PersonaIcon, '인물 관계와 말투 점검', '현재 채팅의 등장인물 관계와 말투를 점검해 줘.'],
] as const;

export const LIBRARY_STARTERS = [
  [LibraryIcon, '봇과 모듈 정리', '서재에 있는 봇과 모듈 구성을 정리해 줘.'],
  [LoreIcon, '로어북 설계', '새 캐릭터 카드에 넣을 로어북 구조를 함께 설계해 줘.'],
  [PromptIcon, '프롬프트 점검', '프롬프트 구성을 점검하고 다듬을 부분을 찾아 줘.'],
] as const;

export function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(Math.round(value));
}

export function sessionLabel(session: AcpSessionSummary) {
  if (session.pendingPermissions > 0) return `[승인 대기] ${session.title}`;
  return session.running ? `${session.title} (진행 중)` : session.title;
}

export function readImageFile(file: File): Promise<AcpImageAttachment> {
  return new Promise((resolve, reject) => {
    const mime = file.type as AcpImageMimeType;
    if (!SUPPORTED_IMAGE_MIME.has(mime)) {
      reject(new Error('PNG, JPEG, WebP, GIF 이미지만 첨부할 수 있어요.'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('이미지를 읽지 못했어요.'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      const data = comma >= 0 ? result.slice(comma + 1) : '';
      if (!data) {
        reject(new Error('이미지 데이터가 비어 있어요.'));
        return;
      }
      if (data.length > ACP_MAX_IMAGE_BASE64_CHARS) {
        reject(new Error('이미지가 너무 커요. 더 작은 이미지를 첨부해 주세요.'));
        return;
      }
      resolve({ mimeType: mime, data, name: file.name || undefined });
    };
    reader.readAsDataURL(file);
  });
}

export function formatOpenEditorLabel(editor: ActiveEditorContext): string {
  if (editor.kind === 'content') {
    const contentKind =
      editor.model && typeof editor.model === 'object' && 'kind' in editor.model
        ? String((editor.model as { kind?: unknown }).kind ?? '')
        : '';
    const prefix =
      contentKind === 'bot'
        ? '열린 봇'
        : contentKind === 'persona'
          ? '열린 페르소나'
          : contentKind === 'module'
            ? '열린 모듈'
            : contentKind === 'lorebook'
              ? '열린 로어북'
              : '열린 자료';
    return `${prefix}: ${editor.title}`;
  }
  if (editor.kind === 'prompt-preset') return `열린 프롬프트: ${editor.title}`;
  if (editor.kind === 'prompt-workspace') return '열린 기본 프롬프트';
  if (editor.kind === 'theme') return `열린 테마: ${editor.title}`;
  return `열린 삽화 프리셋: ${editor.title}`;
}

export function buildPayloadFromLiveEditor(editor: ActiveEditorContext): AcpEditorPayload {
  try {
    const captured = captureActiveEditorContext();
    if (captured) {
      return {
        targetId: captured.targetId,
        revision: captured.revision,
        title: captured.title,
        kind: captured.kind,
        source: captured.source,
        ...(captured.focus ? { focus: captured.focus } : {}),
        ...(captured.source === 'unsaved' && captured.model !== undefined
          ? { model: captured.model }
          : {}),
      };
    }
  } catch {
    // Fall back to saved metadata if an unapplied editor field currently has a syntax error.
  }
  const hasUnsavedModel = (editor.dirty || !editor.targetId) && editor.model !== undefined;
  return {
    targetId: editor.targetId,
    revision: editor.revision,
    title: editor.title,
    kind: editor.kind,
    source: hasUnsavedModel ? 'unsaved' : 'saved',
    ...(editor.focus ? { focus: editor.focus } : {}),
    ...(hasUnsavedModel ? { model: editor.model } : {}),
  };
}

export type NewSession = {
  id: null;
  modelId?: string;
  thoughtLevel?: string;
};

export function normalizeDraftSession(draft: NewSession, status: AcpStatus | null): NewSession {
  const options = status?.configOptions ?? [];
  const models = acpModelOption(options);
  const modelId =
    draft.modelId && (!models || models.options.some((item) => item.value === draft.modelId))
      ? draft.modelId
      : undefined;
  const effectiveModel = modelId ?? models?.currentValue ?? null;
  const thoughts = acpThoughtOption(options, effectiveModel);
  const thoughtLevel =
    draft.thoughtLevel &&
    (!thoughts || thoughts.options.some((item) => item.value === draft.thoughtLevel))
      ? draft.thoughtLevel
      : undefined;
  return {
    id: null,
    ...(modelId ? { modelId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

export function buildDraftSession(
  status: AcpStatus | null,
  override?: { modelId?: string; thoughtLevel?: string }
): NewSession {
  const saved = readAcpModelPreference();
  const rawModel = override?.modelId ?? saved?.modelId;
  const rawThought =
    override?.thoughtLevel ??
    (override?.modelId && override.modelId !== saved?.modelId ? undefined : saved?.thoughtLevel);
  return normalizeDraftSession(
    {
      id: null,
      ...(rawModel ? { modelId: rawModel } : {}),
      ...(rawThought ? { thoughtLevel: rawThought } : {}),
    },
    status
  );
}
