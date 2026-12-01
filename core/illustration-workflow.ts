import type { Json } from './transport.js';
import { IllustrationError } from './illustration-errors.js';

export type ComfyWorkflowNode = {
  class_type: string;
  inputs: Record<string, Json>;
  [key: string]: Json;
};
export type ComfyWorkflow = Record<string, ComfyWorkflowNode>;
export const COMFY_PLACEHOLDERS = {
  prompt: '{{prompt}}',
  promptAnima: '{{prompt_anima}}',
  promptIlxl: '{{prompt_ilxl}}',
  tags: '{{tags}}',
  natural: '{{natural}}',
  negative: '{{negative}}',
  negativeIlxl: '{{negative_ilxl}}',
  risuPrompt: '{{risu_prompt}}',
  risuNeg: '{{risu_neg}}',
  seed: '{{seed}}',
  seed2: '{{seed_2}}',
  width: '{{width}}',
  height: '{{height}}',
  refCharacter: '{{ref_character}}',
  refStyle: '{{ref_style}}',
  refOutfit: '{{ref_outfit}}',
  initImage: '{{init_image}}',
  denoise: '{{denoise}}',
} as const;
const PROMPT_PLACEHOLDER_MARKERS = [
  COMFY_PLACEHOLDERS.prompt,
  COMFY_PLACEHOLDERS.promptAnima,
  COMFY_PLACEHOLDERS.promptIlxl,
  COMFY_PLACEHOLDERS.tags,
  COMFY_PLACEHOLDERS.natural,
  COMFY_PLACEHOLDERS.risuPrompt,
] as const;
const PLACEHOLDER_REGEX =
  /\{\{(?:prompt|prompt_anima|prompt_ilxl|tags|natural|negative|negative_ilxl|risu_prompt|risu_neg|seed|seed_2|width|height|ref_character(?:_[1-8])?|ref_style|ref_outfit|init_image|denoise)\}\}/gu;
const isRecord = (value: unknown): value is Record<string, Json> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function mapInputStrings(value: Json, visit: (input: string) => Json): Json {
  return typeof value === 'string'
    ? visit(value)
    : Array.isArray(value)
      ? value.map((item) => mapInputStrings(item, visit))
      : isRecord(value)
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, mapInputStrings(item, visit)])
          )
        : value;
}

export function detectComfyWorkflowPlaceholders(workflow: ComfyWorkflow): Set<string> {
  const found = new Set<string>();
  for (const node of Object.values(workflow)) {
    mapInputStrings(node.inputs, (input) => {
      for (const match of input.matchAll(PLACEHOLDER_REGEX)) {
        found.add(match[0]);
      }
      return input;
    });
  }
  return found;
}

