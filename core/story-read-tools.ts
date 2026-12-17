import {
  STORY_READ_DEFAULT_TOKENS,
  STORY_READ_MAX_CHARS,
  STORY_READ_MAX_TOKENS,
} from './source-history.js';
import type { ProviderTool } from './transport.js';

export const STORY_READ_TOOLS: ProviderTool[] = [
  {
    name: 'story.search',
    description:
      'List or search earlier scenes in this story, including compacted history. Omit query to list in order; read full text with story.read.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description:
            'Search keywords or phrase (ranked by relevance with Korean particle stemming; omit to list scenes in order).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Result offset (pass nextOffset for next page).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Max scenes per page.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'story.read',
    description:
      'Read one scene by 1-based sceneNumber from story.search. Follow nextOffset if truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        sceneNumber: {
          type: 'integer',
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: '1-based scene number from story.search.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'UTF-16 start offset (pass nextOffset to continue).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: STORY_READ_MAX_CHARS,
          description: 'Optional UTF-16 char cap (normally use maxTokens).',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          maximum: STORY_READ_MAX_TOKENS,
          default: STORY_READ_DEFAULT_TOKENS,
          description: 'Token budget.',
        },
      },
      required: ['sceneNumber'],
      additionalProperties: false,
    },
  },
];
