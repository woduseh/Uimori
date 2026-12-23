import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import type {
  NativeFigureScale,
  NativeStageAspect,
  NativeStageFraming,
  NativeVisualAssetFraming,
  NativeVisualAtmosphere,
} from '../../../../core/native-work.js';
import {
  isAnimatedAtmosphere,
  useVisualAtmospherePaused,
} from '../../../lib/visual-atmosphere-motion.js';
import { AtmosphereMotionToggle } from '../../../ui/AtmosphereMotionToggle.js';
import { DropdownIcon, ImagesIcon, UpIcon } from '../../../ui/ui-icons.js';
import { framingImageScale, framingObjectPosition, isSafeVisualImageUrl } from './visual-state.js';

export type SceneStageBackdropInput = {
  url: string;
  alt?: string;
  framing?: NativeVisualAssetFraming;
};

export type SceneStageActorInput = {
  slotKey: string;
  url: string;
  label?: string;
  alt?: string;
  expression?: string;
  framing?: NativeVisualAssetFraming;
};

const STAGE_SIZE_OPTIONS: readonly { value: NativeFigureScale; label: string; title: string }[] = [
  { value: 'sm', label: '소', title: '작은 무대' },
  { value: 'md', label: '중', title: '보통 무대' },
  { value: 'lg', label: '대', title: '큰 무대' },
];

