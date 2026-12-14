import { STORY_READ_TOOLS } from './story-read-tools.js';
import type { ProviderTool } from './transport.js';

const resultPage = (maximum: number) => ({
  offset: {
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: 'Result offset (pass nextOffset for next page).',
  },
  limit: { type: 'integer', minimum: 1, maximum, description: 'Max results per page.' },
});
const textPage = (maximum: number) => ({
  offset: {
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: 'UTF-16 start offset (pass nextOffset to continue).',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum,
    description: 'Optional UTF-16 char cap (normally use tokenLimit).',
  },
  tokenLimit: {
    type: 'integer',
    minimum: 1,
    maximum: 8000,
    description: 'Token budget per entry (default 2000).',
  },
});

export const KNOWLEDGE_SKILL_TOOLS: ProviderTool[] = [
  {
    name: 'knowledge.search',
    description:
      'Search or browse unread lore and references for this run. Modes: search (all terms, or empty to list), relevant (ranked partial matches), browse (packages/folders via nodeRef). Read full text with knowledge.read.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description:
            'Search terms (empty lists all in search; required for relevant; omit for browse).',
        },
        mode: {
          type: 'string',
          enum: ['search', 'relevant', 'browse'],
          description: 'Search mode (default: search).',
        },
        nodeRef: {
          type: 'string',
          maxLength: 100,
          description: 'browse only: package or folder ref (omit for root).',
        },
        expectedVersion: {
          type: 'string',
          maxLength: 64,
          description: 'browse only: version token from the previous page.',
        },
        ...resultPage(100),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'knowledge.read',
    description:
      'Read full text for 1–16 reference ids from catalog or knowledge.search. Follow nextIndex or nextOffset if truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 200 },
          description: 'Reference ids to read.',
        },
        ...textPage(4096),
      },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'skills.list',
    description:
      'List or search available writing guides not already shown in catalog. Load full text with skills.load.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description: 'Search terms (omit to list all).',
        },
        ...resultPage(100),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'skills.load',
    description:
      'Read one writing guide by id from skills.list or catalog. Follow nextOffset if truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', maxLength: 200, description: 'Guide id.' },
        ...textPage(16384),
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

export const ASSET_SEARCH_TOOL_NAME = 'assets.search';

export const ASSET_SEARCH_TOOL: ProviderTool = {
  name: ASSET_SEARCH_TOOL_NAME,
  description:
    'Search available bot/package image assets when the full catalog is omitted inline. Filter by keywords and paginate with offset/limit to get exact asset names or tags.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        maxLength: 200,
        description:
          'Optional search terms matching asset name, title, or description (omit to browse).',
      },
      ...resultPage(50),
    },
    additionalProperties: false,
  },
};

export const SKILL_TOOL_NAMES: readonly string[] = ['skills.list', 'skills.load'];
export const KNOWLEDGE_TOOL_NAMES: readonly string[] = ['knowledge.search', 'knowledge.read'];

export const MAIN_READ_TOOLS: ProviderTool[] = [
  ...KNOWLEDGE_SKILL_TOOLS,
  ...STORY_READ_TOOLS,
  ASSET_SEARCH_TOOL,
];
