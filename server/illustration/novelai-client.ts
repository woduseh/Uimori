import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  parseRetryAfterMs,
  ProviderBodyLimitError,
  providerFetchOptions,
  readProviderBody,
  transportFailureCode,
} from '../../core/provider-fetch.js';
import {
  detectImageMime,
  isRetryableIllustrationCode,
  isValidIllustrationImage,
  IllustrationError,
  ILLUSTRATION_MAX_IMAGE_BYTES,
  type IllustrationImageMime,
} from '../../core/illustration.js';
import {
  novelAIEffectiveModel,
  novelAIIsMediumEffort,
  novelAIIsV5CharacterReferenceModel,
  novelAIReferenceCaption,
  novelAIVarietySigma,
  type NovelAIAccount,
  type NovelAICharacterPrompt,
  type NovelAIReferenceMode,
  type NovelAIRenderSettings,
} from '../../core/novelai-settings.js';
import { readCardZip } from '../risu/risu-card-zip.js';

// https://image.novelai.net/docs/doc.json (2026-11-20): image and account paths share this host
// and accept the Persistent API token as a Bearer credential.
export const NOVELAI_ORIGIN = 'https://image.novelai.net';
export const NOVELAI_TIERS = ['Paper', 'Tablet', 'Scroll', 'Opus'] as const;

export type NovelAIRequestOptions = {
  signal: AbortSignal;
  token: () => string | undefined | Promise<string | undefined>;
  seed?: number;
};
export type NovelAIImage = { mime: IllustrationImageMime; bytes: Buffer };
type EncodedNovelAIPayload = { contentType: string; body: string | Uint8Array<ArrayBuffer> };

const IMAGE_CACHE_KEY = randomBytes(32);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const PRECONNECT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

function statusCode(status: number): string {
  if (status === 401 || status === 403) return 'NOVELAI_UNAUTHORIZED';
  if (status === 402) return 'NOVELAI_ANLAS_INSUFFICIENT';
  if (status === 429) return 'NOVELAI_BUSY';
  return status >= 500 ? 'NOVELAI_RESULT_UNCERTAIN' : 'NOVELAI_REQUEST_REJECTED';
}
async function rejection(response: Response, signal: AbortSignal): Promise<IllustrationError> {
  let message: string | undefined;
  try {
    const body = JSON.parse((await readProviderBody(response, signal, 64_000)).toString('utf8'));
    if (object(body) && typeof body.message === 'string')
      message = Array.from(body.message.trim()).slice(0, 300).join('') || undefined;
  } catch {}
  const retryAfterMs =
    response.status === 429 ? parseRetryAfterMs(response.headers.get('retry-after'), 60_000) : null;
  const code = statusCode(response.status);
  return new IllustrationError(code, isRetryableIllustrationCode(code), {
    novelai: {
      httpStatus: response.status,
      ...(message ? { message } : {}),
      ...(retryAfterMs !== null && retryAfterMs > 0 ? { retryAfterMs } : {}),
    },
  });
}
async function send(
  path: string,
  options: NovelAIRequestOptions,
  payload?: EncodedNovelAIPayload
): Promise<Response> {
  options.signal.throwIfAborted();
  const token = await options.token();
  if (!token) throw new IllustrationError('NOVELAI_TOKEN_MISSING');
  options.signal.throwIfAborted();
  try {
    return await fetch(
      `${NOVELAI_ORIGIN}${path}`,
      providerFetchOptions({
        method: payload === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload === undefined ? {} : { 'content-type': payload.contentType }),
        },
        ...(payload === undefined ? {} : { body: payload.body }),
        signal: options.signal,
        redirect: 'error',
      })
    );
  } catch (error) {
    if (options.signal.aborted) throw error;
    const cause =
      error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
    const preconnect = PRECONNECT.includes(String(cause?.code ?? ''));
    const code =
      preconnect || payload === undefined ? 'NOVELAI_UNREACHABLE' : 'NOVELAI_RESULT_UNCERTAIN';
    throw new IllustrationError(code, isRetryableIllustrationCode(code), {
      novelai: { message: transportFailureCode(error) },
    });
  }
}

