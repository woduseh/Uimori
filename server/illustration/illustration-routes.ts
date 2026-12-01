import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { nonBlank } from '#contracts/operations';
import {
  ILLUSTRATION_ASPECT_SIZES,
  ILLUSTRATION_DIRECTING_MODES,
  ILLUSTRATION_MAX_PER_SOURCE,
  ILLUSTRATION_REFERENCE_ROLES,
  IllustrationError,
  type Illustration,
  type IllustrationAspectSizeId,
} from '../../core/illustration.js';
import { AppError } from '../app-errors.js';
import { readExternalBlob } from '../db/blob-store.js';
import { registerRawRoute } from '../endpoint.js';
import { CredentialStore, apiKey } from '../providers/credentials.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { comfyUISystemStats, validateComfyBaseUrl } from './comfyui-client.js';
import { changeIllustrationHero, pinIllustrationTarget } from './illustration-presentation.js';
import {
  NOVELAI_CREDENTIAL_ID,
  illustrationReferenceCandidates,
  illustrationReferences,
  illustrationSettingsView,
  promoteIllustrationToReference,
  updateIllustrationReferences,
  updateIllustrationSettings,
} from './illustration-settings.js';
import {
  cancelIllustration,
  illustrationJob,
  illustrationUsage,
  illustrationsForChat,
  oneOffDirection,
  projectIllustration,
  regenerateIllustration,
  removeIllustration,
  reserveIllustrationPlan,
  retryIllustration,
  scheduleIllustrationPlacement,
  sourceIllustrationUsage,
  type ReserveOptions,
} from './illustrations.js';
import {
  buildPresetDraftFromMetadata,
  buildProfileDraftsFromMetadata,
  hasUsefulImageMetadata,
  inspectImageMetadata,
} from './image-metadata.js';
import { MAX_IMAGE_INPUT_BYTES } from './image-processing.js';
import { readImage, readImageMetadata, storedImageMetadataHashes } from './image-storage.js';
import { novelAISubscription } from './novelai-client.js';

type Row = Record<string, any>;

const idParam = z.strictObject({ id: nonBlank(100) });
const novelaiTestInput = z.strictObject({ token: z.unknown().optional() });
const comfyTestInput = z.strictObject({
  baseUrl: z.unknown().optional(),
  authorizationEnv: z.string().max(128).optional(),
});
const aspectSizeIds = ILLUSTRATION_ASPECT_SIZES.map((item) => item.id) as [
  IllustrationAspectSizeId,
  ...IllustrationAspectSizeId[],
];
const manualIllustrationInput = z.strictObject({
  id: nonBlank(100),
  expectedSourceHash: nonBlank(64).optional(),
  fixture: z
    .strictObject({
      failures: z.int().min(0).max(10).optional(),
      delayMs: z.int().min(0).max(10_000).optional(),
    })
    .optional(),
  maxTargets: z.int().min(1).max(ILLUSTRATION_MAX_PER_SOURCE).optional(),
  idempotencyKey: nonBlank(200).optional(),
  direction: z.string().max(8000).optional(),
  directingMode: z.enum(ILLUSTRATION_DIRECTING_MODES).optional(),
  presetId: nonBlank(100).optional(),
});
const pinnedPlacementSchema = z
  .strictObject({
    contentHash: nonBlank(64),
    blockAnchor: nonBlank(150).optional(),
    endExcerpt: z.string().trim().min(1).max(160).optional(),
    boundaryIndex: z.int().min(0).max(10_000).optional(),
  })
  .refine(
    (value) =>
      value.blockAnchor !== undefined ||
      value.endExcerpt !== undefined ||
      value.boundaryIndex !== undefined,
    { message: 'Placement coordinate required' }
  );
const presentationPatchInput = z
  .strictObject({
    id: nonBlank(100),
    expectedSourceHash: nonBlank(64),
    expectedRevision: z.int().min(0),
    heroTargetId: nonBlank(100).nullable().optional(),
    pin: z
      .strictObject({
        targetId: nonBlank(100),
        mode: z.enum(['original', 'translation']),
        placement: pinnedPlacementSchema.nullable(),
      })
      .optional(),
  })
  .refine((value) => value.heroTargetId !== undefined || value.pin !== undefined, {
    message: 'Presentation change required',
  });
