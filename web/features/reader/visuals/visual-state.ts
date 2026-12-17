import type {
  NativeFigureScale,
  NativeFigureStyle,
  NativeFigureStyleName,
  NativeProseStyle,
  NativeReaderPresentation,
  NativeStageAspect,
  NativeStageFraming,
  NativeStageStyle,
  NativeVisualAssetFraming,
  NativeVisualAtmosphere,
  NativeVisualDensity,
  NativeVisualRole,
} from '../../../../core/native-work.js';
import type {
  PresentationVisualScene,
  SceneVisualBeat,
  SceneVisualStageActor,
  SceneVisualStageBackdrop,
  WorkVisualDefaults,
} from '../../../../core/native-visual-scene.js';

export type VisualReaderPresentationLike = {
  baseThemeId?: NativeReaderPresentation['baseThemeId'];
  colors?: {
    light?: NonNullable<NativeReaderPresentation['colors']>['light'];
    dark?: NonNullable<NativeReaderPresentation['colors']>['dark'];
  };
  prose?: NativeProseStyle;
  stage?: NativeStageStyle;
  figure?: NativeFigureStyle;
};

export type VisualSceneLike = Omit<PresentationVisualScene, 'resolvedReaderPresentation'> & {
  resolvedReaderPresentation?: VisualReaderPresentationLike;
};

export const VISUAL_DENSITY_CHOICES = ['work', 'off', 'subtle', 'expressive', 'vn'] as const;
export type ReaderVisualDensityChoice = (typeof VISUAL_DENSITY_CHOICES)[number];

export const VISUAL_SCALE_CHOICES = ['sm', 'md', 'lg'] as const;

export type ReaderVisualPreferences = {
  density: ReaderVisualDensityChoice;
  scale: NativeFigureScale;
  hasExplicitScale: boolean;
  workDesignEnabled: boolean;
  stageSize: NativeFigureScale;
  stageCollapsed: boolean;
};

export type VisualMediaSlotDisplay = 'hidden' | 'stage-anchor' | 'banner' | 'inline-cut' | 'figure';

export type ResolvedStageActor = SceneVisualStageActor & {
  slotKey: string;
};

export type ComputedStageState = {
  backdrop?: SceneVisualStageBackdrop;
  actors: ResolvedStageActor[];
  focus?: number;
  atmosphere: NativeVisualAtmosphere;
  aspect: NativeStageAspect;
  framing: NativeStageFraming;
  locationName?: string;
  activeBeatOrdinal: number;
};

const SAFE_VISUAL_IMAGE_URL_RE =
  /^\/api\/(?:package-image-blobs\/[a-f0-9]{64}|assets\/[A-Za-z0-9_-]+|illustration-images\/[A-Za-z0-9_-]+)$/u;

export function isSafeVisualImageUrl(value: unknown): value is string {
  return typeof value === 'string' && SAFE_VISUAL_IMAGE_URL_RE.test(value);
}

export function resolveEffectiveVisualDensity(
  choice: ReaderVisualDensityChoice,
  workDefaults?: Pick<WorkVisualDefaults, 'defaultDensity'>
): NativeVisualDensity {
  if (choice !== 'work') return choice;
  return workDefaults?.defaultDensity ?? 'expressive';
}

export function resolveEffectiveFigureScale(
  pref: Pick<ReaderVisualPreferences, 'scale' | 'hasExplicitScale'>,
  workDefaults?: Pick<WorkVisualDefaults, 'figure'>
): NativeFigureScale {
  if (pref.hasExplicitScale) return pref.scale;
  return workDefaults?.figure?.defaultScale ?? pref.scale;
}

export function resolveEffectiveFigureStyle(
  workDefaults?: Pick<WorkVisualDefaults, 'figure'>,
  override?: NativeFigureStyleName
): NativeFigureStyleName {
  return override ?? workDefaults?.figure?.style ?? 'plain';
}

