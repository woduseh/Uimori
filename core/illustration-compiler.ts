import type { NovelAICharacterPrompt } from './novelai-settings.js';

export const ILLUSTRATION_ASPECT_SIZES = [
  { id: 'portrait', label: '세로 832×1216', width: 832, height: 1216 },
  { id: 'landscape', label: '가로 1216×832', width: 1216, height: 832 },
  { id: 'tall', label: '준세로 896×1152', width: 896, height: 1152 },
  { id: 'wide', label: '준가로 1152×896', width: 1152, height: 896 },
  { id: 'square', label: '정사각 1024×1024', width: 1024, height: 1024 },
] as const;

export type IllustrationAspectSizeId = (typeof ILLUSTRATION_ASPECT_SIZES)[number]['id'];
export type IllustrationAspectMode = 'fixed' | 'auto';
export const DEFAULT_ALLOWED_ASPECTS: readonly IllustrationAspectSizeId[] = [
  'portrait',
  'landscape',
  'square',
];

const ASPECT_BY_ID = new Map<string, (typeof ILLUSTRATION_ASPECT_SIZES)[number]>(
  ILLUSTRATION_ASPECT_SIZES.map((entry) => [entry.id, entry])
);

export function isIllustrationAspectSizeId(value: unknown): value is IllustrationAspectSizeId {
  return typeof value === 'string' && ASPECT_BY_ID.has(value);
}

export function normalizeAllowedAspects(value: unknown): IllustrationAspectSizeId[] {
  if (!Array.isArray(value)) return [...DEFAULT_ALLOWED_ASPECTS];
  const unique: IllustrationAspectSizeId[] = [];
  for (const item of value) {
    if (isIllustrationAspectSizeId(item) && !unique.includes(item)) unique.push(item);
  }
  return unique.length ? unique : [...DEFAULT_ALLOWED_ASPECTS];
}

export function resolveIllustrationAspectSize(
  aspect: IllustrationAspectSizeId | undefined,
  aspectMode: IllustrationAspectMode | undefined,
  allowedAspects: readonly IllustrationAspectSizeId[] | undefined,
  fallback: { width: number; height: number }
): { width: number; height: number; aspect?: IllustrationAspectSizeId } {
  if (aspectMode !== 'auto' || !aspect) return fallback;
  const allowed = allowedAspects?.length ? allowedAspects : DEFAULT_ALLOWED_ASPECTS;
  if (!allowed.includes(aspect)) return fallback;
  const matched = ASPECT_BY_ID.get(aspect);
  return matched ? { width: matched.width, height: matched.height, aspect: matched.id } : fallback;
}

export const OUTFIT_PARTS = ['head', 'top', 'bottom', 'legs', 'feet'] as const;
export type OutfitPart = (typeof OUTFIT_PARTS)[number];
export type IllustrationOutfitParts = Partial<Record<OutfitPart, string>>;

export const ILLUSTRATION_FRAMINGS = [
  'portrait',
  'upper_body',
  'cowboy_shot',
  'feet_out_of_frame',
  'full_body',
  'lower_body',
  'eye_focus',
  'hand_focus',
  'foot_focus',
] as const;
export type IllustrationFraming = (typeof ILLUSTRATION_FRAMINGS)[number];

export const ILLUSTRATION_FACINGS = ['front', 'side', 'back'] as const;
export type IllustrationFacing = (typeof ILLUSTRATION_FACINGS)[number];

export const ILLUSTRATION_DIRECTING_MODES = ['standard', 'pov', 'ensemble', 'comic'] as const;
export type IllustrationDirectingMode = (typeof ILLUSTRATION_DIRECTING_MODES)[number];
export function isIllustrationDirectingMode(value: unknown): value is IllustrationDirectingMode {
  return (
    typeof value === 'string' && (ILLUSTRATION_DIRECTING_MODES as readonly string[]).includes(value)
  );
}

export const OUTFIT_PART_FRAMING_WEIGHTS: Record<
  IllustrationFraming,
  Record<OutfitPart, number>
