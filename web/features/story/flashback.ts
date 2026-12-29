import { narrativeEndpoints } from '#contracts';
import type { QueryClient } from '@tanstack/react-query';
import type { ChatTurnFrameState, NarrativeTimeAnchor } from '../../../core/narrative-ledger.js';
import { mergeTurnDirections } from '../../../core/narrative-ledger-validation.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { hasTurnFrameHeadChanged } from './narrative-labels.js';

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

export function matchesFlashback(
  frame: ChatTurnFrameState,
  head: string | null | undefined,
  anchor: NarrativeTimeAnchor | null
): boolean {
  const target = activeFlashback(frame);
  return (
    !hasTurnFrameHeadChanged(head, frame.chatHeadRevision) &&
    (!frame.directionActiveForHead || !hasTurnFrameHeadChanged(head, frame.headSourceId)) &&
    target?.sourceId === anchor?.sourceId &&
    target?.sourceHash === anchor?.sourceHash
  );
}

// Both entry points bind the action to the displayed anchor. A fresh read may
// preserve unrelated edits, but must never turn a clear into a new selection.
export async function changeFlashback(
  client: QueryClient,
  chatId: string,
  displayed: ChatTurnFrameState,
  next: NarrativeTimeAnchor | null,
  head = displayed.chatHeadRevision
): Promise<boolean> {
  const original = activeFlashback(displayed);
  if (head === undefined && displayed.directionActiveForHead) head = displayed.headSourceId;
  const publish = (frame: ChatTurnFrameState) => {
    client.setQueryData(queryKeys.narrativeFrame(chatId), frame);
    void client.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
    void client.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) });
  };
  for (let attempt = 0; ; attempt++) {
    const latest = await callEndpoint(narrativeEndpoints.readTurnFrame, { chatId });
    if (latest.chatId !== chatId) return false;
    if (head === undefined) head = latest.chatHeadRevision;
    if (
      displayed.chatId !== chatId ||
      !matchesFlashback(displayed, head, original) ||
      !matchesFlashback(latest, head, original)
    ) {
      publish(latest);
      return false;
    }
    try {
      const updated = await callEndpoint(narrativeEndpoints.updateTurnFrame, {
        chatId,
        direction: mergeTurnDirections(latest.directionActiveForHead ? latest.direction : null, {
          timeAnchor: next,
        }),
        expectedFrameRevision: latest.revision,
        ...(head !== undefined ? { expectedHeadRevision: head } : {}),
      });
      publish(updated);
      return true;
    } catch (caught) {
      if (
        attempt === 0 &&
        caught instanceof ApiError &&
        caught.status === 409 &&
        caught.code === 'REVISION_CONFLICT'
      )
        continue;
      throw caught;
    }
  }
}
