import {
  effectiveIllustrationAutoRetries,
  IllustrationError,
  isRetryableIllustrationCode,
  type Illustration,
  type IllustrationDiagnostic,
} from '../../core/illustration.js';
import type { Store } from '../store.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { fetchComfyUIResult, type ComfyUIRequestOptions } from './comfyui-client.js';
import { recordAutoIllustrationContinuity } from './illustration-continuity.js';
import { loadIllustrationReference } from './illustration-settings.js';
import {
  claimIllustration,
  claimIllustrationForReconcile,
  completeIllustration,
  failIllustration,
  illustrationJob,
  projectIllustration,
  requeueIllustration,
  type GeneratedIllustration,
} from './illustrations.js';
import { processImage } from './image-processing.js';
import {
  runCodexBackend,
  runComfyUIBackend,
  runFixtureBackend,
  runNovelAIBackend,
  type LoadedIllustrationReference,
} from './runner-backends.js';
import {
  buildIllustrationScene,
  createIllustrationRunnerContext,
  resolveLabeledReferences,
  type IllustrationOutcome,
  type IllustrationRunnerHooks,
} from './runner-context.js';
import { runPlacementTask, runStoryboardPlanTask } from './runner-tasks.js';

export type { IllustrationOutcome, IllustrationRunnerHooks };