> = {
  portrait: { head: 1, top: 1, bottom: 0, legs: 0, feet: 0 },
  upper_body: { head: 1, top: 1, bottom: 0.5, legs: 0, feet: 0 },
  cowboy_shot: { head: 1, top: 1, bottom: 1, legs: 0.8, feet: 0 },
  feet_out_of_frame: { head: 1, top: 1, bottom: 1, legs: 1, feet: 0 },
  full_body: { head: 1, top: 1, bottom: 1, legs: 1, feet: 1 },
  lower_body: { head: 0, top: 0, bottom: 1, legs: 1, feet: 1 },
  eye_focus: { head: 1, top: 0.5, bottom: 0, legs: 0, feet: 0 },
  hand_focus: { head: 0, top: 0, bottom: 0, legs: 0, feet: 0 },
  foot_focus: { head: 0, top: 0, bottom: 0, legs: 0.5, feet: 1 },
};

const HEAD_HIDDEN_FRAMINGS = new Set<IllustrationFraming>([
  'lower_body',
  'hand_focus',
  'foot_focus',
]);

const FRONT_FACE_ONLY_PATTERN =
  /\b(?:eyes|pupils|eyelashes|eyebrows|blush|blushing|smile|smiling|grin|frown|pout|smirk|open mouth|parted lips|closed mouth|tongue|fang|tears|crying|looking at viewer|eye contact|glasses|monocle|freckles|mole under eye)\b/iu;
const HEAD_TRAIT_PATTERN =
  /\b(?:hair|bangs|ponytail|twintails|braid|braided|ahoge|hairpin|hairclip|hairband|eyes|ears|horns|halo|face|smile|blush|lips|mouth|glasses|hat|beret|hood)\b/iu;
const LOOKING_BACK_PATTERN = /\b(?:looking back|looking over shoulder|profile)\b/iu;
const SUBJECT_COUNT_TAG_PATTERN =
  /^(?:solo|multiple girls|multiple boys|multiple others|[1-9]\d?\+?\s*(?:girls?|boys?|others?|people|persons?))$/iu;

export function stripSubjectCountTags(text: string): string {
  if (!text.trim()) return '';
  return splitPromptSegments(text)
    .filter((segment) => !SUBJECT_COUNT_TAG_PATTERN.test(normalizeTagKey(segment)))
    .join(', ');
}

export function outfitPartsSummary(parts?: IllustrationOutfitParts): string {
  if (!parts) return '';
  return OUTFIT_PARTS.map((part) => parts[part]?.trim() ?? '')
    .filter(Boolean)
    .join(', ');
}

export function hasOutfitParts(parts?: IllustrationOutfitParts): boolean {
  return !!parts && OUTFIT_PARTS.some((part) => !!parts[part]?.trim());
}