export async function novelAISubscription(options: NovelAIRequestOptions): Promise<NovelAIAccount> {
  const response = await send('/user/subscription', options);
  if (!response.ok) throw await rejection(response, options.signal);
  let body: unknown;
  try {
    body = JSON.parse((await readProviderBody(response, options.signal, 256_000)).toString('utf8'));
  } catch (error) {
    if (options.signal.aborted) throw error;
    throw new IllustrationError('NOVELAI_RESPONSE_INVALID');
  }
  if (!object(body)) throw new IllustrationError('NOVELAI_RESPONSE_INVALID');
  const count = (value: unknown) =>
    Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
  const steps = object(body.trainingStepsLeft) ? body.trainingStepsLeft : {};
  const subscription = count(steps.fixedTrainingStepsLeft);
  const purchased = count(steps.purchasedTrainingSteps);
  const usage = object(body.usage) ? body.usage : {};
  const percent = Number.isFinite(usage.percent) ? Number(usage.percent) : null;
  return {
    tier: Number.isInteger(body.tier) ? (NOVELAI_TIERS[Number(body.tier)] ?? null) : null,
    active: body.active === true,
    anlas:
      subscription === null && purchased === null
        ? null
        : { subscription: subscription ?? 0, purchased: purchased ?? 0 },
    usage:
      percent === null
        ? null
        : {
            percent: usage.isNegative === true ? -Math.abs(percent) : percent,
            secondsUntilNextPercent: count(usage.timeUntilNextPercent) ?? 0,
          },
  };
}

export type NovelAIReferenceInput = {
  image: Buffer;
  type: NovelAIReferenceMode;
  preferSameOutfit?: boolean;
  strength?: number;
  fidelity?: number;
};
export type NovelAIImageToImageInput = {
  image: Buffer;
  strength: number;
  noise?: number;
};
export type NovelAIPrompt = {
  prompt: string;
  negativePrompt: string;
  characters?: NovelAICharacterPrompt[];
  references?: NovelAIReferenceInput[];
  imageToImage?: NovelAIImageToImageInput;
};
// https://docs.novelai.net/en/image/multiplecharacters (2026-11-20): V4 and V4.5 place
// characters on a 5x5 grid; V5 positions freely, sent at 0.01 precision.
const GRID = [0.1, 0.3, 0.5, 0.7, 0.9];
// https://image.novelai.net/docs/doc.json (2026-11-20): director_reference_strength_values
// takes values from 0 to 1 on V4.5 and 0 to 5 on V5.
const DEFAULT_REFERENCE_STRENGTH = 0.6;
function center(model: string, value: number): number {
  if (model.startsWith('nai-diffusion-5'))
    return Math.round(Math.min(0.9, Math.max(0.1, value)) * 100) / 100;
  return GRID.reduce((best, step) =>
    Math.abs(step - value) < Math.abs(best - value) ? step : best
  );
}
function captions(
  model: string,
  characters: NovelAICharacterPrompt[],
  text: 'prompt' | 'negativePrompt',
  useCoords: boolean,
  clearText = false
) {
  return characters.map((character) => ({
    char_caption: clearText ? '' : character[text],
    centers: [
      character.position && character.position !== 'auto'
        ? { x: center(model, character.position.x), y: center(model, character.position.y) }
        : useCoords
          ? { x: 0, y: 0 }
          : { x: 0.5, y: 0.5 },
    ],
  }));
}
function clampStrength(value: number | undefined, isV5: boolean): number {
  const numeric =
    typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_REFERENCE_STRENGTH;
  return Math.round(Math.min(isV5 ? 5 : 1, Math.max(0, numeric)) * 100) / 100;
}
function clampFidelity(value: number | undefined): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : 1;
  return Math.round(Math.min(1, Math.max(0, numeric)) * 100) / 100;
}

