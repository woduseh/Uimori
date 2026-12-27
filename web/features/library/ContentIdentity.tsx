import { isNativeWorkContent, type ContentListItem, type Library } from '../../../core/product.js';
import { libraryFolderOf } from '../../../core/library-organization.js';
import { Badge } from '../../ui/Badge.js';
import './content-picker.css';

export function contentFolderName(library: Library, content: ContentListItem) {
  const id = libraryFolderOf(library, { kind: 'content', id: content.id });
  return library.organization?.folders.find((item) => item.id === id)?.title ?? '미분류';
}

export function ContentIdentity({
  content,
  folder,
  id,
}: {
  content: ContentListItem;
  folder?: string;
  id?: string;
}) {
  const work = isNativeWorkContent(content);
  if (content.kind !== 'bot' && !folder) return null;
  return (
    <small className="content-identity" id={id}>
      {content.kind === 'bot' && (
        <Badge tone={work ? 'accent' : 'outline'}>{work ? '작품' : 'Risu 카드'}</Badge>
      )}
      {folder && (
        <span className="content-identity-folder" title={folder}>
          {folder}
        </span>
      )}
    </small>
  );
}

// Imported descriptions often open with a Markdown language heading.
export function descriptionPreview(description: string) {
  return description.replace(/^\s*#{1,6}\s*`(?:ko|en|ja|zh)`\s*/iu, '').trim();
}
