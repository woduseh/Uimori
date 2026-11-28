export type HelperConfirmationTrait = 'delete' | 'paid';

const deleteConfirmedNames = new Set([
  'resource.delete',
  'illustration.cut.delete',
  'font.delete',
  'palette.delete',
  'model.delete',
  'chat.delete',
  'prompt.combination.delete',
]);
const paidConfirmedNames = new Set([
  'scene.request',
  'scene.translate',
  'illustration.generate',
  'illustration.cut.redraw',
  'illustration.cut.revise',
  'task.retry',
]);

export function helperConfirmationTrait(
  name: string,
  args: Record<string, unknown> = {}
): HelperConfirmationTrait | undefined {
  if (deleteConfirmedNames.has(name)) return 'delete';
  if (paidConfirmedNames.has(name)) return 'paid';
  const action = typeof args.action === 'string' ? args.action : '';
  if (name === 'resource_save') {
    if (action === 'delete') return 'delete';
    if (action === 'organize' && args.folderAction === 'delete-folder') return 'delete';
  }
  if (name === 'chat_manage' && action === 'delete') return 'delete';
  if (name === 'illustration_manage') {
    if (action === 'cut_delete') return 'delete';
    if (action === 'generate' || action === 'cut_redraw' || action === 'cut_revise') return 'paid';
  }
  if (name === 'settings_manage') {
    if (
      action === 'model_delete' ||
      action === 'combination_delete' ||
      action === 'presentation_delete'
    )
      return 'delete';
  }
  if (name === 'task_control') {
    if (action === 'scene_request' || action === 'scene_translate' || action === 'retry')
      return 'paid';
  }
  return undefined;
}
