import { formatNumber } from '../../lib/format.js';
import type {
  HelperActivity,
  HelperActivityEvent,
  HelperProviderRetry,
} from '../../../core/helper-activity.js';
import { isHelperReadTool, type HelperActivityStage as Stage } from './helper-activity-groups.js';

const change = '자료 및 설정 변경';
const read = '자료 확인';
const sceneEdit = '장면 수정';
const illustrationDraw = '삽화 그리기';
const illustrationEdit = '삽화 정리';
const modelSettings = '모델 설정 변경';
const appearance = '화면 설정 변경';
const codeCheck = '코드 점검';
const toolKinds: Record<string, string> = {
  db_query: read,
  resource_read: read,
  resource_patch: change,
  resource_save: change,
  code_check: codeCheck,
  chat_manage: change,
  story_edit: sceneEdit,
  outline_manage: change,
  context_notes: change,
  illustration_manage: illustrationEdit,
  settings_manage: change,
  guide_read: read,
  task_control: '작업 관리',
  helper_ask: '질문하기',
  web_search: '웹 검색',
  'resource.patch': change,
  'resource.patchMany': change,
  'resource.save': change,
  'resource.clone': change,
  'resource.undo': change,
  'resource.delete': change,
  'image.update-metadata': change,
  'settings.update': change,
  'outline.write': change,
  'notes.write': change,
  'context.edit': change,
  'chat.rename': change,
  'chat.fork': change,
  'chat.bookmark': change,
  'chat.organize': change,
  'chat.create': change,
  'chat.delete': change,
  'chat.lore': change,
  'chat.guide.update': change,
  'chat.profile.update': change,
  'chat.variables.update': change,
  'library.organize': change,
  'scene.context.update': change,
  'options.fix': change,
  'options.oneoff': change,
  'prompt.combination.save': change,
  'prompt.combination.update': change,
  'prompt.combination.delete': change,
  'prompt.combination.apply': change,
  'illustration-preset.select': change,
  'model.register': modelSettings,
  'model.delete': modelSettings,
  'model.parameters.update': modelSettings,
  'model.pricing.update': modelSettings,
  'model.pricing.backfill': modelSettings,
  'vertex.location.update': modelSettings,
  'font.register': appearance,
  'font.delete': appearance,
  'font.select': appearance,
  'palette.save': appearance,
  'palette.delete': appearance,
  'theme.select': appearance,
  'code.cbs': codeCheck,
  'code.diagnose': codeCheck,
  'code.preview': codeCheck,
  'code.references': codeCheck,
  'code.regex': codeCheck,
  'preset.validate': codeCheck,
  'web.search': '웹 검색',
  'helper.ask': '질문하기',
  'task.cancel': '작업 관리',
  'task.retry': '작업 관리',
  'app.call': '도구 실행',
  'context.compact': '대화 내용 정리',
  'artifact.generate': '가정 장면 작성',
  'scene.patch': sceneEdit,
  'scene.patchMany': sceneEdit,
  'scene.restore': sceneEdit,
  'scene.title': sceneEdit,
  'scene.request': '장면 생성 요청',
  'scene.translate': '장면 번역 요청',
  'illustration.generate': illustrationDraw,
  'illustration.cut.redraw': illustrationDraw,
  'illustration.cut.revise': illustrationDraw,
  'illustration.cut.delete': illustrationEdit,
  'illustration.cuts.place': illustrationEdit,
  'illustration.profiles.save': illustrationEdit,
  'illustration.continuity.save': illustrationEdit,
  'illustration.references.save': illustrationEdit,
  'data.exec': '작업 공간 명령 실행',
};
export function helperToolKind(name = ''): string | undefined {
  return toolKinds[name] ?? (isHelperReadTool(name) ? read : undefined);
}
function targetLabel(target: HelperActivityEvent['target']) {
  if (!target) return undefined;
  if ('count' in target) return `대상 ${formatNumber(target.count)}개`;
  return target.title || (target.kind === 'scene' ? '이름 없는 장면' : undefined);
}
const modelCall = '모델 호출';
const attemptKind = (purpose?: string) =>
  purpose === 'context'
    ? '대화 내용 정리'
    : purpose === 'artifact' || purpose === 'writing'
      ? '가정 장면 작성'
      : modelCall;
const finishedAttemptState = (status?: string): Stage['state'] =>
  status === 'completed' || status === 'tool_calls'
    ? 'completed'
    : status === 'cancelled'
      ? 'stopped'
      : 'issue';

const refusalRetry = (retry: HelperProviderRetry) =>
  retry.code.startsWith('HELPER_RESPONSE_REFUSED');

