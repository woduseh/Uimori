import { formatNumber } from '../../lib/format.js';

export function previewIssueMessage(issue: string) {
  const [, kind, detail] = /^(asset|regex|regex-command):(.*)$/su.exec(issue) ?? [];
  if (kind === 'asset') return `${detail!} 에셋을 찾지 못해 표시하지 않았어요.`;
  if (kind && /^\d+$/u.test(detail!)) {
    const number = Number(detail) + 1;
    return kind === 'regex'
      ? `${formatNumber(Number(number))}번째 정규식을 적용하지 못했어요.`
      : `${formatNumber(Number(number))}번째 정규식의 @@ 명령은 미리보기에서 실행하지 않아요.`;
  }
  return `${issue} 함수는 미리보기에서 지원하지 않아 건너뛰었어요.`;
}
