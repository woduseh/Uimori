import type { AcpPlanEntry, AcpToolCallState } from '../../../core/acp.js';

const BUILTIN_TOOL_LABELS: Record<string, string> = {
  update_steps: '진행 단계 정리',
  update_focus: '작업 상태 갱신',
  ask_question: '질문하기',
  search_web: '웹 검색',
  read_url: '웹 페이지 읽기',
  read_url_content: '웹 페이지 읽기',
  generate_image: '나노바나나 이미지 생성',
  read_file: '세션 파일 읽기',
  write_file: '세션 파일 작성',
  edit_file: '세션 파일 수정',
  find_by_name: '세션 파일 검색',
  grep_search: '세션 파일 검색',
  list_dir: '세션 파일 검색',
  list_resources: '리소스 목록 확인',
  read_resource: '리소스 읽기',
  invoke_subagent: '서브에이전트 호출',
  define_subagent: '서브에이전트 정의',
  manage_subagents: '서브에이전트 관리',
  manage_task: '작업 관리',
  send_message: '서브에이전트 메시지',
  script_run: '스크립트 실행',
};

export type PlanActivitySummary = {
  tone: 'running' | 'completed' | 'stopped';
  headline: string;
  progressLabel: string;
};

export type FormattedToolTitle = {
  label: string;
  base: string;
  detail?: string;
};

export type GroupedToolCall = {
  key: string;
  call: AcpToolCallState;
  label: string;
  base: string;
  detail?: string;
  count: number;
};

export type ToolActivitySummary = {
  tone: 'running' | 'completed' | 'failed' | 'stopped';
  headline: string;
  countLabel: string | null;
  failedCount: number;
  expandable: boolean;
};

export function displayToolTitle(
  call: Pick<AcpToolCallState, 'name' | 'title'>
): FormattedToolTitle {
  const title = (call.title || '').trim();
  const name = (call.name || '').trim();
  const raw = title || name || '도구';
  const normalized =
    BUILTIN_TOOL_LABELS[raw] ??
    (!title || title === name ? BUILTIN_TOOL_LABELS[name] : undefined) ??
    raw;
  const match = /^(.+?)\s+\(([^()]+)\)$/u.exec(normalized);
  if (match && match[1].trim() && match[2].trim()) {
    return {
      label: normalized,
      base: match[1].trim(),
      detail: match[2].trim(),
    };
  }
  return { label: normalized, base: normalized };
}

export function summarizePlanActivity(
  entries: readonly AcpPlanEntry[],
  isStreaming: boolean
): PlanActivitySummary {
  const total = entries.length;
  const completed = entries.filter((item) => item.status === 'completed').length;
  const active = entries.find((item) => item.status === 'in_progress');
  const allDone =
    total > 0 &&
    entries.every((item) => item.status === 'completed' || item.status === 'cancelled');
  const progressLabel = `${completed}/${total}`;

  if (allDone) {
    return { tone: 'completed', headline: '진행 단계 완료', progressLabel };
  }
  if (isStreaming) {
    return {
      tone: 'running',
      headline: active?.content || '진행 단계',
      progressLabel,
    };
  }
  return {
    tone: 'stopped',
    headline: active ? `${active.content} 중단됨` : '진행 단계 중단됨',
    progressLabel,
  };
}

function canMergeCompletedCall(call: AcpToolCallState): boolean {
  return (
    call.status === 'completed' &&
    !(call.summary && call.summary.trim().length > 0) &&
    !(call.error && call.error.trim().length > 0)
  );
}

export function groupToolCalls(calls: readonly AcpToolCallState[]): GroupedToolCall[] {
  const grouped: GroupedToolCall[] = [];
  for (const call of calls) {
    const formatted = displayToolTitle(call);
    const prev = grouped.at(-1);
    if (
      prev &&
      prev.label === formatted.label &&
      canMergeCompletedCall(prev.call) &&
      canMergeCompletedCall(call)
    ) {
      prev.count += 1;
      continue;
    }
    grouped.push({
      key: call.toolCallId,
      call,
      label: formatted.label,
      base: formatted.base,
      ...(formatted.detail ? { detail: formatted.detail } : {}),
      count: 1,
    });
  }
  return grouped;
}

export function summarizeToolActivity(
  calls: readonly AcpToolCallState[],
  isStreaming: boolean
): ToolActivitySummary {
  const total = calls.length;
  const active = calls.filter((item) => item.status === 'in_progress' || item.status === 'pending');
  const failed = calls.filter((item) => item.status === 'failed');
  const first = calls[0];
  const expandable = total > 1 || Boolean(first?.summary?.trim() || first?.error?.trim());

  if (active.length > 0) {
    if (isStreaming) {
      const current =
        active.find((item) => item.status === 'in_progress') ?? active[active.length - 1]!;
      const currentTitle = displayToolTitle(current).label;
      const headline =
        active.length > 1
          ? `${currentTitle} 외 ${active.length - 1}건 실행 중`
          : `${currentTitle} 실행 중`;
      return {
        tone: 'running',
        headline,
        countLabel: total > 1 ? `${total}건` : null,
        failedCount: failed.length,
        expandable,
      };
    }
    const headline =
      total === 1 && first
        ? `${displayToolTitle(first).label} 중단됨`
        : `도구 ${total}건 중 ${active.length}건 중단됨`;
    return {
      tone: 'stopped',
      headline,
      countLabel: null,
      failedCount: failed.length,
      expandable,
    };
  }

  if (total === 1 && first) {
    const label = displayToolTitle(first).label;
    return {
      tone: failed.length > 0 ? 'failed' : 'completed',
      headline: failed.length > 0 ? `${label} 실패` : label,
      countLabel: null,
      failedCount: 0,
      expandable,
    };
  }

  const uniqueLabels = new Set(calls.map((item) => displayToolTitle(item).label));
  if (uniqueLabels.size === 1 && first) {
    return {
      tone: failed.length > 0 ? 'failed' : 'completed',
      headline: `${displayToolTitle(first).label} ${total}회`,
      countLabel: null,
      failedCount: failed.length,
      expandable,
    };
  }

  return {
    tone: failed.length > 0 ? 'failed' : 'completed',
    headline: `도구 ${total}건 실행`,
    countLabel: null,
    failedCount: failed.length,
    expandable,
  };
}

function cleanThoughtLine(raw: string): string {
  return raw
    .replace(/^\s{0,3}#{1,6}\s+/u, '')
    .replace(/^\s*>\s?/u, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, '')
    .replace(/\*\*(.+?)\*\*/gu, '$1')
    .replace(/__(.+?)__/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/(?<!\w)\*([^*]+)\*(?!\w)/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

function isThoughtHeadingLine(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^#{1,6}\s+\S/u.test(trimmed)) return true;
  if (/^\*\*[^*]{2,80}\*\*$/u.test(trimmed)) return true;
  return false;
}

function clipPreview(text: string, max = 72): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export function extractThoughtPreview(thought: string, isStreaming: boolean): string | null {
  const lines = thought
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_`]{3,}$/u.test(line));
  if (lines.length === 0) return null;

  const headings = lines
    .filter(isThoughtHeadingLine)
    .map(cleanThoughtLine)
    .filter((line) => line.length > 0);
  if (headings.length > 0) {
    const picked = isStreaming ? headings[headings.length - 1]! : headings[0]!;
    return clipPreview(picked);
  }

  const cleaned = lines.map(cleanThoughtLine).filter((line) => line.length > 0);
  if (cleaned.length === 0) return null;
  const picked = isStreaming ? cleaned[cleaned.length - 1]! : cleaned[0]!;
  return clipPreview(picked);
}