const EMPHASIS_NUMBER_END = /[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/u;

function isOpeningEmphasis(text: string, index: number, depthZero: boolean): boolean {
  const prefix = text.slice(0, index);
  const match = EMPHASIS_NUMBER_END.exec(prefix);
  if (!match) return false;
  const start = index - match[0].length;
  if (start === 0 || (depthZero && /\s/u.test(text[start - 1] ?? ''))) return true;
  let cursor = start - 1;
  while (cursor >= 0 && /\s/u.test(text[cursor] ?? '')) cursor -= 1;
  return cursor < 0 || /[,|([{]/u.test(text[cursor] ?? '');
}

export function fixNovelAIEmphasisSpacing(input: string): string {
  if (!input.includes('::')) return input;
  let out = '';
  let last = 0;
  let depth = 0;
  for (const match of input.matchAll(/\\[\s\S]|::/gu)) {
    if (match[0] !== '::') continue;
    const index = match.index;
    out += input.slice(last, index);
    if (isOpeningEmphasis(input, index, depth === 0)) {
      depth += 1;
    } else if (depth > 0) {
      if (EMPHASIS_NUMBER_END.test(out)) out += ' ';
      depth -= 1;
    }
    out += '::';
    last = index + 2;
  }
  out += input.slice(last);
  while (depth > 0) {
    if (EMPHASIS_NUMBER_END.test(out)) out += ' ';
    out += ' ::';
    depth -= 1;
  }
  return out;
}

export function splitPromptSegments(input: string): string[] {
  const segments: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    while (cursor < input.length && /[\s,]/u.test(input[cursor] ?? '')) cursor += 1;
    if (cursor >= input.length) break;
    const colon = input.indexOf('::', cursor);
    const comma = input.indexOf(',', cursor);
    if (colon >= cursor && (comma < 0 || colon < comma) && isOpeningEmphasis(input, colon, true)) {
      const close = input.indexOf('::', colon + 2);
      if (close >= 0) {
        segments.push(input.slice(cursor, close + 2).trim());
        cursor = close + 2;
        continue;
      }
    }
    const end = comma >= 0 ? comma : input.length;
    const part = input.slice(cursor, end).trim();
    if (part) segments.push(part);
    cursor = end + 1;
  }
  return segments;
}

function normalizeTagKey(segment: string): string {
  return segment
    .trim()
    .replace(/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)::\s*([\s\S]*?)\s*::$/u, '$1')
    .replace(/_/gu, ' ')
    .replace(/\s*,\s*/gu, ', ')
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('en-US');
}

export function dedupeTagSegments(segments: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of segments) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeTagKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function joinTagList(
  chunks: readonly (string | undefined)[],
  novelaiSpacing = false
): string {
  const segments: string[] = [];
  for (const chunk of chunks) {
    if (!chunk?.trim()) continue;
    segments.push(...splitPromptSegments(chunk));
  }
  const joined = dedupeTagSegments(segments).join(', ');
  return novelaiSpacing ? fixNovelAIEmphasisSpacing(joined) : joined;
}

export function composeFixedPrompt(options: {
  prefix?: string;
  body: string;
  suffix?: string;
  novelaiSpacing?: boolean;
}): string {
  const prefix = options.prefix?.trim() ?? '';
  const body = options.body.trim();
  const suffix = options.suffix?.trim() ?? '';
  if (!prefix && !suffix) return options.novelaiSpacing ? fixNovelAIEmphasisSpacing(body) : body;

  // Separate trailing natural-language sentence block (after a newline or sentence period)
  // so fixed suffix tags land with the tag lane rather than after prose.
  const newlineIndex = body.search(/\r?\n/u);
  let tagPart = body;
  let prosePart = '';
  if (newlineIndex >= 0) {
    tagPart = body.slice(0, newlineIndex).trim();
    prosePart = body.slice(newlineIndex).trim();
  }
  const combinedTags = joinTagList([prefix, tagPart, suffix], options.novelaiSpacing ?? false);
  if (!prosePart) return combinedTags;
  return combinedTags ? `${combinedTags}\n${prosePart}` : prosePart;
}

export function compileOutfitForFraming(
  slot: { prompt: string; parts?: IllustrationOutfitParts },
  framing: IllustrationFraming | undefined,
  mode: 'novelai' | 'comfyui'
): string {
  if (!hasOutfitParts(slot.parts)) return slot.prompt.trim();
  const weights = framing ? OUTFIT_PART_FRAMING_WEIGHTS[framing] : undefined;
  const output: string[] = [];
  for (const part of OUTFIT_PARTS) {
    const raw = slot.parts?.[part]?.trim();
    if (!raw) continue;
    const weight = weights ? weights[part] : 1;
    if (weight <= 0) continue;
    if (weight < 1 && mode === 'novelai') {
      output.push(`${weight}::${raw} ::`);
    } else {
      output.push(raw);
    }
  }
  return joinTagList(output, mode === 'novelai');
}

export function pruneHiddenAppearanceTraits(
  text: string,
  framing: IllustrationFraming | undefined,
  facing: IllustrationFacing | undefined,
  contextTags: readonly string[] = []
): string {
  if (!text.trim()) return '';
  const hideHead = framing !== undefined && HEAD_HIDDEN_FRAMINGS.has(framing);
  const hideFrontFace =
    facing === 'back' && !contextTags.some((tag) => LOOKING_BACK_PATTERN.test(tag));
  if (!hideHead && !hideFrontFace) return text.trim();
  const kept = splitPromptSegments(text).filter((segment) => {
    if (hideHead && HEAD_TRAIT_PATTERN.test(segment)) return false;
    if (hideFrontFace && FRONT_FACE_ONLY_PATTERN.test(segment)) return false;
    return true;
  });
  return kept.join(', ');
}

export type StructuredSceneSpec = {
  subjectCount?: string;
  camera?: string[];
  environment?: string[];
  objects?: string[];
  prose?: string;
};

export type StructuredCharacterSpec = {
  name?: string;
  subject?: string;
  framing?: IllustrationFraming;
  facing?: IllustrationFacing;
  appearance?: string;
  outfitOverride?: string;
  pose?: string[];
  expression?: string[];
  state?: string[];
  interactions?: string[];
  objects?: string[];
  prose?: string;
  negativePrompt?: string;
  position?: { x: number; y: number } | 'auto';
};

export type StructuredIllustrationCut = {
  aspect?: IllustrationAspectSizeId;
  framing?: IllustrationFraming;
  scene: StructuredSceneSpec;
  characters?: StructuredCharacterSpec[];
};

const MAX_PROSE_CHARS = 160;

function trimProse(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/gu, ' ').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, MAX_PROSE_CHARS).join('').trim();
}

