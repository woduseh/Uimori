import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { assertContextBudget } from '../../core/context-budget.js';
import {
  detectImageMime,
  ILLUSTRATION_MAX_IMAGE_BYTES,
  isValidIllustrationImage,
} from '../../core/illustration.js';
import type { Json, ProviderConnection } from '../../core/transport.js';
import {
  assertCodexConnection,
  boundedString,
  CODEX_ILLUSTRATION_CONFIG,
  type CodexImageRequest,
  type CodexImageResult,
  contractError,
  isRecord,
  nonNegativeInt,
  TEXT_ITEMS,
  type TurnPlan,
} from './codex-runtime-primitives.js';

const IMAGE_BASE_INSTRUCTIONS =
  'Create the requested illustration. Call image_gen.imagegen once for one image unless the supplied instructions allow an automatic skip. Follow the art direction and the order and roles of reference images described in the request. After generation, return only the requested caption JSON.';

const ILLUSTRATION_LINE_BYTES = 4 * Math.ceil(ILLUSTRATION_MAX_IMAGE_BYTES / 3) + 1024 * 1024;

export function decodeIllustrationBase64(value: unknown): Buffer | undefined {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > 4 * Math.ceil(ILLUSTRATION_MAX_IMAGE_BYTES / 3) ||
    value.length % 4 !== 0
  )
    return undefined;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length <= ILLUSTRATION_MAX_IMAGE_BYTES && bytes.toString('base64') === value
    ? bytes
    : undefined;
}

export function decodeGeneratedImage(
  homeDir: string,
  item: Record<string, unknown>
): CodexImageResult['images'][number] | undefined {
  if (
    typeof item.result === 'string' &&
    item.result.length <= 4 * Math.ceil(ILLUSTRATION_MAX_IMAGE_BYTES / 3) + 100
  ) {
    const data = /^data:(image\/(?:png|jpeg|webp));base64,/u.exec(item.result);
    const bytes =
      item.result.startsWith('data:') && !data
        ? undefined
        : decodeIllustrationBase64(data ? item.result.slice(data[0].length) : item.result);
    if (bytes) {
      const mime = data?.[1] ?? detectImageMime(bytes);
      if (isValidIllustrationImage(bytes, mime)) return { mime, bytes };
    }
  }
  if (typeof item.savedPath !== 'string' || !isAbsolute(item.savedPath)) return undefined;
  let descriptor: number | undefined;
  try {
    const path = realpathSync(item.savedPath);
    const inside = relative(realpathSync(homeDir), path);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return undefined;
    descriptor = openSync(path, 'r');
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 1 || before.size > ILLUSTRATION_MAX_IMAGE_BYTES)
      return undefined;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (!count) return undefined;
      offset += count;
    }
    const mime = detectImageMime(bytes);
    if (!isValidIllustrationImage(bytes, mime)) return undefined;
    closeSync(descriptor);
    descriptor = undefined;
    try {
      unlinkSync(path);
    } catch {}
    return { mime, bytes };
  } catch {
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  return undefined;
}

export function buildImageTurnPlan(
  connection: ProviderConnection,
  request: CodexImageRequest,
  onGeneratedItem: (item: Record<string, unknown>) => void
): TurnPlan {
  assertCodexConnection(connection);
  if (!boundedString(request.modelId)) contractError('CODEX_INVALID_MODEL');
  if (request.references.length > 8) contractError('CODEX_IMAGE_TOO_MANY_REFERENCES');
  const attachments = request.references.map((reference) => {
    const bytes = decodeIllustrationBase64(reference.base64);
    if (!bytes || !isValidIllustrationImage(bytes, reference.mime))
      return contractError('CODEX_IMAGE_INVALID_REFERENCE');
    return {
      mime: reference.mime,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
  const plan: TurnPlan = {
    role: 'illustration',
    contextBudget: request.contextBudget,
    modelId: request.modelId,
    effort: request.reasoningEffort,
    baseInstructions: IMAGE_BASE_INSTRUCTIONS,
    developerInstructions: request.developerInstructions,
    input: [
      { type: 'text', text: request.text, text_elements: [] },
      ...request.references.map(
        (reference): Json => ({
          type: 'image',
          url: `data:${reference.mime};base64,${reference.base64}`,
        })
      ),
    ],
    outputSchema: request.outputSchema,
    descriptor: {
      method: 'turn/start',
      role: 'illustration',
      model: request.modelId,
      ...(request.reasoningEffort ? { effort: request.reasoningEffort } : {}),
      developerInstructions: request.developerInstructions,
      baseInstructions: IMAGE_BASE_INSTRUCTIONS,
      input: [{ type: 'text', text: request.text }],
      attachments,
      outputSchema: request.outputSchema,
      imageGeneration: true,
      builtinTools: { codeMode: false, webSearch: 'disabled' },
      environmentAccess: false,
      ephemeral: true,
    },
    stablePrefix: JSON.stringify([IMAGE_BASE_INSTRUCTIONS, request.developerInstructions]),
    config: CODEX_ILLUSTRATION_CONFIG,
    maxLineBytes: ILLUSTRATION_LINE_BYTES,
    allowedItems: [...TEXT_ITEMS, 'imageGeneration'],
    onItem: (item, method) => {
      if (method === 'item/completed' && item.type === 'imageGeneration') onGeneratedItem(item);
    },
  };
  assertContextBudget(plan.descriptor, request.contextBudget);
  plan.maxWriteBytes =
    1024 * 1024 +
    Buffer.byteLength(JSON.stringify(plan.developerInstructions)) +
    Buffer.byteLength(JSON.stringify(plan.outputSchema)) +
    plan.input.reduce<number>(
      (bytes, item) => bytes + Buffer.byteLength(JSON.stringify(item)) + 1,
      0
    );
  return plan;
}

export function collectGeneratedImages(
  homeDir: string,
  generated: Record<string, unknown>[]
): {
  images: CodexImageResult['images'];
  revisedPrompt: string | null;
  usageLimit?: NonNullable<CodexImageResult['error']>['usageLimit'];
} {
  const images: CodexImageResult['images'] = [];
  let revisedPrompt: string | null = null;
  let usageLimit: NonNullable<CodexImageResult['error']>['usageLimit'];
  for (const item of generated) {
    if (isRecord(item.failure)) {
      if (item.failure.type === 'usageLimitExceeded')
        usageLimit = {
          limitId: boundedString(item.failure.limitId, 200) ? item.failure.limitId : 'codex',
          resetsAt: nonNegativeInt(item.failure.resetsAt) ? item.failure.resetsAt : null,
        };
      continue;
    }
    if (boundedString(item.revisedPrompt, 20_000)) revisedPrompt = item.revisedPrompt;
    const decoded = decodeGeneratedImage(homeDir, item);
    if (decoded) images.push(decoded);
  }
  return { images, revisedPrompt, usageLimit };
}
