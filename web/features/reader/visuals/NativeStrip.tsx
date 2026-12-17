import { memo, useState, type CSSProperties } from 'react';
import { ImagesIcon } from '../../../ui/ui-icons.js';
import { VisualLightbox } from './VisualLightbox.js';
import { isSafeVisualImageUrl } from './visual-state.js';

export type NativeStripItem = {
  image?: string;
  caption?: string;
  label?: string;
};

export type NativeStripLayout = 'contact-sheet' | 'manga' | 'polaroid' | 'film' | 'grid';

export const NativeStrip = memo(function NativeStrip({
  items,
  layout = 'contact-sheet',
  title,
  caption,
  className,
  style,
}: {
  items: readonly NativeStripItem[];
  layout?: NativeStripLayout;
  title?: string;
  caption?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [failedIndices, setFailedIndices] = useState<Record<number, boolean>>({});

  const validItems = items.filter((item) => isSafeVisualImageUrl(item.image));
  if (validItems.length === 0) return null;

  const activeItem = activeIndex !== null ? validItems[activeIndex] : undefined;

  return (
    <>
      <figure
        className={['native-strip', className].filter(Boolean).join(' ')}
        data-layout={layout}
        data-count={validItems.length}
        data-testid="native-strip"
        style={style}
      >
        {title && <header className="native-strip-title">{title}</header>}
        <div className="native-strip-track">
          {validItems.map((item, index) => {
            const alt = item.label || item.caption || `컷 ${index + 1}`;
            const isFailed = failedIndices[index] === true;
            return (
              <div className="native-strip-cell" key={`${item.image}:${index}`}>
                {isFailed ? (
                  <div className="native-strip-fallback" role="img" aria-label={alt}>
                    <ImagesIcon size={20} aria-hidden="true" />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="native-strip-trigger"
                    aria-label={`${alt} 크게 보기`}
                    onClick={() => setActiveIndex(index)}
                  >
                    <img
                      src={item.image}
                      alt={alt}
                      loading="lazy"
                      decoding="async"
                      onError={() => setFailedIndices((prev) => ({ ...prev, [index]: true }))}
                    />
                  </button>
                )}
                {item.caption && <span className="native-strip-cell-caption">{item.caption}</span>}
              </div>
            );
          })}
        </div>
        {caption && <figcaption className="native-strip-caption">{caption}</figcaption>}
      </figure>
      <VisualLightbox
        open={activeItem !== undefined}
        src={activeItem?.image}
        alt={activeItem?.label || activeItem?.caption || title || '이미지 확대 보기'}
        caption={activeItem?.caption || activeItem?.label}
        subtitle={title}
        onClose={() => setActiveIndex(null)}
      />
    </>
  );
});