function stringList(value: unknown, maxItems = 24): string[] | undefined {
  if (typeof value === 'string') {
    const items = splitPromptSegments(value).slice(0, maxItems);
    return items.length ? items : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const items = value
    .flatMap((entry) => (typeof entry === 'string' ? splitPromptSegments(entry) : []))
    .slice(0, maxItems);
  return items.length ? items : undefined;
}

function parseFraming(value: unknown): IllustrationFraming | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, '_');
  return (ILLUSTRATION_FRAMINGS as readonly string[]).includes(normalized)
    ? (normalized as IllustrationFraming)
    : undefined;
}

function parseFacing(value: unknown): IllustrationFacing | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'front' || normalized === 'side' || normalized === 'back') return normalized;
  if (normalized === 'facing_away' || normalized === 'from_behind') return 'back';
  return undefined;
}

function parseUnit(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(0.9, Math.max(0.1, value))
    : null;
}

const isObj = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function parseStructuredIllustrationCut(
  value: Record<string, unknown>,
  maxCharacters: number
): StructuredIllustrationCut | undefined {
  const aspect = isIllustrationAspectSizeId(value.aspect) ? value.aspect : undefined;
  const framing = parseFraming(value.framing);
  const rawScene = isObj(value.scene) ? value.scene : null;
  if (!rawScene) return undefined;

  const scene: StructuredSceneSpec = {
    ...(typeof rawScene.subjectCount === 'string' && rawScene.subjectCount.trim()
      ? { subjectCount: rawScene.subjectCount.trim() }
      : {}),
    ...(stringList(rawScene.camera, 8) ? { camera: stringList(rawScene.camera, 8) } : {}),
    ...(stringList(rawScene.environment, 24)
      ? { environment: stringList(rawScene.environment, 24) }
      : {}),
    ...(stringList(rawScene.objects, 16) ? { objects: stringList(rawScene.objects, 16) } : {}),
    ...(trimProse(rawScene.prose) ? { prose: trimProse(rawScene.prose) } : {}),
  };

  let characters: StructuredCharacterSpec[] | undefined;
  if (Array.isArray(value.characters) && value.characters.length) {
    const parsed: StructuredCharacterSpec[] = [];
    for (const rawChar of value.characters.slice(0, maxCharacters)) {
      if (!isObj(rawChar)) continue;
      const rawPos = rawChar.position;
      const pos =
        rawPos === 'auto'
          ? ('auto' as const)
          : isObj(rawPos)
            ? { x: parseUnit(rawPos.x), y: parseUnit(rawPos.y) }
            : null;
      const charFraming = parseFraming(rawChar.framing);
      const facing = parseFacing(rawChar.facing);
      const pose = stringList(rawChar.pose, 16);
      const expression = stringList(rawChar.expression, 12);
      const state = stringList(rawChar.state, 12);
      const interactions = stringList(rawChar.interactions, 8);
      const objects = stringList(rawChar.objects, 12);
      const prose = trimProse(rawChar.prose);
      const spec: StructuredCharacterSpec = {
        ...(typeof rawChar.name === 'string' && rawChar.name.trim()
          ? { name: rawChar.name.trim() }
          : {}),
        ...(typeof rawChar.subject === 'string' && rawChar.subject.trim()
          ? { subject: rawChar.subject.trim() }
          : {}),
        ...(charFraming ? { framing: charFraming } : {}),
        ...(facing ? { facing } : {}),
        ...(typeof rawChar.appearance === 'string' && rawChar.appearance.trim()
          ? { appearance: rawChar.appearance.trim() }
          : {}),
        ...(typeof rawChar.outfitOverride === 'string' && rawChar.outfitOverride.trim()
          ? { outfitOverride: rawChar.outfitOverride.trim() }
          : {}),
        ...(pose ? { pose } : {}),
        ...(expression ? { expression } : {}),
        ...(state ? { state } : {}),
        ...(interactions ? { interactions } : {}),
        ...(objects ? { objects } : {}),
        ...(prose ? { prose } : {}),
        ...(typeof rawChar.negativePrompt === 'string' && rawChar.negativePrompt.trim()
          ? { negativePrompt: rawChar.negativePrompt.trim() }
          : {}),
        ...(pos === 'auto'
          ? { position: 'auto' as const }
          : pos && pos.x !== null && pos.y !== null
            ? { position: { x: pos.x, y: pos.y } }
            : {}),
      };
      const hasBody =
        spec.name ||
        spec.subject ||
        spec.appearance ||
        spec.pose?.length ||
        spec.expression?.length ||
        spec.prose;
      if (hasBody) parsed.push(spec);
    }
    if (parsed.length) {
      const hasFixedPosition = parsed.some((item) => item.position && item.position !== 'auto');
      characters = hasFixedPosition
        ? parsed.map((item) => (item.position ? item : { ...item, position: 'auto' as const }))
        : parsed.map(({ position: _position, ...rest }) => rest);
    }
  }

  const hasSceneContent =
    scene.subjectCount ||
    scene.camera?.length ||
    scene.environment?.length ||
    scene.objects?.length ||
    scene.prose ||
    characters?.length;
  if (!hasSceneContent) return undefined;

  return {
    ...(aspect ? { aspect } : {}),
    ...(framing ? { framing } : {}),
    scene,
    ...(characters ? { characters } : {}),
  };
}

