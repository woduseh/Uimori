import {
  isJudgmentOnlyProtocol,
  supportsBatchExecution,
  type Connection,
  type Library,
  type ModelPreset,
} from '../../../core/product.js';

type ModelConnections = readonly Pick<Connection, 'id' | 'enabled' | 'protocol' | 'endpoint'>[];

function enabled(model: ModelPreset, connections: ModelConnections) {
  return (
    model.enabled !== false &&
    connections.some(
      (connection) =>
        connection.id === model.connectionId &&
        connection.enabled &&
        !isJudgmentOnlyProtocol(connection.protocol) &&
        (model.executionMode !== 'batch' || supportsBatchExecution(connection))
    )
  );
}

export function isModelSelectable(
  model: ModelPreset,
  latestModels: readonly ModelPreset[],
  currentConnections: ModelConnections
): boolean {
  const latest = latestModels.find((item) => item.id === model.id);
  return !!latest && enabled(latest, currentConnections);
}

export function mainModelSetup(library?: Pick<Library, 'models' | 'connections'> | null) {
  if (!library || library.models.some((model) => enabled(model, library.connections)))
    return { tab: 'models', label: '역할별 모델', message: '본문 모델을 선택해 주세요.' } as const;
  const { models, connections } = library;
  const generationConnections = connections.filter(
    (connection) => !isJudgmentOnlyProtocol(connection.protocol)
  );
  const generationModels = models.filter((model) =>
    generationConnections.some((connection) => connection.id === model.connectionId)
  );
  const message = !generationConnections.length
    ? '글쓰기에 사용할 프로바이더를 추가해 주세요.'
    : !generationConnections.some((connection) => connection.enabled)
      ? '글쓰기에 사용할 프로바이더를 켜 주세요.'
      : !generationModels.length
        ? '연결한 프로바이더에 모델을 등록해 주세요.'
        : '사용할 수 있는 모델이 없어요. 모델과 연결 상태를 확인해 주세요.';
  return { tab: 'connections', label: '프로바이더와 모델', message } as const;
}

export function useModelSelection(models: readonly ModelPreset[], connections: ModelConnections) {
  const choices = models.filter((model) => enabled(model, connections));
  const available = new Set(choices.map((item) => item.id));
  return { canSelect: (model: ModelPreset) => available.has(model.id), choices };
}
