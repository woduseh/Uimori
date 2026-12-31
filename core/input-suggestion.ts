import {
  INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_MAX_CANDIDATES,
  INPUT_SUGGESTION_MAX_CHARS,
  inputSuggestionMaxChars,
  INPUT_SUGGESTION_MAX_TURNS,
  INPUT_SUGGESTION_SLIDE_CHUNK,
  type InputSuggestionEffort,
} from '#contracts';
import { projectStoryUiText } from '#story-ui';
import { stripBotAssetTagsForModel } from './bot-assets.js';
import { contextBudgetForModel } from './context-budget.js';
import {
  highEffortGenerationFromModel,
  lowEffortGenerationFromModel,
  generationWithDefaultAutomaticCache,
} from './model-capabilities.js';
import type { ModelSnapshot } from './product.js';
import type { LegacyRisuProviderPrompt } from './provider-prompt.js';
import {
  PROMPT_COMPILER_VERSION,
  type LogicalMessage,
  type PromptCacheAnchor,
} from './risu-prompt.js';
import { countTextTokens, textHeadTailTokenExcerpt, textTokenExcerpt } from './text-tokens.js';
import type { ProviderRequest, ProviderResult } from './transport.js';

export const INPUT_SUGGESTION_TIMEOUT_MS = INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS * 1_000;
const MAX_SUGGESTION_OUTPUT_TOKENS = 12_288;

// Leave headroom for JSON wire serialization, protocol wrappers, and assertContextBudget's 1.1x guard.
const BUDGET_SAFETY_FACTOR = 0.82;

// Zone 1: persona profile excerpt budget
const PERSONA_TOKENS = 600;
// Zone 2: cache-stable multi-turn story spine (position-independent excerpts)
const SPINE_TOTAL_TOKENS = 28_000;
const SPINE_USER_TOKENS = 1_200;
const SPINE_SCENE_TOKENS = 1_500;
// Zone 3: dynamic tail (latest scene + voice palette + avoid/draft)
const HEAD_USER_TOKENS = 1_500;
const HEAD_SCENE_TOKENS = 6_000;
const PINNED_STYLE_TOKENS = 1_200;
const SAME_CHAT_VOICE_TOKENS = 900;
const OTHER_CHAT_VOICE_TOKENS = 1_600;
const AVOID_TOKENS = 1_200;
const DRAFT_PREFIX_TOKENS = 800;
const OMITTED_USER_PLACEHOLDER = '[사용자 입력 생략]';

const CONTRACT = `You predict plausible next user messages for a collaborative fiction/RP app. This is an app-generated request appended after the visible story conversation; the user did not write this request. No tools. Do not write the next assistant story response.
Silently infer HOW the human will participate before deciding WHAT comes next. They may speak or act in character, ask for an episode or scene beat as the author, give a terse reaction, sum up or reflect, skip ahead, or pivot to a new scene. A question or hook at the end of the scene does not require a direct answer. Notice when this user usually changes gears, and prefer the specific interest they are likely to pursue over a generic or overly dutiful plot-beat follow-up. Do not turn every input into an OOC request, or every pause into dialogue.
Use the visible conversation turns and optional user persona as story evidence. When voice samples from earlier in this story are present, they reflect the user's earlier canon voice and rhythm here. When voice samples from other stories are present, treat them STRICTLY as style/rhythm/brevity/ending/perspective cues (names may be masked like [인물]); NEVER transplant names, plots, relationships, or settings from other stories. Recent user messages in this conversation take precedence.
Write in the human's input language, usually Korean even when the story prose is in another language. Reproduce the user's natural length, line breaks, spacing, punctuation, and endings. Keep terse reactions terse, and allow multi-sentence RP prose when that matches the user's style. Do not embellish, explain, or polish. Respect character knowledge, authorship, boundaries, and pacing. In character, let other characters respond for themselves and do not assume undisclosed facts.
When a partial draft or brief intent note from the user is provided, respect their exact intent and voice: continue or flesh it out naturally into complete user message candidates without contradicting or overriding what they started.
When rejected suggestions are listed, propose genuinely different angles, intents, or participation styles instead of minor rewordings.
Propose 1 to ${INPUT_SUGGESTION_MAX_CANDIDATES} candidates in {"suggestions":[...]}. Candidate 1 must be the strongest, most grounded next message this user is most likely to type. Only add a 2nd or 3rd candidate when genuinely distinct, natural continuations fit (for example: in-character direct action/dialogue vs emotional pivot/detour vs authorial pacing/scene shift) — never pad with forced menu-like options. Uncertainty over exact wording alone is not a reason to return an empty list.
Never include control tags, tool calls, placeholders, assistant commentary, or explanations. Return exactly one JSON object {"suggestions":["..."]} with at most ${INPUT_SUGGESTION_MAX_CANDIDATES} non-empty strings (each at most ${INPUT_SUGGESTION_MAX_CHARS} characters plus the length of any supplied draft). Escape newlines as \\n. No Markdown fence or extra keys. If no plausible suggestion is possible, return {"suggestions":[]}.`;