export type CompilerCharacterProfile = {
  name: string;
  gender?: 'girl' | 'boy' | 'other';
  appearance: string;
  outfits?: { id: string; label: string; prompt: string; parts?: IllustrationOutfitParts }[];
  activeOutfitId?: string;
};

export type CompileIllustrationOptions = {
  mode: 'novelai' | 'comfyui';
  characterProfiles?: readonly CompilerCharacterProfile[];
  visualCanon?: readonly { name: string; appearance: string }[];
  fixedPositivePrefix?: string;
  fixedPositiveSuffix?: string;
  fixedNegative?: string;
  aspectMode?: IllustrationAspectMode;
  allowedAspects?: readonly IllustrationAspectSizeId[];
  directingMode?: IllustrationDirectingMode;
  personaName?: string;
};

const POV_CAMERA_PATTERN = /\bpov\b/iu;
const POV_SAFE_TAG_PATTERN =
  /\b(?:pov|hands?|fingers?|arm|arms|holding|reaching|touching|grabbing|caressing|offering|passing|wrist)\b/iu;
const COMIC_TAG_PATTERN = /\b(?:comic|manga|2koma|4koma|webtoon|multiple views|panel)\b/iu;

const nameKey = (value: string) => value.trim().normalize('NFKC').toLocaleLowerCase('en-US');

