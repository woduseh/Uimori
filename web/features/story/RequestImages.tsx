import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { RequestImage } from '../../../core/request-images.js';
import type { DraftImage } from './request-image-draft.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import './request-images.css';

function Thumbnail({
  image,
  remove,
  disabled,
}: {
  image: { name: string; url: string };
  remove?: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="request-image">
      <button
        type="button"
        className="request-image-open secondary"
        aria-label={`${image.name} 확대`}
        onClick={() => setOpen(true)}
      >
        <img src={image.url} alt={image.name} loading="lazy" decoding="async" />
      </button>
      {remove && (
        <IconButton
          icon={X}
          label={`${image.name} 제거`}
          className="request-image-remove secondary"
          disabled={disabled}
          onClick={remove}
        />
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={image.name}
        className="request-image-dialog"
      >
        {open && <img src={image.url} alt={image.name} />}
      </Dialog>
    </div>
  );
}

function DraftThumbnail({
  image,
  remove,
  disabled,
}: {
  image: DraftImage;
  remove: () => void;
  disabled: boolean;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const value = URL.createObjectURL(image.blob);
    setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [image.blob]);
  return url ? (
    <Thumbnail image={{ name: image.name, url }} remove={remove} disabled={disabled} />
  ) : null;
}

export function StoredRequestImages({ images }: { images?: RequestImage[] }) {
  return images?.length ? (
    <div className="request-images" aria-label={'요청 참고 이미지'}>
      {images.map((image, i) => (
        <Thumbnail
          key={`${image.hash}:${i}`}
          image={{ name: image.name, url: `/api/package-image-blobs/${image.hash}` }}
        />
      ))}
    </div>
  ) : null;
}

export function DraftRequestImages({
  images,
  remove,
  disabled,
}: {
  images: DraftImage[];
  remove: (id: string) => void;
  disabled: boolean;
}) {
  return images.length ? (
    <div className="request-images draft-request-images" aria-label={'첨부한 참고 이미지'}>
      {images.map((image) => (
        <DraftThumbnail
          key={image.id}
          image={image}
          remove={() => remove(image.id)}
          disabled={disabled}
        />
      ))}
    </div>
  ) : null;
}
