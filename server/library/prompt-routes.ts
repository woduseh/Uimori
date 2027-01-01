import type { FastifyInstance } from 'fastify';
import { promptEndpoints } from '#contracts';
import { promptOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { requestPreviewRoutes } from '../execution/request-preview.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { builtinPromptTemplate, builtinPromptTemplates } from './builtin-prompts.js';

export function promptRoutes(app: FastifyInstance, store: Store) {
  requestPreviewRoutes(app, store);
  registerEndpoint(app, promptEndpoints.listTemplates, promptOperations.listTemplates, () =>
    builtinPromptTemplates()
  );
  registerEndpoint(app, promptEndpoints.readTemplate, promptOperations.readTemplate, ({ id }) => {
    const template = builtinPromptTemplate(id);
    if (!template) throw new HttpError(404, 'Unknown prompt template');
    return template;
  });
}
