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

export const patchableResourceKindSchema = z.enum([
  'content',
  'prompt-preset',
  'theme',
  'illustration-preset',
]);

export const patchChangeSchema = z.strictObject({
  op: z.enum(['set', 'replaceText', 'insert', 'remove', 'move']),
  path: z.string().describe('JSON Pointer.'),
  target: z.string().optional().describe('Array selector or move target.'),
  from: z.string().optional().describe('Move source pointer.'),
  value: z.unknown().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  replaceAll: z.boolean().optional(),
});

export const libraryOrganizeBodySchema = z.strictObject({
  category: z.enum(['bot', 'persona', 'module', 'prompts', 'illustration-preset']),
  title: z.string().min(1).max(200).optional(),
  items: z
    .array(
      z.strictObject({
        kind: z.enum(['content', 'prompt-preset', 'illustration-preset']),
        id: itemId,
      })
    )
    .min(1)
    .max(1000)
    .optional(),
  folderId: nullableId.optional().describe('null for root.'),
  beforeFolderId: nullableId.optional(),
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