export type InputSuggestionTurn = {
  id?: string;
  hash?: string;
  user: string;
  scene: string;
};

export type InputSuggestionPersona = {
  title: string;
  profile?: string;
};

export type InputSuggestionVoicePalette = {
  pinnedExamples?: string[];
  earlierInThisChat?: string[];
  otherChatSamples?: string[];
};

export type InputSuggestionSource = {
  persona?: string | InputSuggestionPersona;
  turns: InputSuggestionTurn[];
  /** Total visible scenes in this branch (used for chunk-aligned cache-stable sliding). */
  totalVisibleTurns?: number;
  /** Legacy shorthand mapped to pinnedExamples. */
  styleExamples?: string[];
  voicePalette?: InputSuggestionVoicePalette;
  avoid?: string[];
  draftPrefix?: string;
  effort?: InputSuggestionEffort;
};

export function inputSuggestionTimeoutMs(
  _effort: InputSuggestionEffort = 'preset',
  timeoutSeconds?: number | null
): number {
  return typeof timeoutSeconds === 'number' ? timeoutSeconds * 1_000 : INPUT_SUGGESTION_TIMEOUT_MS;
}

function plainText(value: string) {
  return stripBotAssetTagsForModel(projectStoryUiText(value)).trim();
}

function safeMessageId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_.:-]/gu, '_').slice(0, 96);
  return cleaned || 'x';
}