export function resolveEffectiveStageStyle(
  workDefaults?: Pick<WorkVisualDefaults, 'stage'>,
  override?: NativeStageStyle
): Required<Pick<NativeStageStyle, 'aspect' | 'framing' | 'atmosphere'>> {
  return {
    aspect: override?.aspect ?? workDefaults?.stage?.aspect ?? '16:9',
    framing: override?.framing ?? workDefaults?.stage?.framing ?? 'knee',
    atmosphere: override?.atmosphere ?? workDefaults?.stage?.atmosphere ?? 'clear',
  };
}

export function resolveWorkProseAttributes(
  prose: NativeProseStyle | undefined,
  workDesignEnabled: boolean
): Record<string, string | undefined> {
  if (!workDesignEnabled || !prose) return {};
  return {
    'data-work-surface': prose.surface && prose.surface !== 'plain' ? prose.surface : undefined,
    'data-work-typeface':
      prose.typeface && prose.typeface !== 'reader' ? prose.typeface : undefined,
    'data-work-frame': prose.frame && prose.frame !== 'none' ? prose.frame : undefined,
    'data-work-dialogue': prose.dialogue && prose.dialogue !== 'plain' ? prose.dialogue : undefined,
    'data-work-divider': prose.divider ? prose.divider : undefined,
    'data-work-dropcap': prose.dropCap ? 'true' : undefined,
  };
}

export function shouldEnableWorkDialogue(
  prose: NativeProseStyle | undefined,
  workDesignEnabled: boolean,
  readerEmphasis: 'off' | 'subtle' | 'strong',
  hasExplicitReadability: boolean
): boolean {
  if (!workDesignEnabled) return false;
  if (!prose?.dialogue || prose.dialogue === 'plain') return false;
  if (readerEmphasis !== 'off') return false;
  return !hasExplicitReadability;
}

export function isStageDrivingRole(
  role: NativeVisualRole | string | undefined,
  stageActive: boolean
): boolean {
  if (role === 'background' || role === 'cutout') return true;
  if (role === 'portrait' && stageActive) return true;
  return false;
}

export function hasRenderableStage(visualScene: VisualSceneLike | undefined): boolean {
  if (!visualScene) return false;
  if (visualScene.initial.mode === 'none') return false;
  if (visualScene.initial.backdrop && isSafeVisualImageUrl(visualScene.initial.backdrop.url)) {
    return true;
  }
  if (visualScene.initial.actors.some((actor) => isSafeVisualImageUrl(actor.url))) {
    return true;
  }
  return visualScene.beats.some(
    (beat) =>
      isSafeVisualImageUrl(beat.url) &&
      (beat.role === 'background' || beat.role === 'cutout' || beat.role === 'portrait')
  );
}

export function classifyMediaSlotDisplay({
  density,
  role,
  stageActive,
}: {
  density: NativeVisualDensity;
  role?: NativeVisualRole | string;
  stageActive: boolean;
}): VisualMediaSlotDisplay {
  if (density === 'off') return 'hidden';
  if (density === 'vn') {
    if (stageActive && isStageDrivingRole(role, true)) return 'stage-anchor';
    if (role === 'background') return 'banner';
    if (role === 'cutout' || role === 'portrait' || role === 'icon') return 'inline-cut';
    return 'figure';
  }
  if (role === 'background') return 'banner';
  if (role === 'cutout' || role === 'portrait' || role === 'icon') return 'inline-cut';
  return 'figure';
}

function actorIdentityKey(actor: {
  entityId?: string;
  entitySlug?: string;
  imageId: string;
}): string {
  return actor.entityId
    ? `entity:${actor.entityId}`
    : actor.entitySlug
      ? `slug:${actor.entitySlug.toLowerCase()}`
      : `img:${actor.imageId}`;
}

function matchActorSlot(
  actors: readonly ResolvedStageActor[],
  beat: Pick<SceneVisualBeat, 'entityId' | 'entitySlug' | 'imageId'>
): number {
  if (beat.entityId) {
    const idx = actors.findIndex((actor) => actor.entityId === beat.entityId);
    if (idx >= 0) return idx;
  }
  if (beat.entitySlug) {
    const slug = beat.entitySlug.toLowerCase();
    const idx = actors.findIndex((actor) => actor.entitySlug?.toLowerCase() === slug);
    if (idx >= 0) return idx;
  }
  return actors.findIndex((actor) => actor.imageId === beat.imageId);
}

