export type WorkDockCommand =
  | { type: 'openDock'; chatId?: string; tag: string; modalId?: string }
  | { type: 'closeDock'; chatId?: string; tag?: string; modalId?: string }
  | { type: 'toggleDock'; chatId?: string; tag: string; modalId?: string };

const WORK_DOCK_EVENT_NAME = 'uimori:work-dock';

export function dispatchWorkDockCommand(command: WorkDockCommand): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<WorkDockCommand>(WORK_DOCK_EVENT_NAME, { detail: command }));
}

export function subscribeWorkDockCommands(
  listener: (command: WorkDockCommand) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const custom = event as CustomEvent<WorkDockCommand>;
    if (custom.detail) listener(custom.detail);
  };
  window.addEventListener(WORK_DOCK_EVENT_NAME, handler);
  return () => window.removeEventListener(WORK_DOCK_EVENT_NAME, handler);
}
