import { visibleStoryHistory } from '../../core/narrative-visibility.js';
import { sceneInContext } from '../../core/scene-context.js';
import { illustrationResearch, ILLUSTRATION_RESEARCH_TOOLS } from './illustration-research.js';
import { recordAutoIllustrationContinuity } from './illustration-continuity.js';
import { recordToolDiagnostic, startToolDiagnostic } from '../execution/execution-diagnostics.js';
import { judgeIllustrationPlacement } from './illustration-placement-judgment.js';
import type { JudgmentHooks } from '../execution/judgment.js';
import { judgmentRuntime, assertJudgmentRuntimeWire } from '../execution/judgment-runtime.js';
import { splitSource } from '../../core/source-blocks.js';
import { extractStoryboardSegments } from '../../core/prose-segments.js';
import { translationTargetSource } from './package-images.js';
import {
  deterministicIllustrationPlacement,
  illustrationTargetSlotKey,
  mergeStoryboardParts,
  storyboardRequest,
  parsePartialStoryboard,
  parseStoryboard,
  illustrationTargetText,
  illustrationPlacementRequest,
  parseIllustrationPlacement,
  type IllustrationStoryboard,
  type PlannedIllustration,
} from '../../core/illustration-storyboard.js';
import {
  completeIllustrationStoryboard,
  completeIllustrationPlacement,
  endUnstorableIllustrationPlacement,
} from './illustrations.js';
import type { ProviderRequest } from '../../core/transport.js';
import { createHash } from 'node:crypto';
import {
  encodePngForImg2Img,
  novelAIReferenceImage,
  processImage,
  resizeIllustrationReference,
} from './image-processing.js';
import { readImage } from './image-storage.js';
import { readSourceRunSnapshot, readSourceStoredSnapshot } from '../execution/run-projections.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderResult,
  transportConnection,
  type WireRecord,
} from '../../core/transport.js';
import {
  helperGenerationFromModel,
  lowEffortGenerationFromModel,
} from '../../core/model-capabilities.js';
import { contextBudgetForModel, estimateContextTokens } from '../../core/context-budget.js';
import { modelTimeoutMs, type Connection, type ModelSnapshot } from '../../core/product.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  appendIllustrationContractNote,
  CODEX_ILLUSTRATION_OUTPUT_SCHEMA,
  CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS,
  codexRefineIllustrationInstructions,
  COMFY_PLACEHOLDERS,
  codexIllustrationPromptRequest,
  codexPreparedIllustrationText,
  detectComfyWorkflowPlaceholders,
  effectiveIllustrationAutoRetries,
  fillComfyWorkflow,
  finalizeIllustrationPrompt,
  illustrationPromptContinuationRequest,
  illustrationPromptRequest,
  IllustrationError,
  isRetryableIllustrationCode,
  novelAIIllustrationPromptRequest,
  novelAIPromptTargetMode,
  parseCodexIllustrationCaption,
  parseComfyWorkflow,
  parseContinuedIllustrationPlan,
  parseIllustrationPlan,
  parsePartialIllustrationPrompt,
  randomComfySeed,
  resolveIllustrationAspectSize,
  sanitizeIllustrationRefusalReason,
  sceneCharacterProfile,
  selectNovelAIReferences,
  type Illustration,
  type IllustrationDiagnostic,
  type IllustrationJobInput,
  type IllustrationPlan,
  type IllustrationScene,
} from '../../core/illustration.js';
import { novelAIEffectiveModel, novelAIIsMediumEffort } from '../../core/novelai-settings.js';
import {
  ILLUSTRATION_PROMPT_PROFILE_THRESHOLD,
  selectIllustrationSceneProfiles,
} from '../../core/illustration-profiles.js';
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
import { reportUnexpectedFailure } from '../unexpected-failure.js';

type MaybePromise<T> = T | Promise<T>;
export type IllustrationRunnerHooks = {
  signal: AbortSignal;
  withGeneratorSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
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
  retryAfterMs?: number;
};