export function novelAIImageRequest(
  settings: NovelAIRenderSettings,
  prompt: NovelAIPrompt,
  seed: number,
  extraNoiseSeed = seed
) {
  const characters = prompt.characters ?? [];
  const references = prompt.references ?? [];
  const mediumEffort = novelAIIsMediumEffort(settings);
  const model = novelAIEffectiveModel(settings);
  const isV5 = novelAIIsV5CharacterReferenceModel(model);
  const useCoords =
    characters.length > 0 &&
    characters.some((character) => character.position && character.position !== 'auto');

  const parameters: Record<string, unknown> = {
    params_version: mediumEffort ? 4 : 3,
    width: settings.width,
    height: settings.height,
    scale: settings.scale,
    sampler: mediumEffort ? 'k_euler_ancestral' : settings.sampler,
    steps: mediumEffort ? 14 : settings.steps,
    seed,
    extra_noise_seed: extraNoiseSeed,
    n_samples: 1,
    noise_schedule: settings.noiseSchedule,
    dynamic_thresholding: false,
    controlnet_strength: 1,
    legacy: false,
    add_original_image: false,
    prefer_brownian: true,
    deliberate_euler_ancestral_bug: false,
    negative_prompt: mediumEffort ? '' : prompt.negativePrompt,
    v4_prompt: {
      caption: {
        base_caption: prompt.prompt,
        char_captions: captions(model, characters, 'prompt', useCoords),
      },
      use_coords: useCoords,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: {
        base_caption: mediumEffort ? '' : prompt.negativePrompt,
        char_captions: captions(model, characters, 'negativePrompt', useCoords, mediumEffort),
      },
      legacy_uc: false,
    },
  };

  if (mediumEffort) {
    parameters.ucPreset = 0;
    parameters.ucPresetId = 'heavy';
    parameters.qualityPresetId = 'standard';
    parameters.tag_hint_qt = 1;
    parameters.tag_hint_uc_preset = 2;
    parameters.normalize_reference_strength_multiple = true;
    parameters.straight_alpha = true;
    parameters.image_format = 'png';
    parameters.inpaintImg2ImgStrength = 1;
  } else {
    parameters.ucPreset = settings.ucPreset;
    parameters.qualityToggle = settings.qualityToggle;
    parameters.cfg_rescale = settings.cfgRescale;
    if (settings.varietyPlus && !(references.length && !isV5)) {
      parameters.skip_cfg_above_sigma = novelAIVarietySigma(settings.width, settings.height);
    }
  }

  if (references.length) {
    parameters.director_reference_images = references.map((ref) => ref.image.toString('base64'));
    parameters.director_reference_descriptions = references.map((ref) => ({
      caption: {
        base_caption: novelAIReferenceCaption(ref.type, {
          isV5,
          preferSameOutfit: ref.preferSameOutfit,
        }),
        char_captions: [],
      },
      legacy_uc: false,
    }));
    parameters.director_reference_information_extracted = references.map(() => 1);
    parameters.director_reference_strength_values = references.map((ref) =>
      clampStrength(ref.strength, isV5)
    );
    parameters.director_reference_secondary_strength_values = references.map((ref) =>
      isV5 ? 0 : Math.round((1 - clampFidelity(ref.fidelity)) * 100) / 100
    );
    if (!isV5) {
      parameters.inpaintImg2ImgStrength = 1;
      parameters.normalize_reference_strength_multiple = true;
    }
  }

  const imageToImage = prompt.imageToImage;
  if (imageToImage) {
    parameters.image = imageToImage.image.toString('base64');
    parameters.strength =
      Math.round(Math.min(0.99, Math.max(0.01, imageToImage.strength)) * 100) / 100;
    parameters.noise = Math.round(Math.min(0.99, Math.max(0, imageToImage.noise ?? 0)) * 100) / 100;
  }

  return {
    input: prompt.prompt,
    model,
    action: imageToImage ? 'img2img' : 'generate',
    parameters,
  };
}

function imagesFrom(bytes: Buffer): NovelAIImage[] {
  const direct = detectImageMime(bytes);
  if (direct) return isValidIllustrationImage(bytes, direct) ? [{ mime: direct, bytes }] : [];
  let members: Map<string, () => Buffer>;
  try {
    members = readCardZip(bytes.length, (offset, length) =>
      bytes.subarray(offset, offset + length)
    );
  } catch {
    throw new IllustrationError('NOVELAI_RESPONSE_INVALID');
  }
  const images: NovelAIImage[] = [];
  for (const [name, read] of [...members].sort(([a], [b]) => a.localeCompare(b))) {
    if (!/\.(png|webp|jpe?g)$/iu.test(name)) continue;
    let image: Buffer;
    try {
      image = read();
    } catch {
      throw new IllustrationError('NOVELAI_RESPONSE_INVALID');
    }
    const mime = detectImageMime(image);
    if (isValidIllustrationImage(image, mime)) images.push({ mime, bytes: image });
  }
  return images;
}

