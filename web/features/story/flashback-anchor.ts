import { narrativeEndpoints } from '#contracts';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import type { ChatTurnFrameState, TurnDirection } from '../../../core/narrative-ledger.js';
import { hasNonEmptyTurnDirection } from '../../../core/narrative-ledger-validation.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { hasTurnFrameHeadChanged } from './narrative-labels.js';

export type ActiveTimeAnchor = NonNullable<TurnDirection['timeAnchor']>;

export type FlashbackAnchorAction =
  | { kind: 'clear' }
  | { kind: 'toggle'; source: { id: string; hash: string } };

export type FlashbackAnchorMutationResult =
  | { ok: true; frame: ChatTurnFrameState; anchored: boolean }
  | { ok: false; headChanged: true; frame: ChatTurnFrameState; message: string };

const HEAD_CHANGED_MESSAGE =
  '현재 장면이나 분기가 바뀌어 저장을 중단했어요. 최신 상태를 확인한 뒤 다시 설정해 주세요.';

export function useTurnFrame(chatId: string, enabled = true) {
  return useQuery<ChatTurnFrameState>({
    queryKey: queryKeys.narrativeFrame(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readTurnFrame,
        { chatId },
        signal
      ) as Promise<ChatTurnFrameState>,
    enabled: Boolean(chatId) && enabled,
  });
}

export function getActiveTimeAnchor(
  frame: ChatTurnFrameState | null | undefined
): ActiveTimeAnchor | null {
  return frame?.directionActiveForHead && frame.direction?.timeAnchor
    ? frame.direction.timeAnchor
    : null;
}

export async function updateFlashbackAnchor({
  chatId,
  queryClient,
  action,
  expectedHeadRevision,
}: {
  chatId: string;
  queryClient: QueryClient;
  action: FlashbackAnchorAction;
  expectedHeadRevision?: string | null;
}): Promise<FlashbackAnchorMutationResult> {
  const submitOnce = async (latest: ChatTurnFrameState): Promise<ChatTurnFrameState> => {
    const currentDir: TurnDirection =
      latest.directionActiveForHead && latest.direction ? { ...latest.direction } : {};
    if (action.kind === 'clear') {
      delete currentDir.timeAnchor;
    } else if (currentDir.timeAnchor?.sourceId === action.source.id) {
      delete currentDir.timeAnchor;
    } else {
      currentDir.timeAnchor = { sourceId: action.source.id, sourceHash: action.source.hash };
    }
    const nextDirection = hasNonEmptyTurnDirection(currentDir) ? currentDir : null;
    return (await callEndpoint(narrativeEndpoints.updateTurnFrame, {
      chatId,
      direction: nextDirection,
      expectedFrameRevision: latest.revision,
      ...(latest.chatHeadRevision !== undefined
        ? { expectedHeadRevision: latest.chatHeadRevision }
        : {}),
    })) as ChatTurnFrameState;
  };

  let latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
    chatId,
  })) as ChatTurnFrameState;
  const targetHeadRevision =
    expectedHeadRevision !== undefined ? expectedHeadRevision : latest.chatHeadRevision;
  if (
    expectedHeadRevision !== undefined &&
    hasTurnFrameHeadChanged(expectedHeadRevision, latest.chatHeadRevision)
  ) {
    queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
    return {
      ok: false,
      headChanged: true,
      frame: latest,
      message: HEAD_CHANGED_MESSAGE,
    };
  }

  let updated: ChatTurnFrameState;
  try {
    updated = await submitOnce(latest);
  } catch (caught) {
    if (
      caught instanceof ApiError &&
      caught.status === 409 &&
      caught.code === 'REVISION_CONFLICT'
    ) {
      latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
        chatId,
      })) as ChatTurnFrameState;
      if (
        expectedHeadRevision !== undefined &&
        hasTurnFrameHeadChanged(targetHeadRevision, latest.chatHeadRevision)
      ) {
        queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
        return {
          ok: false,
          headChanged: true,
          frame: latest,
          message: HEAD_CHANGED_MESSAGE,
        };
      }
      updated = await submitOnce(latest);
    } else {
      throw caught;
    }
  }

  queryClient.setQueryData(queryKeys.narrativeFrame(chatId), updated);
  void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) });

  return {
    ok: true,
    frame: updated,
    anchored:
      action.kind === 'toggle'
        ? updated.direction?.timeAnchor?.sourceId === action.source.id
        : false,
  };
}
