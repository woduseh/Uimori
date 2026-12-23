import { memo, useState, type CSSProperties } from 'react';
import type {
  NativeFigureScale,
  NativeVisualAssetFraming,
  NativeVisualAtmosphere,
} from '../../../../core/native-work.js';
import {
  isAnimatedAtmosphere,
  useVisualAtmospherePaused,
} from '../../../lib/visual-atmosphere-motion.js';
import { AtmosphereMotionToggle } from '../../../ui/AtmosphereMotionToggle.js';
import { ExpandIcon, HideIcon, ImagesIcon } from '../../../ui/ui-icons.js';
import { VisualLightbox } from './VisualLightbox.js';
import { framingObjectPosition, isSafeVisualImageUrl } from './visual-state.js';

export const SceneDivider = memo(function SceneDivider({
  src,
  alt,
  caption,
  atmosphere = 'clear',
  scale = 'md',
  framing,
  embeddedImgClassName,
}: {
  src?: string;
  alt: string;
  caption?: string;
  atmosphere?: NativeVisualAtmosphere;
  scale?: NativeFigureScale;
  framing?: NativeVisualAssetFraming;
  embeddedImgClassName?: string;
}) {
  const [atmospherePaused, , toggleAtmospherePaused] = useVisualAtmospherePaused();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [failed, setFailed] = useState(false);

  if (!isSafeVisualImageUrl(src)) return null;

  const hasAnimatedAtmosphere = isAnimatedAtmosphere(atmosphere);

  const imgClass = ['scene-divider-img', embeddedImgClassName].filter(Boolean).join(' ');
  const imgStyle: CSSProperties = {
    objectPosition: framingObjectPosition(framing, 0.5),
  };

  return (
    <>
      <div
        className="scene-divider-banner"
        data-atmosphere={atmosphere}
        data-scale={scale}
        data-collapsed={collapsed ? 'true' : undefined}
        data-testid="scene-divider-banner"
      >
        {collapsed ? (
          <button
            type="button"
            className="native-figure-collapsed-bar"
            onClick={() => setCollapsed(false)}
          >
            <ImagesIcon size={16} aria-hidden="true" />
            <span className="native-figure-collapsed-label">
              {caption || alt || '장면 배경 펼치기'}
            </span>
            <ExpandIcon size={14} aria-hidden="true" />
          </button>
        ) : (
          <div className="scene-divider-frame">
            {failed ? (
              <div className="native-figure-fallback" role="img" aria-label={alt || '장면 배경'}>
                <ImagesIcon size={24} aria-hidden="true" />
                <span>{caption || alt}</span>
              </div>
            ) : (
              <button
                type="button"
                className="scene-divider-trigger"
                aria-label={`${caption || alt || '장면 배경'} 크게 보기`}
                onClick={() => setLightboxOpen(true)}
              >
                <img
                  className={imgClass}
                  src={src}
                  alt={alt}
                  loading="lazy"
                  decoding="async"
                  style={imgStyle}
                  onError={() => setFailed(true)}
                />
                <span
                  className="scene-stage-atmosphere"
                  data-atmosphere={atmosphere}
                  data-atmosphere-paused={atmospherePaused ? 'true' : undefined}
                  aria-hidden="true"
                />
                {caption && <span className="scene-divider-caption">{caption}</span>}
              </button>
            )}
            <div className="scene-divider-actions">
              {hasAnimatedAtmosphere && !failed && (
                <AtmosphereMotionToggle
                  paused={atmospherePaused}
                  onToggle={toggleAtmospherePaused}
                  className="scene-divider-motion-btn"
                  testId="scene-divider-motion-toggle"
                />
              )}
              <button
                type="button"
                className="native-figure-collapse-btn"
                aria-label={'배경 접기'}
                title={'배경 접기'}
                onClick={() => setCollapsed(true)}
              >
                <HideIcon size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
      <VisualLightbox
        open={lightboxOpen}
        src={src}
        alt={alt}
        caption={caption}
        onClose={() => setLightboxOpen(false)}
      />
    </>
  );
});
