import {
  supportsBatchExecution,
  type Library,
  type ModelPreset,
  type PromptPresetSummary,
} from '../../core/product.js';

export const asyncExecutionLabel = (protocol?: string | null): 'Deferred' | 'Batch' =>
  protocol === 'vertex-gemini-v1' ? 'Deferred' : 'Batch';

export function modelLabel(model: ModelPreset, library: Library | null) {
  const connection = library?.connections.find((item) => item.id === model.connectionId);
  return `${model.title} (${connection?.title ?? '프로바이더 확인 필요'})`;
}

export function modelOptionLabel(
  model: ModelPreset,
  library: Library | null | undefined,
  options?: {
    includeAsync?: boolean;
    unavailable?: boolean;
    candidates?: readonly ModelPreset[];
  }
) {
  const connection = library?.connections.find((item) => item.id === model.connectionId);
  if (options?.unavailable) {
    if (
      connection?.enabled &&
      model.enabled !== false &&
      model.executionMode === 'batch' &&
      !supportsBatchExecution(connection)
    )
      return `${model.title} (실행 방식 확인 필요)`;
    return `${model.title} (모델 또는 프로바이더 비활성)`;
  }
  const pool = options?.candidates ?? library?.models ?? [];
  const ambiguous = pool.some(
    (other) =>
      other.id !== model.id &&
      other.title === model.title &&
      library?.connections.find((item) => item.id === other.connectionId)?.title ===
        connection?.title
  );
  const details = [
    connection?.title ?? '프로바이더 확인 필요',
    options?.includeAsync && model.executionMode === 'batch'
      ? asyncExecutionLabel(connection?.protocol)
      : '',
    ambiguous ? model.modelId : '',
  ].filter(Boolean);
  return details.length ? `${model.title} (${details.join(', ')})` : model.title;
}

export function promptPresetOptionLabel(
  preset: Pick<PromptPresetSummary, 'title' | 'programKind'>,
  titleOverride?: string
) {
  const title = titleOverride ?? preset.title;
  if (preset.programKind === 'risu') return `${title} [.risup]`;
  if (preset.programKind === 'native-semantic' || preset.programKind === 'native-translation-v1') {
    return `${title} [네이티브]`;
  }
  return title;
}
