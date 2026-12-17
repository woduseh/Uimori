import { useId, useMemo, type CSSProperties } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import { inferNativeVisualRole } from '../../../core/native-visuals.js';
import type {
  NativeFigureScale,
  NativeFigureStyleName,
  NativeStageAspect,
  NativeStageFraming,
  NativeVisualAtmosphere,
  NativeVisualDensity,
  NativeWork,
  WorkSurfacePalette,
} from '../../../core/native-work.js';
import { packageImageBlobUrl, packageImageThumbnailUrl } from '../../../core/package-images.js';
import { DEFAULT_PALETTE_COLORS } from '../../../core/theme-palettes.js';
import { isSafeThemeColor } from '../../../core/themes.js';
import { Chip } from '../../ui/Chip.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { MoonIcon, SunIcon } from '../../ui/ui-icons.js';
import { resolveWorkProseAttributes } from '../reader/visuals/visual-state.js';
import { storyUiStyleLabel, themeText } from './builtin-labels.js';
import {
  FIGURE_SCALE_LABELS,
  FIGURE_STYLE_LABELS,
  VISUAL_DENSITY_LABELS,
} from './visual-labels.js';

function safeColor(value: string | undefined, fallback: string): string {
  return value && isSafeThemeColor(value.trim()) ? value.trim() : fallback;
}

