import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  CODEX_ILLUSTRATION_OUTPUT_SCHEMA,
  CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS,
  codexPreparedIllustrationText,
  codexRefineIllustrationInstructions,
  COMFY_PLACEHOLDERS,
  detectComfyWorkflowPlaceholders,
  fillComfyWorkflow,
  IllustrationError,
  isRetryableIllustrationCode,
  parseCodexIllustrationCaption,
  parseComfyWorkflow,
  randomComfySeed,
  resolveIllustrationAspectSize,
  selectNovelAIReferences,
  type IllustrationScene,
} from '../../core/illustration.js';
import { novelAIEffectiveModel } from '../../core/novelai-settings.js';
import { generateWithComfyUI, uploadComfyUIImage } from './comfyui-client.js';
import { loadIllustrationReference } from './illustration-settings.js';
import type { GeneratedIllustration } from './illustrations.js';
import {
  encodePngForImg2Img,
  novelAIReferenceImage,
  resizeIllustrationReference,
} from './image-processing.js';
import { readImage } from './image-storage.js';
import { generateWithNovelAI, type NovelAIReferenceInput } from './novelai-client.js';
import {
  authorizedConnection,
  type IllustrationRunnerContext,
  type LabeledIllustrationReference,
} from './runner-context.js';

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

export type LoadedIllustrationReference = {
  role: LabeledIllustrationReference['role'];
  label: string;
  mime: string;
  bytes: Buffer;
  crop?: LabeledIllustrationReference['crop'];
};

export async function runFixtureBackend(
  ctx: IllustrationRunnerContext
): Promise<GeneratedIllustration[]> {
  const { job, source, input, diagnostic, hooks } = ctx;
  if (!hooks.allowFixture || !input.fixture)
    throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
  diagnostic.stage = 'generate';
  await ctx.progress();
  await sleep(input.fixture.delayMs, hooks.signal);
  if (job.attempt <= input.fixture.failures) throw new IllustrationError('FIXTURE_FAILURE', true);
  return [
    {
      mime: 'image/png',
      bytes: FIXTURE_PNG,
      caption: `모의 삽화: 시도 ${job.attempt}`,
      prompt: `fixture:${source.hash.slice(0, 12)}`,
    },
  ];
}

