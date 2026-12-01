export type HelperConfirmationTrait = 'delete' | 'paid';

const persistedDeleteOperations = new Set([
  'resource.delete',
  'illustration.cut.delete',
  'font.delete',
  'palette.delete',
  'model.delete',
  'chat.delete',
  'prompt.combination.delete',
]);
const persistedPaidOperations = new Set([
  'scene.request',
  'scene.translate',
  'illustration.generate',
  'illustration.cut.redraw',
  'illustration.cut.revise',
  'task.retry',
]);

type ToolConfirmResolver = (
  name: string,
  args: Record<string, unknown>
) => HelperConfirmationTrait | undefined;

let toolConfirmResolver: ToolConfirmResolver | undefined;

export function registerToolConfirmResolver(resolver: ToolConfirmResolver): void {
  toolConfirmResolver = resolver;
}

export function helperConfirmationTrait(
  name: string,
  args: Record<string, unknown> = {}
): HelperConfirmationTrait | undefined {
  const fromRegistry = toolConfirmResolver?.(name, args);
  if (fromRegistry) return fromRegistry;
  if (persistedDeleteOperations.has(name)) return 'delete';
  if (persistedPaidOperations.has(name)) return 'paid';
  return undefined;
}
