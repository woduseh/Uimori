import type { FastifyInstance } from 'fastify';
import { providerEndpoints } from '#contracts';
import { providerOperations } from '#contracts/operations';
import type { AgentCliUpdateService } from '../agent-cli-updater.js';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import type { CodexRuntimeService } from '../providers/codex-runtime.js';
import { ProviderContractError } from '../../core/transport.js';
import { CodexProcessError } from '../providers/codex-process.js';

export function agentRuntimeRoutes(
  app: FastifyInstance,
  runtime: CodexRuntimeService,
  cliUpdater: AgentCliUpdateService
) {
  registerEndpoint(
    app,
    providerEndpoints.readCodexRuntime,
    providerOperations.readCodexRuntime,
    () => runtime.status()
  );
  for (const [name, action] of [
    ['startCodexLogin', () => runtime.login()],
    ['cancelCodexLogin', () => runtime.cancelLogin()],
    ['signOutCodex', () => runtime.logout()],
  ] as const)
    registerEndpoint(app, providerEndpoints[name], providerOperations[name], async () => {
      try {
        return await action();
      } catch (error) {
        throw safeFailure(error);
      }
    });
  registerEndpoint(
    app,
    providerEndpoints.readAgentCliUpdates,
    providerOperations.readAgentCliUpdates,
    () => cliUpdater.status()
  );
  registerEndpoint(
    app,
    providerEndpoints.updateAgentCliUpdateSettings,
    providerOperations.updateAgentCliUpdateSettings,
    ({ autoUpdateEnabled }) => cliUpdater.updateSettings(autoUpdateEnabled)
  );
  registerEndpoint(
    app,
    providerEndpoints.checkAgentCliUpdates,
    providerOperations.checkAgentCliUpdates,
    (input) => cliUpdater.checkAndUpdate(input)
  );
}

function safeFailure(error: unknown): HttpError {
  const code =
    error instanceof ProviderContractError || error instanceof CodexProcessError
      ? error.message
      : 'CODEX_UNAVAILABLE';
  if (code === 'CODEX_AUTH_BUSY') return new AppError(409, 'CODEX_AUTH_BUSY');
  if (code === 'CODEX_BUSY') return new AppError(409, 'CODEX_RUNTIME_BUSY');
  return new HttpError(503, code);
}
