import type { BgmMoodBrief, BgmTrack, BgmVocalMode } from '../../core/bgm.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  generationFromModel,
  modelCapability,
  PROTOCOL_OPTION_VALUES,
  protocolOptionKeys,
  validateModelOptions,
} from '../../core/model-capabilities.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import type { Connection, ModelPreset } from '../../core/product.js';
import { textHeadTailTokenExcerpt, textTokenExcerpt } from '../../core/text-tokens.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import type { ProviderRequest } from '../../core/transport.js';

export const BGM_SCENE_TOKENS = {
  latestScene: 2_000,
  previousScene: 700,
  userRequest: 400,
} as const;

export function bgmModelRequest(
  model: ModelPreset,
  connection: Connection,
  input: { contract: string; task: string; maxOutputTokens?: number }
): ProviderRequest {
  const generation = generationFromModel(model);
  const keys = protocolOptionKeys(connection.protocol);
  if (keys.includes('cacheMode')) {
    generation.cacheMode = 'disabled';
    delete generation.cacheTtl;
  }
  const capability = modelCapability(connection.protocol, model.modelId);
  const lowest = <T extends string>(supported: readonly T[] | undefined, order: readonly T[]) =>
    order.find((value) => supported?.includes(value));
  const thinkingLevel = lowest(capability?.thinkingLevels, PROTOCOL_OPTION_VALUES.thinkingLevel);
  if (thinkingLevel && keys.includes('thinkingLevel')) generation.thinkingLevel = thinkingLevel;
  const reasoningEffort = lowest(
    capability?.reasoningEfforts,
    PROTOCOL_OPTION_VALUES.reasoningEffort
  );
  if (reasoningEffort && keys.includes('reasoningEffort'))
    generation.reasoningEffort = reasoningEffort;
  const outputEffort = lowest(capability?.outputEfforts, PROTOCOL_OPTION_VALUES.outputEffort);
  if (outputEffort && keys.includes('outputEffort')) generation.outputEffort = outputEffort;

  const cap = input.maxOutputTokens ?? 1_024;
  if (typeof generation.maxOutputTokens === 'number') {
    generation.maxOutputTokens = Math.min(generation.maxOutputTokens, cap);
  }
  validateModelOptions(generation, connection.protocol);
  return {
    role: 'bgm',
    modelId: model.modelId,
    pricingSnapshot: resolveModelPricing(
      model.executionMode === 'batch' ? { ...model, executionMode: 'realtime' } : model,
      connection
    ),
    ...(model.providerOptions !== undefined
      ? { providerOptions: structuredClone(model.providerOptions) }
      : {}),
    generation,
    contextBudget: contextBudgetForModel({
      ...model,
      connection,
      tokenizer: resolveTokenizerProfile({ ...model, connection }),
    }),
    stable: { contract: input.contract, tools: [] },
    input: { task: input.task, controls: {} },
  };
}

export type BgmSceneSnippet = {
  request?: string | null;
  text: string;
};