export function computeStageStateAtBeat(
  visualScene: VisualSceneLike,
  activeBeatOrdinal: number,
  stageStyleOverride?: NativeStageStyle
): ComputedStageState {
  const stageDefaults = resolveEffectiveStageStyle(
    visualScene.workVisualDefaults,
    stageStyleOverride ?? visualScene.resolvedReaderPresentation?.stage
  );
  const initial = visualScene.initial;
  let backdrop: SceneVisualStageBackdrop | undefined =
    initial.backdrop && isSafeVisualImageUrl(initial.backdrop.url)
      ? { ...initial.backdrop }
      : undefined;
  const actors: ResolvedStageActor[] = initial.actors
    .filter((actor) => isSafeVisualImageUrl(actor.url))
    .slice(0, 3)
    .map((actor) => ({
      ...actor,
      slotKey: actorIdentityKey(actor),
    }));

  let focus: number | undefined;
  if (initial.focusEntityId) {
    const idx = actors.findIndex((actor) => actor.entityId === initial.focusEntityId);
    if (idx >= 0) focus = idx;
  }
  if (focus === undefined && initial.focus !== undefined && actors[initial.focus]) {
    focus = initial.focus;
  }

  const lastTouched: number[] = actors.map((_, idx) => (idx === focus ? 1 : 0));
  let touchClock = 2;
  let locationName = initial.locationName;
  const atmosphere: NativeVisualAtmosphere = initial.atmosphere ?? stageDefaults.atmosphere;

  if (activeBeatOrdinal >= 0) {
    const orderedBeats = [...visualScene.beats]
      .filter((beat) => beat.ordinal <= activeBeatOrdinal && isSafeVisualImageUrl(beat.url))
      .sort((a, b) => a.ordinal - b.ordinal);

    for (const beat of orderedBeats) {
      if (beat.role === 'background') {
        backdrop = {
          imageId: beat.imageId,
          url: beat.url,
          role: beat.role,
          ...(beat.alt ? { alt: beat.alt } : {}),
          ...(beat.framing ? { framing: beat.framing } : {}),
        };
        if (beat.alt) locationName = beat.alt;
        continue;
      }

      if (beat.role === 'cutout' || beat.role === 'portrait') {
        const existingIdx = matchActorSlot(actors, beat);
        if (existingIdx >= 0) {
          const prev = actors[existingIdx]!;
          actors[existingIdx] = {
            ...prev,
            imageId: beat.imageId,
            url: beat.url,
            role: beat.role,
            ...(beat.outfitId ? { outfitId: beat.outfitId } : {}),
            ...(beat.expression ? { expression: beat.expression } : {}),
            ...(beat.alt ? { alt: beat.alt } : {}),
            ...(beat.framing ? { framing: beat.framing } : {}),
          };
          focus = existingIdx;
          lastTouched[existingIdx] = touchClock++;
        } else {
          const added: ResolvedStageActor = {
            ...(beat.entityId ? { entityId: beat.entityId } : {}),
            ...(beat.entitySlug ? { entitySlug: beat.entitySlug } : {}),
            imageId: beat.imageId,
            url: beat.url,
            role: beat.role,
            ...(beat.outfitId ? { outfitId: beat.outfitId } : {}),
            ...(beat.expression ? { expression: beat.expression } : {}),
            ...(beat.alt ? { alt: beat.alt } : {}),
            ...(beat.framing ? { framing: beat.framing } : {}),
            slotKey: actorIdentityKey(beat),
          };
          if (actors.length < 3) {
            actors.push(added);
            lastTouched.push(touchClock++);
            focus = actors.length - 1;
          } else {
            let replaceIdx = 0;
            let oldest = Number.POSITIVE_INFINITY;
            for (let i = 0; i < actors.length; i++) {
              if (i === focus) continue;
              const touched = lastTouched[i] ?? 0;
              if (touched < oldest) {
                oldest = touched;
                replaceIdx = i;
              }
            }
            actors[replaceIdx] = added;
            lastTouched[replaceIdx] = touchClock++;
            focus = replaceIdx;
          }
        }
      }
    }
  }

  return {
    ...(backdrop ? { backdrop } : {}),
    actors,
    ...(focus !== undefined ? { focus } : {}),
    atmosphere,
    aspect: stageDefaults.aspect,
    framing: stageDefaults.framing,
    ...(locationName ? { locationName } : {}),
    activeBeatOrdinal,
  };
}

