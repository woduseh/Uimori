import { memo, useState, type CSSProperties } from 'react';
import type {
  NativeFigureScale,
  NativeFigureStyleName,
  NativeVisualAssetFraming,
} from '../../../../core/native-work.js';
import { ExpandIcon, HideIcon, ImagesIcon } from '../../../ui/ui-icons.js';
import { VisualLightbox } from './VisualLightbox.js';
import { framingObjectPosition, isSafeVisualImageUrl } from './visual-state.js';

export type NativeFigureProps = {
  src?: string;
  alt: string;
  caption?: string;
  subtitle?: string;
  frame?: NativeFigureStyleName;
  scale?: NativeFigureScale;
  framing?: NativeVisualAssetFraming;
  fit?: 'contain' | 'cover' | 'fill' | 'none' | 'scale-down';
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  embeddedImgClassName?: string;
  className?: string;
  style?: CSSProperties;
  as?: 'figure' | 'div';
};

export const NativeFigure = memo(function NativeFigure({
  src,
  alt,
  caption,
  subtitle,
  frame = 'plain',
  scale = 'md',
  framing,
  fit = 'contain',
  collapsible = true,
  defaultCollapsed = false,
  embeddedImgClassName,
  className,
  style,
  as = 'figure',
}: NativeFigureProps) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [failed, setFailed] = useState(false);

  if (!isSafeVisualImageUrl(src)) return null;

  const Host = as;
  const imgClass = ['native-figure-img', embeddedImgClassName].filter(Boolean).join(' ');
  const imgStyle: CSSProperties = {
    objectFit: fit,
    objectPosition: framingObjectPosition(framing, 0.5),
  };

  return (
    <>
      <Host
        className={['native-figure', className].filter(Boolean).join(' ')}
        data-frame={frame}
        data-scale={scale}
        data-collapsed={collapsed ? 'true' : undefined}
        data-testid="native-figure"
        style={style}
      >
        {collapsed ? (
          <button
            type="button"
            className="native-figure-collapsed-bar"
            data-testid="native-figure-expand"
            onClick={() => setCollapsed(false)}
          >
            <ImagesIcon size={16} aria-hidden="true" />
            <span className="native-figure-collapsed-label">{caption || alt || '삽화 펼치기'}</span>
            <ExpandIcon size={14} aria-hidden="true" />
          </button>
        ) : (
          <>
            <div className="native-figure-frame">
              {failed ? (
                <div
                  className="native-figure-fallback"
                  role="img"
                  aria-label={alt || '이미지를 불러오지 못했어요'}
                >
                  <ImagesIcon size={24} aria-hidden="true" />
                  <span>{caption || alt || '이미지를 표시할 수 없어요'}</span>
                </div>
              ) : (
                <button
                  type="button"
                  className="native-figure-trigger"
                  aria-label={`${caption || alt || '삽화'} 크게 보기`}
                  data-testid="native-figure-trigger"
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
                </button>
              )}
              {collapsible && (
                <button
                  type="button"
                  className="native-figure-collapse-btn"
                  aria-label={'삽화 접기'}
                  title={'삽화 접기'}
                  data-testid="native-figure-collapse"
                  onClick={() => setCollapsed(true)}
                >
                  <HideIcon size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            {(caption || subtitle) && (
              <div className="native-figure-caption">
                {caption && <span className="native-figure-caption-main">{caption}</span>}
                {subtitle && <span className="native-figure-caption-sub">{subtitle}</span>}
              </div>
            )}
          </>
        )}
      </Host>
      <VisualLightbox
        open={lightboxOpen}
        src={src}
        alt={alt}
        caption={caption}
        subtitle={subtitle}
        onClose={() => setLightboxOpen(false)}
      />
    </>
  );
});
