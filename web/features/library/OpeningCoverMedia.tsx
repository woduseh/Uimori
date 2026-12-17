import { useCallback, useEffect, useRef, useState } from 'react';
import { isPortraitCoverDimensions } from '../../../core/opening-gallery.js';
import './opening-gallery.css';

const SAFE_COVER_URL_RE =
  /^(?:\/api\/[A-Za-z0-9_./?=&-]+|data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+)$/iu;

export function OpeningCoverMedia({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [detected, setDetected] = useState<{ src: string; portrait: boolean }>({
    src,
    portrait: false,
  });
  const isPortrait = detected.src === src && detected.portrait;

  const syncFromImage = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img || !img.complete || img.naturalWidth <= 0) return;
      const portrait = isPortraitCoverDimensions(img.naturalWidth, img.naturalHeight);
      setDetected((prev) =>
        prev.src === src && prev.portrait === portrait ? prev : { src, portrait }
      );
    },
    [src]
  );

  useEffect(() => {
    syncFromImage(imgRef.current);
  }, [syncFromImage]);

  const safeBackdropUrl = SAFE_COVER_URL_RE.test(src) ? src : undefined;

  return (
    <span
      className={['opening-cover-media', className].filter(Boolean).join(' ')}
      data-orientation={isPortrait ? 'portrait' : 'landscape'}
    >
      {isPortrait && safeBackdropUrl && (
        <span
          className="opening-cover-backdrop"
          aria-hidden="true"
          style={{ backgroundImage: `url("${safeBackdropUrl}")` }}
        />
      )}
      <img
        ref={imgRef}
        className="opening-cover-img"
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onLoad={(event) => syncFromImage(event.currentTarget)}
      />
    </span>
  );
}
