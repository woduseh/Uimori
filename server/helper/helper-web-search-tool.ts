import type { ModelSnapshot } from '../../core/product.js';
import { modelCapability } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import type { ProviderRequest, ProviderTool } from '../../core/transport.js';

export const GEMINI_HELPER_SEARCH_TOOL: ProviderTool = {
  name: 'web.search',
  description: 'Search the web when needed.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Search query.' } },
    required: ['query'],
    additionalProperties: false,
  },
};

export function geminiHelperSearchRequest(model: ModelSnapshot, query: string): ProviderRequest {
  const cap = modelCapability(model.connection.protocol, model.modelId);
  return {
    role: 'helper',
    ...modelRequestFields(model),
    webSearch: true,
    contextBudget: contextBudgetForModel(model),
    stable: {
      contract: 'Use Google Search to answer the question. Include the sources you found.',
      tools: [],
    },
    generation: {
      maxOutputTokens: 16_384,
      temperature: null,
      ...(cap?.thinkingLevels?.includes('MEDIUM')
        ? { thinkingLevel: 'MEDIUM' }
        : cap?.thinkingLevels?.includes('LOW')
          ? { thinkingLevel: 'LOW' }
          : {}),
    },
    input: { task: query, controls: { purpose: 'public-web-search' } },
  };
}
