import { createHash } from 'node:crypto';
import type { SourceBlock } from '../../core/auxiliary.js';
import {
  applyNovelAICanonAndNegatives,
  excerptScene,
  type IllustrationPrompt,
  type IllustrationScene,
} from '../../core/illustration.js';
import type {
  IllustrationMoment,
  IllustrationStoryboard,
  SelectedIllustrationMoment,
} from '../../core/illustration-storyboard.js';
import {
  executeJudgment,
  JudgmentError,
  judgmentRequestFits,
  type JudgmentHooks,
  type JudgmentRequest,
} from '../execution/judgment.js';

const VERSION = 'illustration-jev-fallback-v1';

const FRAMING_OPTIONS = {
  closeup: 'close-up portrait, head and shoulders',
  upper_body: 'upper body shot, waist up',
  cowboy_shot: 'cowboy shot, thighs up',
  full_body: 'full body shot',
  wide_shot: 'wide cinematic establishing shot, environment focus',
} as const;

const MOOD_OPTIONS = {
  romantic: 'romantic warm atmosphere, tender gaze',
  intimate: 'intimate close atmosphere, soft dramatic shadows, blushing',
  dramatic: 'dramatic tense atmosphere, high contrast',
  melancholic: 'melancholic quiet atmosphere, poignant mood',
  cheerful: 'warm cheerful atmosphere, bright lively mood',
  serene: 'calm serene peaceful atmosphere',
} as const;

const LIGHTING_OPTIONS = {
  golden_hour: 'warm golden hour sunlight, soft lens glow',
  indoor_warm: 'warm soft indoor lamp lighting',
  moonlight: 'moonlight, cool blue night lighting, dim shadows',
  overcast_rain: 'overcast diffused lighting, rain droplets, wet reflections',
  bright_day: 'bright natural daylight, clear lighting',
  rim_light: 'cinematic rim lighting, atmospheric depth',
} as const;

const SETTING_OPTIONS = {
  bedroom: 'cozy bedroom interior, soft bedding, curtains',
  indoor_room: 'detailed indoor room interior, warm ambiance',
  school: 'school classroom or hallway interior, windows',
  street_city: 'urban street, city lights, evening atmosphere',
  waterfront: 'waterfront pier, river reflection, lantern light',
  cafe: 'cozy cafe interior, table and warm glow',
  nature: 'scenic outdoor nature landscape, trees and sky',
  unspecified: 'cinematic softly blurred atmospheric background',
} as const;

const EXPRESSION_OPTIONS = {
  gentle_smile: 'gentle smile, soft eyes',
  blushing: 'blushing, shy flustered expression, parted lips',
  emotional: 'emotional glistening eyes, vulnerable expression',
  intense: 'focused intense gaze, serious expression',
  calm: 'calm composed expression',
  surprised: 'wide eyes, surprised expression',
} as const;

const POSE_OPTIONS = {
  facing: 'standing facing each other, eye contact',
  sitting_close: 'sitting close together',
  embracing: 'close embrace, holding each other gently',
  leaning_in: 'leaning in close, intimate proximity',
  looking_back: 'looking back over shoulder',
  reclining: 'reclining relaxed posture',
} as const;

const ATTIRE_OPTIONS = {
  normal: '',
  casual_loosened: 'slightly loosened casual clothing',
  nightwear: 'soft loungewear, nightwear',
  wet_rain: 'damp hair, rain-dampened clothing',
} as const;

function choiceCriteria(map: Record<string, string>) {
  return Object.fromEntries(
    Object.keys(map).map((key) => [key, map[key] || 'default as described'])
  );
}

