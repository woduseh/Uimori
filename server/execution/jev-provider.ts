import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { JevProviderStatus } from '../../core/jev-provider.js';
import type { ProviderConnectionTest } from '#contracts';
import type { ProviderResult } from '../../core/transport.js';
import type { Store } from '../store.js';
import type { JevCredentialStore } from './jev-credentials.js';
import { HttpError } from '../request-validation.js';
import { jevSettings, JEV_SETTINGS_KEY } from './jev-settings.js';
import { executeJudgment, JudgmentError, JEV_ENDPOINT, JEV_MODEL } from './judgment.js';
import {
  ProviderConnectionTestStore,
  CONNECTION_TEST_TIMEOUT_MS,
} from '../providers/provider-connection-test.js';
import { AppError, assertRevision } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { providerEndpoints } from '#contracts';
import { providerOperations } from '#contracts/operations';

const CONNECTION_ID = 'typesafe-judgment';
const input = {
  state: 'The characters are entering a library to look for an old map.',
  questions: {
    relevant: {
      type: 'noul' as const,
      instructions: 'Is information about the library relevant to the current scene?',
    },
  },
};
const inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
const noUsage = () => ({
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
});

export function jevProviderRoutes(
  app: FastifyInstance,
  store: Store,
  credentials: JevCredentialStore,
  options: {
    signal: AbortSignal;
    track: (work: Promise<void>) => void;
    authenticated: (cookie?: string) => boolean;
  }
) {
  const journal = new ProviderConnectionTestStore(store);
  const status = (): JevProviderStatus => {
    const latest = store.db
      .prepare(
        'SELECT body FROM provider_connection_tests WHERE model_id=? ORDER BY rowid DESC LIMIT 1'
      )
      .get(CONNECTION_ID) as { body: string } | undefined;
    return {
      ...credentials.status(),
      modelId: JEV_MODEL,
      endpoint: JEV_ENDPOINT,
      latestTest: latest ? (JSON.parse(latest.body) as ProviderConnectionTest) : null,
      settings: jevSettings(store.db),
    };
  };
  registerEndpoint(app, providerEndpoints.readJev, providerOperations.readJev, () => status());
  registerEndpoint(app, providerEndpoints.saveJevKey, providerOperations.saveJevKey, (input) => {
    credentials.update(input.expectedRevision, input.apiKey);
    return status();
  });
  registerEndpoint(
    app,
    providerEndpoints.updateJevSettings,
    providerOperations.updateJevSettings,
    ({ expectedRevision, images, longContext }) =>
      store.transaction(() => {
        const previous = jevSettings(store.db);
        if (expectedRevision !== undefined) assertRevision(previous.revision, expectedRevision);
        store.db
          .prepare(
            'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
          )
          .run(
            JEV_SETTINGS_KEY,
            JSON.stringify({
              revision: previous.revision + 1,
              images,
              longContext,
            })
          );
        return status();
      })
  );
  registerEndpoint(
    app,
    providerEndpoints.deleteJevKey,
    providerOperations.deleteJevKey,
    (input) => {
      credentials.update(input.expectedRevision, null);
      return status();
    }
  );
  registerEndpoint(
    app,
    providerEndpoints.startJevTest,
    providerOperations.startJevTest,
    (body, request) => {
      if (options.signal.aborted) throw new HttpError(503, 'Server stopping');
      const expectedRevision = body.expectedRevision;
      const key = body.idempotencyKey;
      const admission = store.transaction(() => {
        const prior = store.db
          .prepare(
            'SELECT id,model_id,model_revision FROM provider_connection_tests WHERE idempotency_key=?'
          )
          .get(key) as { id: string; model_id: string; model_revision: number } | undefined;
        if (prior) {
          if (
            prior.model_id !== CONNECTION_ID ||
            (expectedRevision !== undefined && prior.model_revision !== expectedRevision)
          )
            throw new HttpError(409, 'JEV_TEST_KEY_CONFLICT');
          return { view: journal.get(prior.id), created: false };
        }
        const current = credentials.status();
        if (expectedRevision !== undefined) assertRevision(current.revision, expectedRevision);
        const admittedRevision = current.revision;
        if (!current.configured) throw new HttpError(400, 'JEV_CREDENTIAL_REQUIRED');
        if (
          store.db
            .prepare(
              "SELECT 1 FROM provider_connection_tests WHERE model_id=? AND status='running'"
            )
            .get(CONNECTION_ID)
        )
          throw new AppError(409, 'CONNECTION_TEST_RUNNING');
        const view: ProviderConnectionTest = {
          id: randomUUID(),
          modelId: CONNECTION_ID,
          modelRevision: admittedRevision,
          providerModelId: JEV_MODEL,
          connectionId: CONNECTION_ID,
          createdAt: new Date().toISOString(),
          finishedAt: null,
          status: 'running',
          text: '',
          truncated: false,
          latencyMs: null,
          error: null,
          usage: noUsage(),
        };
        store.db
          .prepare(
            'INSERT INTO provider_connection_tests(id,idempotency_key,model_id,model_revision,status,body) VALUES(?,?,?,?,?,?)'
          )
          .run(view.id, key, CONNECTION_ID, admittedRevision, view.status, JSON.stringify(view));
        return { view, created: true };
      });
      if (admission.created) {
        const admittedRevision = admission.view.modelRevision;
        options.track(
          (async () => {
            const started = performance.now();
            let usage: ProviderResult['usage'] | undefined;
            const authorize = () => {
              if (options.signal.aborted) throw new JudgmentError('SERVER_STOPPING');
              if (!options.authenticated(request.headers.cookie))
                throw new JudgmentError('SESSION_NOT_AUTHORIZED');
              if (credentials.status().revision !== admittedRevision)
                throw new JudgmentError('JEV_CREDENTIAL_CHANGED');
            };
            try {
              authorize();
              const result = await executeJudgment(input, inputHash, 1000, {
                settings: jevSettings(store.db),
                signal: options.signal,
                timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
                credential: () => {
                  authorize();
                  return credentials.resolve();
                },
                onAttemptStart: () => {
                  authorize();
                  journal.sent(admission.view.id);
                  return admission.view.id;
                },
                onAttemptFinish: (_id, result) => {
                  usage = result.usage;
                },
              });
              authorize();
              journal.finish(admission.view.id, {
                status: 'completed',
                text: JSON.stringify({ scores: result.scores }),
                truncated: false,
                latencyMs: Math.round(performance.now() - started),
                error: null,
                usage: {
                  inputTokens: result.usage.inputTokens,
                  outputTokens: result.usage.outputTokens,
                  costUsd: result.usage.costUsd,
                },
              });
            } catch (error) {
              journal.finish(admission.view.id, {
                status: options.signal.aborted ? 'interrupted' : 'error',
                text: '',
                truncated: false,
                latencyMs: Math.round(performance.now() - started),
                error: options.signal.aborted
                  ? 'SERVER_STOPPING'
                  : error instanceof JudgmentError
                    ? error.code
                    : 'JEV_EXECUTION_FAILED',
                usage: usage ?? noUsage(),
              });
            }
          })()
        );
      }
      return admission.view;
    }
  );
}
