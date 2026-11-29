import { z } from 'zod/v4';
import { applyOutlineBody } from '#contracts/operations';
import { SOURCE_TEXT_MAX_CHARS, REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { Json, ProviderTool } from '../../core/transport.js';
import { MAIN_READ_TOOLS } from '../../core/read-tools.js';
import { STORY_READ_TOOLS } from '../../core/story-read-tools.js';
import { HelperToolError } from '../app-errors.js';
import { helperConfirmationTrait } from './helper-confirmation-traits.js';
import { NATIVE_RISU_REGEX_MODES } from '../risu/risu-native-render.js';
import { CODE_DIAGNOSIS_SECTIONS } from '../risu/risu-code-diagnosis.js';
import { GEMINI_HELPER_SEARCH_TOOL } from './helper-web-search-tool.js';

export type JsonSchema = {
  properties?: Record<string, Json>;
  required?: string[];
  additionalProperties?: boolean | Json;
} & Record<string, Json>;

const str: Json = { type: 'string' };
const bool: Json = { type: 'boolean' };
const integer: Json = { type: 'integer', minimum: 1 };
const nonNeg: Json = { type: 'integer', minimum: 0 };
const itemId: Json = { type: 'string', minLength: 1, maxLength: 100 };
const hash64: Json = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const strMap: Json = { type: 'object', additionalProperties: { type: 'string' } };
const obj = (
  properties: Record<string, Json>,
  required: string[] = [],
  additionalProperties: boolean = false
): JsonSchema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties,
});
const desc = (schema: Json, description: string): Json => ({
  ...(schema as Record<string, Json>),
  description,
});

function zodSchema(target: z.ZodType): Json {
  const jsonSchema = z.toJSONSchema(target, { io: 'output' }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return jsonSchema as Json;
}

const outlineOperationsSchema = (
  zodSchema(applyOutlineBody) as { properties?: Record<string, Json> }
).properties!.operations!;

const resourceKind: Json = {
  type: 'string',
  enum: ['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset'],
};

const patchChangeSchema = obj(
  {
    op: { type: 'string', enum: ['set', 'replaceText', 'insert', 'remove', 'move'] },
    path: str,
    target: str,
    from: str,
    value: {},
    oldText: str,
    newText: str,
  },
  ['path', 'op']
);

const libraryOrganizeBodySchema = obj(
  {
    expectedRevision: integer,
    category: { type: 'string', enum: ['bot', 'persona', 'module', 'prompts'] },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 1000,
      items: obj(
        {
          kind: { type: 'string', enum: ['content', 'prompt-preset'] },
          id: itemId,
        },
        ['kind', 'id']
      ),
    },
    folderId: { type: ['string', 'null'], maxLength: 100 },
    beforeFolderId: { type: ['string', 'null'], maxLength: 100 },
  },
  ['expectedRevision', 'category']
);

export type AgentToolSpec = {
  name: string;
  definition: ProviderTool;
  mcpExposed: boolean;
  mcpReadBudgetNote?: boolean;
  readOnly: boolean | ((args: Record<string, unknown>) => boolean);
  actions?: readonly string[];
  deletes?: true | readonly string[] | ((args: Record<string, unknown>) => boolean);
  paidActions?: readonly string[];
  mcpBlockedActions?: readonly string[];
  reviewAllowed?: boolean | ((args: Record<string, unknown>) => boolean);
  chatScoped?: boolean | ((args: Record<string, unknown>) => boolean);
  returnsImage?: (args: Record<string, unknown>) => boolean;
};

const CHAT_MANAGE_ACTIONS = [
  'list',
  'read',
  'create',
  'rename',
  'fork',
  'delete',
  'bookmark',
  'organize',
  'profile_read',
  'profile_update',
  'preview',
] as const;

const STORY_EDIT_ACTIONS = [
  'read',
  'search',
  'versions',
  'lore',
  'patch',
  'patch_many',
  'restore',
  'title',
  'context_toggle',
  'artifact_read',
  'memo_read',
  'memo_write',
  'bulk_replace_preview',
  'bulk_replace_apply',
] as const;

const CONTEXT_NOTES_ACTIONS = [
  'read',
  'notes_write',
  'variables_read',
  'variables_update',
  'lore_read',
  'lore_patch',
  'lore_patch_many',
  'lore_remove',
  'guide_update',
  'guide_cards_write',
  'world_read',
  'world_write',
  'summary_edit',
  'summary_compact',
] as const;

