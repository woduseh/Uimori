export type WorkAudioCommand =
  | { type: 'playSfx'; chatId?: string; track: string }
  | { type: 'playBgm'; chatId?: string; track: string | null };

const WORK_AUDIO_EVENT_NAME = 'uimori:work-audio';

export function dispatchWorkAudioCommand(command: WorkAudioCommand): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<WorkAudioCommand>(WORK_AUDIO_EVENT_NAME, { detail: command })
  );
}

export function subscribeWorkAudioCommands(
  listener: (command: WorkAudioCommand) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const custom = event as CustomEvent<WorkAudioCommand>;
    if (custom.detail) listener(custom.detail);
  };
  window.addEventListener(WORK_AUDIO_EVENT_NAME, handler);
  return () => window.removeEventListener(WORK_AUDIO_EVENT_NAME, handler);
}
