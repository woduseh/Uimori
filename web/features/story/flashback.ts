import { narrativeEndpoints } from '#contracts';
import type { QueryClient } from '@tanstack/react-query';
import type { ChatTurnFrameState, NarrativeTimeAnchor } from '../../../core/narrative-ledger.js';
import { mergeTurnDirections } from '../../../core/narrative-ledger-validation.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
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
