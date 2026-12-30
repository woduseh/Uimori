import { memo, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type {
  NativeFigureScale,
  NativeFigureStyleName,
  NativeVisualAssetFraming,
} from '../../../../core/native-work.js';
import { ImagesIcon } from '../../../ui/ui-icons.js';
import { VisualLightbox } from './VisualLightbox.js';
import { framingObjectPosition, isSafeVisualImageUrl } from './visual-state.js';

export const InlineBeatCut = memo(function InlineBeatCut({
  src,
  alt,
  caption,
  frame = 'plain',
  scale = 'md',
  density = 'expressive',
  framing,
  inline = false,
  embeddedImgClassName,
}: {
  src?: string;
  alt: string;
  caption?: string;
  frame?: NativeFigureStyleName;
  scale?: NativeFigureScale;
  density?: 'subtle' | 'expressive' | 'vn';
  framing?: NativeVisualAssetFraming;
  inline?: boolean;
  embeddedImgClassName?: string;
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const inlineRef = useRef<HTMLSpanElement>(null);
  const safeSrc = isSafeVisualImageUrl(src);

  useLayoutEffect(() => {
    const node = inlineRef.current;
    if (!inline || !safeSrc || !node) return;
    const paragraph = node.closest('p');
    paragraph?.setAttribute('data-has-inline-cut', 'true');
    return () => {
      paragraph?.removeAttribute('data-has-inline-cut');
    };
  }, [inline, safeSrc]);

  if (!safeSrc) return null;

  const effectiveScale: NativeFigureScale =
    density === 'subtle' && scale === 'lg'
      ? 'md'
      : density === 'subtle' && scale === 'md'
        ? 'sm'
        : scale;
  const hasExplicitFocal =
    (typeof framing?.focalX === 'number' && Number.isFinite(framing.focalX)) ||
    (typeof framing?.focalY === 'number' && Number.isFinite(framing.focalY));
  const imgClass = ['inline-beat-cut-img', embeddedImgClassName].filter(Boolean).join(' ');
  const imgStyle: CSSProperties = {
    objectPosition: framingObjectPosition(framing, 0.18),
  };

  const inner = (
    <>
      {failed ? (
        <span className="inline-beat-cut-fallback" role="img" aria-label={alt || '표정 컷'}>
          <ImagesIcon size={18} aria-hidden="true" />
        </span>
      ) : (
        <button
          type="button"
          className="inline-beat-cut-trigger"
          aria-label={`${caption || alt || '표정 컷'} 크게 보기`}
          data-testid="inline-beat-cut-trigger"
          onClick={() => setLightboxOpen(true)}
        >
          <span className="inline-beat-cut-window">
            <img
              className={imgClass}
              src={src}
              alt={alt}
              loading="lazy"
              decoding="async"
              style={imgStyle}
              onError={() => setFailed(true)}
            />
          </span>
          {caption && !inline && <span className="inline-beat-cut-caption">{caption}</span>}
        </button>
      )}
    </>
  );

  return (
    <>
      {inline ? (
        <span
          ref={inlineRef}
          className="inline-beat-cut is-inline"
          data-frame={frame}
          data-scale={effectiveScale}
          data-density={density}
          data-has-focal={hasExplicitFocal ? 'true' : undefined}
          data-testid="inline-beat-cut"
        >
          {inner}
        </span>
      ) : (
        <div
          className="inline-beat-cut is-block"
          data-frame={frame}
          data-scale={effectiveScale}
          data-density={density}
          data-has-focal={hasExplicitFocal ? 'true' : undefined}
          data-testid="inline-beat-cut"
        >
          {inner}
        </div>
      )}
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