const placementPostInput = z.strictObject({
  id: nonBlank(100),
  expectedSourceHash: z.string().max(200),
});
const cropRectSchema = z
  .strictObject({
    x: z.number().min(0).max(0.99),
    y: z.number().min(0).max(0.99),
    w: z.number().gt(0.01).max(1),
    h: z.number().gt(0.01).max(1),
  })
  .refine((rect) => rect.x + rect.w <= 1.0001 && rect.y + rect.h <= 1.0001, {
    message: 'Crop rectangle exceeds image bounds',
  });
const regenerateInput = z.strictObject({
  id: nonBlank(100),
  changeRequest: z.string().max(8000).optional(),
  keepSeed: z.boolean().optional(),
  aspectOverride: z.enum(aspectSizeIds).optional(),
  presetId: nonBlank(100).optional(),
  directingMode: z.enum(ILLUSTRATION_DIRECTING_MODES).optional(),
  reusePrompt: z.boolean().optional(),
  img2imgStrength: z.number().min(0.01).max(0.99).optional(),
});
const promoteReferenceInput = z.strictObject({
  id: nonBlank(100),
  imageId: nonBlank(100).optional(),
  role: z.enum(ILLUSTRATION_REFERENCE_ROLES),
  profileId: nonBlank(100).optional(),
  outfitId: nonBlank(100).optional(),
  crop: cropRectSchema.optional(),
});
const inspectMetadataInput = z.union([
  z.strictObject({
    base64: nonBlank(Math.ceil(MAX_IMAGE_INPUT_BYTES / 3) * 4),
    filename: z.string().max(260).optional(),
  }),
  z.strictObject({
    chatId: nonBlank(100),
    ref: nonBlank(300),
  }),
]);