export async function runCodexBackend(
  ctx: IllustrationRunnerContext,
  context: IllustrationScene,
  references: LoadedIllustrationReference[]
): Promise<GeneratedIllustration[]> {
  const { input, diagnostic, hooks } = ctx;
  if (!input.codex || !hooks.generateCodexImage)
    throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
  if (!input.codex.promptModel) throw new IllustrationError('ILLUSTRATION_PROMPT_MODEL_REQUIRED');
  const model = input.codex.model;
  const preparedPrompt = await ctx.preparePrompt(input.codex.promptModel, context);
  if (preparedPrompt.kind === 'skip') {
    diagnostic.skipped = preparedPrompt.reason;
    return [];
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
  await ctx.progress();
  const { result, caption } = await ctx.runInGenerator(async () => {
    const value = await ctx.attempt(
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
  const renderedCaption = caption.unavailable || caption.skipped !== null ? '' : caption.caption;
  diagnostic.compiled = {
    generator: 'codex',
    directingMode: input.directingMode ?? 'standard',
    model: model.modelId,
    prompt: result.revisedPrompt || draft.prompt,
    negativePrompt: draft.negativePrompt,
    ...(imageReferences.length ? { references: imageReferences.length } : {}),
    ...(input.reroll?.reusePrompt ? { reusedPrompt: true } : {}),
  };
  return result.images.map((image) => ({
    mime: image.mime,
    bytes: image.bytes,
    caption: (refinePrompt && renderedCaption) || draft.caption,
    prompt: draft.prompt,
    ...(result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {}),
  }));
}

export async function runComfyUIBackend(
  ctx: IllustrationRunnerContext,
  context: IllustrationScene
): Promise<GeneratedIllustration[]> {
  const { store, input, diagnostic, hooks } = ctx;
  if (!input.comfyui) throw new IllustrationError('ILLUSTRATION_GENERATOR_UNCONFIGURED');
  const comfyui = input.comfyui;
  const workflow = parseComfyWorkflow(comfyui.workflow);
  const model = comfyui.promptModel;
  const connection = await authorizedConnection(hooks, model);
  const plan = await ctx.preparePrompt(model, context, connection);
  if (plan.kind === 'skip') {
    diagnostic.skipped = plan.reason;
    return [];
  }
  const prompt = plan.prompt;
  diagnostic.stage = 'generate';
  await ctx.progress();
  const comfyConnection = {
    baseUrl: comfyui.baseUrl,
    authorizationEnv: comfyui.authorizationEnv,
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
    const ref = comfyui.references?.find((item) => item.role === role);
    return ref ? uploadReference(ref, role) : undefined;
  };
  const numberedCharIndices = [...placeholders]
    .map((marker) => /^\{\{ref_character_([1-8])\}\}$/u.exec(marker)?.[1])
    .filter((n): n is string => !!n)
    .map(Number)
    .sort((a, b) => a - b);
  const charRefsList = (comfyui.references ?? []).filter((item) => item.role === 'character');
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
    (placeholders.has(COMFY_PLACEHOLDERS.refCharacter) ? await uploadRole('character') : undefined);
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
    (refCharacters.length || (refCharacter ? 1 : 0)) + (refStyle ? 1 : 0) + (refOutfit ? 1 : 0);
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
    : comfyui.aspectMode === 'auto' && effectiveAspect
      ? resolveIllustrationAspectSize(effectiveAspect, comfyui.aspectMode, comfyui.allowedAspects, {
          width: 832,
          height: 1216,
        })
      : wantsDimensions
        ? resolveIllustrationAspectSize(
            comfyui.aspectMode === 'auto' ? comfyui.allowedAspects?.[0] : undefined,
            comfyui.aspectMode,
            comfyui.allowedAspects,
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
  const rendered = await ctx.runInGenerator(() =>
    generateWithComfyUI(comfyConnection, filled, {
      signal: hooks.signal,
      resolveCredential: hooks.resolveComfyCredential,
      timeoutMs: comfyui.timeoutMs,
      pollIntervalMs: comfyui.pollIntervalMs,
      cancelRemoteOnAbort: hooks.cancelRemoteOnAbort,
      onSubmitting: async () => {
        diagnostic.comfyui = { submission: 'uncertain' };
        await ctx.progress();
      },
      onSubmitted: async (promptId) => {
        diagnostic.comfyui = { ...diagnostic.comfyui, promptId, submission: 'accepted' };
        await ctx.progress();
      },
    })
  );
  diagnostic.comfyui = { ...diagnostic.comfyui, submission: 'finished' };
  return rendered.images.map((image) => ({
    mime: image.mime,
    bytes: image.bytes,
    caption: prompt.caption,
    prompt: prompt.prompt,
  }));
}

export async function runNovelAIBackend(
  ctx: IllustrationRunnerContext,
  context: IllustrationScene,
  labeledReferences: LabeledIllustrationReference[]
): Promise<GeneratedIllustration[]> {
  const { store, input, diagnostic, hooks, personaTitle } = ctx;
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
  const plan = await ctx.preparePrompt(promptModel, context, connection);
  if (plan.kind === 'skip') {
    diagnostic.skipped = plan.reason;
    return [];
  }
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
  await ctx.progress();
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
      ...(input.reroll.img2img.noise !== undefined ? { noise: input.reroll.img2img.noise } : {}),
    };
  }
  const rendered = await ctx.runInGenerator(() =>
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
  return rendered.images.map((image) => ({
    mime: image.mime,
    bytes: image.bytes,
    caption: prompt.caption,
    prompt: prompt.prompt,
  }));
}