const ILLUSTRATION_ACTIONS = [
  'cuts_list',
  'cut_read',
  'scene_read',
  'profiles_read',
  'profiles_save',
  'continuity_read',
  'continuity_save',
  'references_save',
  'images_list',
  'image_read',
  'cuts_place',
  'cut_delete',
  'generate',
  'cut_redraw',
  'cut_revise',
] as const;

const SETTINGS_ACTIONS = [
  'read',
  'update',
  'options_read',
  'options_update',
  'options_fix',
  'combinations_list',
  'combination_save',
  'combination_update',
  'combination_apply',
  'combination_delete',
  'models_list',
  'model_register',
  'model_parameters_read',
  'model_parameters_update',
  'model_pricing_read',
  'model_pricing_update',
  'model_pricing_backfill',
  'model_delete',
  'vertex_read',
  'vertex_update',
  'vertex_compare',
  'presentation_list',
  'presentation_save',
  'presentation_delete',
  'theme_select',
  'illustration_preset_select',
  'usage_read',
] as const;

const TASK_ACTIONS = [
  'list',
  'inspect',
  'cancel',
  'retry',
  'scene_request',
  'scene_translate',
] as const;

export const AGENT_TOOL_SPECS: readonly AgentToolSpec[] = [
  {
    name: 'db_query',
    mcpExposed: true,
    readOnly: true,
    reviewAllowed: true,
    definition: {
      name: 'db_query',
      description:
        'Run one read-only SQL SELECT/CTE over live views: agent_resources(id, revision, kind, category, title, description, document), agent_chats(id, title, created_at, head_revision, title_revision, settings_revision, attachments), agent_messages(id, chat_id, head_revision, hash, created_at, scene_number, request, text), agent_usage, agent_helper_inputs. Omit sql to see column schemas and lorebook/scene search examples. Use json_extract/json_each for fast library/lore searches and LIKE for scene searches.',
      inputSchema: obj({
        sql: desc(
          { type: 'string', maxLength: 12_000 },
          'Single SELECT query with ? placeholders. Omit for schema.'
        ),
        params: {
          type: 'array',
          maxItems: 50,
          items: { type: ['string', 'number', 'null'] },
        },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        maxCellChars: { type: 'integer', minimum: 100, maximum: 8000 },
      }),
    },
  },
  {
    name: 'resource_read',
    mcpExposed: true,
    mcpReadBudgetNote: true,
    readOnly: true,
    reviewAllowed: true,
    returnsImage: (args) => args.kind === 'image' && args.action !== 'list',
    definition: {
      name: 'resource_read',
      description:
        'Read a saved library item (content, prompt-preset, prompt-workspace, theme, illustration-preset), saved content images (kind=image, action=list|read), theme/illustration-preset lists or guides (action=list|guide), or the open unsaved editor draft (source=editor, in-app only). Pass kind+id for an overview, path/paths for JSON Pointer fields, or items[] to read up to 16 resources at once.',
      inputSchema: obj({
        source: { type: 'string', enum: ['saved', 'editor'] },
        kind: {
          type: 'string',
          enum: [
            'content',
            'prompt-preset',
            'prompt-workspace',
            'theme',
            'illustration-preset',
            'image',
          ],
        },
        action: { type: 'string', enum: ['read', 'list', 'guide'] },
        id: str,
        contentId: itemId,
        imageId: itemId,
        version: { type: 'string', enum: ['current', 'previous'] },
        path: str,
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          items: { type: 'string', maxLength: 1024 },
        },
        fields: { type: 'array', maxItems: 50, items: str },
        offset: nonNeg,
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        textOffset: nonNeg,
        textLimit: { type: 'integer', minimum: 1, maximum: 10_000 },
        includeBodies: bool,
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          items: obj(
            {
              kind: resourceKind,
              id: str,
              version: { type: 'string', enum: ['current', 'previous'] },
              path: str,
              fields: { type: 'array', maxItems: 50, items: str },
              offset: nonNeg,
              limit: { type: 'integer', minimum: 1, maximum: 50 },
              textOffset: nonNeg,
              textLimit: { type: 'integer', minimum: 1, maximum: 10_000 },
              includeBodies: bool,
            },
            ['kind', 'id']
          ),
        },
      }),
    },
  },
  {
    name: 'resource_patch',
    mcpExposed: true,
    readOnly: false,
    definition: {
      name: 'resource_patch',
      description:
        'Atomically patch one saved resource (kind, id, expectedRevision, changes[]) or up to 16 resources (items[]) using JSON Pointer ops (set, replaceText, insert, remove, move). Stale revisions fail with REVISION_CONFLICT. One-step undo is kept per resource.',
      inputSchema: obj({
        kind: { type: 'string', enum: ['content', 'prompt-preset', 'theme'] },
        id: str,
        expectedRevision: integer,
        changes: { type: 'array', minItems: 1, items: patchChangeSchema },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          items: obj(
            {
              kind: { type: 'string', enum: ['content', 'prompt-preset', 'theme'] },
              id: str,
              expectedRevision: integer,
              changes: { type: 'array', minItems: 1, items: patchChangeSchema },
            },
            ['kind', 'id', 'expectedRevision', 'changes']
          ),
        },
      }),
    },
  },
  {
    name: 'resource_save',
    mcpExposed: true,
    readOnly: (args) =>
      args.action === 'organize' &&
      (args.folderAction === undefined || args.folderAction === 'read'),
    actions: ['save', 'clone', 'undo', 'delete', 'organize', 'image_metadata'],
    deletes: (args) =>
      args.action === 'delete' ||
      (args.action === 'organize' && args.folderAction === 'delete-folder'),
    definition: {
      name: 'resource_save',
      description:
        'Create/overwrite (save), clone, undo one step, permanently delete, organize library folders (organize with folderAction=read|create-folder|update-folder|delete-folder|move), or update content image metadata (image_metadata). Uses expectedRevision CAS.',
      inputSchema: obj(
        {
          action: {
            type: 'string',
            enum: ['save', 'clone', 'undo', 'delete', 'organize', 'image_metadata'],
          },
          kind: resourceKind,
          id: str,
          expectedRevision: nonNeg,
          model: { type: 'object' },
          title: str,
          folderAction: {
            type: 'string',
            enum: ['read', 'create-folder', 'update-folder', 'delete-folder', 'move'],
          },
          body: libraryOrganizeBodySchema,
          contentId: itemId,
          imageId: itemId,
          description: str,
        },
        ['action']
      ),
    },
  },
  {
    name: 'code_check',
    mcpExposed: true,
    mcpReadBudgetNote: true,
    readOnly: true,
    reviewAllowed: true,
    definition: {
      name: 'code_check',
      description:
        'Analyze Risu CBS, Lua, triggers, regex, toggles, and prompt presets without modifying data. Actions: diagnose (all sections), cbs (single text or field), references (variable/toggle cross-refs), regex (trace scripts at editinput|editoutput|editprocess|editdisplay), preview (render bot first message), preset_validate (toggle diagnostics).',
      inputSchema: obj(
        {
          action: {
            type: 'string',
            enum: ['diagnose', 'cbs', 'references', 'regex', 'preview', 'preset_validate'],
          },
          kind: { type: 'string', enum: ['content', 'prompt-preset'] },
          id: str,
          path: str,
          text: str,
          sections: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', enum: [...CODE_DIAGNOSIS_SECTIONS] },
          },
          severity: { type: 'string', enum: ['error', 'warning', 'info'] },
          name: str,
          scope: { type: 'string', enum: ['chat', 'temp', 'global'] },
          stage: { type: 'string', enum: [...NATIVE_RISU_REGEX_MODES] },
          variables: strMap,
          toggles: strMap,
          userName: str,
          greeting: nonNeg,
          offset: nonNeg,
          limit: { type: 'integer', minimum: 1, maximum: 20_000 },
        },
        ['action']
      ),
    },
  },
  {
    name: 'chat_manage',
    mcpExposed: true,
    mcpReadBudgetNote: true,
    readOnly: (args) =>
      ['list', 'read', 'profile_read', 'preview'].includes(String(args.action)) ||
      (args.action === 'bookmark' &&
        (args.bookmarkAction === undefined || args.bookmarkAction === 'read')) ||
      (args.action === 'organize' &&
        (args.organizeAction === undefined || args.organizeAction === 'read')),
    actions: CHAT_MANAGE_ACTIONS,
    deletes: (args) =>
      args.action === 'delete' ||
      (args.action === 'organize' && args.organizeAction === 'delete-folder') ||
      (args.action === 'bookmark' && args.bookmarkAction === 'delete'),
    chatScoped: (args) => !['list', 'create', 'organize', 'delete'].includes(String(args.action)),
    definition: {
      name: 'chat_manage',
      description:
        'Manage chats: list, read (scene index), create, rename, fork, delete (permanent), bookmark (bookmarkAction=read|create|update|delete), organize bot chat folders/pins/default persona (organizeAction=read|create-folder|update-folder|delete-folder|move|pin|set-default-persona), profile_read/profile_update (attached persona/modules/lore policy), preview (assembled prompt).',
      inputSchema: obj(
        {
          action: { type: 'string', enum: [...CHAT_MANAGE_ACTIONS] },
          chatId: itemId,
          query: { type: 'string', maxLength: 200 },
          order: { type: 'string', enum: ['oldest', 'newest'] },
          includePreview: bool,
          includeRequest: bool,
          offset: nonNeg,
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          botId: itemId,
          persona: { type: ['string', 'null'], maxLength: 100 },
          startId: { type: ['string', 'null'], maxLength: 100 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          folderId: { type: ['string', 'null'], maxLength: 100 },
          beforeChatId: itemId,
          pinned: bool,
          defaultPersona: { type: ['string', 'null'], maxLength: 100 },
          expectedRevision: nonNeg,
          sourceId: itemId,
          bookmarkAction: { type: 'string', enum: ['read', 'create', 'update', 'delete'] },
          organizeAction: {
            type: 'string',
            enum: [
              'read',
              'create-folder',
              'update-folder',
              'delete-folder',
              'move',
              'pin',
              'set-default-persona',
            ],
          },
          bookmarkId: itemId,
          label: str,
          note: str,
          body: { type: 'object' },
          message: nonNeg,
          textOffset: nonNeg,
          textLimit: { type: 'integer', minimum: 1, maximum: 10_000 },
        },
        ['action']
      ),
    },
  },
  {
    name: 'story_edit',
    mcpExposed: true,
    mcpReadBudgetNote: true,
    readOnly: (args) =>
      [
        'read',
        'search',
        'versions',
        'lore',
        'artifact_read',
        'memo_read',
        'bulk_replace_preview',
      ].includes(String(args.action)),
    actions: STORY_EDIT_ACTIONS,
    reviewAllowed: (args) =>
      [
        'read',
        'search',
        'versions',
        'lore',
        'artifact_read',
        'memo_read',
        'bulk_replace_preview',
      ].includes(String(args.action)),
    chatScoped: (args) => args.action !== 'artifact_read',
    definition: {
      name: 'story_edit',
      description:
        'Read, search (literal or regex), inspect history/lore, patch prose or translation (patch, patch_many), restore an earlier edit, set scene title, toggle scene/request context visibility (context_toggle), read/write per-scene memos (memo_read, memo_write), preview or apply CAS bulk replacements across scenes (bulk_replace_preview, bulk_replace_apply), or read a saved artifact (artifact_read). Enforces editTarget CAS guards.',
      inputSchema: obj(
        {
          action: { type: 'string', enum: [...STORY_EDIT_ACTIONS] },
          chatId: itemId,
          sourceId: itemId,
          target: { type: 'string', enum: ['original', 'translation'] },
          expectedRevision: nonNeg,
          expectedSourceHash: hash64,
          expectedTextHash: hash64,
          text: { type: 'string', maxLength: SOURCE_TEXT_MAX_CHARS },
          changes: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: obj(
              {
                oldText: { type: 'string', minLength: 1, maxLength: SOURCE_TEXT_MAX_CHARS },
                newText: { type: 'string', maxLength: SOURCE_TEXT_MAX_CHARS },
                expectedCount: { type: 'integer', minimum: 1, maximum: 100_000 },
              },
              ['oldText', 'newText']
            ),
          },
          translation: { type: 'object' },
          items: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'object' } },
          patterns: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            items: { type: 'string', minLength: 1, maxLength: 256 },
          },
          regex: bool,
          includeDisabled: bool,
          searchHash: hash64,
          context: { type: 'integer', minimum: 0, maximum: 120 },
          offset: nonNeg,
          limit: { type: 'integer', minimum: 1, maximum: 10_000 },
          versionRevision: nonNeg,
          title: { type: ['string', 'null'], maxLength: 200 },
          sceneEnabled: bool,
          requestEnabled: bool,
          requestText: { type: ['string', 'null'], maxLength: REQUEST_TEXT_MAX_CHARS },
          contextRevision: nonNeg,
          id: str,
          revision: integer,
          field: { type: 'string', enum: ['text', 'request'] },
          memo: { type: 'string', maxLength: 1_000 },
          find: { type: 'string', minLength: 1, maxLength: 500 },
          replace: { type: 'string', maxLength: 2_000 },
          kind: { type: 'string', enum: ['original', 'translation'] },
          caseSensitive: bool,
          targets: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object' } },
        },
        ['action']
      ),
    },
  },
  {
    name: 'outline_manage',
    mcpExposed: true,
    mcpReadBudgetNote: true,
    readOnly: (args) => args.action === 'read',
    actions: ['read', 'write'],
    reviewAllowed: (args) => args.action === 'read',
    chatScoped: true,
    definition: {
      name: 'outline_manage',
      description:
        'Read the chat plot outline (action=read, mode=overview|subtree|detail) or apply an atomic batch of create/update/move/remove operations (action=write, operations[]).',
      inputSchema: obj(
        {
          action: { type: 'string', enum: ['read', 'write'] },
          chatId: itemId,
          mode: { type: 'string', enum: ['overview', 'subtree', 'detail'] },
          nodeId: itemId,
          depth: { type: 'integer', minimum: 0, maximum: 4 },
          section: { type: 'string', enum: ['intent', 'related', 'writings'] },
          offset: nonNeg,
          limit: { type: 'integer', minimum: 1, maximum: 10_000 },
          expectedVersion: { type: 'string', maxLength: 64 },
          operations: outlineOperationsSchema,
        },
        ['action']
      ),
    },
  },
  {
    name: 'context_notes',
    mcpExposed: true,
    mcpReadBudgetNote: true,
    readOnly: (args) =>
      ['read', 'variables_read', 'lore_read', 'world_read'].includes(String(args.action)),
    actions: CONTEXT_NOTES_ACTIONS,
    deletes: ['lore_remove'],
    paidActions: ['summary_compact'],
    mcpBlockedActions: ['summary_compact'],
    chatScoped: true,
    definition: {
      name: 'context_notes',
      description:
        'Manage chat context & memory: read (summary, notes, storyGuide, worldState), world_read/world_write (structured world hub state with CAS expectedRevision), guide_cards_write (character voice cards), notes_write (add/replace/retire author note), variables_read/variables_update (Risu chat variables), lore_read/lore_patch/lore_patch_many/lore_remove (chat-only lore overrides), guide_update (original-work reference), summary_edit, summary_compact (in-app only).',
      inputSchema: obj(
        {
          action: { type: 'string', enum: [...CONTEXT_NOTES_ACTIONS] },
          chatId: itemId,
          sections: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', enum: ['summary', 'notes', 'storyGuide', 'worldState'] },
          },
          includeCompacted: bool,
          expectedRevision: nonNeg,
          summary: { type: 'string', maxLength: SOURCE_TEXT_MAX_CHARS },
          time: str,
          location: str,
          goals: { type: 'array', items: { type: 'object' } },
          characters: { type: 'array', items: { type: 'object' } },
          cards: { type: 'array', maxItems: 20, items: { type: 'object' } },
          body: { type: 'object' },
          items: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'object' } },
          selector: { type: 'object' },
          query: { type: 'string', maxLength: 200 },
          name: str,
          prefix: str,
          offset: nonNeg,
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          textOffset: nonNeg,
          textLimit: { type: 'integer', minimum: 1, maximum: 10_000 },
          updates: { type: 'object' },
          removals: { type: 'array', items: str },
          config: { type: 'object' },
        },
        ['action']
      ),
    },
  },
  {
    name: 'illustration_manage',
    mcpExposed: true,
    readOnly: (args) =>
      [
        'cuts_list',
        'cut_read',
        'scene_read',
        'profiles_read',
        'continuity_read',
        'images_list',
        'image_read',
      ].includes(String(args.action)),
    actions: ILLUSTRATION_ACTIONS,
    deletes: ['cut_delete'],
    paidActions: ['generate', 'cut_redraw', 'cut_revise'],
    mcpBlockedActions: ['generate', 'cut_redraw', 'cut_revise'],
    chatScoped: true,
    returnsImage: (args) =>
      args.action === 'image_read' || (args.action === 'cut_read' && args.includeImage !== false),
    definition: {
      name: 'illustration_manage',
      description:
        'Manage chat illustrations: inspect cuts/scenes/profiles/continuity/images (cuts_list, cut_read, scene_read, profiles_read, continuity_read, images_list, image_read), update profiles/continuity/references/placement (profiles_save, continuity_save, references_save, cuts_place), delete a cut (cut_delete), or trigger paid image generation/redraw/revise (in-app only).',
      inputSchema: obj(
        {
          action: { type: 'string', enum: [...ILLUSTRATION_ACTIONS] },
          chatId: itemId,
          sourceId: itemId,
          cutId: itemId,
          imageId: itemId,
          includeImage: bool,
          offset: nonNeg,
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          maxBlockChars: { type: 'integer', minimum: 100, maximum: 10_000 },
          expectedRevision: nonNeg,
          profiles: { type: 'array', items: { type: 'object' } },
          body: { type: 'object' },
          moments: { type: 'array', items: { type: 'object' } },
          placements: { type: 'array', items: { type: 'object' } },
          prompt: str,
          negativePrompt: str,
          caption: str,
          reason: str,
        },
        ['action']
      ),
    },
  },
  {
    name: 'settings_manage',
    mcpExposed: true,
    readOnly: (args) =>
      [
        'read',
        'options_read',
        'combinations_list',
        'models_list',
        'model_parameters_read',
        'model_pricing_read',
        'vertex_read',
        'presentation_list',
        'usage_read',
      ].includes(String(args.action)),
    actions: SETTINGS_ACTIONS,
    deletes: ['combination_delete', 'model_delete', 'presentation_delete'],
    mcpBlockedActions: ['vertex_compare'],
    chatScoped: (args) =>
      ['options_read', 'options_update', 'options_fix'].includes(String(args.action)),
    definition: {
      name: 'settings_manage',
      description:
        'Read or update global/chat settings, creative options, prompt combinations, models/parameters/pricing, Vertex locations, fonts/palettes/themes/illustration-preset selection, and usage reports. Deletes require confirmation (or mcpAllowDelete).',
      inputSchema: obj(
        {
          action: { type: 'string', enum: [...SETTINGS_ACTIONS] },
          chatId: itemId,
          kind: { type: 'string', enum: ['font', 'palette'] },
          role: { type: 'string', enum: ['main', 'translation'] },
          id: str,
          modelId: str,
          connectionId: str,
          expectedRevision: nonNeg,
          workspaceRevision: nonNeg,
          sourceRevision: nonNeg,
          title: str,
          url: str,
          location: str,
          locations: { type: 'array', items: str },
          updates: { type: 'object' },
          values: { type: 'object' },
          model: { type: 'object' },
          parameters: { type: 'object' },
          pricing: { type: 'object' },
          appFontId: { type: ['string', 'null'] },
          readerFontId: { type: ['string', 'null'] },
          scope: { type: 'string', enum: ['global', 'bot', 'chat'] },
          targetId: str,
          dimension: { type: 'string', enum: ['theme', 'palette', 'storyUi'] },
          themeId: { type: ['string', 'null'] },
          paletteId: { type: ['string', 'null'] },
          presetId: { type: ['string', 'null'] },
          from: str,
          to: str,
          groupBy: str,
          body: { type: 'object' },
        },
        ['action']
      ),
    },
  },
  {
    name: 'guide_read',
    mcpExposed: true,
    readOnly: true,
    reviewAllowed: true,
    definition: {
      name: 'guide_read',
      description:
        "Read Uimori's user and Risu reference guides (CBS-REFERENCE, RISU-LUA-API, RISU-RUNTIME-INTEROP, RISU-PRESET-FIELDS, STORY-UI-REFERENCE, LORE-CONTEXT, etc.). Omit arguments to list guides, pass query (Korean UI terms or technical names) to search sections, or name to read a guide.",
      inputSchema: obj({
        name: str,
        query: str,
        offset: nonNeg,
        limit: { type: 'integer', minimum: 1, maximum: 20_000 },
      }),
    },
  },
  {
    name: 'task_control',
    mcpExposed: true,
    readOnly: (args) => args.action === 'list' || args.action === 'inspect',
    actions: TASK_ACTIONS,
    paidActions: ['retry', 'scene_request', 'scene_translate'],
    mcpBlockedActions: ['cancel', 'retry', 'scene_request', 'scene_translate'],
    chatScoped: (args) => args.action === 'scene_request' || args.action === 'scene_translate',
    definition: {
      name: 'task_control',
      description:
        'List or inspect runs, translation/image jobs, illustration renders, and helper tasks (action=list|inspect). In the in-app helper, also cancel active tasks or trigger/retry paid generation (cancel, retry, scene_request, scene_translate). Over MCP only list and inspect are available.',
      inputSchema: obj(
        {
          action: { type: 'string', enum: [...TASK_ACTIONS] },
          chatId: itemId,
          kind: { type: 'string', enum: ['run', 'job', 'illustration', 'helper'] },
          id: itemId,
          status: { type: 'string', enum: ['active', 'failed', 'all'] },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
          includeDiagnostics: bool,
          attemptsOffset: nonNeg,
          toolsOffset: nonNeg,
          includePrompt: bool,
          effectsOffset: nonNeg,
          request: { type: 'string', minLength: 1, maxLength: REQUEST_TEXT_MAX_CHARS },
          expectedHeadRevision: { type: ['string', 'null'], maxLength: 100 },
          expectedSettingsRevision: integer,
          sourceId: itemId,
          retranslate: bool,
        },
        ['action']
      ),
    },
  },
  {
    name: 'helper_ask',
    mcpExposed: false,
    readOnly: true,
    definition: {
      name: 'helper_ask',
      description:
        'Show a concise multiple-choice question card (2 to 5 distinct options) when a material ambiguity cannot be resolved from the workspace. End the turn cleanly after calling it.',
      inputSchema: obj(
        {
          question: { type: 'string', minLength: 1, maxLength: 500 },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 5,
            items: obj(
              {
                label: { type: 'string', minLength: 1, maxLength: 120 },
                description: { type: 'string', maxLength: 240 },
              },
              ['label']
            ),
          },
          allowFreeform: bool,
        },
        ['question', 'options']
      ),
    },
  },
];

