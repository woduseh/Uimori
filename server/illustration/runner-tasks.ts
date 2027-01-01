import {
  IllustrationError,
  type IllustrationDiagnostic,
  type IllustrationScene,
} from '../../core/illustration.js';
import {
  deterministicIllustrationPlacement,
  illustrationPlacementRequest,
  illustrationTargetSlotKey,
  mergeStoryboardParts,
  parseIllustrationPlacement,
  parsePartialStoryboard,
  parseStoryboard,
  storyboardRequest,
  type IllustrationStoryboard,
  type PlannedIllustration,
} from '../../core/illustration-storyboard.js';
import {
  generationWithDefaultAutomaticCache,
  lowEffortGenerationFromModel,
} from '../../core/model-capabilities.js';
import { novelAIEffectiveModel } from '../../core/novelai-settings.js';
import type { ModelSnapshot } from '../../core/product.js';
import { extractStoryboardSegments } from '../../core/prose-segments.js';
import { splitSource } from '../../core/source-blocks.js';
import { judgeIllustrationPlacement } from './illustration-placement-judgment.js';
import { completeIllustrationPlacement, completeIllustrationStoryboard } from './illustrations.js';
import { translationTargetSource } from './package-images.js';
import {
  INPUT_BLOCK_REFUSALS,
  type IllustrationOutcome,
  type IllustrationRunnerContext,
  type IllustrationTextOutcome,
} from './runner-context.js';

