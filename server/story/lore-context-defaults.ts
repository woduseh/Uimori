import type { FastifyInstance } from 'fastify';
import {
  validateLoreContextPolicy,
  type LoreContextDefaults,
  type LoreContextPolicy,
} from '../../core/lore-context.js';
import { promptEndpoints, type UpdateLoreContextDefaults } from '#contracts';
import { promptOperations } from '#contracts/operations';
import { HttpError } from '../request-validation.js';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';
import { assertRevision } from '../app-errors.js';

type Row = { id: number; revision: number; body: string };

export function loreContextDefaults(store: Store): LoreContextDefaults {
  const row = store.db
    .prepare('SELECT id,revision,body FROM lore_context_defaults WHERE id=1')
    .get() as Row | undefined;
  if (!row || row.id !== 1 || !Number.isSafeInteger(row.revision) || row.revision < 1)
    throw new Error('LORE_CONTEXT_DEFAULTS_MISSING');
  return { revision: row.revision, ...validateLoreContextPolicy(JSON.parse(row.body)) };
}

export function updateLoreContextDefaults(
  store: Store,
  { expectedRevision, ...policyValue }: UpdateLoreContextDefaults
): LoreContextDefaults {
  return store.transaction(() => {
    const prior = loreContextDefaults(store);
    if (expectedRevision !== undefined) assertRevision(prior.revision, expectedRevision);
    let policy: LoreContextPolicy;
    try {
      policy = validateLoreContextPolicy(policyValue);
    } catch {
      throw new HttpError(400, 'Invalid lore context defaults');
    }
    const revision = prior.revision + 1;
    store.db
      .prepare('UPDATE lore_context_defaults SET revision=?,body=? WHERE id=1')
      .run(revision, JSON.stringify(policy));
    store.invalidated('settings');
    return { revision, ...policy };
  });
}

export function loreContextDefaultRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    promptEndpoints.readLoreContextDefaults,
    promptOperations.readLoreContextDefaults,
    () => loreContextDefaults(store)
  );
  registerEndpoint(
    app,
    promptEndpoints.updateLoreContextDefaults,
    promptOperations.updateLoreContextDefaults,
    (input) => updateLoreContextDefaults(store, input)
  );
}