const HELPER_READ_WORDING: Record<string, [from: string, to: string]> = {
  'knowledge.search': [
    'approved for this run when the catalog does not already identify the id you need. Known ids go straight to knowledge.read.',
    "of this chat's bot, persona and modules as frozen for this task. For live library text and other chats, db_query or resource_read is the general search.",
  ],
  'knowledge.read': [
    'Ids come from the catalog in the input or from knowledge.search, so a catalog id needs no search first.',
    'Ids come from knowledge.search.',
  ],
  'skills.list': [
    'Use it when the request may be covered by a guide that the catalog does not already name.',
    'Use it when the request may be covered by a writing guide.',
  ],
  'skills.load': ['from skills.list or the catalog', 'from skills.list'],
};

export const HELPER_WRITING_READ_TOOLS: ProviderTool[] = MAIN_READ_TOOLS.map((tool) => {
  const wording = HELPER_READ_WORDING[tool.name];
  if (!wording || !tool.description.includes(wording[0])) return tool;
  return { ...tool, description: tool.description.replace(wording[0], wording[1]) };
});

const WRITING_READ_NAMES = new Set(MAIN_READ_TOOLS.map((tool) => tool.name));
const STORY_READ_NAMES = new Set(STORY_READ_TOOLS.map((tool) => tool.name));
const SPEC_BY_NAME = new Map(AGENT_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function findAgentToolSpec(name: string): AgentToolSpec | undefined {
  return SPEC_BY_NAME.get(name);
}

export function isAgentToolDelete(spec: AgentToolSpec, args: Record<string, unknown>): boolean {
  if (spec.deletes === true) return true;
  if (Array.isArray(spec.deletes))
    return typeof args.action === 'string' && spec.deletes.includes(args.action);
  if (typeof spec.deletes === 'function') return spec.deletes(args);
  return false;
}

export function isAgentToolReadOnly(spec: AgentToolSpec, args: Record<string, unknown>): boolean {
  return typeof spec.readOnly === 'function' ? spec.readOnly(args) : spec.readOnly;
}

export function agentToolTraits(name: string, args: Record<string, unknown> = {}) {
  if (WRITING_READ_NAMES.has(name)) {
    return {
      readOnly: true,
      confirmation: undefined,
      reviewAllowed: true,
      chatScoped: true,
      writingRead: true,
      writing: true,
    };
  }
  if (name === 'web_search' || name === 'web.search') {
    return {
      readOnly: true,
      confirmation: undefined,
      reviewAllowed: true,
      chatScoped: false,
      writingRead: false,
      writing: false,
    };
  }
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) {
    return {
      readOnly: false,
      confirmation: helperConfirmationTrait(name, args),
      reviewAllowed: false,
      chatScoped: false,
      writingRead: false,
      writing: false,
    };
  }
  const readOnly = isAgentToolReadOnly(spec, args);
  const reviewAllowed =
    typeof spec.reviewAllowed === 'function'
      ? spec.reviewAllowed(args)
      : spec.reviewAllowed === true;
  const chatScoped =
    typeof spec.chatScoped === 'function' ? spec.chatScoped(args) : spec.chatScoped === true;
  const action = typeof args.action === 'string' ? args.action : '';
  const writing =
    (name === 'chat_manage' && action === 'fork') ||
    (name === 'context_notes' &&
      (action === 'notes_write' || action === 'summary_edit' || action === 'summary_compact')) ||
    (name === 'outline_manage' &&
      action === 'read' &&
      args.mode === 'detail' &&
      args.section === 'writings');
  return {
    readOnly,
    confirmation: helperConfirmationTrait(name, args),
    reviewAllowed,
    chatScoped,
    writingRead: false,
    writing,
  };
}

