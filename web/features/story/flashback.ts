import { narrativeEndpoints } from '#contracts';
import type { QueryClient } from '@tanstack/react-query';
import type {
  ChatNarrativeDefaults,
  ChatTurnFrameState,
  NarrativeTimeAnchor,
} from '../../../core/narrative-ledger.js';
import { mergeTurnDirections } from '../../../core/narrative-ledger-validation.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';

// The transcript includes authored openings, but reader scene numbers skip them.
export function flashbackPoint(
  navigation: readonly ReaderNavigationItem[],
  sourceId: string
): string {
  const scene = navigation.find((item) => item.id === sourceId);
  if (!scene) return '선택한 과거 장면';
  return scene.opening ? '첫 메시지 직후' : `${formatNumber(scene.number)}장 직후`;
}

export function activeFlashback(frame?: ChatTurnFrameState): NarrativeTimeAnchor | null {
  return frame?.directionActiveForHead ? (frame.direction?.timeAnchor ?? null) : null;
}

export async function changeFlashback(
  client: QueryClient,
  frame: ChatTurnFrameState,
  timeAnchor: NarrativeTimeAnchor | null
) {
  const { chatId } = frame;
  const key = queryKeys.narrativeFrame(chatId);
  try {
    const updated = await callEndpoint(narrativeEndpoints.updateTurnFrame, {
      chatId,
      direction: mergeTurnDirections(frame.directionActiveForHead ? frame.direction : null, {
        timeAnchor,
      }),
      expectedFrameRevision: frame.revision,
      expectedHeadRevision: frame.chatHeadRevision,
    });
    client.setQueryData(key, updated);
    void client.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
    void client.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) });
  } catch (error) {
    void client.invalidateQueries({ queryKey: key });
    throw error;
  }
}

export async function clearSceneOmission(
  client: QueryClient,
  chatId: string,
  sourceId: string
): Promise<ChatTurnFrameState> {
  const submitOnce = async (latest: ChatTurnFrameState): Promise<ChatTurnFrameState> => {
    const nextDefaults: ChatNarrativeDefaults = { ...latest.defaults };
    const overrides = { ...(nextDefaults.sceneOverrides ?? {}) };
    delete overrides[sourceId];
    if (Object.keys(overrides).length > 0) nextDefaults.sceneOverrides = overrides;
    else delete nextDefaults.sceneOverrides;

    return (await callEndpoint(narrativeEndpoints.updateTurnFrame, {
      chatId,
      defaults: nextDefaults,
      expectedFrameRevision: latest.revision,
      ...(latest.chatHeadRevision !== undefined
        ? { expectedHeadRevision: latest.chatHeadRevision }
        : {}),
    })) as ChatTurnFrameState;
  };

  let latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
    chatId,
  })) as ChatTurnFrameState;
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
      updated = await submitOnce(latest);
    } else {
      throw caught;
    }
  }
  client.setQueryData(queryKeys.narrativeFrame(chatId), updated);
  void client.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
  return updated;
}