export function encodeNovelAIImageRequest(
  settings: NovelAIRenderSettings,
  prompt: NovelAIPrompt,
  seed: number,
  extraNoiseSeed: number
): EncodedNovelAIPayload {
  const requestBody = novelAIImageRequest(settings, prompt, seed, extraNoiseSeed);
  const references = prompt.references ?? [];
  const effectiveModel = novelAIEffectiveModel(settings);
  if (!references.length || !novelAIIsV5CharacterReferenceModel(effectiveModel)) {
    return { contentType: 'application/json', body: JSON.stringify(requestBody) };
  }
  const { director_reference_images: _unused, ...restParameters } = requestBody.parameters;
  const parts: { name: string; contentType: string; bytes: Buffer }[] = [];
  if (prompt.imageToImage) {
    const imgB64 = prompt.imageToImage.image.toString('base64');
    restParameters.image_cache_secret_key = createHmac('sha256', IMAGE_CACHE_KEY)
      .update(imgB64, 'utf8')
      .digest('hex');
    restParameters.image = 'image';
    parts.push({ name: 'image', contentType: 'image/png', bytes: prompt.imageToImage.image });
  }
  const cached = references.map((ref, index) => {
    const partName = `director_ref_${index}`;
    const encoded = ref.image.toString('base64');
    const cacheSecretKey = createHmac('sha256', IMAGE_CACHE_KEY)
      .update(encoded, 'utf8')
      .digest('hex');
    parts.push({ name: partName, contentType: 'image/png', bytes: ref.image });
    return { cache_secret_key: cacheSecretKey, data: partName };
  });
  const multipartRequest = {
    ...requestBody,
    parameters: {
      ...restParameters,
      director_reference_images_cached: cached,
    },
  };
  parts.push({
    name: 'request',
    contentType: 'application/json',
    bytes: Buffer.from(JSON.stringify(multipartRequest), 'utf8'),
  });
  const boundary = `----uimori-nai-${randomUUID().replace(/-/gu, '')}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="blob"\r\nContent-Type: ${part.contentType}\r\n\r\n`,
        'utf8'
      ),
      part.bytes,
      Buffer.from('\r\n', 'utf8')
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: new Uint8Array(Buffer.concat(chunks)),
  };
}

// https://image.novelai.net/docs/doc.json (2026-11-20): POST /ai/generate-image responds with
// the images (image, index, seed) and no job id, and no route looks a generation up later.
export async function generateWithNovelAI(
  settings: NovelAIRenderSettings,
  prompt: NovelAIPrompt,
  options: NovelAIRequestOptions
): Promise<{ images: NovelAIImage[]; seed: number }> {
  const seed =
    typeof options.seed === 'number' &&
    Number.isSafeInteger(options.seed) &&
    options.seed >= 0 &&
    options.seed <= 4_294_967_295
      ? options.seed
      : randomInt(0, 4_294_967_295);
  const extraNoiseSeed = seed;
  const deadline = AbortSignal.timeout(settings.timeoutMs);
  const execution = { ...options, signal: AbortSignal.any([options.signal, deadline]) };
  try {
    const response = await send(
      '/ai/generate-image',
      execution,
      encodeNovelAIImageRequest(settings, prompt, seed, extraNoiseSeed)
    );
    if (!response.ok) throw await rejection(response, execution.signal);
    let bytes: Buffer;
    try {
      bytes = await readProviderBody(response, execution.signal, ILLUSTRATION_MAX_IMAGE_BYTES);
    } catch (error) {
      if (error instanceof ProviderBodyLimitError)
        throw new IllustrationError('NOVELAI_RESPONSE_INVALID');
      throw error;
    }
    const images = imagesFrom(bytes);
    if (!images.length) throw new IllustrationError('NOVELAI_IMAGE_INVALID');
    return { images: images.slice(0, 1), seed };
  } catch (error) {
    if (options.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    if (deadline.aborted) throw new IllustrationError('NOVELAI_RESULT_UNCERTAIN');
    if (error instanceof IllustrationError) throw error;
    throw new IllustrationError('NOVELAI_RESULT_UNCERTAIN');
  }
}