export async function runIllustrationJob(
  store: Store,
  jobId: string,
  owner: string,
  hooks: IllustrationRunnerHooks
): Promise<IllustrationOutcome | null> {
  let claimed: ReturnType<typeof claimIllustration>;
  try {
    claimed = claimIllustration(store, jobId, owner);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Unknown source content hash') throw error;
    store.transaction(() => {
      const changed = store.db
        .prepare(
          "UPDATE illustration_jobs SET status='failed',error='ILLUSTRATION_SOURCE_UNAVAILABLE',updated_at=? WHERE id=? AND status='queued'"
        )
        .run(new Date().toISOString(), jobId);
      if (!changed.changes) return;
      const row = store.db
        .prepare('SELECT chat_id FROM illustration_jobs WHERE id=?')
        .get(jobId) as { chat_id: string };
      store.event(row.chat_id, 'illustration.failed', jobId);
    });
    return { status: 'failed', code: 'ILLUSTRATION_SOURCE_UNAVAILABLE', images: 0 };
  }
  if (!claimed) return null;

  const ctx = createIllustrationRunnerContext(store, jobId, owner, claimed, hooks);
  const { job, source, generation, input, snapshot, diagnostic } = ctx;

  const finish = async (images: GeneratedIllustration[]): Promise<IllustrationOutcome> => {
    const generated = await Promise.all(
      images.map(async (image) => ({
        ...image,
        ...(await processImage(Buffer.from(image.bytes))),
      }))
    );
    diagnostic.stage = 'store';
    if (hooks.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    const stored = completeIllustration(store, jobId, generation, owner, generated, diagnostic);
    if (stored && generated.length > 0) {
      const lastCut = generated[generated.length - 1];
      recordAutoIllustrationContinuity(
        store,
        source.chatId,
        source.id,
        lastCut.prompt ?? diagnostic.prompt?.rawPrompt ?? diagnostic.prompt?.prompt ?? '',
        lastCut.caption ?? diagnostic.prompt?.caption ?? '',
        diagnostic.prompt?.rawCharacters ?? diagnostic.prompt?.characters
      );
    }
    await hooks.onProgress?.();
    if (!stored) return { status: 'cancelled', code: 'ILLUSTRATION_SUPERSEDED', images: 0 };
    return diagnostic.skipped !== undefined
      ? { status: 'skipped', code: null, images: 0 }
      : { status: 'completed', code: null, images: generated.length };
  };

  await hooks.onProgress?.();
  try {
    if (hooks.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    await hooks.gate?.();
    if (hooks.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');

    const context = buildIllustrationScene(source, snapshot, input, job.origin === 'automatic');
    const labeledReferences = resolveLabeledReferences(input);
    const references: LoadedIllustrationReference[] =
      input.generator === 'codex' && input.task !== 'placement' && input.task !== 'plan'
        ? labeledReferences.flatMap((reference) => {
            const loaded = loadIllustrationReference(store, reference);
            return loaded
              ? [
                  {
                    role: reference.role,
                    label: reference.label,
                    mime: loaded.mime,
                    bytes: loaded.bytes,
                    crop: reference.crop,
                  },
                ]
              : [];
          })
        : [];
    if (input.codex) {
      context.references =
        input.task === 'plan'
          ? labeledReferences.map(({ role, label }) => ({ role, label }))
          : references.map(({ role, label }) => ({ role, label }));
    }
    if (input.novelai?.references?.length) {
      context.references = labeledReferences.map(({ role, label }) => ({ role, label }));
    }

    if (input.task === 'plan') return await runStoryboardPlanTask(ctx, context);
    if (input.task === 'placement') return await runPlacementTask(ctx, context);

    let generated: GeneratedIllustration[];
    if (input.generator === 'fixture') {
      generated = await runFixtureBackend(ctx);
    } else if (input.generator === 'codex') {
      generated = await runCodexBackend(ctx, context, references);
    } else if (input.generator === 'comfyui') {
      generated = await runComfyUIBackend(ctx, context);
    } else if (input.generator === 'novelai') {
      generated = await runNovelAIBackend(ctx, context, labeledReferences);
    } else {
      throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
    }
    return await finish(generated);
  } catch (error) {
    if (ctx.isUnstorable()) {
      await hooks.onProgress?.();
      return { status: 'cancelled', code: 'ILLUSTRATION_SUPERSEDED', images: 0 };
    }
    const aborted = hooks.signal.aborted;
    const code = aborted
      ? 'ILLUSTRATION_CANCELLED'
      : error instanceof IllustrationError
        ? error.code
        : error instanceof Error && /^[A-Z][A-Z0-9_:]*$/u.test(error.message)
          ? error.message
          : 'ILLUSTRATION_FAILED';
    if (error instanceof IllustrationError) {
      if (error.diagnostic.comfyui)
        diagnostic.comfyui = { ...diagnostic.comfyui, ...error.diagnostic.comfyui };
      if (error.diagnostic.codex) diagnostic.codex = error.diagnostic.codex;
      if (error.diagnostic.novelai) diagnostic.novelai = error.diagnostic.novelai;
    }
    diagnostic.code = code;
    if (code === 'ILLUSTRATION_FAILED' && !(error instanceof IllustrationError))
      diagnostic.failureLabel = reportUnexpectedFailure('illustration.runner', error);
    const retryable =
      !aborted &&
      (error instanceof IllustrationError ? error.retryable : isRetryableIllustrationCode(code));
    if (aborted) {
      failIllustration(
        store,
        jobId,
        generation,
        owner,
        hooks.cancellationStatus ?? 'cancelled',
        code,
        diagnostic
      );
      await hooks.onProgress?.();
      return { status: hooks.cancellationStatus ?? 'cancelled', code, images: 0 };
    }
    if (retryable && job.attempt <= effectiveIllustrationAutoRetries(code, input.maxAutoRetries)) {
      const requeued = requeueIllustration(store, jobId, generation, owner, code, diagnostic);
      await hooks.onProgress?.();
      if (requeued)
        return {
          status: 'requeued',
          code,
          images: 0,
          ...(diagnostic.novelai?.retryAfterMs !== undefined
            ? { retryAfterMs: diagnostic.novelai.retryAfterMs }
            : {}),
        };
    }
    failIllustration(store, jobId, generation, owner, 'failed', code, diagnostic);
    await hooks.onProgress?.();
    return {
      status: 'failed',
      code,
      images: 0,
      ...(diagnostic.novelai?.retryAfterMs !== undefined
        ? { retryAfterMs: diagnostic.novelai.retryAfterMs }
        : {}),
    };
  }
}

export async function reconcileIllustrationJob(
  store: Store,
  jobId: string,
  owner: string,
  hooks: Pick<IllustrationRunnerHooks, 'signal' | 'onProgress'> &
    Pick<ComfyUIRequestOptions, 'resolveCredential'>
): Promise<Illustration> {
  const { job, promptId, previous } = claimIllustrationForReconcile(store, jobId, owner);
  const generation = job.generation;
  const diagnostic: IllustrationDiagnostic = {
    ...(job.diagnostic ?? {}),
    stage: 'reconcile',
    attempts: job.diagnostic?.attempts ?? [],
    retries: job.diagnostic?.retries ?? [],
  };
  await hooks.onProgress?.();
  const restore = (code: string) =>
    failIllustration(store, jobId, generation, owner, previous.status, code, {
      ...diagnostic,
      code,
    });
  try {
    const connection = {
      baseUrl: job.input.comfyui!.baseUrl,
      authorizationEnv: job.input.comfyui!.authorizationEnv,
    };
    const result = await fetchComfyUIResult(connection, promptId, {
      signal: hooks.signal,
      resolveCredential: hooks.resolveCredential,
    });
    if (result.state === 'pending') restore(previous.error ?? 'COMFYUI_RESULT_PENDING');
    else if (result.state === 'error')
      failIllustration(store, jobId, generation, owner, 'failed', 'COMFYUI_EXECUTION_FAILED', {
        ...diagnostic,
        code: 'COMFYUI_EXECUTION_FAILED',
        comfyui: {
          ...diagnostic.comfyui,
          statusMessages: result.statusMessages,
          submission: 'finished',
        },
      });
    else {
      const caption = diagnostic.prompt?.caption ?? '';
      const { code: _code, ...clean } = diagnostic;
      completeIllustration(
        store,
        jobId,
        generation,
        owner,
        await Promise.all(
          result.images.map(async (image) => ({
            caption,
            ...(diagnostic.prompt ? { prompt: diagnostic.prompt.prompt } : {}),
            ...(await processImage(Buffer.from(image.bytes))),
          }))
        ),
        { ...clean, stage: 'store', comfyui: { ...clean.comfyui, submission: 'finished' } }
      );
    }
  } catch (error) {
    const code =
      error instanceof IllustrationError
        ? error.code
        : hooks.signal.aborted
          ? 'ILLUSTRATION_CANCELLED'
          : 'COMFYUI_UNREACHABLE';
    if (error instanceof IllustrationError && error.diagnostic.comfyui)
      diagnostic.comfyui = { ...diagnostic.comfyui, ...error.diagnostic.comfyui };
    if (code === 'COMFYUI_NO_IMAGE' || code === 'COMFYUI_IMAGE_INVALID')
      failIllustration(store, jobId, generation, owner, 'failed', code, { ...diagnostic, code });
    else restore(previous.error ?? code);
  }
  await hooks.onProgress?.();
  return projectIllustration(store, illustrationJob(store, jobId));
}
