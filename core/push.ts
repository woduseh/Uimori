import type { ReaderDestination } from './reader-target.js';

export type PushPreferences = {
  main: boolean;
  failures: boolean;
  translation: boolean;
  illustration: boolean;
  showTitle: boolean;
};
export const DEFAULT_PUSH_PREFERENCES: PushPreferences = {
  main: true,
  failures: true,
  translation: false,
  illustration: false,
  showTitle: true,
};
export type PushDeviceError = 'PUSH_RETRYING' | 'PUSH_DELIVERY_FAILED';
export type PushDevice = {
  revision: number;
  preferences: PushPreferences;
  lastError: PushDeviceError | string | null;
};
export type PushInfo = {
  available: boolean;
  publicKey: string | null;
  device: PushDevice | null;
};
export type PushSubscriptionData = { endpoint: string; keys: { p256dh: string; auth: string } };
export type PushEnvelope = {
  version: 1;
  kind:
    | 'main-completed'
    | 'translation-completed'
    | 'request-translated'
    | 'auto-translation-failed'
    | 'auto-translation-interrupted'
    | 'illustration-completed'
    | 'task-failed'
    | 'test';
  tag: string;
  chatId: string | null;
  sourceId: string | null;
  representation: 'original' | 'translation';
  title?: string;
};
export type NotificationIntent = { chatId: string; target?: ReaderDestination };
export function notificationIntent(value: unknown): NotificationIntent | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>;
  const id = (item: unknown): item is string =>
    typeof item === 'string' && item.length > 0 && item.length <= 120;
  if (!id(body.chatId)) return null;
  if (!id(body.sourceId)) return { chatId: body.chatId };
  return {
    chatId: body.chatId,
    target: {
      chatId: body.chatId,
      sourceId: body.sourceId,
      // Older workers post 'original' for any notification without a translation.
      ...(body.representation === 'translation' ? { representation: 'translation' } : {}),
    },
  };
}

export function pushAllowed(kind: string, eventKey: string, choices: PushPreferences): boolean {
  if (kind === 'test') return true;
  if (
    (kind === 'task-failed' ||
      kind === 'auto-translation-failed' ||
      kind === 'auto-translation-interrupted') &&
    !choices.failures
  )
    return false;
  if (eventKey.startsWith('translation:')) return choices.translation;
  if (eventKey.startsWith('illustration:')) return choices.illustration;
  return kind === 'task-failed' ||
    kind === 'auto-translation-failed' ||
    kind === 'auto-translation-interrupted'
    ? choices.failures
    : choices.main;
}