export function buildBgmDirectorPrompt(input: {
  scenes: readonly BgmSceneSnippet[];
  currentTrack: BgmTrack | null;
  currentMood: string | null;
  currentReason: string | null;
  turnsSinceChange: number;
  minTurnsBetweenAutoChanges: number;
  vocalMode: BgmVocalMode;
  force: boolean;
}): { contract: string; task: string } {
  const vocalRule =
    input.vocalMode === 'instrumental'
      ? 'Prefer instrumental / non-vocal BGM (OST, piano, ambient, orchestral, lo-fi) so vocals do not distract from reading.'
      : 'Instrumental BGM is usually best, but vocals are allowed when a lyrical song clearly fits the scene.';
  const keepRule = input.force
    ? 'The user manually requested a fresh BGM recommendation right now. Return action="change" (or "silence" only if silence is clearly essential) and pick a fresh direction if a track is already playing.'
    : input.currentTrack
      ? `A BGM track is already playing (maintained for ${input.turnsSinceChange} turn(s), minimum recommended gap before switching is ${input.minTurnsBetweenAutoChanges} turn(s)). Prefer action="keep" unless the setting, emotional arc, or dramatic tension has genuinely shifted enough to warrant a new track.`
      : 'No BGM track is playing yet. Return action="change" to pick a fitting initial BGM (or "silence" only if complete silence is dramatically required).';

  const contract = [
    'You are the Scene BGM Music Director for an interactive Korean story/chat app.',
    'Analyze the recent story passage and decide whether to keep the current BGM, change to a new mood, or go silent.',
    keepRule,
    vocalRule,
    'Return ONLY a single valid JSON object (no markdown fences, no commentary) with this schema:',
    '- If keeping current music: {"action":"keep","reason":"짧은 한국어 이유"}',
    '- If silence fits best: {"action":"silence","reason":"짧은 한국어 이유"}',
    '- If changing music: {',
    '    "action": "change",',
    '    "mood": "2-4 evocative mood keywords in Korean or English",',
    '    "reason": "현재 장면과 분위기에 대한 자연스러운 한국어 한 줄 설명 (20~55자)",',
    '    "genre": "concise English musical style (e.g. solo piano, dark orchestral, melancholic lo-fi, acoustic folk)",',
    '    "tempo": "slow" | "medium" | "fast",',
    '    "vocal": "instrumental" | "any",',
    '    "jamendoTags": ["2 to 4 lowercase English single-word tags suitable for Jamendo catalog, e.g. piano, ambient, melancholic, cinematic, dark, orchestral, jazz, acoustic, electronic, suspense"],',
    '    "youtubeQueries": ["1 or 2 clean English search queries for YouTube BGM/OST tracks, e.g. quiet rainy night solo piano ost instrumental, tense mystery dark strings bgm instrumental. Never invent specific fake URLs or video IDs."]',
    '  }',
  ].join('\n');

  const recentScenes = input.scenes.slice(-3).map((scene, index, arr) => {
    const isLatest = index === arr.length - 1;
    const textBudget = isLatest ? BGM_SCENE_TOKENS.latestScene : BGM_SCENE_TOKENS.previousScene;
    return {
      order: index + 1,
      ...(scene.request?.trim()
        ? {
            userPrompt: textTokenExcerpt(scene.request, BGM_SCENE_TOKENS.userRequest, {
              marker: '…',
            }).text,
          }
        : {}),
      passage: textHeadTailTokenExcerpt(scene.text, textBudget, {
        marker: '\n[…]\n',
      }).text,
    };
  });

  const task = JSON.stringify({
    forceFreshPick: input.force,
    currentBgm: input.currentTrack
      ? {
          title: input.currentTrack.title,
          artist: input.currentTrack.artist,
          provider: input.currentTrack.provider,
          mood: input.currentMood,
          reason: input.currentReason,
          turnsSinceChange: input.turnsSinceChange,
        }
      : null,
    recentScenes,
  });

  return { contract, task };
}

export function buildBgmRerankPrompt(input: {
  brief: BgmMoodBrief;
  candidates: readonly BgmTrack[];
  latestPassage: string;
}): { contract: string; task: string } {
  const contract = [
    'You are the final selector for Scene BGM.',
    'Given the scene excerpt, target mood brief, and a list of REAL fetched music candidates, rank the best fitting candidates for reading immersion.',
    'Avoid noisy, comedic, mismatched, or distracting tracks. Prefer atmospheric, well-paced tracks matching the target genre/tempo/mood.',
    'Return ONLY a single valid JSON object:',
    '{"rankedIndices":[0,2,1,...],"reason":"선택한 1순위 곡이 지금 장면에 어울리는 자연스러운 한국어 한 줄 설명 (20~55자)"}',
  ].join('\n');

  const task = JSON.stringify({
    targetBrief: {
      mood: input.brief.mood,
      genre: input.brief.genre,
      tempo: input.brief.tempo,
      vocal: input.brief.vocal,
      initialReason: input.brief.reason,
    },
    sceneExcerpt: textHeadTailTokenExcerpt(input.latestPassage, 900, { marker: '\n[…]\n' }).text,
    candidates: input.candidates.map((track, index) => ({
      index,
      provider: track.provider,
      title: track.title,
      artist: track.artist,
      durationSec: track.durationSec,
      tags: track.tags?.slice(0, 6) ?? [],
    })),
  });

  return { contract, task };
}