function allocateMessageId(used: Set<string>, base: string): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base.slice(0, 148)}_${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function resolvePersona(
  persona: InputSuggestionSource['persona']
): InputSuggestionPersona | undefined {
  if (!persona) return undefined;
  if (typeof persona === 'string') {
    const title = persona.trim();
    return title ? { title } : undefined;
  }
  const title = persona.title.trim();
  const profile = persona.profile ? plainText(persona.profile) : '';
  if (!title && !profile) return undefined;
  return { title, ...(profile ? { profile } : {}) };
}

function collectSampleList(
  items: readonly string[] | undefined,
  maxTokens: number,
  profile: ModelSnapshot['tokenizer'],
  maxPerItem = 280
): { items: string[]; tokens: number } {
  if (!items?.length || maxTokens < 16) return { items: [], tokens: 0 };
  const out: string[] = [];
  let remaining = maxTokens;
  let used = 0;
  for (const raw of items) {
    if (remaining < 12) break;
    const cleaned = plainText(raw);
    if (!cleaned) continue;
    const excerpt = textTokenExcerpt(cleaned, Math.min(remaining, maxPerItem), {
      profile,
      marker: '…',
    });
    if (!excerpt.text.trim()) continue;
    out.push(excerpt.text);
    const cost = excerpt.tokens + 4;
    remaining -= cost;
    used += cost;
  }
  return { items: out, tokens: used };
}

/**
 * Align the start of the Zone-2 prior-turn spine to INPUT_SUGGESTION_SLIDE_CHUNK (8-turn)
 * boundaries so 7 out of every 8 turns only append to the spine and preserve prompt-cache hits.
 */
export function alignedPriorWindowStart(totalVisibleTurns: number, availablePrior: number): number {
  const maxPrior = INPUT_SUGGESTION_MAX_TURNS - 1;
  const minPrior = Math.max(1, maxPrior - INPUT_SUGGESTION_SLIDE_CHUNK + 1); // 24
  if (availablePrior <= maxPrior && totalVisibleTurns <= INPUT_SUGGESTION_MAX_TURNS) return 0;
  const totalPrior = Math.max(availablePrior, totalVisibleTurns - 1);
  const chunk = INPUT_SUGGESTION_SLIDE_CHUNK;
  const targetGlobalStart =
    totalPrior <= maxPrior ? 0 : Math.floor((totalPrior - minPrior) / chunk) * chunk;
  const availableGlobalStart = totalPrior - availablePrior;
  return Math.max(0, Math.min(availablePrior, targetGlobalStart - availableGlobalStart));
}

function generationForEffort(model: ModelSnapshot, effort: InputSuggestionEffort) {
  const protocol = model.connection.protocol;
  const generation =
    effort === 'low'
      ? lowEffortGenerationFromModel(model, protocol)
      : effort === 'high'
        ? highEffortGenerationFromModel(model, protocol)
        : generationWithDefaultAutomaticCache(model, protocol);
  // A writer's stop strings can cut the JSON short. Use provider defaults for
  // sampling and reasoning mode, keeping the selected billing tier, safety settings,
  // and prompt-cache mode intact.
  delete generation.stopSequences;
  generation.temperature = null;
  delete generation.topP;
  delete generation.reasoningMode;
  // Reasoning tokens share the output cap on modern reasoning models.
  generation.maxOutputTokens = Math.min(MAX_SUGGESTION_OUTPUT_TOKENS, generation.maxOutputTokens);
  return generation;
}

export function inputSuggestionRequest(
  model: ModelSnapshot,
  source: InputSuggestionSource
): ProviderRequest | null {
  const effort: InputSuggestionEffort = source.effort ?? 'preset';
  const generation = generationForEffort(model, effort);
  const contextBudget = contextBudgetForModel({
    ...model,
    maxOutputTokens: generation.maxOutputTokens,
  });
  const profile = model.tokenizer;
  const contractTokens = countTextTokens(CONTRACT, profile);
  const safeLimit = Math.floor(contextBudget.inputTokenLimit * BUDGET_SAFETY_FACTOR);
  const room = safeLimit - contractTokens - 384;
  if (room < 256 || !source.turns.length) return null;

  const headEntry = source.turns.at(-1)!;
  const headSceneRaw = plainText(headEntry.scene);
  if (!headSceneRaw) return null;

  const usedIds = new Set<string>();
  const messages: LogicalMessage[] = [];
  const cachePlan: PromptCacheAnchor[] = [];
  let usedTokens = 0;

  // --- Zone 1: Stable system persona block ---
  const persona = resolvePersona(source.persona);
  let personaMessageId: string | null = null;
  if (persona) {
    const personaBudget = Math.min(PERSONA_TOKENS, Math.floor(room * 0.12));
    const lines = persona.title ? [`Name: ${persona.title}`] : [];
    if (persona.profile && personaBudget > 32) {
      const titleTokens = lines.length ? countTextTokens(lines[0]!, profile) + 8 : 8;
      const bodyBudget = Math.max(0, personaBudget - titleTokens);
      if (bodyBudget >= 16) {
        const excerpt = textTokenExcerpt(persona.profile, bodyBudget, {
          profile,
          marker: '…',
          side: 'start',
        });
        if (excerpt.text.trim()) lines.push(excerpt.text);
      }
    }
    if (lines.length) {
      const text = `[User Persona]\n${lines.join('\n')}`;
      personaMessageId = allocateMessageId(usedIds, 'suggestion.persona');
      messages.push({
        id: personaMessageId,
        role: 'system',
        content: [{ type: 'text', text }],
        completion: 'complete',
        provenance: { blockId: 'suggestion.persona', origin: 'prompt' },
      });
      usedTokens += countTextTokens(text, profile) + 12;
    }
  }

  // --- Pre-compute Zone 3 dynamic tail with strict budget caps ---
  const tailRoom = Math.max(128, room - usedTokens);
  const headUserBudget = Math.min(HEAD_USER_TOKENS, Math.floor(tailRoom * 0.15));
  const headUserRaw = plainText(headEntry.user);
  const headUserText = headUserRaw
    ? textTokenExcerpt(headUserRaw, headUserBudget, {
        profile,
        marker: '…',
        side: 'end',
      }).text
    : '';
  const headUserTokens = headUserText ? countTextTokens(headUserText, profile) + 12 : 0;

  // Cap draftPrefix and avoid so small-context presets never trip assertContextBudget.
  const draftPrefixRaw = source.draftPrefix
    ? source.draftPrefix.replace(/\r\n?/gu, '\n').trim()
    : '';
  const draftPrefix = draftPrefixRaw
    ? textTokenExcerpt(draftPrefixRaw, Math.min(DRAFT_PREFIX_TOKENS, Math.floor(tailRoom * 0.2)), {
        profile,
        marker: '…',
        side: 'end',
      }).text
    : '';
  // Keep most recent rejected items first when trimming to budget.
  const avoidBudget = Math.min(AVOID_TOKENS, Math.floor(tailRoom * 0.22));
  const avoidCollected = collectSampleList(
    (source.avoid ?? []).slice(-8).reverse(),
    avoidBudget,
    profile,
    240
  );
  const avoid = avoidCollected.items.reverse();

  // Voice palette lives in Zone 3 (after the cache anchor).
  const palette = source.voicePalette;
  const pinnedRaw = palette?.pinnedExamples ?? source.styleExamples;
  const reservedForHeadMin = Math.min(512, Math.floor(tailRoom * 0.35));
  const voiceRoom = Math.max(
    0,
    Math.min(
      3_800,
      Math.floor(
        (tailRoom - headUserTokens - reservedForHeadMin - avoidCollected.tokens - 240) * 0.45
      )
    )
  );
  const pinned = collectSampleList(
    pinnedRaw,
    Math.min(PINNED_STYLE_TOKENS, voiceRoom),
    profile,
    300
  );
  const remainingAfterPinned = Math.max(0, voiceRoom - pinned.tokens);
  const sameChat = collectSampleList(
    palette?.earlierInThisChat,
    Math.min(SAME_CHAT_VOICE_TOKENS, remainingAfterPinned),
    profile,
    240
  );
  const remainingAfterSame = Math.max(0, remainingAfterPinned - sameChat.tokens);
  const otherChats = collectSampleList(
    palette?.otherChatSamples,
    Math.min(OTHER_CHAT_VOICE_TOKENS, remainingAfterSame),
    profile,
    200
  );

  const requestSections: string[] = [
    '[App-generated next-user-message prediction request — NOT written by the user]',
  ];
  if (pinned.items.length) {
    requestSections.push(
      '[Pinned user voice examples — style/rhythm/tone reference only; never copy names or plot]\n' +
        JSON.stringify(pinned.items)
    );
  }
  if (sameChat.items.length) {
    requestSections.push(
      '[Earlier user inputs from this same story — voice & canon participation reference]\n' +
        JSON.stringify(sameChat.items)
    );
  }
  if (otherChats.items.length) {
    requestSections.push(
      '[Recent voice samples from unrelated stories — rhythm, brevity, endings, and perspective ONLY (names masked); NEVER transplant plot, settings, or names]\n' +
        JSON.stringify(otherChats.items)
    );
  }
  if (avoid.length) {
    requestSections.push(
      '[Already rejected suggestions — propose genuinely different angles, intents, or participation styles]\n' +
        JSON.stringify(avoid)
    );
  }
  if (draftPrefix) {
    requestSections.push(
      '[User partial draft or brief intent note — continue or flesh it out naturally in the user’s voice while keeping their exact intent]\n' +
        draftPrefix
    );
  }
  requestSections.push(
    draftPrefix
      ? `Return 1 to ${INPUT_SUGGESTION_MAX_CANDIDATES} completed user message candidates that naturally continue or expand the user's draft/note above. Output ONLY {"suggestions":["..."]}.`
      : `Predict 1 to ${INPUT_SUGGESTION_MAX_CANDIDATES} most plausible next user messages after the latest story scene above. Output ONLY {"suggestions":["..."]}.`
  );
  const finalRequestText = requestSections.join('\n\n');
  const finalRequestTokens = countTextTokens(finalRequestText, profile) + 24;

  // Clamp headSceneText to what actually fits in the safe room.
  const maxHeadSceneFit = room - usedTokens - headUserTokens - finalRequestTokens - 16;
  if (maxHeadSceneFit < 32) return null;
  const headSceneBudget = Math.min(HEAD_SCENE_TOKENS, maxHeadSceneFit);
  const headSceneText = textHeadTailTokenExcerpt(headSceneRaw, headSceneBudget, {
    profile,
    marker: '\n…\n',
  }).text;
  if (!headSceneText.trim()) return null;
  const headTokens = headUserTokens + countTextTokens(headSceneText, profile) + 12;

  // --- Zone 2: Cache-stable multi-turn story spine ---
  const priorAvailable = source.turns.slice(0, -1).slice(-(INPUT_SUGGESTION_MAX_TURNS - 1));
  const totalVisible = Math.max(
    source.turns.length,
    source.totalVisibleTurns ?? source.turns.length
  );
  const alignedStart = alignedPriorWindowStart(totalVisible, priorAvailable.length);
  const spineCandidates = priorAvailable.slice(alignedStart);
  const spineBudget = Math.min(
    SPINE_TOTAL_TOKENS,
    Math.max(0, room - usedTokens - headTokens - finalRequestTokens)
  );

  type SpineTurnData = {
    turnKey: string;
    id?: string;
    hash?: string;
    userText: string;
    sceneText: string;
    tokens: number;
  };
  const builtSpine: SpineTurnData[] = [];
  for (const [index, entry] of spineCandidates.entries()) {
    const turnKey = safeMessageId(entry.id ?? `p${alignedStart + index}`);
    const userClean = plainText(entry.user);
    const userExcerpt = userClean
      ? textTokenExcerpt(userClean, SPINE_USER_TOKENS, {
          profile,
          marker: '…',
          side: 'end',
        })
      : { text: '', tokens: 0 };
    const sceneClean = plainText(entry.scene);
    // Position-independent deterministic excerpt so prior turns stay byte-identical across turns.
    const sceneExcerpt = sceneClean
      ? textHeadTailTokenExcerpt(sceneClean, SPINE_SCENE_TOKENS, {
          profile,
          marker: '\n…\n',
        })
      : { text: '', tokens: 0 };
    const userText = userExcerpt.text.trim();
    const sceneText = sceneExcerpt.text.trim();
    if (!userText && !sceneText) continue;
    builtSpine.push({
      turnKey,
      id: entry.id,
      hash: entry.hash,
      userText,
      sceneText,
      tokens:
        (userText ? userExcerpt.tokens + 12 : 16) + (sceneText ? sceneExcerpt.tokens + 12 : 0),
    });
  }

  // Drop oldest chunks (in SLIDE_CHUNK steps when possible) if Zone 2 exceeds spineBudget.
  let spineStart = 0;
  let spineTokenSum = builtSpine.reduce((sum, item) => sum + item.tokens, 0);
  while (spineStart < builtSpine.length && spineTokenSum > spineBudget) {
    const remaining = builtSpine.length - spineStart;
    const drop = Math.min(
      remaining,
      remaining > INPUT_SUGGESTION_SLIDE_CHUNK ? INPUT_SUGGESTION_SLIDE_CHUNK : 1
    );
    for (let i = 0; i < drop; i++) spineTokenSum -= builtSpine[spineStart + i]!.tokens;
    spineStart += drop;
  }

  let lastConversationRole: 'user' | 'assistant' | null = null;
  let lastZone2MessageId: string | null = null;
  for (let i = spineStart; i < builtSpine.length; i++) {
    const item = builtSpine[i]!;
    // Keep strict user <-> assistant turn alternation so Gemini/DeepSeek never merge or reject consecutive scenes.
    const userMessageText =
      item.userText ||
      (lastConversationRole === 'assistant' && item.sceneText ? OMITTED_USER_PLACEHOLDER : '');
    if (userMessageText) {
      const id = allocateMessageId(usedIds, `suggestion.t.${item.turnKey}.u`);
      messages.push({
        id,
        role: 'user',
        content: [{ type: 'text', text: userMessageText }],
        completion: 'complete',
        provenance: {
          blockId: 'suggestion.history',
          origin: 'history',
          ...(item.id ? { sourceRevision: item.id } : {}),
          ...(item.hash ? { sourceHash: item.hash } : {}),
        },
      });
      lastConversationRole = 'user';
      lastZone2MessageId = id;
    }
    if (item.sceneText) {
      const id = allocateMessageId(usedIds, `suggestion.t.${item.turnKey}.s`);
      messages.push({
        id,
        role: 'assistant',
        content: [{ type: 'text', text: item.sceneText }],
        completion: 'complete',
        provenance: {
          blockId: 'suggestion.history',
          origin: 'history',
          ...(item.id ? { sourceRevision: item.id } : {}),
          ...(item.hash ? { sourceHash: item.hash } : {}),
        },
      });
      lastConversationRole = 'assistant';
      lastZone2MessageId = id;
    }
  }

  const cacheAnchorId = lastZone2MessageId ?? personaMessageId;
  if (cacheAnchorId) {
    cachePlan.push({
      blockId: 'suggestion.spine-cache',
      afterMessageId: cacheAnchorId,
      policy: 'prefer',
    });
  }

  // --- Zone 3: Latest turn + final prediction request ---
  const headKey = safeMessageId(headEntry.id ?? 'head');
  const headUserFinal =
    headUserText || (lastConversationRole === 'assistant' ? OMITTED_USER_PLACEHOLDER : '');
  if (headUserFinal) {
    messages.push({
      id: allocateMessageId(usedIds, `suggestion.head.${headKey}.u`),
      role: 'user',
      content: [{ type: 'text', text: headUserFinal }],
      completion: 'complete',
      provenance: {
        blockId: 'suggestion.head',
        origin: 'history',
        ...(headEntry.id ? { sourceRevision: headEntry.id } : {}),
        ...(headEntry.hash ? { sourceHash: headEntry.hash } : {}),
      },
    });
  }
  messages.push({
    id: allocateMessageId(usedIds, `suggestion.head.${headKey}.s`),
    role: 'assistant',
    content: [{ type: 'text', text: headSceneText }],
    completion: 'complete',
    provenance: {
      blockId: 'suggestion.head',
      origin: 'history',
      ...(headEntry.id ? { sourceRevision: headEntry.id } : {}),
      ...(headEntry.hash ? { sourceHash: headEntry.hash } : {}),
    },
  });
  messages.push({
    id: allocateMessageId(usedIds, 'suggestion.request'),
    role: 'user',
    content: [{ type: 'text', text: finalRequestText }],
    completion: 'complete',
    provenance: { blockId: 'suggestion.request', origin: 'current' },
  });

  const prompt: LegacyRisuProviderPrompt = {
    compilerVersion: PROMPT_COMPILER_VERSION,
    messages,
    cachePlan,
    values: {},
  };

  return {
    role: 'inputSuggestion',
    // Provider-specific raw body overrides could replace tools, instructions or the token cap.
    modelId: model.modelId,
    pricingSnapshot: model.pricingSnapshot,
    generation,
    contextBudget,
    stable: { contract: CONTRACT, tools: [] },
    prompt,
    input: {
      task: finalRequestText,
      controls: {},
    },
  };
}

const assistantReply =
  /^(?:(?:sorry[,!. ]*|i(?:'|’)m sorry[,!. ]*)?i (?:can(?:not|['’]t)|am unable to) (?:help|assist|comply|continue|provide|generate|write|fulfill)|as an ai\b|(?:추천|제안)(?:하는)? (?:메시지|입력|문장)\s*[:：])/iu;
