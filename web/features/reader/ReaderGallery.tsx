import { memo, useState, type ReactNode } from 'react';
import type { Content } from '../../../core/product.js';
import { contentPortraitUrl } from '../library/content-portrait.js';
import { Dialog } from '../../ui/Dialog.js';
import './reader-gallery.css';

function Portrait({ url, title }: { url: string; title: string }) {
  const [failed, setFailed] = useState(false);
  return url && !failed ? (
    <img src={url} alt={title} loading="lazy" decoding="async" onError={() => setFailed(true)} />
  ) : (
    <span className="reader-portrait-empty" role="img" aria-label={`${title}, 대표 이미지 없음`}>
      {Array.from(title.trim())[0] ?? '◇'}
    </span>
  );
}

function PortraitDialog({
  open,
  onClose,
  url,
  title,
}: {
  open: boolean;
  onClose: () => void;
  url: string;
  title: string;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`${title} 대표 이미지`}
      className="reader-portrait-dialog"
    >
      {open && <Portrait key={url} url={url} title={title} />}
    </Dialog>
  );
}

export function ReaderPortraitButton({
  url,
  title,
  children,
}: {
  url: string;
  title: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="reader-bot-avatar"
        aria-label={`${title} 대표 이미지 확대`}
        disabled={!url}
        onClick={() => setOpen(true)}
      >
        {children}
      </button>
      <PortraitDialog open={open} onClose={() => setOpen(false)} url={url} title={title} />
    </>
  );
}

export const ReaderGallery = memo(function ReaderGallery({
  bot,
  persona,
  scene = false,
  requestPersona = false,
}: {
  scene?: boolean;
  requestPersona?: boolean;
  bot: Content;
  persona?: Content | null;
}) {
  const [expanded, setExpanded] = useState<'bot' | 'persona' | null>(null);
  const selected = expanded === 'bot' ? bot : expanded === 'persona' ? persona : null;
  const selectedUrl = contentPortraitUrl(selected);
  return (
    <>
      <aside
        className={`reader-gallery${requestPersona ? ' request-portraits' : scene ? ' scene-portraits' : ''}`}
        data-uimori-part={
          requestPersona ? 'request-portrait-group' : scene ? 'portrait-group' : 'gallery'
        }
        aria-label={'등장인물 갤러리'}
      >
        {(
          [
            ['bot', bot, '봇'],
            ['persona', persona, '내 페르소나'],
          ] as const
        ).map(([role, content, label]) => {
          if (!content || (requestPersona && role !== 'persona')) return null;
          const url = contentPortraitUrl(content);
          return (
            <figure
              className="reader-gallery-card"
              data-uimori-part={`${role}-portrait`}
              key={role}
            >
              <button
                className="reader-portrait-button"
                type="button"
                aria-label={`${content.title} 대표 이미지 확대`}
                disabled={!url}
                onClick={() => setExpanded(role)}
              >
                <Portrait key={url} url={url} title={content.title} />
              </button>
              <figcaption>
                <small>{label}</small>
                <strong>{content.title}</strong>
              </figcaption>
            </figure>
          );
        })}
      </aside>
      <PortraitDialog
        open={!!selected}
        onClose={() => setExpanded(null)}
        url={selectedUrl}
        title={selected?.title ?? '등장인물'}
      />
    </>
  );
});
