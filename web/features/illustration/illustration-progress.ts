import { formatNumber } from '../../lib/format.js';
import type { Illustration } from '../../../core/illustration.js';
import { illustrationSkipped } from './illustration-labels.js';

import { cutsFor } from '../../../core/illustration-cuts.js';
export { cutsFor, type Cut } from '../../../core/illustration-cuts.js';

export const illustrationTaskNames = {
  get plan() {
    return '장면 선택';
  },
  get render() {
    return '그림 생성';
  },
  get placement() {
    return '번역 위치 연결';
  },
};

export function illustrationProgress(items: Illustration[]) {
  const plan = items.findLast((item) => item.task === 'plan');
  const placement = items.findLast((item) => item.task === 'placement');
  const cuts = cutsFor(items, items[0]?.sourceHash ?? '');
  const renders = cuts.map((cut) => cut.job);
  const completed = cuts.filter((cut) => cut.job.status === 'completed' && cut.picture).length;
  const unresolved = cuts.filter(
    (cut) => !cut.job.display?.hero && cut.job.display?.translation?.afterAnchor === null
  ).length;
  const failed = renders.filter((job) => ['failed', 'interrupted'].includes(job.status)).length;
  const renderStatus = renders.some((job) => job.status === 'running')
    ? 'running'
    : renders.some((job) => job.status === 'queued')
      ? 'queued'
      : renders.some((job) => ['failed', 'interrupted'].includes(job.status))
        ? 'failed'
        : renders.some((job) => job.status === 'cancelled')
          ? 'cancelled'
          : 'completed';
  const phases: { task: Illustration['task']; status: string; detail: string }[] = [];
  if (plan)
    phases.push({
      task: 'plan',
      status: plan.status,
      detail: illustrationSkipped(plan) ? `생략: ${plan.diagnostic?.skipped ?? ''}` : '',
    });
  if (renders.length)
    phases.push({
      task: 'render',
      status: renderStatus,
      detail: `${formatNumber(Number(completed))}/${formatNumber(Number(renders.length))}컷 완료${Number(failed) === 0 ? '' : `, ${formatNumber(Number(failed))}컷 실패`}`,
    });
  if (placement)
    phases.push({
      task: 'placement',
      status: placement.status,
      detail:
        placement.status === 'completed' && unresolved
          ? `${formatNumber(Number(unresolved))}컷 위치 미지정`
          : '',
    });
  const active = phases.find((phase) => ['queued', 'running'].includes(phase.status));
  const issue = phases.find((phase) =>
    ['failed', 'interrupted', 'cancelled'].includes(phase.status)
  );
  const status = active?.status ?? issue?.status ?? (unresolved ? 'partial' : 'completed');
  const summary = active
    ? active.task === 'render'
      ? `삽화 ${String(active.status) === 'queued' ? '생성 대기' : '생성 중'}, ${formatNumber(Number(completed))}/${formatNumber(Number(renders.length))}컷 완료`
      : `${illustrationTaskNames[active.task]} ${String(active.status) === 'queued' ? '대기' : String(active.status) === 'running' ? '중' : String(active.status) === 'cancelled' ? '취소됨' : '실패'}`
    : issue
      ? `${illustrationTaskNames[issue.task]} ${String(issue.status) === 'queued' ? '대기' : String(issue.status) === 'running' ? '중' : String(issue.status) === 'cancelled' ? '취소됨' : '실패'}`
      : unresolved
        ? `삽화 ${formatNumber(Number(unresolved))}컷 번역 위치 미지정`
        : '삽화 완료';
  return { phases, status, summary, unresolved, completed, total: renders.length };
}
