import { formatDate } from './format.js';

export function navigationTimeLabel(date: string) {
  const time = Date.parse(date);
  if (!Number.isFinite(time)) return '';
  const elapsed = Date.now() - time;
  if (elapsed >= 0 && elapsed < 60000) return '방금';
  if (elapsed >= 0 && elapsed < 3600000) return `${Math.floor(elapsed / 60000)}분 전`;
  if (elapsed >= 0 && elapsed < 86400000) return `${Math.floor(elapsed / 3600000)}시간 전`;
  return formatDate(new Date(time), { year: 'numeric', month: 'numeric', day: 'numeric' });
}