function matchProfile(
  name: string | undefined,
  profiles: readonly CompilerCharacterProfile[] | undefined
): CompilerCharacterProfile | undefined {
  if (!name || !profiles?.length) return undefined;
  const key = nameKey(name);
  return (
    profiles.find((entry) => nameKey(entry.name) === key) ??
    profiles.find((entry) => {
      const candidate = nameKey(entry.name);
      return candidate.length >= 2 && (candidate.includes(key) || key.includes(candidate));
    })
  );
}

function matchCanon(
  name: string | undefined,
  canon: readonly { name: string; appearance: string }[] | undefined
): { name: string; appearance: string } | undefined {
  if (!name || !canon?.length) return undefined;
  const key = nameKey(name);
  return canon.find((entry) => nameKey(entry.name) === key);
}

export function compileStructuredCut(
  cut: StructuredIllustrationCut,
  dynamicNegative: string,
  options: CompileIllustrationOptions
): {
  prompt: string;
  negativePrompt: string;
  characters?: NovelAICharacterPrompt[];
  aspect?: IllustrationAspectSizeId;
} {
  const isNovelAI = options.mode === 'novelai';
  const directingMode = options.directingMode ?? 'standard';
  const defaultFraming = cut.framing;
  const cameraTags = [...(cut.scene.camera ?? [])];
  if (defaultFraming) {
    const framingTag = defaultFraming.replaceAll('_', ' ');
    if (!cameraTags.some((tag) => normalizeTagKey(tag) === framingTag)) {
      cameraTags.unshift(framingTag);
    }
  }
  if (directingMode === 'pov' && !cameraTags.some((tag) => POV_CAMERA_PATTERN.test(tag))) {
    cameraTags.unshift('pov');
  }
  if (
    directingMode === 'comic' &&
    ![...cameraTags, ...(cut.scene.environment ?? [])].some((tag) => COMIC_TAG_PATTERN.test(tag))
  ) {
    cameraTags.unshift('comic');
  }

  const baseTagLine = joinTagList(
    [
      options.fixedPositivePrefix,
      cut.scene.subjectCount,
      ...cameraTags,
      ...(cut.scene.environment ?? []),
      ...(cut.scene.objects ?? []),
      options.fixedPositiveSuffix,
    ],
    isNovelAI
  );
  const basePrompt = cut.scene.prose
    ? baseTagLine
      ? `${baseTagLine}\n${cut.scene.prose}`
      : cut.scene.prose
    : baseTagLine;

  const personaKey = options.personaName?.trim() ? nameKey(options.personaName) : '';
  const compiledCharacters: NovelAICharacterPrompt[] = [];
  for (const character of cut.characters ?? []) {
    const isPersonaInPov =
      directingMode === 'pov' &&
      !!personaKey &&
      !!character.name?.trim() &&
      nameKey(character.name) === personaKey;

    if (isPersonaInPov) {
      const povPose = (character.pose ?? []).filter((tag) => POV_SAFE_TAG_PATTERN.test(tag));
      const povTagLine = joinTagList(
        [
          ...(povPose.length ? povPose : []),
          ...(character.interactions ?? []),
          ...(character.objects ?? []),
        ],
        isNovelAI
      );
      if (!povTagLine) continue;
      compiledCharacters.push({
        prompt: joinTagList(['pov hands', povTagLine], isNovelAI),
        negativePrompt: joinTagList([character.negativePrompt], isNovelAI),
        position: 'auto',
      });
      continue;
    }

    const framing = character.framing ?? defaultFraming;
    const facing = character.facing;
    const contextTags = [...(character.pose ?? []), ...(character.interactions ?? [])];
    const profile = matchProfile(character.name, options.characterProfiles);
    const canon = matchCanon(character.name, options.visualCanon);
    const rawAppearance = joinTagList([
      profile?.appearance,
      canon?.appearance,
      character.appearance,
    ]);
    const appearance = pruneHiddenAppearanceTraits(rawAppearance, framing, facing, contextTags);

    let outfitText = '';
    if (character.outfitOverride?.trim()) {
      outfitText = character.outfitOverride.trim();
    } else if (profile?.outfits?.length) {
      const activeSlot =
        profile.outfits.find((slot) => slot.id === profile.activeOutfitId) ?? profile.outfits[0];
      if (activeSlot) outfitText = compileOutfitForFraming(activeSlot, framing, options.mode);
    }

    const expressionTags =
      facing === 'back' && !contextTags.some((tag) => LOOKING_BACK_PATTERN.test(tag))
        ? []
        : (character.expression ?? []);

    const charTagLine = joinTagList(
      [
        character.subject || profile?.gender,
        facing === 'back' ? 'facing away' : undefined,
        stripSubjectCountTags(appearance),
        outfitText,
        ...(character.interactions ?? []),
        ...(character.pose ?? []),
        ...expressionTags,
        ...(character.state ?? []),
        ...(character.objects ?? []),
      ],
      isNovelAI
    );
    const charPrompt = character.prose
      ? charTagLine
        ? `${charTagLine}. ${character.prose}`
        : character.prose
      : charTagLine;
    compiledCharacters.push({
      prompt: charPrompt,
      negativePrompt: joinTagList([character.negativePrompt], isNovelAI),
      ...(character.position ? { position: character.position } : {}),
    });
  }

  if (
    directingMode === 'ensemble' &&
    isNovelAI &&
    compiledCharacters.length >= 2 &&
    !compiledCharacters.some((entry) => entry.position && entry.position !== 'auto')
  ) {
    const count = compiledCharacters.length;
    for (let i = 0; i < count; i++) {
      const x = count === 1 ? 0.5 : Math.round((0.2 + (0.6 * i) / (count - 1)) * 100) / 100;
      compiledCharacters[i] = { ...compiledCharacters[i]!, position: { x, y: 0.5 } };
    }
  }

  const negativePrompt = joinTagList([options.fixedNegative, dynamicNegative], isNovelAI);
  const allowed = options.allowedAspects?.length ? options.allowedAspects : DEFAULT_ALLOWED_ASPECTS;
  const aspect =
    options.aspectMode === 'auto' && cut.aspect && allowed.includes(cut.aspect)
      ? cut.aspect
      : undefined;

  if (isNovelAI) {
    return {
      prompt: basePrompt,
      negativePrompt,
      ...(compiledCharacters.length ? { characters: compiledCharacters } : {}),
      ...(aspect ? { aspect } : {}),
    };
  }

  // ComfyUI flat prompt: preserve tag ordering cleanly and append character blocks + prose
  const flatBlocks = [
    baseTagLine,
    ...compiledCharacters.map((entry) => entry.prompt).filter(Boolean),
  ].filter(Boolean);
  const flatPrompt = cut.scene.prose
    ? `${flatBlocks.join('\n\n')}\n\n${cut.scene.prose}`
    : flatBlocks.join('\n\n');
  return {
    prompt: flatPrompt,
    negativePrompt,
    ...(aspect ? { aspect } : {}),
  };
}