export const SceneStage = memo(function SceneStage({
  backdrop,
  actors,
  focus,
  atmosphere = 'clear',
  aspect = '16:9',
  framing = 'knee',
  locationName,
  caption,
  mode = 'dock',
  size = 'md',
  collapsed = false,
  onSizeChange,
  onCollapsedChange,
  onSwitchToInline,
  className,
  style,
}: {
  backdrop?: SceneStageBackdropInput;
  actors: readonly SceneStageActorInput[];
  focus?: number;
  atmosphere?: NativeVisualAtmosphere;
  aspect?: NativeStageAspect;
  framing?: NativeStageFraming;
  locationName?: string;
  caption?: string;
  mode?: 'dock' | 'embedded';
  size?: NativeFigureScale;
  collapsed?: boolean;
  onSizeChange?: (next: NativeFigureScale) => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  onSwitchToInline?: () => void;
  className?: string;
  style?: CSSProperties;
}) {
  const [atmospherePaused, , toggleAtmospherePaused] = useVisualAtmospherePaused();
  const safeBackdrop = backdrop && isSafeVisualImageUrl(backdrop.url) ? backdrop : undefined;
  const safeActors = actors.filter((actor) => isSafeVisualImageUrl(actor.url)).slice(0, 3);
  const [failedUrls, setFailedUrls] = useState<Record<string, boolean>>({});
  const [previousBackdrop, setPreviousBackdrop] = useState<SceneStageBackdropInput | undefined>(
    undefined
  );
  const currentBackdropUrlRef = useRef<string | undefined>(safeBackdrop?.url);

  useEffect(() => {
    const nextUrl = safeBackdrop?.url;
    const prevUrl = currentBackdropUrlRef.current;
    if (prevUrl && nextUrl && prevUrl !== nextUrl) {
      setPreviousBackdrop({ url: prevUrl });
      const timer = setTimeout(() => setPreviousBackdrop(undefined), 280);
      currentBackdropUrlRef.current = nextUrl;
      return () => clearTimeout(timer);
    }
    currentBackdropUrlRef.current = nextUrl;
    return undefined;
  }, [safeBackdrop?.url]);

  const markFailed = (url: string) => {
    setFailedUrls((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  if (!safeBackdrop && safeActors.length === 0) return null;

  const focusedActor =
    focus !== undefined && safeActors[focus]
      ? safeActors[focus]
      : safeActors.length === 1
        ? safeActors[0]
        : undefined;
  const focusedLabel = focusedActor?.label || focusedActor?.alt;
  const collapsedSummary = [locationName, focusedLabel].filter(Boolean).join(', ') || '장면 무대';
  const stageCaption = caption || locationName;

  if (mode === 'dock' && collapsed) {
    return (
      <div
        className={['scene-stage-dock is-collapsed', className].filter(Boolean).join(' ')}
        role="region"
        aria-label={'비주얼 노벨 무대'}
        data-testid="scene-stage-dock"
        data-collapsed="true"
      >
        <div className="scene-stage-collapsed-bar">
          <button
            type="button"
            className="scene-stage-expand-trigger"
            data-testid="scene-stage-expand"
            onClick={() => onCollapsedChange?.(false)}
          >
            <ImagesIcon size={16} aria-hidden="true" className="scene-stage-collapsed-icon" />
            <span className="scene-stage-collapsed-title">{collapsedSummary}</span>
            <span className="scene-stage-collapsed-action">{'무대 펼치기'}</span>
            <DropdownIcon size={14} aria-hidden="true" />
          </button>
          {onSwitchToInline && (
            <button
              type="button"
              className="scene-stage-bar-btn"
              data-testid="scene-stage-inline-switch"
              onClick={onSwitchToInline}
            >
              {'본문형'}
            </button>
          )}
        </div>
      </div>
    );
  }

  const hasValidFocus = focus !== undefined && safeActors[focus] !== undefined;
  const hasAnimatedAtmosphere = isAnimatedAtmosphere(atmosphere);
  const hasDockControls =
    mode === 'dock' && Boolean(onSizeChange || onCollapsedChange || onSwitchToInline);
  const hasStageControls = hasDockControls || hasAnimatedAtmosphere;

  const stageCanvas = (
    <div
      className={['scene-stage', mode === 'embedded' ? 'is-embedded' : 'is-dock', className]
        .filter(Boolean)
        .join(' ')}
      data-aspect={aspect}
      data-framing={framing}
      data-atmosphere={atmosphere}
      data-size={size}
      data-actor-count={safeActors.length}
      data-has-backdrop={safeBackdrop && !failedUrls[safeBackdrop.url] ? 'true' : undefined}
      data-has-controls={hasStageControls ? 'true' : undefined}
      data-testid={mode === 'dock' ? 'scene-stage' : 'story-ui-stage'}
      style={style}
    >
      {hasStageControls && (
        <div
          className="scene-stage-controls"
          role="toolbar"
          aria-label={hasDockControls ? '무대 크기와 표시' : '배경 움직임 제어'}
        >
          {hasDockControls && onSizeChange && (
            <div className="scene-stage-size-group" role="radiogroup" aria-label={'무대 크기'}>
              {STAGE_SIZE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={size === opt.value}
                  title={opt.title}
                  className="scene-stage-ctrl-btn"
                  data-active={size === opt.value ? 'true' : undefined}
                  data-testid={`scene-stage-size-${opt.value}`}
                  onClick={() => onSizeChange(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
          {hasAnimatedAtmosphere && (
            <AtmosphereMotionToggle
              paused={atmospherePaused}
              onToggle={toggleAtmospherePaused}
              className="scene-stage-ctrl-btn scene-stage-motion-btn"
              testId="scene-stage-motion-toggle"
            />
          )}
          {hasDockControls && onSwitchToInline && (
            <button
              type="button"
              className="scene-stage-ctrl-btn"
              title={'본문형으로 전환'}
              data-testid="scene-stage-inline-switch"
              onClick={onSwitchToInline}
            >
              {'본문형'}
            </button>
          )}
          {hasDockControls && onCollapsedChange && (
            <button
              type="button"
              className="scene-stage-ctrl-btn"
              aria-label={'무대 접기'}
              title={'무대 접기'}
              data-testid="scene-stage-collapse"
              onClick={() => onCollapsedChange(true)}
            >
              <UpIcon size={14} aria-hidden="true" />
              <span>{'접기'}</span>
            </button>
          )}
        </div>
      )}

      <div className="scene-stage-viewport">
        {previousBackdrop && !failedUrls[previousBackdrop.url] && (
          <img
            className="scene-stage-backdrop is-leaving"
            src={previousBackdrop.url}
            alt=""
            aria-hidden="true"
            decoding="async"
          />
        )}
        {safeBackdrop && !failedUrls[safeBackdrop.url] ? (
          <img
            key={safeBackdrop.url}
            className="scene-stage-backdrop"
            src={safeBackdrop.url}
            alt={safeBackdrop.alt || locationName || ''}
            decoding="async"
            style={{ objectPosition: framingObjectPosition(safeBackdrop.framing, 0.5) }}
            onError={() => markFailed(safeBackdrop.url)}
          />
        ) : (
          <div className="scene-stage-backdrop-empty" aria-hidden="true" />
        )}

        <div className="scene-stage-actors" data-actor-count={safeActors.length}>
          {safeActors.map((actor, index) => {
            if (failedUrls[actor.url]) return null;
            const isFocused = hasValidFocus ? index === focus : safeActors.length === 1;
            const isDimmed = hasValidFocus && index !== focus;
            const scaleFactor = framingImageScale(actor.framing);
            const imgStyle: CSSProperties = {
              objectPosition: framingObjectPosition(actor.framing, framing === 'full' ? 0.5 : 0.12),
              ...(scaleFactor !== undefined ? { '--stage-actor-scale': String(scaleFactor) } : {}),
            } as CSSProperties;
            return (
              <div
                key={actor.slotKey}
                className="scene-stage-actor"
                data-slot={index}
                data-focused={isFocused ? 'true' : 'false'}
                data-dimmed={isDimmed ? 'true' : undefined}
                data-expression={actor.expression || undefined}
                data-testid={`scene-stage-actor-${index}`}
              >
                <img
                  className="scene-stage-actor-img"
                  src={actor.url}
                  alt={actor.alt || actor.label || ''}
                  decoding="async"
                  style={imgStyle}
                  onError={() => markFailed(actor.url)}
                />
              </div>
            );
          })}
        </div>

        <div
          className="scene-stage-atmosphere"
          data-atmosphere={atmosphere}
          data-atmosphere-paused={atmospherePaused ? 'true' : undefined}
          aria-hidden="true"
        />

        {(stageCaption || focusedLabel) && (
          <div className="scene-stage-footer">
            {stageCaption && (
              <span className="scene-stage-location" title={stageCaption}>
                {stageCaption}
              </span>
            )}
            {focusedLabel && focusedLabel !== stageCaption && (
              <span className="scene-stage-speaker" title={focusedLabel}>
                {focusedLabel}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );

  if (mode === 'embedded') {
    return stageCanvas;
  }

  return (
    <div
      className="scene-stage-dock"
      role="region"
      aria-label={'비주얼 노벨 무대'}
      data-testid="scene-stage-dock"
      data-collapsed="false"
    >
      {stageCanvas}
    </div>
  );
});
