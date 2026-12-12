import { formatNumber } from '../../lib/format.js';
import type { Run } from '../../../core/types.js';
import type { Library, ModelPreset } from '../../../core/product.js';

export function modelLabel(model: ModelPreset, library: Library | null) {
  const connection = library?.connections.find((item) => item.id === model.connectionId);
  return `${model.title} (${connection?.title ?? '프로바이더 확인 필요'})`;
}

export function runCallLabel(run: Run) {
  return `보조 호출 포함 ${formatNumber(run.usage.modelCalls)}회, 본문 한도 ${formatNumber(run.snapshot.settings.maxCalls)}회`;
}