export function extractSelectiveContinuitySummary(
  cut: StructuredIllustrationCut | undefined,
  fallbackPrompt: string,
  caption: string
): string {
  if (!cut) {
    return [caption.trim(), fallbackPrompt.trim().slice(0, 320)]
      .filter(Boolean)
      .join(' — ')
      .slice(0, 480);
  }
  const parts: string[] = [];
  if (cut.scene.environment?.length) {
    parts.push(`setting/lighting: ${cut.scene.environment.join(', ')}`);
  }
  if (cut.scene.objects?.length) {
    parts.push(`scene objects: ${cut.scene.objects.join(', ')}`);
  }
  const charSticky = (cut.characters ?? [])
    .map((character) => {
      const sticky = [
        character.outfitOverride ? `outfit(${character.outfitOverride})` : '',
        character.state?.length ? `state(${character.state.join(', ')})` : '',
      ].filter(Boolean);
      if (!sticky.length) return '';
      return `${character.name || character.subject || 'character'}: ${sticky.join(', ')}`;
    })
    .filter(Boolean);
  if (charSticky.length) parts.push(charSticky.join('; '));
  if (!parts.length && caption.trim()) parts.push(caption.trim());
  return parts.join(' | ').slice(0, 480);
}

export function selectNovelAIReferences<
  T extends { ref: string; role: 'character' | 'style' | 'outfit' },