export async function generateIllustrationPromptWithJev(
  scene: IllustrationScene,
  generator: 'comfyui' | 'novelai',
  hooks: JudgmentHooks
): Promise<IllustrationPrompt | null> {
  const profiles = (scene.characterProfiles ?? []).slice(0, 6);
  const sceneText = excerptScene(scene.text, 4000);
  const questions: JudgmentRequest['questions'] = {
    framing: {
      type: 'choice',
      instructions: 'Select the best camera framing for illustrating this scene moment.',
      criteria: choiceCriteria(FRAMING_OPTIONS),
    },
    mood: {
      type: 'choice',
      instructions: 'Select the primary emotional atmosphere of this scene moment.',
      criteria: choiceCriteria(MOOD_OPTIONS),
    },
    lighting: {
      type: 'choice',
      instructions: 'Select the lighting that best matches this scene.',
      criteria: choiceCriteria(LIGHTING_OPTIONS),
    },
    setting: {
      type: 'choice',
      instructions: 'Select the setting or location depicted in this scene.',
      criteria: choiceCriteria(SETTING_OPTIONS),
    },
    expression: {
      type: 'choice',
      instructions: 'Select the dominant facial expression of the focal character.',
      criteria: choiceCriteria(EXPRESSION_OPTIONS),
    },
    pose: {
      type: 'choice',
      instructions: 'Select the posture or physical interaction depicted.',
      criteria: choiceCriteria(POSE_OPTIONS),
    },
    attire: {
      type: 'choice',
      instructions: 'Select the attire state of the characters.',
      criteria: choiceCriteria(ATTIRE_OPTIONS),
    },
  };
  for (const [index, profile] of profiles.entries()) {
    questions[`char_${index}`] = {
      type: 'noul',
      instructions: `Is ${profile.name} visually present in this scene moment?`,
    };
  }

  const request: JudgmentRequest = {
    state: {
      version: VERSION,
      scene: sceneText,
      characters: profiles.map((p) => ({ name: p.name, appearance: p.appearance })),
      notes: scene.sceneAppearanceNotes ?? [],
    },
    questions,
  };

  if (!judgmentRequestFits(request, hooks.target, null, hooks.settings?.longContext)) return null;
  const inputHash = createHash('sha256')
    .update(JSON.stringify({ version: VERSION, generator, request }))
    .digest('hex');

  let result: Awaited<ReturnType<typeof executeJudgment>>;
  try {
    result = await executeJudgment(request, inputHash, null, {
      ...hooks,
      kind: 'illustration-placement',
    });
  } catch (error) {
    hooks.signal.throwIfAborted();
    if (error instanceof JudgmentError && !error.attempted) return null;
    throw error;
  }

  const framing =
    FRAMING_OPTIONS[
      (result.choices.framing?.choice as keyof typeof FRAMING_OPTIONS) ?? 'upper_body'
    ] ?? FRAMING_OPTIONS.upper_body;
  const mood =
    MOOD_OPTIONS[(result.choices.mood?.choice as keyof typeof MOOD_OPTIONS) ?? 'romantic'] ??
    MOOD_OPTIONS.romantic;
  const lighting =
    LIGHTING_OPTIONS[
      (result.choices.lighting?.choice as keyof typeof LIGHTING_OPTIONS) ?? 'indoor_warm'
    ] ?? LIGHTING_OPTIONS.indoor_warm;
  const setting =
    SETTING_OPTIONS[
      (result.choices.setting?.choice as keyof typeof SETTING_OPTIONS) ?? 'unspecified'
    ] ?? SETTING_OPTIONS.unspecified;
  const expression =
    EXPRESSION_OPTIONS[
      (result.choices.expression?.choice as keyof typeof EXPRESSION_OPTIONS) ?? 'gentle_smile'
    ] ?? EXPRESSION_OPTIONS.gentle_smile;
  const pose =
    POSE_OPTIONS[(result.choices.pose?.choice as keyof typeof POSE_OPTIONS) ?? 'facing'] ??
    POSE_OPTIONS.facing;
  const attire =
    ATTIRE_OPTIONS[(result.choices.attire?.choice as keyof typeof ATTIRE_OPTIONS) ?? 'normal'] ??
    '';

  const presentProfiles = profiles.filter(
    (_, index) => (result.scores[`char_${index}`] ?? 0) >= 0.45
  );
  const chosenProfiles = presentProfiles.length ? presentProfiles : profiles.slice(0, 2);
  const styleTokens = scene.styleGuidance.trim();
  const negativePrompt = scene.negativeGuidance.trim() || 'lowres, bad anatomy, text, watermark';

  if (generator === 'novelai') {
    const countTag =
      chosenProfiles.length === 0
        ? 'scenery, no humans'
        : chosenProfiles.length === 1
          ? '1person'
          : `${chosenProfiles.length}people`;
    const baseParts = [countTag, framing, setting, lighting, mood, styleTokens].filter(Boolean);
    const characters = chosenProfiles.map((profile, idx) => {
      const x =
        chosenProfiles.length === 1
          ? 0.5
          : Number((0.25 + (0.5 * idx) / Math.max(1, chosenProfiles.length - 1)).toFixed(2));
      return {
        prompt: [profile.name, profile.appearance, attire, expression, pose]
          .filter(Boolean)
          .join(', '),
        negativePrompt: '',
        position: { x, y: 0.5 },
      };
    });
    return applyNovelAICanonAndNegatives(
      {
        prompt: baseParts.join(', '),
        negativePrompt,
        caption: `${chosenProfiles.map((p) => p.name).join(', ') || '장면'} — 시각 태그 분석 삽화`,
        ...(characters.length ? { characters } : {}),
      },
      scene.visualCanon
    );
  }

  const subjectDesc = chosenProfiles.map((p) => `${p.name} (${p.appearance})`).join(', ');
  const promptParts = [
    styleTokens,
    framing,
    subjectDesc,
    attire,
    expression,
    pose,
    setting,
    lighting,
    mood,
  ].filter(Boolean);
  return {
    prompt: promptParts.join(', '),
    negativePrompt,
    caption: `${chosenProfiles.map((p) => p.name).join(', ') || '장면'} — 시각 태그 분석 삽화`,
  };
}