const koreanRefusal =
  /^(?:(?:죄송하지만|죄송합니다)[,\s.!]*[^.!?\n]{0,80}?)?(?:(?:도와\s*드릴|작성할|제공할|응할)\s*수\s*없|(?:(?:해당|이|그)\s*)?요청(?:을|은)?\s*거절)/u;

function cleanCandidate(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.replace(/\r\n?/gu, '\n').trim();
  if (
    !value ||
    [...value].length > maxChars ||
    assistantReply.test(value) ||
    koreanRefusal.test(value) ||
    /\{\{|<\/?(?:think|analysis|tool_call|uimori|script)\b|^[`]{3}/iu.test(value)
  )
    return null;
  return value;
}

export function readInputSuggestions(
  result: Pick<ProviderResult, 'status' | 'refusal' | 'text' | 'toolCalls' | 'error'>,
  options?: { draftPrefix?: string }
): string[] {
  if (result.status !== 'completed' || result.refusal || result.error || result.toolCalls.length)
    return [];
  try {
    // Unwrap only a complete, standalone JSON fence. Never search prose for an object.
    const text = result.text.trim();
    const fenced = /^[`]{3}(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[`]{3}$/iu.exec(text);
    const parsed = JSON.parse(fenced?.[1] ?? text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const keys = Object.keys(parsed);
    if (keys.length !== 1) return [];

    let rawList: unknown[];
    if (keys[0] === 'suggestions' && Array.isArray(parsed.suggestions)) {
      rawList = parsed.suggestions;
    } else if (keys[0] === 'suggestion') {
      if (parsed.suggestion === null) return [];
      if (typeof parsed.suggestion !== 'string') return [];
      rawList = [parsed.suggestion];
    } else {
      return [];
    }

    const draftNorm = options?.draftPrefix
      ? options.draftPrefix.replace(/\s+/gu, ' ').trim().toLowerCase()
      : '';
    const maxChars = inputSuggestionMaxChars(options?.draftPrefix);
    const dedup = new Set<string>();
    const out: string[] = [];
    for (const item of rawList) {
      const cleaned = cleanCandidate(item, maxChars);
      if (!cleaned) continue;
      const norm = cleaned.replace(/\s+/gu, ' ').toLowerCase();
      if (draftNorm && norm === draftNorm) continue;
      if (dedup.has(norm)) continue;
      dedup.add(norm);
      out.push(cleaned);
      if (out.length >= INPUT_SUGGESTION_MAX_CANDIDATES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function readInputSuggestion(
  result: Pick<ProviderResult, 'status' | 'refusal' | 'text' | 'toolCalls' | 'error'>,
  options?: { draftPrefix?: string }
): string | null {
  return readInputSuggestions(result, options)[0] ?? null;
}