export function helperRetrySentence(retry: HelperProviderRetry) {
  return `${String(refusalRetry(retry) ? 'refused' : retry.code === 'HTTP_429' ? 'limit' : 'server') === 'refused' ? '프로바이더가 응답을 거절해서 같은 호출을 다시 보내요' : String(refusalRetry(retry) ? 'refused' : retry.code === 'HTTP_429' ? 'limit' : 'server') === 'limit' ? `프로바이더의 요청 한도에 걸려 ${formatNumber(Number(Math.round(retry.delayMs / 1000)))}초 뒤에 다시 시도해요` : `프로바이더 서버 오류로 ${formatNumber(Number(Math.round(retry.delayMs / 1000)))}초 뒤에 다시 시도해요`} (${formatNumber(Number(retry.attempt))}/${formatNumber(Number(retry.attempts))})`;
}

export function helperActivityStages(activity: HelperActivity): Stage[] {
  const stages: Stage[] = [];
  const attempts = new Map<string, Stage>();
  const tools = new Map<string, Stage>();
  let retryWait: Stage | undefined;
  const modelCalls = activity.events.filter(
    (event) => event.kind === 'attempt.started' && attemptKind(event.purpose) === modelCall
  ).length;
  let call = Math.max(0, activity.helperCalls - modelCalls);
  for (const event of activity.events) {
    if (retryWait) {
      retryWait.state = 'recorded';
      retryWait = undefined;
    }
    if (event.kind === 'attempt.finished') {
      const stage = event.attemptId ? attempts.get(event.attemptId) : undefined;
      if (stage) {
        stage.events.push(event);
        stage.state = finishedAttemptState(event.status);
        if (event.elapsedMs !== undefined) stage.elapsedMs = event.elapsedMs;
        continue;
      }
    }
    if (event.kind === 'tool.finished' && event.callId) {
      const stage = tools.get(event.callId);
      if (stage) {
        stage.events = [event];
        stage.state =
          event.error || event.denied || ['failed', 'refused'].includes(event.status ?? '')
            ? 'issue'
            : 'completed';
        stage.elapsedMs = event.elapsedMs;
        stage.resultChars = event.resultChars;
        continue;
      }
    }
    const tool = event.kind === 'tool.finished' || event.kind === 'tool.started';
    const kind =
      event.kind === 'attempt.started'
        ? attemptKind(event.purpose)
        : tool
          ? (helperToolKind(event.name) ?? '도구 실행')
          : event.kind === 'context.compaction'
            ? '대화 내용 정리'
            : event.kind === 'progress'
              ? '도우미 진행 메시지'
              : event.retry
                ? refusalRetry(event.retry)
                  ? '거절 뒤 다시 요청'
                  : '다시 시도 대기'
                : '실행 기록';
    const state: Stage['state'] =
      event.kind === 'attempt.started' || event.kind === 'tool.started' || event.retry
        ? 'running'
        : event.kind === 'attempt.finished'
          ? finishedAttemptState(event.status)
          : event.error || event.denied || ['failed', 'refused'].includes(event.status ?? '')
            ? 'issue'
            : event.kind === 'tool.finished'
              ? 'completed'
              : 'recorded';
    const numbered = event.kind === 'attempt.started' && kind === modelCall ? ++call : undefined;
    const stage: Stage = {
      id: event.seq,
      kind,
      label:
        tool && event.name && !helperToolKind(event.name)
          ? event.name
          : numbered
            ? `모델 호출 ${formatNumber(Number(numbered))}`
            : kind,
      target: targetLabel(event.target),
      ...(event.target ? { subject: event.target } : {}),
      ...(tool && event.name ? { tool: event.name } : {}),
      ...(numbered ? { call: numbered } : {}),
      ...(event.elapsedMs !== undefined ? { elapsedMs: event.elapsedMs } : {}),
      ...(event.resultChars !== undefined ? { resultChars: event.resultChars } : {}),
      state,
      events: [event],
    };
    stages.push(stage);
    if (event.kind === 'attempt.started' && event.attemptId) attempts.set(event.attemptId, stage);
    if (event.kind === 'tool.started' && event.callId) tools.set(event.callId, stage);
    if (event.retry) retryWait = stage;
  }
  if (!['running', 'queued'].includes(activity.status))
    for (const stage of stages) if (stage.state === 'running') stage.state = 'stopped';
  return stages;
}

export function helperActivitySummary(activity?: HelperActivity | null): string | undefined {
  if (activity?.status !== 'running') return undefined;
  const current = helperActivityStages(activity).findLast((stage) => stage.state === 'running');
  if (!current) return undefined;
  const retry = current.events[0]?.retry;
  if (retry) return helperRetrySentence(retry);
  if (current.kind === modelCall && activity.helperCalls)
    return `모델의 응답을 기다리고 있어요 (${formatNumber(Number(activity.helperCalls))}번째 호출)`;
  return current.target
    ? `${current.label} 중이에요 (${current.target})`
    : `${current.label} 중이에요`;
}