function PreviewBackdropArtwork() {
  const skyId = useId();
  const lampId = useId();
  return (
    <svg
      className="scene-stage-backdrop studio-preview-svg-art"
      viewBox="0 0 320 180"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={skyId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#26334d" />
          <stop offset="62%" stopColor="#465874" />
          <stop offset="100%" stopColor="#85746c" />
        </linearGradient>
        <radialGradient id={lampId} cx="26%" cy="22%" r="48%">
          <stop offset="0%" stopColor="#f6dfae" stopOpacity="0.6" />
          <stop offset="100%" stopColor="#f6dfae" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="320" height="180" fill={`url(#${skyId})`} />
      <rect width="320" height="180" fill={`url(#${lampId})`} />
      <rect x="0" y="132" width="320" height="48" fill="#1b1e28" fillOpacity="0.52" />
      <rect x="28" y="34" width="76" height="84" rx="2" fill="#e9dcc2" fillOpacity="0.22" />
      <line
        x1="66"
        y1="34"
        x2="66"
        y2="118"
        stroke="#1e222d"
        strokeOpacity="0.35"
        strokeWidth="2"
      />
      <line
        x1="28"
        y1="76"
        x2="104"
        y2="76"
        stroke="#1e222d"
        strokeOpacity="0.35"
        strokeWidth="2"
      />
      <rect x="218" y="30" width="74" height="104" rx="2" fill="#231f24" fillOpacity="0.58" />
      <rect x="226" y="42" width="12" height="22" fill="#9c5a4a" fillOpacity="0.82" />
      <rect x="241" y="46" width="10" height="18" fill="#c9a56b" fillOpacity="0.8" />
      <rect x="255" y="40" width="11" height="24" fill="#5b7382" fillOpacity="0.82" />
      <rect x="226" y="76" width="58" height="4" fill="#151317" fillOpacity="0.65" />
      <rect x="226" y="106" width="58" height="4" fill="#151317" fillOpacity="0.65" />
    </svg>
  );
}

function PreviewActorSilhouette({ variant }: { variant: 'primary' | 'secondary' }) {
  const coat = variant === 'primary' ? '#364663' : '#5e4a44';
  const collar = variant === 'primary' ? '#efe3cb' : '#ddd3c4';
  const hair = variant === 'primary' ? '#202430' : '#352a28';
  return (
    <svg
      className="scene-stage-actor-img studio-preview-actor-svg"
      viewBox="0 0 120 180"
      aria-hidden="true"
    >
      <ellipse cx="60" cy="46" rx="22" ry="25" fill={hair} />
      <circle cx="60" cy="50" r="17" fill="#efe2d4" />
      <path d="M40 44 C46 28, 74 28, 80 44 C72 37, 48 37, 40 44 Z" fill={hair} />
      <path d="M24 180 L34 94 C38 80, 48 74, 60 74 C72 74, 82 80, 86 94 L96 180 Z" fill={coat} />
      <path d="M51 74 L60 94 L69 74 Z" fill={collar} />
    </svg>
  );
}

function PreviewFigureArtwork() {
  const gradId = useId();
  return (
    <svg
      className="native-figure-img studio-preview-figure-svg"
      viewBox="0 0 280 158"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#2c3952" />
          <stop offset="55%" stopColor="#56637a" />
          <stop offset="100%" stopColor="#a48870" />
        </linearGradient>
      </defs>
      <rect width="280" height="158" fill={`url(#${gradId})`} />
      <circle cx="212" cy="44" r="24" fill="#f5e3be" fillOpacity="0.42" />
      <path
        d="M0 112 Q78 94 148 110 T280 104 L280 158 L0 158 Z"
        fill="#1d222e"
        fillOpacity="0.72"
      />
      <rect x="44" y="54" width="62" height="68" rx="2" fill="#1f2430" fillOpacity="0.76" />
      <rect x="52" y="64" width="20" height="24" fill="#f3d89c" fillOpacity="0.75" />
      <rect x="78" y="64" width="20" height="24" fill="#f3d89c" fillOpacity="0.58" />
    </svg>
  );
}

export function NativeWorkPresentationPreview({
  work,
  entities,
  previewMode,
  activeLookName,
  looksNames,
  onChangeMode,
  onChangeLook,
}: {
  work: NativeWork;
  entities: readonly NarrativeEntity[];
  previewMode: 'light' | 'dark';
  activeLookName: string;
  looksNames: readonly string[];
  onChangeMode: (nextMode: 'light' | 'dark') => void;
  onChangeLook: (nextLook: string) => void;
}) {
  const reader = work.presentation?.reader;
  const storyUi = work.presentation?.storyUi;
  const visuals = work.visuals;

  const selectedThemeInfo = reader?.baseThemeId
    ? themeText({ id: reader.baseThemeId, title: reader.baseThemeId })
    : null;

  const proseStyle = reader?.prose;
  const figureStyle = reader?.figure;
  const stageStyle = reader?.stage;
  const defaultDensity = visuals?.defaultDensity;
  const effectiveDensity: NativeVisualDensity = defaultDensity ?? 'expressive';
  const effectiveFigureStyle: NativeFigureStyleName = figureStyle?.style ?? 'plain';
  const effectiveFigureScale: NativeFigureScale = figureStyle?.defaultScale ?? 'md';
  const effectiveStageAspect: NativeStageAspect = stageStyle?.aspect ?? '16:9';
  const effectiveStageFraming: NativeStageFraming = stageStyle?.framing ?? 'knee';
  const effectiveStageAtmosphere: NativeVisualAtmosphere = stageStyle?.atmosphere ?? 'clear';

  const workProseAttributes = useMemo(
    () => resolveWorkProseAttributes(proseStyle, true),
    [proseStyle]
  );

  const sampleMedia = useMemo(() => {
    const activeEntities = entities.filter((entity) => !entity.archived);
    let backdropUrl: string | undefined;
    let figureUrl: string | undefined;
    const actorUrls: string[] = [];

    for (const image of work.images) {
      if (image.allowedUse === 'profile') continue;
      const explicitAsset = visuals?.assets?.[image.id];
      if (explicitAsset?.use === 'hidden') continue;
      const role = inferNativeVisualRole({
        image,
        explicitAsset,
        entities: activeEntities,
        portraitImageId: work.portraitImageId,
      });
      const thumbUrl = packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash));
      const fullUrl = packageImageBlobUrl(image.blobHash);
      if (role === 'background' && !backdropUrl) {
        backdropUrl = fullUrl;
      } else if ((role === 'cutout' || role === 'portrait') && actorUrls.length < 2) {
        actorUrls.push(fullUrl);
      } else if ((role === 'cg' || role === 'illustration') && !figureUrl) {
        figureUrl = thumbUrl;
      }
      if (backdropUrl && figureUrl && actorUrls.length >= 2) break;
    }
    if (!figureUrl) {
      const fallback = work.images.find(
        (image) => image.allowedUse !== 'profile' && visuals?.assets?.[image.id]?.use !== 'hidden'
      );
      if (fallback) figureUrl = packageImageThumbnailUrl(packageImageBlobUrl(fallback.blobHash));
    }
    return { backdropUrl, figureUrl, actorUrls };
  }, [work.images, work.portraitImageId, visuals?.assets, entities]);

  const previewStyles = useMemo(() => {
    const basePalette = DEFAULT_PALETTE_COLORS[previewMode];
    const readerOverrides = reader?.colors?.[previewMode] ?? {};
    const resolvedBg = safeColor(readerOverrides.bg, basePalette.bg);
    const resolvedPanel = safeColor(readerOverrides.panel, basePalette.panel);
    const resolvedSurface = safeColor(readerOverrides.surface, basePalette.surface);
    const resolvedText = safeColor(readerOverrides.text, basePalette.text);
    const resolvedMuted = safeColor(readerOverrides.muted, basePalette.muted);
    const resolvedLine = safeColor(readerOverrides.line, basePalette.line);
    const resolvedAccent = safeColor(readerOverrides.accent, basePalette.accent);
    const resolvedAccentInk = safeColor(readerOverrides['accent-ink'], basePalette['accent-ink']);
    const resolvedAccentText = safeColor(
      readerOverrides['accent-text'],
      basePalette['accent-text']
    );
    const resolvedAccentLine = safeColor(
      readerOverrides['accent-line'],
      basePalette['accent-line']
    );
    const resolvedAccentSoft = safeColor(
      readerOverrides['accent-soft'],
      basePalette['accent-soft']
    );

    const baseSurface = storyUi?.tokens?.[previewMode];
    const lookSurface = activeLookName
      ? storyUi?.looks?.[activeLookName]?.[previewMode]
      : undefined;
    const mergedSurface: WorkSurfacePalette = {
      ...(baseSurface ?? {}),
      ...(lookSurface ?? {}),
    };
    const radius =
      (activeLookName ? storyUi?.looks?.[activeLookName]?.radius : undefined) ??
      storyUi?.tokens?.radius ??
      10;

    const storyPaper = safeColor(mergedSurface.paper, resolvedPanel);
    const storySurface = safeColor(mergedSurface.surface, resolvedSurface);
    const storyInk = safeColor(mergedSurface.ink, resolvedText);
    const storyMuted = safeColor(mergedSurface.muted, resolvedMuted);
    const storyBorder = safeColor(mergedSurface.border, resolvedLine);
    const storyAccent = safeColor(mergedSurface.accent, resolvedAccent);
    const storyAccentInk = safeColor(mergedSurface.accentInk, resolvedAccentInk);

    const readerStyleRecord: Record<string, string> = {
      '--preview-bg': resolvedBg,
      '--preview-panel': resolvedPanel,
      '--preview-text': resolvedText,
      '--preview-muted': resolvedMuted,
      '--preview-line': resolvedLine,
      '--preview-accent': resolvedAccent,
      '--preview-accent-ink': resolvedAccentInk,
    };
    if (readerOverrides.bg) readerStyleRecord['--bg'] = resolvedBg;
    if (readerOverrides.panel) readerStyleRecord['--panel'] = resolvedPanel;
    if (readerOverrides.surface) readerStyleRecord['--surface'] = resolvedSurface;
    if (readerOverrides.text) readerStyleRecord['--text'] = resolvedText;
    if (readerOverrides.muted) readerStyleRecord['--muted'] = resolvedMuted;
    if (readerOverrides.line) readerStyleRecord['--line'] = resolvedLine;
    if (readerOverrides.accent) readerStyleRecord['--accent'] = resolvedAccent;
    if (readerOverrides['accent-ink']) readerStyleRecord['--accent-ink'] = resolvedAccentInk;
    if (readerOverrides['accent-text']) readerStyleRecord['--accent-text'] = resolvedAccentText;
    if (readerOverrides['accent-line']) readerStyleRecord['--accent-line'] = resolvedAccentLine;
    if (readerOverrides['accent-soft']) readerStyleRecord['--accent-soft'] = resolvedAccentSoft;

    return {
      readerStyle: readerStyleRecord as CSSProperties,
      storyStyle: {
        '--preview-story-paper': storyPaper,
        '--preview-story-surface': storySurface,
        '--preview-story-ink': storyInk,
        '--preview-story-muted': storyMuted,
        '--preview-story-border': storyBorder,
        '--preview-story-accent': storyAccent,
        '--preview-story-accent-ink': storyAccentInk,
        '--preview-story-radius': `${radius}px`,
      } as CSSProperties,
    };
  }, [previewMode, reader?.colors, storyUi?.tokens, storyUi?.looks, activeLookName]);

  const densityLabel = defaultDensity ? VISUAL_DENSITY_LABELS[defaultDensity] : '연출 자동';
  const stageMetaText = [
    densityLabel,
    storyUi?.baseStyle ? storyUiStyleLabel(storyUi.baseStyle) : '',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <aside
      className="studio-preview-rail"
      aria-label="리더와 이야기 UI 실시간 미리보기"
      data-testid="presentation-live-preview"
    >
      <div className="studio-preview-card">
        <div className="studio-preview-card-head">
          <div className="studio-preview-card-title">
            <span className="studio-preview-kicker">{'실시간 비주얼 미리보기'}</span>
            <span className="studio-preview-sub">
              {'본문 질감, 액자, 무대, 색상 변경이 즉시 반영돼요.'}
            </span>
          </div>
          <SegmentedControl<'light' | 'dark'>
            label="미리보기 테마 모드"
            size="compact"
            value={previewMode}
            options={[
              { value: 'light', label: '라이트', icon: SunIcon },
              { value: 'dark', label: '다크', icon: MoonIcon },
            ]}
            onChange={onChangeMode}
          />
        </div>

        {looksNames.length > 0 && (
          <div className="studio-preview-looks" role="group" aria-label="미리보기 look 선택">
            <Chip aria-pressed={activeLookName === ''} onClick={() => onChangeLook('')}>
              {'기본 표면'}
            </Chip>
            {looksNames.map((name) => (
              <Chip
                key={name}
                aria-pressed={activeLookName === name}
                onClick={() => onChangeLook(name)}
              >
                {`look="${name}"`}
              </Chip>
            ))}
          </div>
        )}

        <div
          className="studio-theme-stage"
          data-preview-theme={previewMode}
          data-preview-density={effectiveDensity}
          data-preview-base-theme={reader?.baseThemeId ?? undefined}
          {...workProseAttributes}
          style={previewStyles.readerStyle}
        >
          <div className="studio-theme-stage-bar">
            <span className="studio-theme-stage-pill">
              {selectedThemeInfo?.title ?? '앱 기본 레이아웃'}
            </span>
            <span className="studio-theme-stage-meta">{stageMetaText}</span>
          </div>

          {effectiveDensity === 'vn' && (
            <div
              className="scene-stage is-embedded studio-preview-vn-stage"
              data-aspect={effectiveStageAspect}
              data-framing={effectiveStageFraming}
              data-atmosphere={effectiveStageAtmosphere}
              data-testid="presentation-preview-stage"
            >
              <div className="scene-stage-viewport">
                {sampleMedia.backdropUrl ? (
                  <img
                    className="scene-stage-backdrop"
                    src={sampleMedia.backdropUrl}
                    alt=""
                    aria-hidden="true"
                  />
                ) : (
                  <PreviewBackdropArtwork />
                )}
                <div className="scene-stage-actors" data-actor-count="2">
                  <div className="scene-stage-actor" data-slot="0" data-focused="true">
                    {sampleMedia.actorUrls[0] ? (
                      <img
                        className="scene-stage-actor-img"
                        src={sampleMedia.actorUrls[0]}
                        alt=""
                        aria-hidden="true"
                      />
                    ) : (
                      <PreviewActorSilhouette variant="primary" />
                    )}
                  </div>
                  <div
                    className="scene-stage-actor"
                    data-slot="1"
                    data-focused="false"
                    data-dimmed="true"
                  >
                    {sampleMedia.actorUrls[1] ? (
                      <img
                        className="scene-stage-actor-img"
                        src={sampleMedia.actorUrls[1]}
                        alt=""
                        aria-hidden="true"
                      />
                    ) : (
                      <PreviewActorSilhouette variant="secondary" />
                    )}
                  </div>
                </div>
                <div
                  className="scene-stage-atmosphere"
                  data-atmosphere={effectiveStageAtmosphere}
                  aria-hidden="true"
                />
                <div className="scene-stage-footer">
                  <span className="scene-stage-location">{'구도심 서점'}</span>
                  <span className="scene-stage-speaker">{'서하'}</span>
                </div>
              </div>
            </div>
          )}

          <div className="source studio-preview-source" data-testid="presentation-preview-prose">
            <div className="source-reading-content studio-preview-prose-sheet">
              <div className="prose studio-preview-prose">
                <div className="reading-markdown-content">
                  <p>{'오후 여덟 시, 유리문에 매달린 황동 종이 잔잔히 울렸다.'}</p>
                  <p>
                    <span className="reading-quote" data-quote-role="dialogue">
                      {'“우산은 문 앞에 두시면 됩니다. 오늘은 안개가 유난히 짙네요.”'}
                    </span>
                  </p>
                  <hr />
                  <p>{'젖은 외투 끝에서 빗방울이 떨어지며 서점 바닥에 작은 무늬를 남겼다.'}</p>
                </div>
              </div>
            </div>
          </div>

          {effectiveDensity === 'off' ? (
            <p className="studio-preview-off-note" data-testid="presentation-preview-off-note">
              {'기본 화면 연출이 꺼져 있어 본문 디자인만 적용돼요.'}
            </p>
          ) : (
            <figure
              className="native-figure studio-preview-figure"
              data-frame={effectiveFigureStyle}
              data-scale={effectiveFigureScale}
              data-testid="presentation-preview-figure"
            >
              <div className="native-figure-frame">
                {sampleMedia.figureUrl ? (
                  <img
                    className="native-figure-img studio-preview-figure-img"
                    src={sampleMedia.figureUrl}
                    alt=""
                    aria-hidden="true"
                  />
                ) : (
                  <PreviewFigureArtwork />
                )}
              </div>
              <figcaption className="native-figure-caption">
                <span className="native-figure-caption-main">{'안개 낀 저녁의 서점'}</span>
                <span className="native-figure-caption-sub">
                  {`${FIGURE_STYLE_LABELS[effectiveFigureStyle]}, ${FIGURE_SCALE_LABELS[effectiveFigureScale]}`}
                </span>
              </figcaption>
            </figure>
          )}

          <div className="studio-preview-story-frame" style={previewStyles.storyStyle}>
            <div className="studio-preview-story-head">
              <strong>{'현황판'}</strong>
              <span className="studio-preview-story-chip">
                {activeLookName ? `look="${activeLookName}"` : '기본 표면'}
              </span>
            </div>
            <div className="studio-preview-story-grid">
              <div className="studio-preview-story-cell">
                <small>{'장소'}</small>
                <span>{'구도심 서점'}</span>
              </div>
              <div className="studio-preview-story-cell">
                <small>{'시간대'}</small>
                <span>{'비 오는 저녁'}</span>
              </div>
            </div>
            <div className="studio-preview-story-footer">
              <span className="studio-preview-story-pill">{'강조 포인트'}</span>
              <small>{'보조 안내 문구'}</small>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
