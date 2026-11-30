import { illustrationResearch, ILLUSTRATION_RESEARCH_TOOLS } from './illustration-research.js';
import { recordAutoIllustrationContinuity } from './illustration-continuity.js';
import {
  generateIllustrationPromptWithJev,
  planIllustrationStoryboardWithJev,
} from './illustration-jev-fallback.js';
import { recordToolDiagnostic, startToolDiagnostic } from '../execution/execution-diagnostics.js';
import { checkCodexIllustrationContent } from './illustration-content-check.js';
import { judgeIllustrationPlacement } from './illustration-placement-judgment.js';
import type { JudgmentHooks } from '../execution/judgment.js';
import { judgmentRuntime, assertJudgmentRuntimeWire } from '../execution/judgment-runtime.js';
import { splitSource } from '../../core/auxiliary.js';
import { imageTargetSource } from './package-images.js';
import {
  storyboardRequest,
  parseStoryboard,
  illustrationTargetText,
  illustrationPlacementRequest,
  parseIllustrationPlacement,
  type IllustrationStoryboard,
} from '../../core/illustration-storyboard.js';
import {
  completeIllustrationStoryboard,
  completeIllustrationPlacement,
  endUnstorableIllustrationPlacement,
} from './illustrations.js';
import type { ProviderRequest } from '../../core/transport.js';
import { createHash } from 'node:crypto';
import {
  novelAIReferenceImage,
  processImage,
  resizeIllustrationReference,
} from './image-processing.js';
import { readRunSnapshot, readStoredRunSnapshot } from '../execution/run-projections.js';
import {
  executeProvider,
  type ProviderResult,
  transportConnection,
  type WireRecord,
} from '../../core/transport.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { fitsModelInput } from '../helper/helper-read-fit.js';
import { modelTimeoutMs, type Connection, type ModelSnapshot } from '../../core/product.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  CODEX_ILLUSTRATION_OUTPUT_SCHEMA,
  CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS,
  CODEX_REFINE_ILLUSTRATION_INSTRUCTIONS,
  COMFY_PLACEHOLDERS,
  codexIllustrationPromptRequest,
  codexPreparedIllustrationText,
  compileComfyPromptBundle,
  detectComfyWorkflowPlaceholders,
  effectiveCharacterAppearance,
  fillComfyWorkflow,
  finalizeIllustrationPrompt,
  illustrationPromptRequest,
  IllustrationError,
  isRetryableIllustrationCode,
  novelAIIllustrationPromptRequest,
  parseCodexIllustrationCaption,
  parseComfyWorkflow,
  parseIllustrationPlan,
  randomComfySeed,
  resolveIllustrationAspectSize,
  selectNovelAIReferences,
  type Illustration,
  type IllustrationDiagnostic,
  type IllustrationJobInput,
  type IllustrationPlan,
  type IllustrationScene,
} from '../../core/illustration.js';
import { novelAIEffectiveModel } from '../../core/novelai-settings.js';
import type { CodexImageRequest, CodexImageResult } from '../providers/codex-runtime.js';
import {
  fetchComfyUIResult,
  generateWithComfyUI,
  uploadComfyUIImage,
  type ComfyUIRequestOptions,
} from './comfyui-client.js';
import { generateWithNovelAI, type NovelAIReferenceInput } from './novelai-client.js';
import {
  claimIllustration,
  claimIllustrationForReconcile,
  completeIllustration,
  failIllustration,
  illustrationJob,
  projectIllustration,
  requeueIllustration,
  updateIllustrationDiagnostic,
  type GeneratedIllustration,
} from './illustrations.js';
import { loadIllustrationReference } from './illustration-settings.js';
import type { Source, Store } from '../store.js';

type MaybePromise<T> = T | Promise<T>;
export type IllustrationRunnerHooks = {
  signal: AbortSignal;
  resolveJevCredential?: JudgmentHooks['credential'];

  resolveCredential?: Parameters<typeof executeProvider>[2]['resolveCredential'];
  resolveComfyCredential?: ComfyUIRequestOptions['resolveCredential'];
  resolveNovelAIToken?: () => string | undefined;
  cancelRemoteOnAbort?: () => boolean;
  executeCodex?: Parameters<typeof executeProvider>[2]['executeCodex'];
  generateCodexImage?: (
    connection: Connection,
    request: CodexImageRequest,
    options: {
      signal: AbortSignal;
      timeoutMs?: number;
      onWire: (wire: WireRecord) => MaybePromise<void>;
    }
  ) => Promise<CodexImageResult>;
  authorize: (connection: Connection) => MaybePromise<Connection>;
  onAttemptStart: (wire: WireRecord) => MaybePromise<string>;
  onAttemptFinish: (id: string, result: ProviderResult) => MaybePromise<void>;
  onProgress?: () => MaybePromise<void>;
  cancellationStatus?: 'cancelled' | 'interrupted';
  allowFixture?: boolean;
  gate?: () => Promise<void>;
};
export type IllustrationOutcome = {
  status: 'completed' | 'skipped' | 'failed' | 'cancelled' | 'interrupted' | 'requeued';
  code: string | null;
  images: number;
};

const FIXTURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (!ms) return resolve();
    if (signal.aborted) return reject(new IllustrationError('ILLUSTRATION_CANCELLED'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new IllustrationError('ILLUSTRATION_CANCELLED'));
    };
    signal.addEventListener('abort', abort, { once: true });
  });

function scene(
  source: Source,
  snapshot: RunSnapshot,
  input: IllustrationJobInput,
  allowSkip: boolean
): IllustrationScene {
  const body = (role: string) => {
    const ref = snapshot.profile?.packageAttachments?.find((item) => item.role === role);
    return (
      snapshot.profile?.packages?.find(
        (item) => item.id === ref?.id && item.revision === ref?.revision
      )?.body ?? null
    );
  };
  return {
    text: input.target ? illustrationTargetText(source, input.target) : source.text,
    allowSkip: input.target ? false : allowSkip,
    targeted: !!input.target,
    styleGuidance: input.styleGuidance,
    sceneAppearanceNotes: input.sceneAppearanceNotes,
    ...(input.visualCanon?.length ? { visualCanon: input.visualCanon } : {}),
    characterProfiles: input.characterProfiles?.map((profile) => ({
      name: profile.name,
      ...(profile.gender ? { gender: profile.gender } : {}),
      appearance: effectiveCharacterAppearance(profile),
    })),
    negativeGuidance: input.comfyui?.negativeGuidance ?? input.novelai?.negativeGuidance ?? '',
    aspectMode: input.novelai?.aspectMode ?? input.comfyui?.aspectMode,
    allowedAspects: input.novelai?.allowedAspects ?? input.comfyui?.allowedAspects,
    ...(input.directingMode && input.directingMode !== 'standard'
      ? { directingMode: input.directingMode }
      : {}),
    ...(input.plan?.direction ? { direction: input.plan.direction } : {}),
    ...(input.redraw ? { redraw: input.redraw } : {}),
    bot: body('bot'),
    persona: body('persona'),
  };
}
async function authorizedConnection(
  hooks: IllustrationRunnerHooks,
  model: ModelSnapshot
): Promise<Connection> {
  let authorized: Connection;
  try {
    authorized = await hooks.authorize(structuredClone(model.connection));
  } catch {
    throw new IllustrationError('CONNECTION_NOT_AUTHORIZED');
  }
  if (
    !authorized.enabled ||
    authorized.id !== model.connectionId ||
    authorized.endpoint !== model.connection.endpoint ||
    authorized.protocol !== model.connection.protocol
  )
    throw new IllustrationError('CONNECTION_NOT_AUTHORIZED');
  return authorized;
}
const providerCode = (result: ProviderResult): string =>
  result.status === 'refused'
    ? 'ILLUSTRATION_PROMPT_REFUSED'
    : result.status === 'cancelled'
      ? 'ILLUSTRATION_CANCELLED'
      : `ILLUSTRATION_PROMPT_${result.error?.code ?? 'FAILED'}`;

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
  const judgment = judgmentRuntime(store, hooks.resolveJevCredential);
  const { job, source } = claimed;
  const { generation, input } = job;
  const diagnostic: IllustrationDiagnostic = {
    stage: 'preparation',
    attempts: [...(job.diagnostic?.attempts ?? [])],
    retries: [...(job.diagnostic?.retries ?? [])],
    contentCheck: job.diagnostic?.contentCheck,
    prompt: job.diagnostic?.prompt,
    promptRequestHash: job.diagnostic?.promptRequestHash,
  };
  const snapshot = input.research?.packages
    ? readStoredRunSnapshot(store, source.runId)
    : readRunSnapshot(store, source.runId);
  if (input.research?.packages)
    snapshot.profile = {
      ...snapshot.profile!,
      packages: input.research.packages,
      packageAttachments: input.research.attachments ?? [],
    };
  const progress = async () => {
    updateIllustrationDiagnostic(store, jobId, generation, owner, diagnostic);
    await hooks.onProgress?.();
  };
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
        lastCut.prompt ?? diagnostic.prompt?.prompt ?? '',
        lastCut.caption ?? diagnostic.prompt?.caption ?? '',
        diagnostic.prompt?.structured
      );
    }
    await hooks.onProgress?.();
    if (!stored) return { status: 'cancelled', code: 'ILLUSTRATION_SUPERSEDED', images: 0 };
    return diagnostic.skipped !== undefined
      ? { status: 'skipped', code: null, images: 0 }
      : { status: 'completed', code: null, images: generated.length };
  };
  await hooks.onProgress?.();
  let unstorable = false;
  const stopIfUnstorable = () => {
    if (
      input.task !== 'placement' ||
      !endUnstorableIllustrationPlacement(store, job, owner, diagnostic)
    )
      return;
    unstorable = true;
    throw new IllustrationError('ILLUSTRATION_SUPERSEDED');
  };
  const recordAttempt = async (wire: WireRecord) => {
    stopIfUnstorable();
    if (wire.judgment) assertJudgmentRuntimeWire(wire, judgment);
    const id = await hooks.onAttemptStart(wire);
    diagnostic.attempts.push(id);
    updateIllustrationDiagnostic(store, jobId, generation, owner, diagnostic);
    return id;
  };
  const attempt = async <T extends { usage: ProviderResult['usage'] }>(
    run: (onWire: (wire: WireRecord) => Promise<void>) => Promise<T>,
    toResult: (value: T) => ProviderResult
  ): Promise<T> => {
    let attemptId: string | undefined;
    let value: T;
    try {
      value = await run(async (wire) => {
        attemptId = await recordAttempt(wire);
      });
    } catch (error) {
      if (attemptId !== undefined)
        await hooks.onAttemptFinish(attemptId, {
          status: hooks.signal.aborted ? 'cancelled' : 'error',
          text: '',
          toolCalls: [],
          refusal: null,
          error: { code: error instanceof IllustrationError ? error.code : 'ILLUSTRATION_FAILED' },
          usage: {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            raw: null,
            priceRevision: null,
          },
          opaqueState: null,
        });
      throw error;
    }
    if (attemptId !== undefined) await hooks.onAttemptFinish(attemptId, toResult(value));
    return value;
  };
  const textRequest = async (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection
  ) => {
    const connection = authorized ?? (await authorizedConnection(hooks, model));
    const researchBudget = contextBudgetForModel(model);
    const research = illustrationResearch(snapshot, input, (result) =>
      fitsModelInput(result, researchBudget)
    );
    const maxCalls = store.chat(source.chatId).settings.maxCalls;
    const researched = request.input.controls.purpose !== 'illustration-placement';
    const enabled = researched && research.readable && maxCalls > 1;
    const catalog = researched ? research.catalog(enabled) : [];
    const base = catalog.length
      ? {
          ...request,
          stable: {
            ...request.stable,
            ...(enabled ? { tools: ILLUSTRATION_RESEARCH_TOOLS } : {}),
            contract: [
              request.stable.contract,
              'Catalog text fields are complete; characterNotes holds excerpted bot and persona bodies.',
              ...(enabled
                ? [
                    'Use read tools only when defining visual details (age, identity, outfit) are still missing.',
                  ]
                : []),
              'Return the requested JSON.',
            ].join('\n'),
          },
          input: { ...request.input, catalog },
        }
      : request;
    const timeoutMs = modelTimeoutMs(model);
    const signal = AbortSignal.any([hooks.signal, AbortSignal.timeout(timeoutMs)]);
    const results: import('../../core/transport.js').Json[] = [];
    let opaqueState: ProviderRequest['opaqueState'];
    for (let calls = 1; ; calls++) {
      signal.throwIfAborted();
      const next = {
        ...base,
        ...(opaqueState !== undefined ? { opaqueState } : {}),
        ...(opaqueState != null && calls >= maxCalls
          ? {
              continuationInput:
                'This is the last model call for this illustration. Do not call tools; return the requested JSON now with the evidence already available.',
            }
          : {}),
        input: { ...base.input, ...(results.length ? { results } : {}) },
      };
      const result = await attempt(
        (onWire) =>
          executeProvider(transportConnection(connection), next, {
            signal,
            resolveCredential: hooks.resolveCredential,
            executeCodex: hooks.executeCodex,
            timeoutMs,
            onWire,
          }),
        (value) => structuredClone(value)
      );
      if (result.status === 'completed') return result.text;
      if (result.status === 'tool_calls' && result.toolCalls.length) {
        if (calls >= maxCalls)
          throw new IllustrationError('ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED');
        opaqueState = result.opaqueState ?? undefined;
        for (const call of result.toolCalls) {
          signal.throwIfAborted();
          const started = performance.now();
          startToolDiagnostic(
            store.db,
            {
              kind: 'illustration',
              id: jobId,
              generation,
              owner,
              origin: 'illustration',
            },
            { callId: call.id, name: call.name, args: call.arguments }
          );
          let output: import('../../core/transport.js').Json;
          let denied = false;
          try {
            output = research.execute(call.name, call.arguments);
          } catch (error) {
            denied = true;
            output = { error: error instanceof Error ? error.message : 'Invalid read' };
          }
          const event = {
            callId: call.id,
            name: call.name,
            args: call.arguments,
            result: output,
            denied,
          };
          results.push(event);
          recordToolDiagnostic(
            store.db,
            {
              kind: 'illustration',
              id: jobId,
              generation,
              owner,
              origin: 'illustration',
            },
            event,
            { elapsedMs: performance.now() - started }
          );
        }
        continue;
      }
      const code = providerCode(result);
      throw new IllustrationError(code, isRetryableIllustrationCode(code));
    }
  };
  const personaTitle = (() => {
    const personaAttachment = snapshot.profile?.packageAttachments?.find(
      (item) => item.role === 'persona'
    );
    return snapshot.profile?.packages?.find(
      (item) => item.id === personaAttachment?.id && item.revision === personaAttachment?.revision
    )?.title;
  })();
  const preparePrompt = async (
    model: ModelSnapshot,
    context: IllustrationScene,
    connection?: Connection
  ): Promise<IllustrationPlan> => {
    const withCanon = (prompt: import('../../core/illustration.js').IllustrationPrompt) => {
      if (input.generator === 'novelai' || input.generator === 'comfyui') {
        const slot = input.generator === 'novelai' ? input.novelai : input.comfyui;
        return finalizeIllustrationPrompt(prompt, {
          mode: input.generator,
          characterProfiles: input.characterProfiles,
          visualCanon: input.visualCanon,
          fixedPositivePrefix: slot?.fixedPositivePrefix,
          fixedPositiveSuffix: slot?.fixedPositiveSuffix,
          fixedNegative: slot?.fixedNegative,
          aspectMode: slot?.aspectMode,
          allowedAspects: slot?.allowedAspects,
          directingMode: input.directingMode,
          personaName: personaTitle,
        });
      }
      if (input.generator === 'codex' && input.visualCanon?.length) {
        return {
          ...prompt,
          prompt: `${prompt.prompt}\n\nShared character identity (current authored profiles take priority; scene-specific changes still apply): ${JSON.stringify(input.visualCanon)}`,
        };
      }
      return prompt;
    };
    if (input.target?.prompt) {
      const prompt = withCanon(input.target.prompt);
      diagnostic.prompt = prompt;
      return { kind: 'generate', prompt };
    }
    const codex = input.generator === 'codex';
    const request = codex
      ? codexIllustrationPromptRequest(model, context, generationFromModel(model))
      : input.generator === 'novelai'
        ? novelAIIllustrationPromptRequest(model, context, generationFromModel(model))
        : illustrationPromptRequest(model, context, generationFromModel(model));
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (diagnostic.prompt && diagnostic.promptRequestHash === requestHash)
      return { kind: 'generate', prompt: diagnostic.prompt };
    delete diagnostic.prompt;
    delete diagnostic.promptRequestHash;
    delete diagnostic.promptFallback;
    diagnostic.stage = 'prompt';
    await progress();
    let plan: IllustrationPlan;
    try {
      plan = parseIllustrationPlan(
        await textRequest(model, request, connection),
        context.allowSkip,
        { preservePrompt: codex, novelai: input.generator === 'novelai' }
      );
    } catch (error) {
      if (
        error instanceof IllustrationError &&
        error.code === 'ILLUSTRATION_PROMPT_REFUSED' &&
        (input.generator === 'comfyui' || input.generator === 'novelai')
      ) {
        const fallback = await generateIllustrationPromptWithJev(context, input.generator, {
          signal: hooks.signal,
          ...judgment,
          onAttemptStart: recordAttempt,
          onAttemptFinish: hooks.onAttemptFinish,
        });
        if (fallback) {
          diagnostic.promptFallback = 'jev';
          plan = { kind: 'generate', prompt: fallback };
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }
    if (plan.kind === 'generate') {
      plan.prompt = withCanon(plan.prompt);
      diagnostic.prompt = plan.prompt;
      diagnostic.promptRequestHash = requestHash;
    }
    return plan;
  };
  try {
    if (hooks.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    await hooks.gate?.();
    if (hooks.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    const context = scene(source, snapshot, input, job.origin === 'automatic');
    const labeledReferences = (input.codex?.references ?? input.novelai?.references ?? []).map(
      ({ title, ...reference }) => {
        const names = input.characterProfiles
          ?.filter((profile) => profile.referenceRef === reference.ref)
          .map((profile) => profile.name);
        return {
          ...reference,
          title,
          label: names?.length ? `${names.join(', ')} (${title})` : title,
        };
      }
    );
    const references =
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
                  },
                ]
              : [];
          })
        : [];
    if (input.codex)
      context.references =
        input.task === 'plan'
          ? labeledReferences.map(({ role, label }) => ({ role, label }))
          : references.map(({ role, label }) => ({ role, label }));
    if (input.novelai?.references?.length)
      context.references = labeledReferences.map(({ role, label }) => ({ role, label }));
    if (input.task === 'plan') {
      if (!input.plan) throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID');
      diagnostic.stage = 'planning';
      await progress();
      let storyboard: IllustrationStoryboard;
      if (input.generator === 'fixture' && hooks.allowFixture) {
        const available = splitSource(source).filter(
          (block) =>
            !input.plan!.existingTargets.some((target) => target.endAnchor === block.anchor)
        );
        const targets =
          input.plan.selectedMoments?.map(({ startAnchor, endAnchor, focus, direction }) => ({
            startAnchor,
            endAnchor,
            focus,
            visualBrief: direction ?? focus,
          })) ??
          available.slice(0, input.plan.maxTargets).map((block) => ({
            startAnchor: block.anchor,
            endAnchor: block.anchor,
            focus: `모의 삽화: ${block.text.slice(0, 100)}`,
            visualBrief: block.text,
          }));
        storyboard = {
          heroIndex: targets.length ? Math.min(1, targets.length - 1) : null,
          targets,
          ...(!targets.length ? { skipReason: '새로운 시각적 순간이 없어요.' } : {}),
        };
      } else {
        if (input.generator === 'codex' && !input.codex?.promptModel)
          throw new IllustrationError('ILLUSTRATION_PROMPT_MODEL_REQUIRED');
        const model =
          input.comfyui?.promptModel ?? input.novelai?.promptModel ?? input.codex?.promptModel;
        if (!model || input.generator === 'fixture')
          throw new IllustrationError('ILLUSTRATION_MODEL_REQUIRED');
        const promptMode = input.generator;
        const request = storyboardRequest(
          model,
          context,
          source,
          { ...input.plan, generator: input.generator, promptMode },
          generationFromModel(model)
        );
        try {
          const text = await textRequest(model, request);
          storyboard = parseStoryboard(
            text,
            splitSource(source),
            input.plan.maxTargets,
            promptMode,
            context.allowSkip || input.plan.existingTargets.length > 0,
            input.plan.existingTargets,
            input.plan.selectedMoments,
            input.plan.minTargets
          );
        } catch (error) {
          if (
            error instanceof IllustrationError &&
            error.code === 'ILLUSTRATION_PROMPT_REFUSED' &&
            (input.generator === 'comfyui' || input.generator === 'novelai')
          ) {
            const fallbackBoard = await planIllustrationStoryboardWithJev(
              context,
              splitSource(source),
              input.generator,
              {
                maxTargets: input.plan.maxTargets,
                existingTargets: input.plan.existingTargets,
                selectedMoments: input.plan.selectedMoments,
              },
              {
                signal: hooks.signal,
                ...judgment,
                onAttemptStart: recordAttempt,
                onAttemptFinish: hooks.onAttemptFinish,
              }
            );
            if (!fallbackBoard) throw error;
            diagnostic.promptFallback = 'jev';
            storyboard = fallbackBoard;
          } else {
            throw error;
          }
        }
      }
      hooks.signal.throwIfAborted();
      const stored = completeIllustrationStoryboard(store, job, owner, storyboard, diagnostic);
      await hooks.onProgress?.();
      return {
        status: stored ? (storyboard.targets.length ? 'completed' : 'skipped') : 'cancelled',
        code: stored ? null : 'ILLUSTRATION_SUPERSEDED',
        images: 0,
      };
    }
    if (input.task === 'placement') {
      if (!input.placement) throw new IllustrationError('ILLUSTRATION_PLACEMENT_INVALID');
      diagnostic.stage = 'placement';
      stopIfUnstorable();
      await progress();
      const translation = imageTargetSource(store, {
        sourceRevision: source.id,
        sourceHash: source.hash,
        input: { imageTarget: input.placement.target },
      });
      const blocks = splitSource(translation);
      let afterByTarget: Record<string, string | null>;
      if (input.generator === 'fixture' && hooks.allowFixture) {
        const originals = splitSource(source);
        afterByTarget = Object.fromEntries(
          input.placement.targets.map((target) => [
            target.id,
            blocks[originals.findIndex((block) => block.anchor === target.endAnchor)]?.anchor ??
              null,
          ])
        );
      } else {
        const judged = await judgeIllustrationPlacement(source, translation, input.placement, {
          signal: hooks.signal,
          ...judgment,
          onAttemptStart: recordAttempt,
          onAttemptFinish: hooks.onAttemptFinish,
        });
        if (judged) afterByTarget = judged;
        else {
          const model =
            input.comfyui?.promptModel ?? input.novelai?.promptModel ?? input.codex?.model;
          if (!model) throw new IllustrationError('ILLUSTRATION_MODEL_REQUIRED');
          const request = illustrationPlacementRequest(
            model,
            context,
            source,
            translation,
            input.placement,
            generationFromModel(model)
          );
          afterByTarget = parseIllustrationPlacement(
            await textRequest(model, request),
            input.placement.targets.map((target) => target.id),
            blocks
          );
        }
      }
      hooks.signal.throwIfAborted();
      const stored = completeIllustrationPlacement(store, job, owner, afterByTarget, diagnostic);
      await hooks.onProgress?.();
      return {
        status: stored ? 'completed' : 'cancelled',
        code: stored ? null : 'ILLUSTRATION_SUPERSEDED',
        images: 0,
      };
    }
    let generated: GeneratedIllustration[] = [];
    if (input.generator === 'fixture') {
      if (!hooks.allowFixture || !input.fixture)
        throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
      diagnostic.stage = 'generate';
      await progress();
      await sleep(input.fixture.delayMs, hooks.signal);
      if (job.attempt <= input.fixture.failures)
        throw new IllustrationError('FIXTURE_FAILURE', true);
      generated = [
        {
          mime: 'image/png',
          bytes: FIXTURE_PNG,
          caption: `모의 삽화: 시도 ${job.attempt}`,
          prompt: `fixture:${source.hash.slice(0, 12)}`,
        },
      ];
    } else if (input.generator === 'codex') {
      if (!input.codex || !hooks.generateCodexImage)
        throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
      if (!input.codex.promptModel)
        throw new IllustrationError('ILLUSTRATION_PROMPT_MODEL_REQUIRED');
      const model = input.codex.model;
      const preparedPrompt = await preparePrompt(input.codex.promptModel, context);
      if (preparedPrompt.kind === 'skip') {
        diagnostic.skipped = preparedPrompt.reason;
        return await finish([]);
      }
      const draft = preparedPrompt.prompt;
      const refinePrompt = input.codex.refinePrompt === true;
      const connection = await authorizedConnection(hooks, model);
      const imageText = codexPreparedIllustrationText(
        draft.prompt,
        references,
        refinePrompt
          ? {
              caption: draft.caption,
              styleGuidance: context.styleGuidance,
              moment: input.target,
              changeRequest: input.redraw?.changeRequest,
            }
          : undefined
      );
      diagnostic.stage = 'content-check';
      await progress();
      diagnostic.contentCheck = await checkCodexIllustrationContent(
        imageText,
        {
          signal: hooks.signal,
          ...judgment,
          onAttemptStart: recordAttempt,
          onAttemptFinish: hooks.onAttemptFinish,
        },
        diagnostic.contentCheck
      );
      await progress();
      hooks.signal.throwIfAborted();
      if (diagnostic.contentCheck.status === 'blocked')
        throw new IllustrationError('ILLUSTRATION_CODEX_CONTENT_BLOCKED');
      const imageReferences: { mime: string; base64: string }[] = [];
      for (const reference of references) {
        hooks.signal.throwIfAborted();
        const prepared = await resizeIllustrationReference(reference.bytes, reference.mime);
        imageReferences.push({ mime: prepared.mime, base64: prepared.bytes.toString('base64') });
      }
      hooks.signal.throwIfAborted();
      diagnostic.stage = 'generate';
      await progress();
      const result = await attempt(
        (onWire) =>
          hooks.generateCodexImage!(
            connection,
            {
              modelId: model.modelId,
              contextBudget: contextBudgetForModel(model),
              reasoningEffort: model.reasoningEffort,
              developerInstructions: refinePrompt
                ? CODEX_REFINE_ILLUSTRATION_INSTRUCTIONS
                : CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS,
              text: imageText,
              outputSchema: CODEX_ILLUSTRATION_OUTPUT_SCHEMA,
              references: imageReferences,
            },
            { signal: hooks.signal, timeoutMs: model.timeoutMs ?? 600_000, onWire }
          ),
        (value) => ({
          status: value.status === 'completed' ? 'completed' : value.status,
          text: value.text,
          toolCalls: [],
          refusal: null,
          error: value.error ? { code: value.error.code } : null,
          usage: value.usage,
          opaqueState: null,
        })
      );
      diagnostic.revisedPrompt = result.revisedPrompt;
      if (result.error?.usageLimit) diagnostic.codex = { usageLimit: result.error.usageLimit };
      if (result.status === 'cancelled') throw new IllustrationError('ILLUSTRATION_CANCELLED');
      const caption = parseCodexIllustrationCaption(result.text);
      if (caption.unavailable && !result.images.length) {
        diagnostic.codex = {
          ...diagnostic.codex,
          unavailableReason: caption.unavailableReason,
        };
        throw new IllustrationError('CODEX_IMAGE_UNAVAILABLE');
      } else if (result.status !== 'completed' || !result.images.length) {
        const code = result.error?.code ?? 'CODEX_IMAGE_NOT_GENERATED';
        throw new IllustrationError(code, isRetryableIllustrationCode(code));
      }
      const renderedCaption =
        caption.unavailable || caption.skipped !== null ? '' : caption.caption;
      diagnostic.compiled = {
        generator: 'codex',
        directingMode: input.directingMode ?? 'standard',
        model: model.modelId,
        prompt: result.revisedPrompt || draft.prompt,
        negativePrompt: draft.negativePrompt,
        ...(imageReferences.length ? { references: imageReferences.length } : {}),
        ...(input.reroll?.reusePrompt ? { reusedPrompt: true } : {}),
      };
      generated = result.images.map((image) => ({
        mime: image.mime,
        bytes: image.bytes,
        caption: (refinePrompt && renderedCaption) || draft.caption,
        prompt: draft.prompt,
        ...(result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {}),
      }));
    } else if (input.generator === 'comfyui') {
      if (!input.comfyui) throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
      const workflow = parseComfyWorkflow(input.comfyui.workflow);
      const model = input.comfyui.promptModel;
      const connection = await authorizedConnection(hooks, model);
      const plan = await preparePrompt(model, context, connection);
      if (plan.kind === 'skip') diagnostic.skipped = plan.reason;
      else {
        const prompt = plan.prompt;
        const codec = input.comfyui.promptCodec ?? 'raw';
        const bundle = compileComfyPromptBundle({
          codec,
          prompt,
          fixedPositivePrefix: input.comfyui.fixedPositivePrefix,
          fixedPositiveSuffix: input.comfyui.fixedPositiveSuffix,
          fixedNegative: input.comfyui.fixedNegative,
          ilxlPositivePrefix: input.comfyui.ilxlPositivePrefix,
          ilxlNegative: input.comfyui.ilxlNegative,
        });
        diagnostic.stage = 'generate';
        await progress();
        const comfyConnection = {
          baseUrl: input.comfyui.baseUrl,
          authorizationEnv: input.comfyui.authorizationEnv,
        };
        const placeholders = detectComfyWorkflowPlaceholders(workflow);
        const uploadRole = async (
          role: 'character' | 'style' | 'outfit'
        ): Promise<string | undefined> => {
          const ref = input.comfyui?.references?.find((item) => item.role === role);
          const loaded = ref && loadIllustrationReference(store, ref);
          if (!loaded) return undefined;
          hooks.signal.throwIfAborted();
          const ext =
            loaded.mime === 'image/png' ? 'png' : loaded.mime === 'image/jpeg' ? 'jpg' : 'webp';
          const uploaded = await uploadComfyUIImage(
            comfyConnection,
            {
              bytes: loaded.bytes,
              filename: `uimori-${role}-${ref.hash.slice(0, 12)}.${ext}`,
              mime: loaded.mime,
            },
            { signal: hooks.signal, resolveCredential: hooks.resolveComfyCredential }
          );
          return uploaded.workflowPath;
        };
        const refCharacter = placeholders.has(COMFY_PLACEHOLDERS.refCharacter)
          ? await uploadRole('character')
          : undefined;
        const refStyle = placeholders.has(COMFY_PLACEHOLDERS.refStyle)
          ? await uploadRole('style')
          : undefined;
        const refOutfit = placeholders.has(COMFY_PLACEHOLDERS.refOutfit)
          ? await uploadRole('outfit')
          : undefined;
        const uploadedRefCount = [refCharacter, refStyle, refOutfit].filter(Boolean).length;
        const wantsDimensions =
          placeholders.has(COMFY_PLACEHOLDERS.width) || placeholders.has(COMFY_PLACEHOLDERS.height);
        const effectiveAspect = input.reroll?.aspectOverride ?? prompt.aspect;
        const aspectSize = input.reroll?.aspectOverride
          ? resolveIllustrationAspectSize(
              input.reroll.aspectOverride,
              'auto',
              [input.reroll.aspectOverride],
              { width: 832, height: 1216 }
            )
          : input.comfyui.aspectMode === 'auto' && effectiveAspect
            ? resolveIllustrationAspectSize(
                effectiveAspect,
                input.comfyui.aspectMode,
                input.comfyui.allowedAspects,
                { width: 832, height: 1216 }
              )
            : wantsDimensions
              ? resolveIllustrationAspectSize(
                  input.comfyui.aspectMode === 'auto'
                    ? input.comfyui.allowedAspects?.[0]
                    : undefined,
                  input.comfyui.aspectMode,
                  input.comfyui.allowedAspects,
                  { width: 832, height: 1216 }
                )
              : undefined;
        const comfySeed =
          typeof input.reroll?.seed === 'number' && Number.isSafeInteger(input.reroll.seed)
            ? input.reroll.seed
            : randomComfySeed();
        const comfySeed2 =
          typeof input.reroll?.seed2 === 'number' && Number.isSafeInteger(input.reroll.seed2)
            ? input.reroll.seed2
            : randomComfySeed();
        const filled = fillComfyWorkflow(workflow, {
          prompt: bundle.prompt,
          negativePrompt: bundle.negativePrompt,
          promptAnima: bundle.promptAnima,
          promptIlxl: bundle.promptIlxl,
          negativeIlxl: bundle.negativeIlxl,
          tags: bundle.tags,
          natural: bundle.natural,
          seed: comfySeed,
          seed2: comfySeed2,
          ...(aspectSize ? { width: aspectSize.width, height: aspectSize.height } : {}),
          ...(refCharacter ? { refCharacter } : {}),
          ...(refStyle ? { refStyle } : {}),
          ...(refOutfit ? { refOutfit } : {}),
        });
        diagnostic.compiled = {
          generator: 'comfyui',
          directingMode: input.directingMode ?? 'standard',
          codec,
          ...(aspectSize ? { width: aspectSize.width, height: aspectSize.height } : {}),
          ...((aspectSize?.aspect ?? effectiveAspect)
            ? { aspect: aspectSize?.aspect ?? effectiveAspect }
            : {}),
          seed: comfySeed,
          seed2: comfySeed2,
          prompt: bundle.prompt,
          negativePrompt: bundle.negativePrompt,
          ...(codec === 'anima-ilxl' || placeholders.has(COMFY_PLACEHOLDERS.promptIlxl)
            ? { promptIlxl: bundle.promptIlxl, negativeIlxl: bundle.negativeIlxl }
            : {}),
          ...(uploadedRefCount ? { references: uploadedRefCount } : {}),
          ...(input.reroll?.reusePrompt ? { reusedPrompt: true } : {}),
        };
        const rendered = await generateWithComfyUI(comfyConnection, filled, {
          signal: hooks.signal,
          resolveCredential: hooks.resolveComfyCredential,
          timeoutMs: input.comfyui.timeoutMs,
          pollIntervalMs: input.comfyui.pollIntervalMs,
          cancelRemoteOnAbort: hooks.cancelRemoteOnAbort,
          onSubmitting: async () => {
            diagnostic.comfyui = { submission: 'uncertain' };
            await progress();
          },
          onSubmitted: async (promptId) => {
            diagnostic.comfyui = { ...diagnostic.comfyui, promptId, submission: 'accepted' };
            await progress();
          },
        });
        diagnostic.comfyui = { ...diagnostic.comfyui, submission: 'finished' };
        generated = rendered.images.map((image) => ({
          mime: image.mime,
          bytes: image.bytes,
          caption: prompt.caption,
          prompt: bundle.prompt,
        }));
      }
    } else if (input.generator === 'novelai') {
      if (!input.novelai) throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
      const {
        promptModel,
        negativeGuidance: _negativeGuidance,
        references: _references,
        referenceMode,
        referencePreferSameOutfit,
        referenceStrength,
        referenceFidelity,
        referenceSelection,
        fixedPositivePrefix: _fixedPositivePrefix,
        fixedPositiveSuffix: _fixedPositiveSuffix,
        fixedNegative: _fixedNegative,
        aspectMode: _aspectMode,
        allowedAspects: _allowedAspects,
        ...render
      } = input.novelai;
      const connection = await authorizedConnection(hooks, promptModel);
      const plan = await preparePrompt(promptModel, context, connection);
      if (plan.kind === 'skip') diagnostic.skipped = plan.reason;
      else {
        const prompt = plan.prompt;
        const promptCharacters = prompt.structured?.characters?.length
          ? prompt.structured.characters.map((c, index) => ({
              name: c.name,
              subject: c.subject,
              prompt: prompt.characters?.[index]?.prompt,
            }))
          : (prompt.characters ?? []).map((c) => ({ prompt: c.prompt }));
        const selectedRefs = selectNovelAIReferences(labeledReferences, {
          policy: referenceSelection,
          aiSelectedIndices: prompt.references,
          characters: promptCharacters,
          characterProfiles: input.characterProfiles,
          personaName: personaTitle,
        });
        const effectiveModel = novelAIEffectiveModel(render);
        const referenceInputs: NovelAIReferenceInput[] = [];
        for (const reference of selectedRefs) {
          const loaded = loadIllustrationReference(store, reference);
          if (!loaded) continue;
          hooks.signal.throwIfAborted();
          const type =
            reference.role === 'style'
              ? 'style'
              : reference.role === 'outfit'
                ? 'outfit'
                : (referenceMode ?? 'character');
          referenceInputs.push({
            image: await novelAIReferenceImage(loaded.bytes, effectiveModel),
            type,
            preferSameOutfit: referencePreferSameOutfit,
            strength: referenceStrength,
            fidelity: referenceFidelity,
          });
        }
        diagnostic.stage = 'generate';
        await progress();
        const effectiveAspect = input.reroll?.aspectOverride ?? prompt.aspect;
        const resolvedSize = input.reroll?.aspectOverride
          ? resolveIllustrationAspectSize(
              input.reroll.aspectOverride,
              'auto',
              [input.reroll.aspectOverride],
              { width: render.width, height: render.height }
            )
          : resolveIllustrationAspectSize(
              effectiveAspect,
              input.novelai.aspectMode,
              input.novelai.allowedAspects,
              { width: render.width, height: render.height }
            );
        const rendered = await generateWithNovelAI(
          { ...render, width: resolvedSize.width, height: resolvedSize.height },
          {
            prompt: prompt.prompt,
            negativePrompt: prompt.negativePrompt,
            ...(prompt.characters ? { characters: prompt.characters } : {}),
            ...(referenceInputs.length ? { references: referenceInputs } : {}),
          },
          {
            signal: hooks.signal,
            token: () => hooks.resolveNovelAIToken?.(),
            ...(input.reroll?.seed !== undefined ? { seed: input.reroll.seed } : {}),
          }
        );
        diagnostic.novelai = {
          seed: rendered.seed,
          ...(referenceInputs.length ? { references: referenceInputs.length } : {}),
        };
        diagnostic.compiled = {
          generator: 'novelai',
          directingMode: input.directingMode ?? 'standard',
          model: effectiveModel,
          width: resolvedSize.width,
          height: resolvedSize.height,
          ...((resolvedSize.aspect ?? effectiveAspect)
            ? { aspect: resolvedSize.aspect ?? effectiveAspect }
            : {}),
          seed: rendered.seed,
          prompt: prompt.prompt,
          negativePrompt: prompt.negativePrompt,
          ...(prompt.characters?.length ? { characters: prompt.characters } : {}),
          ...(referenceInputs.length ? { references: referenceInputs.length } : {}),
          ...(input.reroll?.reusePrompt ? { reusedPrompt: true } : {}),
        };
        generated = rendered.images.map((image) => ({
          mime: image.mime,
          bytes: image.bytes,
          caption: prompt.caption,
          prompt: prompt.prompt,
        }));
      }
    } else throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
    return await finish(generated);
  } catch (error) {
    if (unstorable) {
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
    if (retryable && job.attempt <= input.maxAutoRetries) {
      const requeued = requeueIllustration(store, jobId, generation, owner, code, diagnostic);
      await hooks.onProgress?.();
      if (requeued) return { status: 'requeued', code, images: 0 };
    }
    failIllustration(store, jobId, generation, owner, 'failed', code, diagnostic);
    await hooks.onProgress?.();
    return { status: 'failed', code, images: 0 };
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
