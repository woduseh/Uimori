import { z } from 'zod/v4';

export const posInt = z.int().min(1);
export const nonNegInt = z.int().min(0);
export const itemId = z.string().min(1).max(100);
export const nullableId = z.string().max(100).nullable();
export const hash64 = z.string().regex(/^[a-f0-9]{64}$/u);
export const strMap = z.record(z.string(), z.string());
export const openObject = z.record(z.string(), z.unknown());

export const resourceKindSchema = z.enum([
  'content',
  'prompt-preset',
  'prompt-workspace',
  'theme',
  'illustration-preset',
]);

export const patchableResourceKindSchema = z.enum(['content', 'prompt-preset', 'theme']);

export const patchChangeSchema = z.strictObject({
  op: z
    .enum(['set', 'replaceText', 'insert', 'remove', 'move'])
    .describe('JSON Pointer patch operation.'),
  path: z.string().describe('Target JSON Pointer path inside the resource.'),
  target: z.string().optional().describe('Indexed array item selector or destination path.'),
  from: z.string().optional().describe('Source JSON Pointer path for move.'),
  value: z.unknown().optional().describe('Replacement or inserted value.'),
  oldText: z.string().optional().describe('Exact text to replace for replaceText.'),
  newText: z.string().optional().describe('Replacement text for replaceText.'),
});

export const libraryOrganizeBodySchema = z.strictObject({
  expectedRevision: posInt.describe('Current library organization revision.'),
  category: z.enum(['bot', 'persona', 'module', 'prompts']).describe('Library category.'),
  title: z.string().min(1).max(200).optional().describe('Folder title.'),
  items: z
    .array(
      z.strictObject({
        kind: z.enum(['content', 'prompt-preset']),
        id: itemId,
      })
    )
    .min(1)
    .max(1000)
    .optional()
    .describe('Library items to move.'),
  folderId: nullableId.optional().describe('Target folder ID, or null for root.'),
  beforeFolderId: nullableId.optional().describe('Sibling folder ID to place before.'),
});

export function omitAction<T extends { action?: unknown }>(args: T): Record<string, unknown> {
  const { action: _action, ...rest } = args;
  return rest;
}

export function omitChatAndAction<T extends { action?: unknown; chatId?: unknown }>(
  args: T
): Record<string, unknown> {
  const { action: _action, chatId: _chatId, ...rest } = args;
  return rest;
}
