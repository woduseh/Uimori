import type { HelperScope } from '../../../core/helper.js';
import type { HelperSession } from './useHelperSessions.js';

export const helperSessionTitle = (session: { title?: string } | null | undefined) =>
  session?.title || '새 도우미 대화';

export const listedHelperSessions = (
  sessions: HelperSession[],
  scope: HelperScope,
  opened: ReadonlySet<string>
) =>
  sessions.filter(
    (session) =>
      !session.unused ||
      opened.has(session.id) ||
      JSON.stringify(session.scope) === JSON.stringify(scope)
  );

export const helperSessionActivityAt = (session: HelperSession) =>
  session.lastActivityAt ?? session.updatedAt ?? session.createdAt;

export function filterHelperSessions(sessions: HelperSession[], search: string) {
  const query = search.trim().toLocaleLowerCase();
  const filtered = query
    ? sessions.filter((session) =>
        [helperSessionTitle(session), session.chatTitle]
          .filter(Boolean)
          .join(' ')
          .toLocaleLowerCase()
          .includes(query)
      )
    : sessions;
  return filtered.toSorted(
    (a, b) =>
      helperSessionActivityAt(b).localeCompare(helperSessionActivityAt(a)) ||
      b.id.localeCompare(a.id)
  );
}
