import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';

const id = nonBlank(100);
export const resourceKind = z.enum([
  'content',
  'prompt-preset',
  'prompt-workspace',
  'theme',
  'illustration-preset',
]);
const resourceModel = z.record(z.string(), z.unknown());
const savedResource = z.looseObject({ revision });
const saveResult = {
  saved: savedResource,
  created: z.boolean(),
  creationOrganizationRevision: revision.optional(),
};
const resourceTarget = { kind: resourceKind, id };

export const saveResourceInput = z.strictObject({
  kind: resourceKind,
  id: id.nullable().optional(),
  expectedRevision: revision.optional(),
  model: resourceModel,
  idempotencyKey: nonBlank(200).optional(),
});

const cloneSource = {
  sourceId: id,
  expectedSourceRevision: revision.optional(),
  title: nonBlank(200),
};
export const cloneResourceInput = z.discriminatedUnion('kind', [
  z.strictObject({ ...cloneSource, kind: z.literal('content') }),
  z.strictObject({
    ...cloneSource,
    kind: z.literal('prompt-preset'),
    syncNativeName: z.boolean().optional(),
  }),
  z.strictObject({ ...cloneSource, kind: z.literal('theme') }),
  z.strictObject({ ...cloneSource, kind: z.literal('illustration-preset') }),
]);
export type CloneResource = z.infer<typeof cloneResourceInput>;

export const resourceEditorOperations = {
  readResource: defineOperation(
    'resourceEditors.readResource',
    z.strictObject(resourceTarget),
    savedResource
  ),
  readPreviousResource: defineOperation(
    'resourceEditors.readPreviousResource',
    z.strictObject(resourceTarget),
    z.strictObject({
      savedRevision: revision,
      model: resourceModel,
      graphChanges: z
        .array(z.enum(['entities', 'relations', 'voiceSeeds', 'epistemics']))
        .optional(),
      graphSnapshot: z.enum(['empty', 'present', 'unavailable']).optional(),
      removesGraphReferences: z.boolean().optional(),
    })
  ),
  saveResource: defineOperation(
    'resourceEditors.saveResource',
    saveResourceInput,
    z.strictObject(saveResult)
  ),
  cloneResource: defineOperation(
    'resourceEditors.cloneResource',
    cloneResourceInput,
    z.strictObject({ ...saveResult, source: z.strictObject({ id: z.string(), revision }) })
  ),
  undoResource: defineOperation(
    'resourceEditors.undoResource',
    z.strictObject({ ...resourceTarget, expectedRevision: revision.optional() }),
    z.strictObject({ ...saveResult, graphNotUndone: z.boolean().optional() })
  ),
};