export function illustrationRoutes(
  app: FastifyInstance,
  store: Store,
  hooks: {
    publish: (chatId: string) => void;
    pump: () => void;
    abort: (id: string) => void;
    testMode: boolean;
    reconcile: (id: string) => Promise<Illustration>;
    resolveCredential?: (
      envReference: string,
      connection?: undefined,
      signal?: AbortSignal
    ) => string | undefined | Promise<string | undefined>;
  }
) {
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/illustration-settings', cache: 'no-store' },
    () => illustrationSettingsView(store)
  );
  registerRawRoute(
    app,
    {
      method: 'PUT',
      url: '/api/illustration-settings',
      cache: 'no-store',
      bodyLimit: 32 * 1024 * 1024,
    },
    (_input, request) => {
      updateIllustrationSettings(store, request.body, hooks.testMode);
      return illustrationSettingsView(store);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustration-settings/novelai/test',
      cache: 'no-store',
      input: novelaiTestInput,
    },
    async ({ token }) => {
      const draft = token === undefined ? undefined : apiKey(token);
      try {
        return {
          ok: true,
          ...(await novelAISubscription({
            signal: AbortSignal.timeout(10_000),
            token: () => draft ?? new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
          })),
        };
      } catch (error) {
        if (error instanceof IllustrationError) return { ok: false, code: error.code };
        if (error instanceof Error && error.name === 'TimeoutError')
          return { ok: false, code: 'NOVELAI_UNREACHABLE' };
        throw error;
      }
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustration-settings/comfyui/test',
      cache: 'no-store',
      input: comfyTestInput,
    },
    async ({ baseUrl: rawBaseUrl, authorizationEnv = '' }) => {
      const baseUrl = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : '';
      try {
        return {
          ok: true,
          ...(await comfyUISystemStats(
            { baseUrl: validateComfyBaseUrl(baseUrl), authorizationEnv },
            { signal: AbortSignal.timeout(10_000), resolveCredential: hooks.resolveCredential }
          )),
        };
      } catch (error) {
        if (error instanceof IllustrationError)
          return {
            ok: false,
            code: error.code === 'ILLUSTRATION_CANCELLED' ? 'COMFYUI_UNREACHABLE' : error.code,
          };
        if (error instanceof Error && error.name === 'TimeoutError')
          return { ok: false, code: 'COMFYUI_UNREACHABLE' };
        throw error;
      }
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/illustration-references',
      cache: 'no-store',
      input: idParam,
    },
    ({ id: chatId }) => {
      const current = illustrationReferences(store, chatId);
      const roles = new Map(current.references.map((item) => [item.ref, item.role]));
      const crops = new Map(current.references.map((item) => [item.ref, item.crop]));
      const candidateAssets = illustrationReferenceCandidates(store, chatId);
      const metaHashes = storedImageMetadataHashes(
        store.db,
        candidateAssets.map((asset) => asset.hash)
      );
      return {
        ...current,
        candidates: candidateAssets.map((asset) => {
          const crop = crops.get(asset.id);
          return {
            ref: asset.id,
            title: asset.title,
            url: asset.url,
            mime: asset.mime,
            role: roles.get(asset.id) ?? null,
            ...(crop ? { crop } : {}),
            ...(metaHashes.has(asset.hash) ? { hasGenerationMeta: true } : {}),
          };
        }),
      };
    }
  );
  registerRawRoute(
    app,
    {
      method: 'PUT',
      url: '/api/chats/:id/illustration-references',
      cache: 'no-store-refusals',
    },
    (_input, request) => {
      const chatId = (request.params as { id: string }).id;
      const saved = updateIllustrationReferences(store, chatId, request.body);
      hooks.publish(saved.chatId);
      return saved;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/illustrations',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => illustrationsForChat(store, id)
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/sources/:id/illustrations',
      cache: 'no-store-refusals',
      input: manualIllustrationInput,
    },
    ({
      id,
      expectedSourceHash,
      fixture: rawFixture,
      maxTargets,
      idempotencyKey,
      direction,
      directingMode,
      presetId,
    }) => {
      const source = store.source(id);
      if (expectedSourceHash !== undefined && expectedSourceHash !== source.hash)
        throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
      let fixture: ReserveOptions['fixture'];
      if (rawFixture !== undefined) {
        if (!hooks.testMode) throw new HttpError(400, 'Unknown request field');
        fixture = rawFixture;
      }
      const job = reserveIllustrationPlan(store, source, 'manual', {
        testMode: hooks.testMode,
        fixture,
        maxTargets: maxTargets ?? 1,
        requestKey: idempotencyKey,
        direction: oneOffDirection(direction, 'illustration direction'),
        ...(directingMode ? { directingMode } : {}),
        ...(presetId ? { presetId } : {}),
      });
      hooks.publish(job.chatId);
      hooks.pump();
      return projectIllustration(store, job);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'PATCH',
      url: '/api/sources/:id/illustration-presentation',
      cache: 'no-store-refusals',
      input: presentationPatchInput,
    },
    ({ id, expectedSourceHash, expectedRevision, heroTargetId, pin }) => {
      const value =
        pin !== undefined
          ? pinIllustrationTarget(
              store,
              id,
              expectedSourceHash,
              expectedRevision,
              pin.targetId,
              pin.mode,
              pin.placement
            )
          : changeIllustrationHero(
              store,
              id,
              expectedSourceHash,
              expectedRevision,
              heroTargetId ?? null
            );
      hooks.publish(store.source(id).chatId);
      return value;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/sources/:id/illustration-usage',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => sourceIllustrationUsage(store, id)
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/sources/:id/illustration-placement',
      cache: 'no-store-refusals',
      input: placementPostInput,
    },
    ({ id, expectedSourceHash }) => {
      const source = store.source(id);
      if (source.hash !== expectedSourceHash)
        throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
      const job = scheduleIllustrationPlacement(store, source.id, true);
      if (!job) throw new AppError(409, 'ILLUSTRATION_TARGET_UNAVAILABLE');
      hooks.publish(source.chatId);
      hooks.pump();
      return projectIllustration(store, job);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustrations/:id/regenerate',
      cache: 'no-store-refusals',
      input: regenerateInput,
    },
    ({
      id,
      changeRequest,
      keepSeed,
      aspectOverride,
      presetId,
      directingMode,
      reusePrompt,
      img2imgStrength,
    }) => {
      const reroll = {
        ...(keepSeed !== undefined ? { keepSeed } : {}),
        ...(aspectOverride !== undefined ? { aspectOverride } : {}),
        ...(presetId !== undefined ? { presetId } : {}),
        ...(directingMode !== undefined ? { directingMode } : {}),
        ...(reusePrompt !== undefined ? { reusePrompt } : {}),
        ...(img2imgStrength !== undefined ? { img2imgStrength } : {}),
      };
      const job = regenerateIllustration(
        store,
        id,
        hooks.testMode,
        oneOffDirection(changeRequest, 'illustration change request'),
        undefined,
        Object.keys(reroll).length ? reroll : undefined
      );
      hooks.publish(job.chatId);
      hooks.pump();
      return projectIllustration(store, job);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustrations/:id/promote-reference',
      cache: 'no-store-refusals',
      input: promoteReferenceInput,
    },
    ({ id, imageId, role, profileId, outfitId, crop }) => {
      const promoted = promoteIllustrationToReference(store, id, {
        ...(imageId ? { imageId } : {}),
        role,
        ...(profileId ? { profileId } : {}),
        ...(outfitId ? { outfitId } : {}),
        ...(crop ? { crop } : {}),
      });
      hooks.publish(promoted.references.chatId);
      return promoted;
    }
  );
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/illustrations/:id', cache: 'no-store-refusals', input: idParam },
    ({ id }) => {
      const job = illustrationJob(store, id);
      return {
        ...projectIllustration(store, job),
        generation: job.generation,
        input: job.input,
        usage: illustrationUsage(store, [job.id]),
        modelTitle:
          (job.input.task === 'plan' ? job.input.codex?.promptModel?.title : undefined) ??
          job.input.codex?.model.title ??
          job.input.comfyui?.promptModel.title ??
          job.input.novelai?.promptModel.title,
      };
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustrations/:id/retry',
      cache: 'no-store-refusals',
      input: idParam,
    },
    async ({ id }) => {
      const existing = illustrationJob(store, id);
      if (
        existing.input.generator === 'comfyui' &&
        existing.diagnostic?.comfyui?.promptId &&
        !['finished', 'rejected', 'not-sent'].includes(
          existing.diagnostic.comfyui.submission ?? ''
        ) &&
        !['COMFYUI_EXECUTION_FAILED', 'COMFYUI_NO_IMAGE'].includes(existing.error ?? '')
      ) {
        try {
          const reconciled = await hooks.reconcile(id);
          hooks.publish(reconciled.chatId);
          if (reconciled.status === 'completed') return reconciled;
        } catch {}
      }
      const job = retryIllustration(store, id);
      hooks.publish(job.chatId);
      hooks.pump();
      return job;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustrations/:id/reconcile',
      cache: 'no-store-refusals',
      input: idParam,
    },
    async ({ id }) => {
      const job = await hooks.reconcile(id);
      hooks.publish(job.chatId);
      return job;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustrations/:id/cancel',
      cache: 'no-store-refusals',
      admission: 'always',
      input: idParam,
    },
    ({ id }) => {
      const job = cancelIllustration(store, id);
      hooks.abort(job.id);
      hooks.publish(job.chatId);
      return job;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'DELETE',
      url: '/api/illustrations/:id',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => {
      const removed = removeIllustration(store, id);
      hooks.publish(removed.chatId);
      hooks.pump();
      return { deleted: true };
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/illustration-metadata/inspect',
      cache: 'no-store',
      bodyLimit: 32 * 1024 * 1024,
      input: inspectMetadataInput,
    },
    async (input) => {
      if ('chatId' in input) {
        const asset = illustrationReferenceCandidates(store, input.chatId).find(
          (item) => item.id === input.ref
        );
        if (!asset) throw new AppError(404, 'IMAGE_NOT_FOUND');
        const stored = readImageMetadata(store.db, asset.hash);
        const report =
          stored ?? (await inspectImageMetadata(readImage(store.db, asset.hash).bytes));
        const found = hasUsefulImageMetadata(report);
        return {
          found,
          report,
          presetDraft: found ? buildPresetDraftFromMetadata(report, asset.title) : null,
          profileDrafts: found ? buildProfileDraftsFromMetadata(report, asset.title) : [],
        };
      }
      const bytes = Buffer.from(input.base64, 'base64');
      if (!bytes.length) throw new AppError(400, 'IMAGE_INVALID');
      if (bytes.length > MAX_IMAGE_INPUT_BYTES)
        throw new AppError(400, 'IMAGE_TOO_LARGE', { maxBytes: MAX_IMAGE_INPUT_BYTES });
      const report = await inspectImageMetadata(bytes);
      const found = hasUsefulImageMetadata(report);
      return {
        found,
        report,
        presetDraft: found ? buildPresetDraftFromMetadata(report, input.filename) : null,
        profileDrafts: found ? buildProfileDraftsFromMetadata(report, input.filename) : [],
      };
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/illustration-images/:id',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }, _request, reply) => {
      const row = store.db
        .prepare(
          'SELECT b.hash,b.mime,b.bytes FROM illustration_images i JOIN image_blobs b ON b.hash=i.hash WHERE i.id=?'
        )
        .get(id) as Row | undefined;
      if (!row) throw new HttpError(404, 'Illustration image not found');
      const bytes = readExternalBlob(store.db, String(row.hash), row.bytes as Uint8Array | null);
      if (!bytes) throw new HttpError(404, 'Illustration image not found');
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .type(row.mime)
        .send(bytes);
    }
  );
}
