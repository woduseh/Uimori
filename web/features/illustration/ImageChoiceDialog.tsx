import { Check } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { Dialog } from '../../ui/Dialog.js';

import './illustration-appearance.css';

export type ImageChoice = {
  id: string;
  title: string;
  description?: string;
  url: string;
  disabled?: boolean;
};

export function ImageChoiceDialog({
  open,
  images,
  selectedId,
  onChoose,
  onClose,
}: {
  open: boolean;
  images: ImageChoice[];
  selectedId?: string;
  onChoose: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (open) setQuery('');
  }, [open]);
  const found = images.filter((image) =>
    `${image.title} ${image.description ?? ''}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase())
  );
  return (
    <Dialog open={open} title={'참조 이미지 선택'} onClose={onClose}>
      <input
        type="search"
        aria-label={'이미지 검색'}
        placeholder={'이름 또는 설명'}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !isImeCompositionEvent(event)) event.preventDefault();
        }}
      />
      <div className="appearance-image-choices">
        {found.map((image) => (
          <button
            type="button"
            className="secondary"
            key={image.id}
            aria-pressed={selectedId === image.id}
            disabled={image.disabled}
            onClick={() => {
              onChoose(image.id);
              onClose();
            }}
          >
            <img src={image.url} alt="" loading="lazy" />
            <span>{image.title}</span>
            {selectedId === image.id && <Check size={18} aria-hidden="true" />}
          </button>
        ))}
        {!found.length && query && <p className="muted">{'검색 결과가 없어요.'}</p>}
      </div>
    </Dialog>
  );
}
