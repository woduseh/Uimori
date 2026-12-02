import { ExternalLinkIcon } from '../../ui/ui-icons.js';

export type UifumiOpenTarget = {
  origin: string;
  kind: 'content' | 'prompt-preset';
  id: string;
  title: string;
};

export function buildUifumiOpenUri({ origin, kind, id, title }: UifumiOpenTarget): string {
  const params = new URLSearchParams({
    url: origin,
    kind,
    id,
  });
  const trimmedTitle = title.trim();
  if (trimmedTitle) params.set('title', trimmedTitle);
  return `uifumi://open?${params.toString()}`;
}

export function UifumiOpenButton({
  kind,
  id,
  title,
  disabled,
}: {
  kind: 'content' | 'prompt-preset';
  id: string;
  title: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="secondary"
      disabled={disabled}
      title={
        disabled
          ? '편집 내용을 저장한 뒤 Uifumi에서 열어 주세요.'
          : 'Windows 네이티브 Uifumi 공방에서 평문 폴더로 열어 편집하고 실시간 동기화해요.'
      }
      onClick={() => {
        const uri = buildUifumiOpenUri({
          origin: window.location.origin,
          kind,
          id,
          title,
        });
        window.location.assign(uri);
      }}
    >
      <ExternalLinkIcon size={18} aria-hidden="true" />
      {'Uifumi에서 열기'}
    </button>
  );
}