>(
  available: readonly T[],
  options: {
    policy?: 'ai' | 'prompt' | 'female' | 'male' | 'persona';
    aiSelectedIndices?: readonly number[];
    characters?: readonly { name?: string; subject?: string; prompt?: string }[];
    characterProfiles?: readonly {
      name: string;
      gender?: 'girl' | 'boy' | 'other';
      referenceRef?: string;
    }[];
    personaName?: string;
  }
): T[] {
  const policy = options.policy ?? 'ai';
  const aiPicked: T[] = [];
  const seenAi = new Set<string>();
  for (const number of options.aiSelectedIndices ?? []) {
    const entry = available[number - 1];
    if (!entry || seenAi.has(entry.ref)) continue;
    seenAi.add(entry.ref);
    aiPicked.push(entry);
  }
  if (policy === 'ai') return aiPicked;

  const nonCharacter = aiPicked.filter((entry) => entry.role !== 'character');
  const charRefMap = new Map(
    available.filter((entry) => entry.role === 'character').map((entry) => [entry.ref, entry])
  );
  const profiles = options.characterProfiles ?? [];
  type Candidate = { ref: T; name: string; gender?: 'girl' | 'boy' | 'other' };
  const candidates: Candidate[] = [];
  const seenCharRefs = new Set<string>();
  for (const character of options.characters ?? []) {
    const charName = character.name?.trim().toLowerCase() ?? '';
    const charPrompt = character.prompt?.toLowerCase() ?? '';
    const matchedProfile = profiles.find((profile) => {
      if (!profile.referenceRef || !charRefMap.has(profile.referenceRef)) return false;
      const pName = profile.name.trim().toLowerCase();
      if (!pName) return false;
      return (charName && pName === charName) || (pName.length >= 2 && charPrompt.includes(pName));
    });
    if (!matchedProfile?.referenceRef || seenCharRefs.has(matchedProfile.referenceRef)) continue;
    const refEntry = charRefMap.get(matchedProfile.referenceRef);
    if (!refEntry) continue;
    seenCharRefs.add(matchedProfile.referenceRef);
    const inferredGender: 'girl' | 'boy' | 'other' | undefined =
      matchedProfile.gender ??
      (character.subject === 'girl' || character.subject === 'boy' || character.subject === 'other'
        ? character.subject
        : undefined);
    candidates.push({ ref: refEntry, name: matchedProfile.name, gender: inferredGender });
  }

  let chosenChar: T | undefined;
  if (candidates.length) {
    if (policy === 'female') {
      chosenChar = (candidates.find((c) => c.gender === 'girl') ?? candidates[0])!.ref;
    } else if (policy === 'male') {
      chosenChar = (candidates.find((c) => c.gender === 'boy') ?? candidates[0])!.ref;
    } else if (policy === 'persona') {
      const target = options.personaName?.trim().toLowerCase() ?? '';
      chosenChar = ((target
        ? candidates.find((c) => c.name.trim().toLowerCase() === target)
        : undefined) ?? candidates[0])!.ref;
    } else {
      chosenChar = candidates[0]!.ref;
    }
  } else {
    chosenChar = aiPicked.find((entry) => entry.role === 'character');
  }

  const result: T[] = [];
  const added = new Set<string>();
  for (const item of [...(chosenChar ? [chosenChar] : []), ...nonCharacter]) {
    if (added.has(item.ref)) continue;
    added.add(item.ref);
    result.push(item);
  }
  return result;
}