const INPUT_BLOCK_REFUSALS = new Set([
  'PROHIBITED_CONTENT',
  'JAILBREAK',
  'BLOCKLIST',
  'SPII',
  'MODEL_ARMOR',
]);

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
  const sceneText = input.target ? illustrationTargetText(source, input.target) : source.text;
  const selectedLoreIds = new Set(
    (snapshot.loreSelection?.entries ?? []).flatMap((entry) =>
      entry.error === undefined ? entry.selected : []
    )
  );
  const activeLoreTitles = selectedLoreIds.size
    ? (snapshot.profile?.packages ?? []).flatMap((pkg) =>
        pkg.lore
          .filter((item) => item.loading === 'discoverable' && selectedLoreIds.has(item.id))
          .map((item) => item.title)
      )
    : undefined;
  const largeCast = (input.characterProfiles?.length ?? 0) > ILLUSTRATION_PROMPT_PROFILE_THRESHOLD;
  const selectedProfiles = input.characterProfiles?.length
    ? largeCast
      ? selectIllustrationSceneProfiles(input.characterProfiles, {
          sceneText: source.text,
          sourceText: source.text,
          extraTexts: [
            input.plan?.direction,
            input.redraw?.changeRequest,
            ...(input.sceneAppearanceNotes ?? []),
          ],
          recentTexts: [
            snapshot.request,
            ...(visibleStoryHistory(snapshot)
              .filter(sceneInContext)
              .slice(-4)
              .map((entry) => entry.text) ?? []),
          ],
          activeLoreTitles,
          visualCanonNames: input.visualCanon?.map((item) => item.name),
          translationTerms: snapshot.translationGuide?.terms,
        })
      : input.characterProfiles
    : undefined;
  const formattedProfiles = selectedProfiles?.map((profile) => sceneCharacterProfile(profile));
  return {
    text: sceneText,
    allowSkip: input.target ? false : allowSkip,
    targeted: !!input.target,
    styleGuidance: input.styleGuidance,
    sceneAppearanceNotes: input.sceneAppearanceNotes,
    ...(input.visualCanon?.length ? { visualCanon: input.visualCanon } : {}),
    ...(formattedProfiles?.length
      ? largeCast
        ? { scopedCharacterProfiles: formattedProfiles }
        : { characterProfiles: formattedProfiles }
      : {}),
    negativeGuidance: input.comfyui?.negativeGuidance ?? input.novelai?.negativeGuidance ?? '',
    aspectMode: input.novelai?.aspectMode ?? input.comfyui?.aspectMode,
    allowedAspects: input.novelai?.allowedAspects ?? input.comfyui?.allowedAspects,
    ...(input.directingMode && input.directingMode !== 'standard'
      ? { directingMode: input.directingMode }
      : {}),
    ...(input.novelai ? { novelaiTargetMode: novelAIPromptTargetMode(input.novelai) } : {}),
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
    prompt: job.diagnostic?.prompt,
    promptRequestHash: job.diagnostic?.promptRequestHash,
  };
  let resolvedResearch = input.research?.packages
    ? {
        packages: input.research.packages,
        attachments: input.research.attachments ?? [],
      }
    : undefined;
  if (!resolvedResearch && input.research?.packagesHash) {
    const row = store.db
      .prepare('SELECT value FROM app_metadata WHERE key=?')
      .get(`illustration-research:${input.research.packagesHash}`) as { value: string } | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(String(row.value)) as {
          packages?: import('../../core/risu-content.js').RisuContent[];
          attachments?: import('../../core/risu-content.js').ContentAttachment[];
        };
        if (Array.isArray(parsed.packages)) {
          resolvedResearch = {
            packages: parsed.packages,
            attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
          };
        }
      } catch (error) {
        reportUnexpectedFailure('illustration.research-parse', error);
      }
    }
  }
  const snapshot = resolvedResearch
    ? readSourceStoredSnapshot(store, source)
    : readSourceRunSnapshot(store, source);
  if (resolvedResearch) {
    snapshot.profile = {
      ...snapshot.profile!,
      packages: resolvedResearch.packages,
      packageAttachments: resolvedResearch.attachments,
    };
  }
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
  let unstorable = false;
  const becameUnstorable = () => {
    if (
      input.task !== 'placement' ||
      !endUnstorableIllustrationPlacement(store, job, owner, diagnostic)
    )
      return false;
    unstorable = true;
    return true;
  };
  const stopIfUnstorable = () => {
    if (becameUnstorable()) throw new IllustrationError('ILLUSTRATION_SUPERSEDED');
  };
  const recordAttempt = async (wire: WireRecord) => {
    if (becameUnstorable()) throw new ProviderContractError('ILLUSTRATION_SUPERSEDED');
    if (hooks.signal.aborted) throw new ProviderContractError('ILLUSTRATION_CANCELLED');
    const active = store.db
      .prepare(
        "SELECT 1 FROM illustration_jobs WHERE id=? AND status='running' AND generation=? AND owner=?"
      )
      .get(jobId, generation, owner);
    if (!active) throw new ProviderContractError('ILLUSTRATION_CANCELLED');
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
  type IllustrationTextOutcome =
    | { kind: 'completed'; text: string }
    | {
        kind: 'interrupted';
        status: 'refused' | 'partial';
        code: string;
        refusalReason?: string;
        text: string;
        outputTokens: number | null;
      };
  function throwInterrupted(
    outcome: Extract<IllustrationTextOutcome, { kind: 'interrupted' }>
  ): never {
    if (outcome.refusalReason) diagnostic.refusalReason = outcome.refusalReason;
    throw new IllustrationError(outcome.code, isRetryableIllustrationCode(outcome.code));
  }
  const runInGenerator = <T>(fn: () => Promise<T>): Promise<T> =>
    hooks.withGeneratorSlot ? hooks.withGeneratorSlot(fn) : fn();
  const executeIllustrationText = async (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection,
    options?: { disableTools?: boolean }
  ): Promise<IllustrationTextOutcome> => {
    const connection = authorized ?? (await authorizedConnection(hooks, model));
    const researchBudget = contextBudgetForModel(model);
    const research = illustrationResearch(
      snapshot,
      input,
      (result) => estimateContextTokens(result, researchBudget) <= researchBudget.inputTokenLimit
    );
    const maxCalls = Math.max(store.chat(source.chatId).settings.maxCalls, 6);
    const researched = request.input.controls.purpose !== 'illustration-placement';
    const researchCapable =
      researched && maxCalls > 1 && (research.readable || research.hasSources);
    const suppressToolsViaChoice =
      options?.disableTools === true &&
      researchCapable &&
      connection.protocol !== 'codex-app-server-v1' &&
      connection.protocol !== 'fixture-sse-v1';
    const enabled = (options?.disableTools !== true && researchCapable) || suppressToolsViaChoice;
    const catalog = researched ? research.catalog(enabled) : [];
    const base = catalog.length
      ? {
          ...request,
          stable: {
            ...request.stable,
            ...(enabled ? { tools: ILLUSTRATION_RESEARCH_TOOLS } : {}),
            contract: appendIllustrationContractNote(
              request.stable.contract,
              [
                'Catalog text fields are complete; characterNotes holds excerpted bot and persona bodies.',
                ...(enabled
                  ? [
                      'Use read tools only when essential visual details for original characters or custom designs are still missing.',
                    ]
                  : []),
              ].join('\n')
            ),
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
      const forceNoToolChoice =
        (suppressToolsViaChoice || calls >= maxCalls) &&
        base.stable.tools.length > 0 &&
        connection.protocol !== 'codex-app-server-v1';
      const next = {
        ...base,
        ...(opaqueState !== undefined ? { opaqueState } : {}),
        ...(forceNoToolChoice ? { toolChoice: 'none' } : {}),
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
      if (result.status === 'completed') return { kind: 'completed', text: result.text };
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
      if (result.status === 'refused' || result.status === 'partial') {
        const refusalReason =
          result.status === 'refused'
            ? sanitizeIllustrationRefusalReason(result.refusal)
            : undefined;
        return {
          kind: 'interrupted',
          status: result.status,
          code,
          ...(refusalReason ? { refusalReason } : {}),
          text: result.text,
          outputTokens: result.usage.outputTokens,
        };
      }
      throw new IllustrationError(code, isRetryableIllustrationCode(code));
    }
  };
  const textRequest = async (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection
  ) => {
    const outcome = await executeIllustrationText(model, request, authorized);
    return outcome.kind === 'completed' ? outcome.text : throwInterrupted(outcome);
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
          fixedPositivePrefix: slot?.fixedPositivePrefix,
          fixedPositiveSuffix: slot?.fixedPositiveSuffix,
          fixedNegative: slot?.fixedNegative,
          aspectMode: slot?.aspectMode,
          allowedAspects: slot?.allowedAspects,
          directingMode: input.directingMode,
          novelaiMediumEffort:
            input.generator === 'novelai' && input.novelai
              ? novelAIIsMediumEffort(input.novelai)
              : false,
        });
      }
      // NovelAI receives visualCanon only as prompt-model input; appending it to the scene caption
      // bleeds per-character traits across characters in multi-character V4/V4.5/V5 generations.
      // Reused Codex drafts already contain the canon appended by their original render.
      if (input.generator === 'codex' && !input.reroll?.reusePrompt && input.visualCanon?.length) {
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
      ? codexIllustrationPromptRequest(
          model,
          context,
          helperGenerationFromModel(model, model.connection.protocol)
        )
      : input.generator === 'novelai'
        ? novelAIIllustrationPromptRequest(
            model,
            context,
            helperGenerationFromModel(model, model.connection.protocol)
          )
        : illustrationPromptRequest(
            model,
            context,
            helperGenerationFromModel(model, model.connection.protocol)
          );
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (diagnostic.prompt && diagnostic.promptRequestHash === requestHash)
      return { kind: 'generate', prompt: diagnostic.prompt };
    delete diagnostic.prompt;
    delete diagnostic.promptRequestHash;
    diagnostic.stage = 'prompt';
    await progress();
    const parseOptions = {
      preservePrompt: codex,
      novelai: input.generator === 'novelai',
      novelaiModel: input.novelai ? novelAIEffectiveModel(input.novelai) : undefined,
    };
    const outcome = await executeIllustrationText(model, request, connection);
    let plan: IllustrationPlan;
    if (outcome.kind === 'completed') {
      plan = parseIllustrationPlan(outcome.text, context.allowSkip, parseOptions);
    } else {
      if (!outcome.text.trim()) throwInterrupted(outcome);
      const reason = outcome.refusalReason ?? outcome.status.toUpperCase();
      const partial = parsePartialIllustrationPrompt(outcome.text, context.allowSkip, {
        ...parseOptions,
        fallbackCaption: input.target?.focus,
        omitTruncatedText: outcome.status === 'refused',
      });
      if (partial.kind === 'skip') {
        plan = partial;
        diagnostic.partialRecovery = { reason };
        delete diagnostic.refusalReason;
      } else if (partial.kind === 'usable') {
        plan = { kind: 'generate', prompt: partial.prompt };
        diagnostic.partialRecovery = {
          reason,
          ...(partial.captionFallback ? { captionFallback: true } : {}),
        };
        delete diagnostic.refusalReason;
      } else if (
        partial.kind === 'partial' &&
        partial.substantive &&
        !INPUT_BLOCK_REFUSALS.has(outcome.refusalReason ?? '')
      ) {
        hooks.signal.throwIfAborted();
        const continuation = illustrationPromptContinuationRequest(request, partial.partialPrompt, {
          refused: outcome.status === 'refused',
          generation: lowEffortGenerationFromModel(model, model.connection.protocol),
        });
        const continued = await executeIllustrationText(model, continuation, connection, {
          disableTools: true,
        });
        if (continued.kind === 'completed') {
          plan = parseContinuedIllustrationPlan(
            continued.text,
            partial.partialPrompt,
            context.allowSkip,
            parseOptions
          );
          diagnostic.partialRecovery = { reason, promptContinued: true };
          delete diagnostic.refusalReason;
        } else {
          const recovered = continued.text.trim()
            ? parsePartialIllustrationPrompt(continued.text, context.allowSkip, {
                ...parseOptions,
                fallbackCaption: input.target?.focus,
                basePartial: partial.partialPrompt,
              })
            : { kind: 'none' as const };
          if (recovered.kind === 'skip') {
            plan = recovered;
            diagnostic.partialRecovery = { reason, promptContinued: true };
            delete diagnostic.refusalReason;
          } else if (recovered.kind === 'usable') {
            plan = { kind: 'generate', prompt: recovered.prompt };
            diagnostic.partialRecovery = {
              reason,
              promptContinued: true,
              ...(recovered.captionFallback ? { captionFallback: true } : {}),
            };
            delete diagnostic.refusalReason;
          } else {
            throwInterrupted(continued);
          }
        }
      } else {
        throwInterrupted(outcome);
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
        if (reference.role === 'outfit') {
          const outfitLabels = input.characterProfiles?.flatMap((profile) => {
            const active = profile.outfits?.find(
              (slot) => slot.id === profile.activeOutfitId && slot.referenceRef === reference.ref
            );
            return active ? [`${profile.name} · ${active.label}`] : [];
          });
          return {
            ...reference,
            title,
            label: outfitLabels?.length ? `${outfitLabels.join(', ')} (${title})` : title,
          };
        }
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
                    crop: reference.crop,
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
        const existingKeys = new Set(
          input.plan!.existingTargets.map((target) => illustrationTargetSlotKey(target))
        );
        const available = extractStoryboardSegments(source).filter(
          (segment) =>
            !existingKeys.has(
              illustrationTargetSlotKey({
                endAnchor: segment.blockAnchor,
                endExcerpt: segment.endExcerpt,
              })
            )
        );
        const targets =
          input.plan.selectedMoments?.map(
            ({ startAnchor, endAnchor, endExcerpt, focus, direction }) => ({
              startAnchor,
              endAnchor,
              ...(endExcerpt ? { endExcerpt } : {}),
              focus,
              visualBrief: direction ?? focus,
            })
          ) ??
          available.slice(0, input.plan.maxTargets).map((segment) => ({
            startAnchor: segment.blockAnchor,
            endAnchor: segment.blockAnchor,
            ...(segment.endExcerpt ? { endExcerpt: segment.endExcerpt } : {}),
            focus: `모의 삽화: ${segment.text.slice(0, 100)}`,
            visualBrief: segment.text,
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
        if (!model || input.generator === 'fixture' || input.generator === 'nanobanana')
          throw new IllustrationError('ILLUSTRATION_MODEL_REQUIRED');
        const promptMode = input.generator;
        const blocks = splitSource(source);
        const novelaiModel = input.novelai ? novelAIEffectiveModel(input.novelai) : undefined;
        const allowSkip = context.allowSkip || input.plan.existingTargets.length > 0;
        const request = storyboardRequest(
          model,
          context,
          source,
          { ...input.plan, generator: input.generator, promptMode },
          helperGenerationFromModel(model, model.connection.protocol)
        );
        const outcome = await executeIllustrationText(model, request);
        if (outcome.kind === 'completed') {
          storyboard = parseStoryboard(
            outcome.text,
            blocks,
            input.plan.maxTargets,
            promptMode,
            allowSkip,
            input.plan.existingTargets,
            input.plan.selectedMoments,
            input.plan.minTargets,
            { novelaiModel }
          );
        } else {
          const reason = outcome.refusalReason ?? outcome.status.toUpperCase();
          const inputBlocked = INPUT_BLOCK_REFUSALS.has(outcome.refusalReason ?? '');
          const canSplitFallback =
            !inputBlocked &&
            (outcome.status === 'partial' ||
              outcome.refusalReason === 'SAFETY' ||
              outcome.text.trim().length > 0);
          const partial = parsePartialStoryboard(
            outcome.text,
            blocks,
            input.plan.maxTargets,
            promptMode,
            input.plan.existingTargets,
            input.plan.selectedMoments,
            { novelaiModel }
          );
          if (input.plan.selectedMoments?.length) {
            const canRecoverSelected =
              partial.targets.length > 0 ||
              (canSplitFallback && input.plan.selectedMoments.length > 1);
            if (!canRecoverSelected) throwInterrupted(outcome);
            const targets = input.plan.selectedMoments.map((moment, index) => {
              const salvaged = partial.selectedTargetsById?.get(`m${index}`);
              if (salvaged) return salvaged;
              return {
                startAnchor: moment.startAnchor,
                endAnchor: moment.endAnchor,
                ...(moment.endExcerpt ? { endExcerpt: moment.endExcerpt } : {}),
                focus: moment.focus,
                visualBrief: moment.direction?.trim() || moment.focus,
              };
            });
            storyboard = {
              heroIndex:
                partial.heroIndex !== null &&
                partial.heroIndex >= 0 &&
                partial.heroIndex < targets.length
                  ? partial.heroIndex
                  : 0,
              targets,
              ...(partial.visualCanon?.length ? { visualCanon: partial.visualCanon } : {}),
            };
            diagnostic.partialRecovery = {
              reason,
              salvagedTargets: partial.completedPromptCount,
              splitFallback: true,
            };
            delete diagnostic.refusalReason;
          } else if (partial.targets.length > 0) {
            const remaining = input.plan.maxTargets - partial.targets.length;
            let continuedTargetsCount = 0;
            const parts: {
              targets: readonly PlannedIllustration[];
              heroIndex: number | null;
              visualCanon?: readonly { name: string; appearance: string }[];
            }[] = [
              {
                targets: partial.targets,
                heroIndex: partial.heroIndex,
                visualCanon: partial.visualCanon,
              },
            ];
            if (remaining > 0 && canSplitFallback) {
              hooks.signal.throwIfAborted();
              const mergedExisting = [
                ...input.plan.existingTargets,
                ...partial.targets.map(({ startAnchor, endAnchor, endExcerpt, focus }) => ({
                  startAnchor,
                  endAnchor,
                  ...(endExcerpt ? { endExcerpt } : {}),
                  focus,
                })),
              ];
              const canonMap = new Map<string, { name: string; appearance: string }>();
              for (const entry of [
                ...(context.visualCanon ?? []),
                ...(partial.visualCanon ?? []),
              ]) {
                const key = entry.name.trim().toLowerCase();
                if (key && entry.appearance.trim()) canonMap.set(key, entry);
              }
              const mergedCanon = [...canonMap.values()];
              const continuationContext: IllustrationScene = {
                ...context,
                allowSkip: true,
                ...(mergedCanon.length ? { visualCanon: mergedCanon } : {}),
              };
              const splitModel = input.storyboardFallbackModel ?? model;
              const continuationRequest = storyboardRequest(
                splitModel,
                continuationContext,
                source,
                {
                  ...input.plan,
                  maxTargets: remaining,
                  minTargets: 0,
                  existingTargets: mergedExisting,
                  generator: input.generator,
                  promptMode,
                  omitPrompts: true,
                },
                lowEffortGenerationFromModel(splitModel, splitModel.connection.protocol)
              );
              try {
                const contOutcome = await executeIllustrationText(
                  splitModel,
                  continuationRequest,
                  undefined,
                  { disableTools: true }
                );
                if (contOutcome.kind === 'completed') {
                  const continued = parseStoryboard(
                    contOutcome.text,
                    blocks,
                    remaining,
                    promptMode,
                    true,
                    mergedExisting,
                    undefined,
                    0,
                    { novelaiModel, allowPromptless: true }
                  );
                  if (continued.targets.length) {
                    continuedTargetsCount = continued.targets.length;
                    parts.push(continued);
                  }
                } else if (contOutcome.text.trim()) {
                  const contPartial = parsePartialStoryboard(
                    contOutcome.text,
                    blocks,
                    remaining,
                    promptMode,
                    mergedExisting,
                    undefined,
                    { novelaiModel }
                  );
                  if (contPartial.targets.length) {
                    continuedTargetsCount = contPartial.targets.length;
                    parts.push(contPartial);
                  }
                }
              } catch (error) {
                if (hooks.signal.aborted || unstorable) throw error;
              }
            }
            storyboard = mergeStoryboardParts(
              blocks,
              input.plan.maxTargets,
              input.plan.existingTargets,
              parts
            );
            if (!storyboard.targets.length) throwInterrupted(outcome);
            diagnostic.partialRecovery = {
              reason,
              salvagedTargets: partial.targets.length,
              ...(continuedTargetsCount ? { continuedTargets: continuedTargetsCount } : {}),
              ...(partial.interruptedTarget || continuedTargetsCount
                ? { splitFallback: true }
                : {}),
              ...(continuedTargetsCount &&
              input.storyboardFallbackModel &&
              input.storyboardFallbackModel.id !== model.id
                ? { fallbackModel: input.storyboardFallbackModel.modelId }
                : {}),
            };
            delete diagnostic.refusalReason;
          } else if (canSplitFallback) {
            hooks.signal.throwIfAborted();
            const splitModel = input.storyboardFallbackModel ?? model;
            const splitRequest = storyboardRequest(
              splitModel,
              context,
              source,
              { ...input.plan, generator: input.generator, promptMode, omitPrompts: true },
              lowEffortGenerationFromModel(splitModel, splitModel.connection.protocol)
            );
            const splitOutcome = await executeIllustrationText(
              splitModel,
              splitRequest,
              undefined,
              {
                disableTools: true,
              }
            );
            if (splitOutcome.kind === 'completed') {
              storyboard = parseStoryboard(
                splitOutcome.text,
                blocks,
                input.plan.maxTargets,
                promptMode,
                allowSkip,
                input.plan.existingTargets,
                undefined,
                input.plan.minTargets,
                { novelaiModel, allowPromptless: true }
              );
            } else {
              const splitPartial = parsePartialStoryboard(
                splitOutcome.text,
                blocks,
                input.plan.maxTargets,
                promptMode,
                input.plan.existingTargets,
                undefined,
                { novelaiModel }
              );
              if (!splitPartial.targets.length) throwInterrupted(splitOutcome);
              storyboard = {
                heroIndex: splitPartial.heroIndex,
                targets: splitPartial.targets,
                ...(splitPartial.visualCanon?.length
                  ? { visualCanon: splitPartial.visualCanon }
                  : {}),
              };
            }
            diagnostic.partialRecovery = {
              reason,
              salvagedTargets: 0,
              continuedTargets: storyboard.targets.length,
              splitFallback: true,
              ...(input.storyboardFallbackModel && input.storyboardFallbackModel.id !== model.id
                ? { fallbackModel: input.storyboardFallbackModel.modelId }
                : {}),
            };
            delete diagnostic.refusalReason;
          } else {
            throwInterrupted(outcome);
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
      const translation = translationTargetSource(
        store,
        source.id,
        source.hash,
        input.placement.target
      );
      const blocks = splitSource(translation);
      const deterministic = deterministicIllustrationPlacement(
        source,
        translation,
        input.placement.targets
      );
      let afterByTarget: Record<string, string | null>;
      if (input.generator === 'fixture' && hooks.allowFixture) {
        afterByTarget = deterministic.afterByTarget;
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
            input.comfyui?.promptModel ?? input.novelai?.promptModel ?? input.codex?.promptModel;
          if (!model) {
            afterByTarget = deterministic.afterByTarget;
          } else {
            const request = illustrationPlacementRequest(
              model,
              context,
              source,
              translation,
              input.placement,
              helperGenerationFromModel(model, model.connection.protocol)
            );
            try {
              afterByTarget = parseIllustrationPlacement(
                await textRequest(model, request),
                input.placement.targets.map((target) => target.id),
                blocks
              );
            } catch (error) {
              if (hooks.signal.aborted || unstorable) throw error;
              afterByTarget = deterministic.afterByTarget;
            }
          }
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
      const imageReferences: { mime: string; base64: string }[] = [];
      for (const reference of references) {
        hooks.signal.throwIfAborted();
        const prepared = await resizeIllustrationReference(
          reference.bytes,
          reference.mime,
          reference.crop
        );
        imageReferences.push({ mime: prepared.mime, base64: prepared.bytes.toString('base64') });
      }
      hooks.signal.throwIfAborted();
      diagnostic.stage = 'generate';
      await progress();
      const { result, caption } = await runInGenerator(async () => {
        const value = await attempt(
          (onWire) =>
            hooks.generateCodexImage!(
              connection,
              {
                modelId: model.modelId,
                contextBudget: contextBudgetForModel(model),
                reasoningEffort: model.reasoningEffort,
                developerInstructions: refinePrompt
                  ? codexRefineIllustrationInstructions(input.directingMode)
                  : CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS,
                text: imageText,
                outputSchema: CODEX_ILLUSTRATION_OUTPUT_SCHEMA,
                references: imageReferences,
              },
              { signal: hooks.signal, timeoutMs: model.timeoutMs ?? 600_000, onWire }
            ),
          (res) => ({
            status: res.status === 'completed' ? 'completed' : res.status,
            text: res.text,
            toolCalls: [],
            refusal: null,
            error: res.error ? { code: res.error.code } : null,
            usage: res.usage,
            opaqueState: null,
          })
        );
        diagnostic.revisedPrompt = value.revisedPrompt;
        if (value.error?.usageLimit) diagnostic.codex = { usageLimit: value.error.usageLimit };
        if (value.status === 'cancelled') throw new IllustrationError('ILLUSTRATION_CANCELLED');
        const parsedCaption = parseCodexIllustrationCaption(value.text);
        if (parsedCaption.unavailable && !value.images.length) {
          diagnostic.codex = {
            ...diagnostic.codex,
            unavailableReason: parsedCaption.unavailableReason,
          };
          throw new IllustrationError('CODEX_IMAGE_UNAVAILABLE');
        }
        if (value.status !== 'completed' || !value.images.length) {
          const code = value.error?.code ?? 'CODEX_IMAGE_NOT_GENERATED';
          throw new IllustrationError(code, isRetryableIllustrationCode(code));
        }
        return { result: value, caption: parsedCaption };
      });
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
        diagnostic.stage = 'generate';
        await progress();
        const comfyConnection = {
          baseUrl: input.comfyui.baseUrl,
          authorizationEnv: input.comfyui.authorizationEnv,
        };
        const placeholders = detectComfyWorkflowPlaceholders(workflow);
        const uploadReference = async (
          ref: NonNullable<NonNullable<typeof input.comfyui>['references']>[number],
          tag: string
        ): Promise<string | undefined> => {
          const loaded = loadIllustrationReference(store, ref);
          if (!loaded) return undefined;
          hooks.signal.throwIfAborted();
          const prepared = ref.crop
            ? await resizeIllustrationReference(loaded.bytes, loaded.mime, ref.crop)
            : loaded;
          const ext =
            prepared.mime === 'image/png' ? 'png' : prepared.mime === 'image/jpeg' ? 'jpg' : 'webp';
          const uploaded = await uploadComfyUIImage(
            comfyConnection,
            {
              bytes: prepared.bytes,
              filename: `uimori-${tag}-${ref.hash.slice(0, 12)}.${ext}`,
              mime: prepared.mime,
            },
            { signal: hooks.signal, resolveCredential: hooks.resolveComfyCredential }
          );
          return uploaded.workflowPath;
        };
        const uploadRole = async (
          role: 'character' | 'style' | 'outfit'
        ): Promise<string | undefined> => {
          const ref = input.comfyui?.references?.find((item) => item.role === role);
          return ref ? uploadReference(ref, role) : undefined;
        };
        const numberedCharIndices = [...placeholders]
          .map((marker) => /^\{\{ref_character_([1-8])\}\}$/u.exec(marker)?.[1])
          .filter((n): n is string => !!n)
          .map(Number)
          .sort((a, b) => a - b);
        const charRefsList = (input.comfyui.references ?? []).filter(
          (item) => item.role === 'character'
        );
        const refCharacters: string[] = [];
        if (numberedCharIndices.length) {
          const maxSlot = numberedCharIndices.at(-1)!;
          for (let i = 0; i < Math.min(maxSlot, charRefsList.length); i++) {
            const path = await uploadReference(charRefsList[i]!, `character-${i + 1}`);
            if (path) refCharacters.push(path);
          }
        }
        const refCharacter =
          refCharacters[0] ??
          (placeholders.has(COMFY_PLACEHOLDERS.refCharacter)
            ? await uploadRole('character')
            : undefined);
        const refStyle = placeholders.has(COMFY_PLACEHOLDERS.refStyle)
          ? await uploadRole('style')
          : undefined;
        const refOutfit = placeholders.has(COMFY_PLACEHOLDERS.refOutfit)
          ? await uploadRole('outfit')
          : undefined;
        let initImage: string | undefined;
        if (placeholders.has(COMFY_PLACEHOLDERS.initImage) && input.reroll?.img2img) {
          let sourceBytes: Buffer;
          try {
            sourceBytes = readImage(store.db, input.reroll.img2img.imageHash).bytes;
          } catch {
            throw new IllustrationError('ILLUSTRATION_TARGET_UNAVAILABLE');
          }
          hooks.signal.throwIfAborted();
          const uploaded = await uploadComfyUIImage(
            comfyConnection,
            {
              bytes: sourceBytes,
              filename: `uimori-init-${input.reroll.img2img.imageHash.slice(0, 12)}.png`,
              mime: 'image/png',
            },
            { signal: hooks.signal, resolveCredential: hooks.resolveComfyCredential }
          );
          initImage = uploaded.workflowPath;
        }
        const denoise =
          placeholders.has(COMFY_PLACEHOLDERS.denoise) && input.reroll?.img2img
            ? input.reroll.img2img.strength
            : undefined;
        const uploadedRefCount =
          (refCharacters.length || (refCharacter ? 1 : 0)) +
          (refStyle ? 1 : 0) +
          (refOutfit ? 1 : 0);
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
          prompt: prompt.prompt,
          negativePrompt: prompt.negativePrompt,
          seed: comfySeed,
          seed2: comfySeed2,
          ...(aspectSize ? { width: aspectSize.width, height: aspectSize.height } : {}),
          ...(refCharacter ? { refCharacter } : {}),
          ...(refCharacters.length ? { refCharacters } : {}),
          ...(refStyle ? { refStyle } : {}),
          ...(refOutfit ? { refOutfit } : {}),
          ...(initImage ? { initImage } : {}),
          ...(denoise !== undefined ? { denoise } : {}),
        });
        diagnostic.compiled = {
          generator: 'comfyui',
          directingMode: input.directingMode ?? 'standard',
          ...(aspectSize ? { width: aspectSize.width, height: aspectSize.height } : {}),
          ...((aspectSize?.aspect ?? effectiveAspect)
            ? { aspect: aspectSize?.aspect ?? effectiveAspect }
            : {}),
          seed: comfySeed,
          seed2: comfySeed2,
          prompt: prompt.prompt,
          negativePrompt: prompt.negativePrompt,
          ...(uploadedRefCount ? { references: uploadedRefCount } : {}),
          ...(input.reroll?.reusePrompt ? { reusedPrompt: true } : {}),
        };
        const rendered = await runInGenerator(() =>
          generateWithComfyUI(comfyConnection, filled, {
            signal: hooks.signal,
            resolveCredential: hooks.resolveComfyCredential,
            timeoutMs: input.comfyui!.timeoutMs,
            pollIntervalMs: input.comfyui!.pollIntervalMs,
            cancelRemoteOnAbort: hooks.cancelRemoteOnAbort,
            onSubmitting: async () => {
              diagnostic.comfyui = { submission: 'uncertain' };
              await progress();
            },
            onSubmitted: async (promptId) => {
              diagnostic.comfyui = { ...diagnostic.comfyui, promptId, submission: 'accepted' };
              await progress();
            },
          })
        );
        diagnostic.comfyui = { ...diagnostic.comfyui, submission: 'finished' };
        generated = rendered.images.map((image) => ({
          mime: image.mime,
          bytes: image.bytes,
          caption: prompt.caption,
          prompt: prompt.prompt,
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
        const promptCharacters = (prompt.characters ?? []).map((c) => ({
          name: c.name,
          prompt: c.prompt,
        }));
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
            image: await novelAIReferenceImage(loaded.bytes, effectiveModel, reference.crop),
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
        let imageToImage: { image: Buffer; strength: number; noise?: number } | undefined;
        if (input.reroll?.img2img) {
          let sourceBytes: Buffer;
          try {
            sourceBytes = readImage(store.db, input.reroll.img2img.imageHash).bytes;
          } catch {
            throw new IllustrationError('ILLUSTRATION_TARGET_UNAVAILABLE');
          }
          hooks.signal.throwIfAborted();
          imageToImage = {
            image: await encodePngForImg2Img(sourceBytes, resolvedSize.width, resolvedSize.height),
            strength: input.reroll.img2img.strength,
            ...(input.reroll.img2img.noise !== undefined
              ? { noise: input.reroll.img2img.noise }
              : {}),
          };
        }
        const rendered = await runInGenerator(() =>
          generateWithNovelAI(
            { ...render, width: resolvedSize.width, height: resolvedSize.height },
            {
              prompt: prompt.prompt,
              negativePrompt: prompt.negativePrompt,
              ...(prompt.characters ? { characters: prompt.characters } : {}),
              ...(referenceInputs.length ? { references: referenceInputs } : {}),
              ...(imageToImage ? { imageToImage } : {}),
            },
            {
              signal: hooks.signal,
              token: () => hooks.resolveNovelAIToken?.(),
              ...(input.reroll?.seed !== undefined ? { seed: input.reroll.seed } : {}),
            }
          )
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
          ...(imageToImage ? { img2imgStrength: imageToImage.strength } : {}),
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