export function helperToolDefinitions(options: {
  review: boolean;
  separateWebSearch: boolean;
}): ProviderTool[] {
  const tools = AGENT_TOOL_SPECS.filter((spec) =>
    options.review ? spec.reviewAllowed !== undefined && spec.reviewAllowed !== false : true
  ).map((spec) => spec.definition);
  const writingTools = options.review
    ? HELPER_WRITING_READ_TOOLS
    : HELPER_WRITING_READ_TOOLS.filter((tool) => !STORY_READ_NAMES.has(tool.name));
  return [
    ...tools,
    ...(options.review ? writingTools : []),
    ...(options.separateWebSearch ? [{ ...GEMINI_HELPER_SEARCH_TOOL, name: 'web_search' }] : []),
  ];
}

const DELETE_PATTERN = /delete|remove/iu;

export function assertAgentToolSafety(specs: readonly AgentToolSpec[] = AGENT_TOOL_SPECS) {
  for (const spec of specs) {
    if (!spec.mcpExposed) continue;
    const blocked = new Set(spec.mcpBlockedActions ?? []);
    if (spec.actions) {
      for (const action of spec.actions) {
        if (blocked.has(action)) continue;
        const trait = helperConfirmationTrait(spec.name, { action });
        if (trait === 'paid' || spec.paidActions?.includes(action))
          throw new Error(`MCP paid action must be blocked: ${spec.name}.${action}`);
        if (
          (trait === 'delete' || DELETE_PATTERN.test(action)) &&
          !isAgentToolDelete(spec, { action })
        )
          throw new Error(
            `MCP delete action must be guarded under deletes: ${spec.name}.${action}`
          );
      }
    } else {
      const trait = helperConfirmationTrait(spec.name);
      if (trait === 'paid') throw new Error(`MCP paid tool must not be exposed: ${spec.name}`);
      if ((trait === 'delete' || DELETE_PATTERN.test(spec.name)) && !isAgentToolDelete(spec, {}))
        throw new Error(`MCP delete tool must be guarded under deletes: ${spec.name}`);
    }
  }
}

