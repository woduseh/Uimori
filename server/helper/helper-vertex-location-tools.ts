import { createHash } from 'node:crypto';
import type { Connection } from '../../core/product.js';
import type { ProviderConnectionTest } from '#contracts';
import {
  isVertexInteractionsLocation,
  parseVertexEndpoint,
  VERTEX_LOCATION_CHOICES,
  vertexModelsEndpoint,
} from '../../core/vertex-location.js';
import {
  CONNECTION_TEST_TIMEOUT_MS,
  type ConnectionTestRunner,
} from '../providers/provider-connection-test.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

function vertexEndpoint(connection: Connection) {
  const endpoint =
    connection.protocol === 'vertex-gemini-v1' ? parseVertexEndpoint(connection.endpoint) : null;
  if (!endpoint)
    throw new HelperToolError(
      400,
      'VERTEX_CONNECTION_REQUIRED',
      `connection "${connection.id}" (${connection.protocol}) is not a vertex-gemini-v1 connection.`
    );
  return endpoint;
}

export function readVertexLocations(store: Store, value: unknown) {
  fields(record(value), []);
  const models = store.product.all('model');
  return {
    choices: [...VERTEX_LOCATION_CHOICES],
    connections: store.product.all('connection').flatMap((connection) => {
      if (connection.protocol !== 'vertex-gemini-v1') return [];
      const endpoint = parseVertexEndpoint(connection.endpoint);
      if (!endpoint) return [];
      return [
        {
          connectionId: connection.id,
          title: connection.title,
          revision: connection.revision,
          enabled: connection.enabled,
          location: endpoint.location,
          models: models
            .filter((model) => model.connectionId === connection.id)
            .map((model) => ({
              modelId: model.id,
              title: model.title,
              providerModelId: model.modelId,
              enabled: model.enabled !== false,
            })),
        },
      ];
    }),
  };
}

type Outcome = 'responded' | 'not_offered' | 'busy' | 'unavailable' | 'timeout' | 'error';
function outcome(test: ProviderConnectionTest): Outcome {
  if (test.status === 'completed') return 'responded';
  if (test.error === 'HTTP_404') return 'not_offered';
  if (test.error === 'HTTP_429') return 'busy';
  if (test.error === 'HTTP_503') return 'unavailable';
  if (test.error === 'TIMEOUT') return 'timeout';
  return 'error';
}

async function settled(
  runner: ConnectionTestRunner,
  view: ProviderConnectionTest,
  signal: AbortSignal
): Promise<ProviderConnectionTest> {
  const deadline = Date.now() + CONNECTION_TEST_TIMEOUT_MS + 5_000;
  let current = view;
  while (current.status === 'running' && Date.now() < deadline) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 500));
    current = runner.get(view.id);
  }
  return current;
}

export async function compareVertexLocations(
  store: Store,
  runner: ConnectionTestRunner,
  value: unknown,
  operationKey: string,
  stillAuthorized: () => void,
  signal: AbortSignal
) {
  const args = record(value);
  fields(args, ['modelId', 'locations']);
  const modelId = text(args.modelId, 'saved model ID', 100);
  const model = store.product.available('model', modelId);
  const connection = store.product.available('connection', model.connectionId);
  const endpoint = vertexEndpoint(connection);
  let locations: string[] = [...VERTEX_LOCATION_CHOICES];
  if (args.locations !== undefined) {
    if (
      !Array.isArray(args.locations) ||
      args.locations.length < 1 ||
      args.locations.length > VERTEX_LOCATION_CHOICES.length
    )
      throw new HelperToolError(
        400,
        'INVALID_VERTEX_LOCATIONS',
        `locations must have 1 to ${VERTEX_LOCATION_CHOICES.length} entries (allowed: ${VERTEX_LOCATION_CHOICES.join(', ')}).`
      );
    locations = args.locations.map((item) => text(item, 'location', 40));
    if (
      new Set(locations).size !== locations.length ||
      !locations.every(isVertexInteractionsLocation)
    )
      throw new HelperToolError(
        400,
        'INVALID_VERTEX_LOCATIONS',
        `locations must be unique valid Vertex locations (allowed: ${VERTEX_LOCATION_CHOICES.join(', ')}).`
      );
  }
  const key = createHash('sha256').update(operationKey).digest('hex').slice(0, 32);
  const results = await Promise.all(
    locations.map(async (location) => {
      try {
        const started = runner.start(
          {
            id: model.id,
            expectedRevision: model.revision,
            idempotencyKey: `helper-location:${key}:${location}`,
            location,
          },
          stillAuthorized
        );
        await started.done;
        const test = await settled(runner, runner.get(started.view.id), signal);
        return {
          location,
          outcome: test.status === 'running' ? ('timeout' as const) : outcome(test),
          latencyMs: test.status === 'completed' ? test.latencyMs : null,
          error: test.status === 'completed' ? null : test.error,
          ...(test.status !== 'completed' && test.transportCause
            ? { transportCause: test.transportCause }
            : {}),
        };
      } catch (error) {
        if (signal.aborted) throw error;
        return {
          location,
          outcome: 'error' as const,
          latencyMs: null,
          error: error instanceof HttpError ? error.message : 'CONNECTION_TEST_FAILED',
        };
      }
    })
  );
  const responded = results.filter(
    (result): result is typeof result & { latencyMs: number } =>
      result.outcome === 'responded' && result.latencyMs !== null
  );
  return {
    modelId: model.id,
    title: model.title,
    providerModelId: model.modelId,
    connectionId: connection.id,
    connectionRevision: connection.revision,
    currentLocation: endpoint.location,
    fastest: responded.length
      ? responded.reduce((best, result) => (result.latencyMs < best.latencyMs ? result : best))
          .location
      : null,
    results,
  };
}

export function updateVertexLocation(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['connectionId', 'location', 'expectedRevision']);
  const connectionId = text(args.connectionId, 'connection ID', 100);
  const location = text(args.location, 'location', 40);
  return store.transaction(() => {
    const expectedRevision =
      args.expectedRevision === undefined
        ? store.product.writable('connection', connectionId).revision
        : number(args.expectedRevision, 'connection revision', 1);
    const connection = store.product.editable('connection', connectionId, expectedRevision);
    const endpoint = vertexEndpoint(connection);
    if (!isVertexInteractionsLocation(location))
      throw new HelperToolError(
        400,
        'INVALID_VERTEX_LOCATION',
        `unknown Vertex location "${location}" (allowed: ${VERTEX_LOCATION_CHOICES.join(', ')}).`
      );
    const saved =
      endpoint.location === location
        ? connection
        : store.product.connection(
            {
              title: connection.title,
              protocol: connection.protocol,
              endpoint: vertexModelsEndpoint(endpoint.projectId, location),
              ...(connection.credentialRef ? { credentialRef: connection.credentialRef } : {}),
              enabled: connection.enabled,
              expectedRevision,
            },
            connectionId
          );
    return {
      connectionId: saved.id,
      title: saved.title,
      revision: saved.revision,
      previousLocation: endpoint.location,
      location,
    };
  });
}
