import { IconButton } from '../../ui/IconButton.js';
import { HelperIcon } from '../../ui/ui-icons.js';

import { useEditorHelperAsk } from '../library/resource-editor.js';
import { useStudioSectionId } from '../library/EditorStudio.js';

export function EditorHelperItemAction({
  index,
  label,
  id,
  section,
  menu = false,
}: {
  index: number;
  label: string;
  id?: string;
  section?: string;
  menu?: boolean;
}) {
  const ask = useEditorHelperAsk();
  const studio = useStudioSectionId(section);
  if (!ask || !studio) return null;
  const name = `${label} 도우미에게 묻기`;
  const run = () =>
    ask({
      section: studio,
      item: { index, label, ...(id ? { id } : {}) },
      withSelection: false,
    });
  if (menu)
    return (
      <button type="button" onClick={run}>
        <HelperIcon aria-hidden="true" />
        {name}
      </button>
    );
  return (
    <IconButton className="editor-helper-action" label={name} icon={HelperIcon} onClick={run} />
  );
}