assertAgentToolSafety();

export function checkedToolArguments(schema: JsonSchema, raw: unknown): Record<string, unknown> {
  if (raw === undefined) raw = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'arguments must be an object');
  const args = raw as Record<string, unknown>;
  const { properties = {}, required = [] } = schema;
  const unknown = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
  if (unknown.length)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `unknown argument ${unknown.join(', ')}`);
  const missing = required.filter((key) => args[key] === undefined);
  if (missing.length)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `missing argument ${missing.join(', ')}`);
  const unlisted = unlistedSchemaFields(schema, args, '');
  if (unlisted.length)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `unknown argument ${unlisted.join(', ')}`);
  return args;
}

export function unlistedSchemaFields(schema: Json, value: unknown, path: string): string[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  if (Array.isArray(value))
    return value.flatMap((item, index) =>
      unlistedSchemaFields(schema.items, item, `${path}/${index}`)
    );
  if (!value || typeof value !== 'object') return [];
  const properties = schema.properties as Record<string, Json> | undefined;
  if (!properties) return [];
  const object = value as Record<string, unknown>;
  return Object.keys(object).flatMap((key) =>
    Object.hasOwn(properties, key)
      ? unlistedSchemaFields(properties[key]!, object[key], `${path}/${key}`)
      : schema.additionalProperties === false
        ? [`${path}/${key}`]
        : []
  );
}