export function framingObjectPosition(
  framing: NativeVisualAssetFraming | undefined,
  defaultY = 0.5
): string {
  const x =
    typeof framing?.focalX === 'number' && Number.isFinite(framing.focalX)
      ? Math.max(0, Math.min(1, framing.focalX))
      : 0.5;
  const y =
    typeof framing?.focalY === 'number' && Number.isFinite(framing.focalY)
      ? Math.max(0, Math.min(1, framing.focalY))
      : defaultY;
  return `${Math.round(x * 100)}% ${Math.round(y * 100)}%`;
}

export function framingImageScale(
  framing: NativeVisualAssetFraming | undefined
): number | undefined {
  if (typeof framing?.scale !== 'number' || !Number.isFinite(framing.scale)) return undefined;
  return Math.max(0.5, Math.min(2.5, framing.scale));
}

export function mergeResolvedReaderPresentation(
  chatPresentation?: VisualReaderPresentationLike,
  scenePresentation?: VisualReaderPresentationLike
): VisualReaderPresentationLike | undefined {
  if (!chatPresentation && !scenePresentation) return undefined;
  if (!scenePresentation) return chatPresentation;
  if (!chatPresentation) return scenePresentation;
  return {
    ...scenePresentation,
    ...chatPresentation,
    ...(chatPresentation.prose || scenePresentation.prose
      ? { prose: { ...scenePresentation.prose, ...chatPresentation.prose } }
      : {}),
    ...(chatPresentation.stage || scenePresentation.stage
      ? { stage: { ...scenePresentation.stage, ...chatPresentation.stage } }
      : {}),
    ...(chatPresentation.figure || scenePresentation.figure
      ? { figure: { ...scenePresentation.figure, ...chatPresentation.figure } }
      : {}),
  };
}

const RAW_IMG_ALIAS_RE = /^\{\{\s*img::([^{}\r\n]+)\}\}$/iu;

function aliasFromRawBeat(raw: string): string {
  const match = RAW_IMG_ALIAS_RE.exec(raw.trim());
  return match?.[1]?.trim().toLowerCase() ?? '';
}

export function matchMediaSlotsToBeats(
  slots: readonly { id: string; ordinal: number; alias: string; url: string }[],
  beats: readonly SceneVisualBeat[] | undefined
): Map<string, SceneVisualBeat> {
  const matched = new Map<string, SceneVisualBeat>();
  if (!beats?.length || !slots.length) return matched;
  let cursor = 0;
  for (const slot of slots) {
    const slotAlias = slot.alias.trim().toLowerCase();
    let foundIndex = -1;
    for (let i = cursor; i < beats.length; i++) {
      const beat = beats[i]!;
      const beatAlias = aliasFromRawBeat(beat.raw);
      if ((beatAlias && beatAlias === slotAlias) || beat.url === slot.url) {
        foundIndex = i;
        break;
      }
    }
    if (foundIndex >= 0) {
      matched.set(slot.id, beats[foundIndex]!);
      cursor = foundIndex + 1;
      continue;
    }
    const fallback = beats.find((beat) => {
      const beatAlias = aliasFromRawBeat(beat.raw);
      return (beatAlias && beatAlias === slotAlias) || beat.url === slot.url;
    });
    if (fallback) matched.set(slot.id, fallback);
  }
  return matched;
}
