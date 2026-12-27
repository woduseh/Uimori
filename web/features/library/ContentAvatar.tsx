import { useState } from 'react';
import {
  PACKAGE_IMAGE_BANNER_WIDTH,
  PACKAGE_IMAGE_THUMBNAIL_WIDTH,
  packageImageThumbnailUrl,
} from '../../../core/package-images.js';
import type { ContentListItem } from '../../../core/product.js';
import './content-picker.css';
import { contentPortraitUrl } from './content-portrait.js';

function AvatarImage({ url, initial, srcSet }: { url: string; initial: string; srcSet?: string }) {
  const [failed, setFailed] = useState(false);
  return url && !failed ? (
    <img
      src={url}
      srcSet={srcSet}
      sizes={srcSet ? 'auto, 256px' : undefined}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  ) : (
    <span>{initial}</span>
  );
}

export function ContentAvatar({
  content,
  title,
  className = '',
  fullSize = false,
  cover = false,
}: {
  content?: ContentListItem | null;
  title?: string;
  className?: string;
  fullSize?: boolean;
  cover?: boolean;
}) {
  const name = title ?? content?.title ?? '';
  const portrait = contentPortraitUrl(content);
  const url = fullSize ? portrait : packageImageThumbnailUrl(portrait);
  const srcSet =
    cover && portrait !== url
      ? `${url} ${PACKAGE_IMAGE_THUMBNAIL_WIDTH}w, ${packageImageThumbnailUrl(portrait, PACKAGE_IMAGE_BANNER_WIDTH)} ${PACKAGE_IMAGE_BANNER_WIDTH}w`
      : undefined;
  return (
    <span className={`content-avatar ${className}`} aria-hidden="true">
      <AvatarImage
        key={url}
        url={url}
        srcSet={srcSet}
        initial={Array.from(name.trim())[0] ?? '?'}
      />
    </span>
  );
}