export async function runStoryboardPlanTask(
  ctx: IllustrationRunnerContext,
  context: IllustrationScene
): Promise<IllustrationOutcome> {
  const { store, job, source, owner, input, diagnostic, hooks } = ctx;
  if (!input.plan) throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID');
  diagnostic.stage = 'planning';
  await ctx.progress();
  let storyboard: IllustrationStoryboard;
  if (input.generator === 'fixture' && hooks.allowFixture) {
    const existingKeys = new Set(
      input.plan.existingTargets.map((target) => illustrationTargetSlotKey(target))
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
    const planInput = input.plan;
    const blockedSplitModelIds = new Set<string>(diagnostic.refusedModelIds ?? []);
    const markBlockedSplitModel = (modelId: string) => {
      if (blockedSplitModelIds.has(modelId)) return;
      blockedSplitModelIds.add(modelId);
      diagnostic.refusedModelIds = [...blockedSplitModelIds];
    };
    const resolveSplitModel = (activeModel: ModelSnapshot): ModelSnapshot => {
      const configured = input.storyboardFallbackModel;
      return configured && !blockedSplitModelIds.has(configured.id) ? configured : activeModel;
    };
    const planWithModel = async (
      activeModel: ModelSnapshot
    ): Promise<
      | {
          ok: true;
          storyboard: IllustrationStoryboard;
          partialRecovery?: NonNullable<IllustrationDiagnostic['partialRecovery']>;
        }
      | {
          ok: false;
          outcome: Extract<IllustrationTextOutcome, { kind: 'interrupted' }>;
          refused: boolean;
          inputBlocked: boolean;
          splitAttemptedModelId?: string;
        }
    > => {
      const request = storyboardRequest(
        activeModel,
        context,
        source,
        { ...planInput, generator: input.generator, promptMode },
        generationWithDefaultAutomaticCache(activeModel, activeModel.connection.protocol)
      );
      const outcome = await ctx.executeIllustrationText(activeModel, request);
      if (outcome.kind === 'completed') {
        return {
          ok: true,
          storyboard: parseStoryboard(
            outcome.text,
            blocks,
            planInput.maxTargets,
            promptMode,
            allowSkip,
            planInput.existingTargets,
            planInput.selectedMoments,
            planInput.minTargets,
            { novelaiModel }
          ),
        };
      }
      const reason = outcome.refusalReason ?? outcome.status.toUpperCase();
      const inputBlocked = INPUT_BLOCK_REFUSALS.has(outcome.refusalReason ?? '');
      if (inputBlocked) markBlockedSplitModel(activeModel.id);
      const canSplitFallback =
        !inputBlocked &&
        (outcome.status === 'partial' ||
          outcome.refusalReason === 'SAFETY' ||
          outcome.text.trim().length > 0);
      const partial = parsePartialStoryboard(
        outcome.text,
        blocks,
        planInput.maxTargets,
        promptMode,
        planInput.existingTargets,
        planInput.selectedMoments,
        { novelaiModel }
      );
      if (planInput.selectedMoments?.length) {
        const canRecoverSelected =
          partial.targets.length > 0 || (canSplitFallback && planInput.selectedMoments.length > 1);
        if (!canRecoverSelected) {
          return {
            ok: false,
            outcome,
            refused: outcome.status === 'refused',
            inputBlocked,
          };
        }
        const targets = planInput.selectedMoments.map((moment, index) => {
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
        return {
          ok: true,
          storyboard: {
            heroIndex:
              partial.heroIndex !== null &&
              partial.heroIndex >= 0 &&
              partial.heroIndex < targets.length
                ? partial.heroIndex
                : 0,
            targets,
            ...(partial.visualCanon?.length ? { visualCanon: partial.visualCanon } : {}),
          },
          partialRecovery: {
            reason,
            salvagedTargets: partial.completedPromptCount,
            splitFallback: true,
          },
        };
      }
      if (partial.targets.length > 0) {
        const remaining = planInput.maxTargets - partial.targets.length;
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
        const splitModel = resolveSplitModel(activeModel);
        if (remaining > 0 && canSplitFallback && !blockedSplitModelIds.has(splitModel.id)) {
          hooks.signal.throwIfAborted();
          const mergedExisting = [
            ...planInput.existingTargets,
            ...partial.targets.map(({ startAnchor, endAnchor, endExcerpt, focus }) => ({
              startAnchor,
              endAnchor,
              ...(endExcerpt ? { endExcerpt } : {}),
              focus,
            })),
          ];
          const canonMap = new Map<string, { name: string; appearance: string }>();
          for (const entry of [...(context.visualCanon ?? []), ...(partial.visualCanon ?? [])]) {
            const key = entry.name.trim().toLowerCase();
            if (key && entry.appearance.trim()) canonMap.set(key, entry);
          }
          const mergedCanon = [...canonMap.values()];
          const continuationContext: IllustrationScene = {
            ...context,
            allowSkip: true,
            ...(mergedCanon.length ? { visualCanon: mergedCanon } : {}),
          };
          const continuationRequest = storyboardRequest(
            splitModel,
            continuationContext,
            source,
            {
              ...planInput,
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
            const contOutcome = await ctx.executeIllustrationText(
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
            } else {
              if (
                contOutcome.status === 'refused' ||
                INPUT_BLOCK_REFUSALS.has(contOutcome.refusalReason ?? '')
              ) {
                markBlockedSplitModel(splitModel.id);
              }
              if (contOutcome.text.trim()) {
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
            }
          } catch (error) {
            if (hooks.signal.aborted || ctx.isUnstorable()) throw error;
          }
        }
        const merged = mergeStoryboardParts(
          blocks,
          planInput.maxTargets,
          planInput.existingTargets,
          parts
        );
        if (!merged.targets.length) {
          return {
            ok: false,
            outcome,
            refused: outcome.status === 'refused',
            inputBlocked,
          };
        }
        return {
          ok: true,
          storyboard: merged,
          partialRecovery: {
            reason,
            salvagedTargets: partial.targets.length,
            ...(continuedTargetsCount ? { continuedTargets: continuedTargetsCount } : {}),
            ...(partial.interruptedTarget || continuedTargetsCount ? { splitFallback: true } : {}),
            ...(continuedTargetsCount && splitModel.id !== activeModel.id
              ? { fallbackModel: splitModel.modelId }
              : {}),
          },
        };
      }
      if (canSplitFallback) {
        const splitModel = resolveSplitModel(activeModel);
        if (!blockedSplitModelIds.has(splitModel.id)) {
          hooks.signal.throwIfAborted();
          const splitRequest = storyboardRequest(
            splitModel,
            context,
            source,
            { ...planInput, generator: input.generator, promptMode, omitPrompts: true },
            lowEffortGenerationFromModel(splitModel, splitModel.connection.protocol)
          );
          const splitOutcome = await ctx.executeIllustrationText(
            splitModel,
            splitRequest,
            undefined,
            {
              disableTools: true,
            }
          );
          let splitBoard: IllustrationStoryboard;
          if (splitOutcome.kind === 'completed') {
            splitBoard = parseStoryboard(
              splitOutcome.text,
              blocks,
              planInput.maxTargets,
              promptMode,
              allowSkip,
              planInput.existingTargets,
              undefined,
              planInput.minTargets,
              { novelaiModel, allowPromptless: true }
            );
          } else {
            const splitPartial = parsePartialStoryboard(
              splitOutcome.text,
              blocks,
              planInput.maxTargets,
              promptMode,
              planInput.existingTargets,
              undefined,
              { novelaiModel }
            );
            if (!splitPartial.targets.length) {
              markBlockedSplitModel(splitModel.id);
              return {
                ok: false,
                outcome: splitOutcome,
                refused: outcome.status === 'refused' || splitOutcome.status === 'refused',
                inputBlocked:
                  inputBlocked || INPUT_BLOCK_REFUSALS.has(splitOutcome.refusalReason ?? ''),
                splitAttemptedModelId: splitModel.id,
              };
            }
            splitBoard = {
              heroIndex: splitPartial.heroIndex,
              targets: splitPartial.targets,
              ...(splitPartial.visualCanon?.length
                ? { visualCanon: splitPartial.visualCanon }
                : {}),
            };
          }
          return {
            ok: true,
            storyboard: splitBoard,
            partialRecovery: {
              reason,
              salvagedTargets: 0,
              continuedTargets: splitBoard.targets.length,
              splitFallback: true,
              ...(splitModel.id !== activeModel.id ? { fallbackModel: splitModel.modelId } : {}),
            },
          };
        }
      }
      return {
        ok: false,
        outcome,
        refused: outcome.status === 'refused',
        inputBlocked,
      };
    };

    const refusalFallback =
      input.refusalFallbackModel && input.refusalFallbackModel.id !== model.id
        ? input.refusalFallbackModel
        : undefined;
    const resumeFromRefusalFallback =
      diagnostic.partialRecovery?.refusalFallback === true && refusalFallback !== undefined;
    if (resumeFromRefusalFallback) {
      hooks.signal.throwIfAborted();
      markBlockedSplitModel(model.id);
      const primaryReason = diagnostic.partialRecovery!.reason;
      const second = await planWithModel(refusalFallback);
      if (!second.ok) ctx.throwInterrupted(second.outcome);
      storyboard = second.storyboard;
      diagnostic.partialRecovery = {
        ...(second.partialRecovery ?? { reason: primaryReason }),
        refusalFallback: true,
        fallbackModel: second.partialRecovery?.fallbackModel ?? refusalFallback.modelId,
      };
      delete diagnostic.refusalReason;
      delete diagnostic.refusedModelIds;
    } else {
      const first = await planWithModel(model);
      if (first.ok) {
        storyboard = first.storyboard;
        if (first.partialRecovery) {
          diagnostic.partialRecovery = first.partialRecovery;
          delete diagnostic.refusalReason;
        }
        delete diagnostic.refusedModelIds;
      } else {
        const alreadyFailedOnFallback =
          refusalFallback !== undefined &&
          (first.splitAttemptedModelId === refusalFallback.id ||
            blockedSplitModelIds.has(refusalFallback.id));
        if (first.refused && refusalFallback && !alreadyFailedOnFallback) {
          hooks.signal.throwIfAborted();
          const primaryReason = first.outcome.refusalReason ?? first.outcome.status.toUpperCase();
          diagnostic.partialRecovery = {
            reason: primaryReason,
            refusalFallback: true,
            fallbackModel: refusalFallback.modelId,
          };
          const second = await planWithModel(refusalFallback);
          if (!second.ok) ctx.throwInterrupted(second.outcome);
          storyboard = second.storyboard;
          diagnostic.partialRecovery = {
            ...(second.partialRecovery ?? { reason: primaryReason }),
            refusalFallback: true,
            fallbackModel: second.partialRecovery?.fallbackModel ?? refusalFallback.modelId,
          };
          delete diagnostic.refusalReason;
          delete diagnostic.refusedModelIds;
        } else {
          ctx.throwInterrupted(first.outcome);
        }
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

export async function runPlacementTask(
  ctx: IllustrationRunnerContext,
  context: IllustrationScene
): Promise<IllustrationOutcome> {
  const { store, job, source, owner, input, diagnostic, hooks, judgment } = ctx;
  if (!input.placement) throw new IllustrationError('ILLUSTRATION_PLACEMENT_INVALID');
  diagnostic.stage = 'placement';
  ctx.stopIfUnstorable();
  await ctx.progress();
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
      onAttemptStart: ctx.recordAttempt,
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
          generationWithDefaultAutomaticCache(model, model.connection.protocol)
        );
        try {
          afterByTarget = parseIllustrationPlacement(
            await ctx.textRequest(model, request),
            input.placement.targets.map((target) => target.id),
            blocks
          );
        } catch (error) {
          if (hooks.signal.aborted || ctx.isUnstorable()) throw error;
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