export function parseComfyWorkflow(text: string): ComfyWorkflow {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/u, ''));
  } catch {
    throw new IllustrationError('COMFYUI_WORKFLOW_INVALID');
  }
  if (!isRecord(value) || !Object.keys(value).length)
    throw new IllustrationError('COMFYUI_WORKFLOW_INVALID');
  if (Array.isArray(value.nodes) || Array.isArray(value.links))
    throw new IllustrationError('COMFYUI_WORKFLOW_UI_FORMAT');
  for (const node of Object.values(value)) {
    if (!isRecord(node) || typeof node.class_type !== 'string' || !isRecord(node.inputs))
      throw new IllustrationError('COMFYUI_WORKFLOW_INVALID');
  }
  let hasPrompt = false;
  for (const node of Object.values(value) as ComfyWorkflowNode[])
    mapInputStrings(node.inputs, (input) => {
      hasPrompt ||= PROMPT_PLACEHOLDER_MARKERS.some((marker) => input.includes(marker));
      return input;
    });
  if (!hasPrompt) throw new IllustrationError('COMFYUI_WORKFLOW_PROMPT_PLACEHOLDER_MISSING');
  return structuredClone(value) as ComfyWorkflow;
}
export function fillComfyWorkflow(
  workflow: ComfyWorkflow,
  values: {
    prompt: string;
    negativePrompt: string;
    seed: number;
    seed2?: number;
    width?: number;
    height?: number;
    refCharacter?: string;
    refCharacters?: readonly string[];
    refStyle?: string;
    refOutfit?: string;
    initImage?: string;
    denoise?: number;
  }
): ComfyWorkflow {
  if (!Number.isSafeInteger(values.seed) || values.seed < 0)
    throw new IllustrationError('COMFYUI_WORKFLOW_INVALID');
  const seed2 = values.seed2 ?? values.seed;
  if (!Number.isSafeInteger(seed2) || seed2 < 0)
    throw new IllustrationError('COMFYUI_WORKFLOW_INVALID');
  const numberedCharRefs: Record<string, string> = {};
  if (values.refCharacters?.length) {
    values.refCharacters.slice(0, 8).forEach((path, index) => {
      if (path) numberedCharRefs[`{{ref_character_${index + 1}}}`] = path;
    });
  } else if (values.refCharacter) {
    numberedCharRefs['{{ref_character_1}}'] = values.refCharacter;
  }
  const primaryCharRef = values.refCharacter ?? values.refCharacters?.[0];
  const replacements: Record<string, string> = {
    [COMFY_PLACEHOLDERS.prompt]: values.prompt,
    [COMFY_PLACEHOLDERS.risuPrompt]: values.prompt,
    [COMFY_PLACEHOLDERS.promptAnima]: values.prompt,
    [COMFY_PLACEHOLDERS.promptIlxl]: values.prompt,
    [COMFY_PLACEHOLDERS.tags]: values.prompt,
    [COMFY_PLACEHOLDERS.natural]: values.prompt,
    [COMFY_PLACEHOLDERS.negative]: values.negativePrompt,
    [COMFY_PLACEHOLDERS.risuNeg]: values.negativePrompt,
    [COMFY_PLACEHOLDERS.negativeIlxl]: values.negativePrompt,
    [COMFY_PLACEHOLDERS.seed]: String(values.seed),
    [COMFY_PLACEHOLDERS.seed2]: String(seed2),
    ...(values.width !== undefined ? { [COMFY_PLACEHOLDERS.width]: String(values.width) } : {}),
    ...(values.height !== undefined ? { [COMFY_PLACEHOLDERS.height]: String(values.height) } : {}),
    ...(primaryCharRef !== undefined ? { [COMFY_PLACEHOLDERS.refCharacter]: primaryCharRef } : {}),
    ...numberedCharRefs,
    ...(values.refStyle !== undefined ? { [COMFY_PLACEHOLDERS.refStyle]: values.refStyle } : {}),
    ...(values.refOutfit !== undefined ? { [COMFY_PLACEHOLDERS.refOutfit]: values.refOutfit } : {}),
    ...(values.initImage !== undefined ? { [COMFY_PLACEHOLDERS.initImage]: values.initImage } : {}),
    ...(values.denoise !== undefined
      ? { [COMFY_PLACEHOLDERS.denoise]: String(values.denoise) }
      : {}),
  };
  const replaceString = (input: string): Json => {
    if (input === COMFY_PLACEHOLDERS.seed) return values.seed;
    if (input === COMFY_PLACEHOLDERS.seed2) return seed2;
    if (input === COMFY_PLACEHOLDERS.width && values.width !== undefined) return values.width;
    if (input === COMFY_PLACEHOLDERS.height && values.height !== undefined) return values.height;
    if (input === COMFY_PLACEHOLDERS.denoise && values.denoise !== undefined) return values.denoise;
    return input.replace(PLACEHOLDER_REGEX, (marker) => replacements[marker] ?? marker);
  };
  return Object.fromEntries(
    Object.entries(structuredClone(workflow)).map(([id, node]) => [
      id,
      { ...node, inputs: mapInputStrings(node.inputs, replaceString) as Record<string, Json> },
    ])
  );
}
export function randomComfySeed(random: () => number = Math.random): number {
  return Math.floor(random() * 2_147_483_647);
}