export async function planIllustrationStoryboardWithJev(
  scene: IllustrationScene,
  blocks: SourceBlock[],
  generator: 'comfyui' | 'novelai',
  options: {
    maxTargets: number;
    existingTargets: IllustrationMoment[];
    selectedMoments?: SelectedIllustrationMoment[];
  },
  hooks: JudgmentHooks
): Promise<IllustrationStoryboard | null> {
  const existingEnd = new Set(options.existingTargets.map((t) => t.endAnchor));
  const candidates = blocks.filter((b) => !existingEnd.has(b.anchor));
  if (!candidates.length)
    return { heroIndex: null, targets: [], skipReason: '새로운 장면이 없어요.' };

  let chosenBlock = candidates[Math.min(candidates.length - 1, Math.floor(candidates.length / 2))];
  if (!options.selectedMoments?.length && candidates.length > 1 && candidates.length <= 250) {
    const request: JudgmentRequest = {
      state: {
        version: `${VERSION}:plan`,
        blocks: candidates.map((b, idx) => [`b${idx}`, b.text.slice(0, 500)]),
      },
      questions: {
        best_moment: {
          type: 'choice',
          instructions: 'Choose the single most visually evocative passage to illustrate.',
          criteria: Object.fromEntries(candidates.map((_, idx) => [`b${idx}`, null])),
        },
      },
    };
    if (judgmentRequestFits(request, hooks.target, null, hooks.settings?.longContext)) {
      const inputHash = createHash('sha256')
        .update(JSON.stringify({ version: `${VERSION}:plan`, request }))
        .digest('hex');
      try {
        const picked = await executeJudgment(request, inputHash, null, {
          ...hooks,
          kind: 'illustration-placement',
        });
        const idx = Number(picked.choices.best_moment?.choice?.slice(1));
        if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) {
          chosenBlock = candidates[idx];
        }
      } catch (error) {
        hooks.signal.throwIfAborted();
        if (!(error instanceof JudgmentError && !error.attempted)) throw error;
      }
    }
  }

  const prompt = await generateIllustrationPromptWithJev(scene, generator, hooks);
  if (!prompt) return null;

  const moments = options.selectedMoments?.length
    ? options.selectedMoments.slice(0, options.maxTargets)
    : [
        {
          startAnchor: chosenBlock.anchor,
          endAnchor: chosenBlock.anchor,
          focus: prompt.caption,
        },
      ];

  return {
    heroIndex: 0,
    targets: moments.map((moment) => ({
      startAnchor: moment.startAnchor,
      endAnchor: moment.endAnchor,
      focus: moment.focus,
      visualBrief: moment.focus,
      prompt,
    })),
  };
}
