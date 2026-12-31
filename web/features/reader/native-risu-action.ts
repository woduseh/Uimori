import { type EndpointInput, readerEndpoints } from '#contracts';
import type { Source } from '../../../core/types.js';
import { ApiError, callEndpoint, definiteRejection } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import type { RisuAction } from './risu-message-surface.js';

type NativeActionInput = EndpointInput<typeof readerEndpoints.applyRisuAction>;
type NativeActionCommand = {
  input: NativeActionInput;
  acknowledged: boolean;
  uncertain: boolean;
  unchanged: boolean;
  inFlight?: Promise<boolean>;
  waiters: number;
  confirmationFailed: boolean;
};

const pendingNativeActions = new Map<string, NativeActionCommand>();

export function createNativeRisuAction({
  source,
  nativeActionMeta,
  refresh,
  onError,
  onNativeNotice,
}: {
  source: Source;
  nativeActionMeta?: {
    program?: string;
    sourceIdentity?: string;
    expectedHeadRevision: string | null;
    expectedHeadHash: string | null;
    expectedVariableRevision: number;
  };
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onNativeNotice?: (messages: string[]) => void;
}): RisuAction {
  return async (kind, name, payload) => {
    if (!nativeActionMeta) return;
    try {
      const identity = JSON.stringify({
        chatId: source.chatId,
        program: nativeActionMeta.program ?? source.id,
        sourceIdentity: nativeActionMeta.sourceIdentity ?? source.id,
        sourceHash: source.hash,
        kind,
        name,
        ...payload,
      });
      const command: NativeActionCommand = pendingNativeActions.get(identity) ?? {
        input: {
          chatId: source.chatId,
          sourceId: source.id,
          expectedHeadRevision: nativeActionMeta.expectedHeadRevision,
          expectedHeadHash: nativeActionMeta.expectedHeadHash,
          expectedVariableRevision: nativeActionMeta.expectedVariableRevision,
          kind,
          name,
          ...(payload?.data !== undefined ? { data: payload.data } : {}),
          ...(payload?.triggerId !== undefined ? { triggerId: payload.triggerId } : {}),
          idempotencyKey: crypto.randomUUID(),
        },
        acknowledged: false,
        uncertain: false,
        unchanged: false,
        waiters: 0,
        confirmationFailed: false,
      };
      pendingNativeActions.set(identity, command);
      const joined = !!command.inFlight;
      if (!joined) command.confirmationFailed = false;
      const operation = (command.inFlight ??= (async () => {
        const confirmationOnly = command.acknowledged;
        if (!command.acknowledged) {
          const result = await callEndpoint(readerEndpoints.applyRisuAction, command.input);
          command.acknowledged = true;
          command.unchanged = result.created === false;
          if (result.notifications?.length)
            onNativeNotice?.(result.notifications.map((notice) => notice.text));
        }
        await refresh();
        return command.unchanged || confirmationOnly;
      })());
      command.waiters++;
      try {
        const unchanged = await operation;
        if (joined) await refresh();
        if (unchanged || joined) return { unchanged: true };
      } catch (error) {
        command.confirmationFailed = true;
        const terminalReceipt =
          error instanceof ApiError &&
          error.status === 409 &&
          [
            'RISU_NATIVE_ACTION_FAILED',
            'RISU_NATIVE_ACTION_CANCELLED',
            'RISU_NATIVE_ACTION_INTERRUPTED',
          ].includes(error.code ?? '');
        if (
          !command.acknowledged &&
          (terminalReceipt || (!command.uncertain && definiteRejection(error)))
        ) {
          if (pendingNativeActions.get(identity) === command) pendingNativeActions.delete(identity);
        } else command.uncertain = true;
        throw error;
      } finally {
        command.waiters--;
        if (!command.waiters && command.inFlight === operation) {
          command.inFlight = undefined;
          if (
            command.acknowledged &&
            !command.confirmationFailed &&
            pendingNativeActions.get(identity) === command
          )
            pendingNativeActions.delete(identity);
        }
      }
    } catch (error) {
      onError(toUiMessage(error));
      throw error;
    }
  };
}
