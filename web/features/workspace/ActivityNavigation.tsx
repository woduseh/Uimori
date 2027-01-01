import { formatNumber, formatDate } from '../../lib/format.js';

import { activityStatusLabel } from './ActivityStatus.js';
import { Check, ChevronDown } from 'lucide-react';
import { IssueIcon, RunningIcon, StopIcon } from '../../ui/ui-icons.js';
import { useState } from 'react';
import { ActivitySection } from './ActivitySection.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { IconButton } from '../../ui/IconButton.js';
import { PinnedChats } from './PinnedChats.js';
import { navigationTimeLabel } from '../../lib/navigation-time.js';
import {
  activityRepresentation,
  parseActivityAcknowledgementKey,
  type ActivityFeed,
  type ActivityFeedItem,
} from '../../../core/activity-feed.js';
import type { Chat } from '../../../core/types.js';
import type { Library } from '../../../core/product.js';
import type { ReaderNavigationTarget } from '../reader/reader-navigation.js';
import type { TaskPanelOpenOptions } from './workspace-nav-reducer.js';
import { ChatActionMenu, ChatTitleDialog } from '../story/ChatActionMenu.js';
import {
  RECENT_CHAT_WINDOW_DAYS,
  groupRecentDates,
  partitionRecentItems,
  recentDateGroupLabel,
  sliceRecentWindow,
} from '../../lib/recent-date-groups.js';
import './activity-navigation.css';
import '../../ui/activity-status.css';

type Props = {
  chats: Chat[];
  library: Library | null;
  selected: string;
  feed: ActivityFeed;
  error: string | null;
  onSelect: (id: string, target?: ReaderNavigationTarget) => void;
  onOpenTask?: (
    chatId: string,
    target: ReaderNavigationTarget | undefined,
    options: TaskPanelOpenOptions
  ) => void;
  onCopyChat?: (chatId: string) => void;
  copyingChats?: string[];
  onChatsChanged: () => Promise<void>;
  onError: (error: string | null) => void;
  onAcknowledge: (items: ActivityFeedItem[]) => void;
  onRetry: () => void;
};
export function ActivityNavigation({
  chats,
  library,
  selected,
  feed,
  error,
  onSelect,
  onOpenTask,
  onCopyChat,
  copyingChats,
  onChatsChanged,
  onError,
  onAcknowledge,
  onRetry,
}: Props) {
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);
  const [recentWeekLimit, setRecentWeekLimit] = useState(5);
  const [olderChatLimit, setOlderChatLimit] = useState(0);
  const bots = new Map(library?.contents.map((bot) => [bot.id, bot]) ?? []);
  const chatById = new Map(chats.map((chat) => [chat.id, chat]));
  const grouped = new Map<string, ActivityFeedItem[]>();
  for (const item of feed.items) {
    if (!chatById.has(item.chatId)) continue;
    const group = grouped.get(item.chatId) ?? [];
    group.push(item);
    grouped.set(item.chatId, group);
  }
  const unread = [...grouped].sort(
    (a, b) =>
      Number(b[1].some((item) => item.actionable)) - Number(a[1].some((item) => item.actionable)) ||
      b[1][0].at.localeCompare(a[1][0].at)
  );
  const acknowledgeable = unread.flatMap(([, items]) =>
    items.filter((item) => item.canAcknowledge)
  );
  const running = new Map<string, { count: number; kinds: Set<string> }>();
  const labels: Record<string, string> = {
    main: '본문',
    translation: '번역',
    image: '이미지',
    illustration: '삽화',
  };
  for (const task of feed.running) {
    if (!chatById.has(task.chatId)) continue;
    const info = running.get(task.chatId) ?? { count: 0, kinds: new Set<string>() };
    info.count += task.count;
    info.kinds.add(labels[task.kind] ?? '작업');
    running.set(task.chatId, info);
  }
  const recent = chats.toSorted(
    (a, b) =>
      (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || b.id.localeCompare(a.id)
  );
  const now = new Date();
  const { recent: recentWeek, older: olderChats } = partitionRecentItems(
    recent,
    (chat) => chat.lastActivityAt,
    RECENT_CHAT_WINDOW_DAYS,
    now
  );
  const visibleRecent = sliceRecentWindow(recentWeek, olderChats, recentWeekLimit, olderChatLimit);
  const title = (chat: Chat) => chat.title || '이름 없는 채팅';
  const botName = (chat: Chat) => bots.get(chat.botId)?.title ?? '봇';
  const openItem = (chatId: string, item: ActivityFeedItem) => {
    const target: ReaderNavigationTarget | undefined = item.sourceId
      ? {
          chatId,
          sourceId: item.sourceId,
          representation: activityRepresentation(item.kind, item.status),
        }
      : undefined;
    if (item.actionable && onOpenTask) {
      const parsed = parseActivityAcknowledgementKey(item.acknowledgementKey);
      onOpenTask(chatId, target, {
        filter: 'issue',
        ...(parsed
          ? {
              focusTask: {
                kind: item.kind,
                id: parsed.id,
                acknowledgementKey: item.acknowledgementKey,
              },
            }
          : {}),
      });
      return;
    }
    if (!target) return onSelect(chatId);
    if (item.status === 'completed' && item.canAcknowledge) {
      // The mobile drawer unmounts before the selected scene appears.
      // Keep the one-shot acknowledgement with that navigation.
      let seen = false;
      target.onVisible = () => {
        if (seen) return;
        seen = true;
        onAcknowledge([item]);
      };
    }
    onSelect(chatId, target);
  };
  return (
    <nav className="activity-navigation" aria-label={'채팅 활동'}>
      <PinnedChats
        chats={chats}
        library={library}
        selected={selected}
        runningChatIds={new Set(running.keys())}
        onSelect={onSelect}
        onCopyChat={onCopyChat}
        copyingChats={copyingChats}
        onChatsChanged={onChatsChanged}
        onError={onError}
      />
      <ActivitySection
        id="unread"
        label={'확인할 활동'}
        total={unread.length}
        action={
          acknowledgeable.length > 0 && (
            <button
              type="button"
              className="activity-nav-acknowledge-all"
              onClick={() => onAcknowledge(acknowledgeable)}
            >
              {'모두 확인'}
            </button>
          )
        }
      >
        {(limit) =>
          unread.slice(0, limit).map(([chatId, items]) => {
            const chat = chatById.get(chatId)!;
            const relevant = items.find((item) => item.actionable) ?? items[0];
            const available = items.filter((item) => item.canAcknowledge);
            const stateTone = relevant.actionable
              ? ' is-warning'
              : relevant.status === 'completed'
                ? ' is-success'
                : '';
            const StateIcon = relevant.actionable
              ? IssueIcon
              : relevant.status === 'cancelled' || relevant.status === 'interrupted'
                ? StopIcon
                : null;
            return (
              <div
                className={`activity-nav-entry${relevant.actionable ? ' is-actionable' : ''}`}
                key={chatId}
              >
                <button
                  type="button"
                  className={`activity-nav-link${selected === chatId ? ' selected' : ''}`}
                  aria-current={selected === chatId ? 'page' : undefined}
                  title={`${title(chat)} (${botName(chat)})`}
                  onClick={() => openItem(chatId, relevant)}
                >
                  <ContentAvatar content={bots.get(chat.botId)} className="chat-row-avatar" />
                  <span className="activity-nav-copy">
                    <strong>{title(chat)}</strong>
                    <small className="activity-nav-detail">
                      <span className="ui-meta-row">
                        <span className="activity-nav-entry-bot">{botName(chat)}</span>
                        <span className={`activity-nav-state${stateTone}`}>
                          {StateIcon && (
                            <StateIcon
                              size={14}
                              className={relevant.actionable ? 'activity-nav-warning' : undefined}
                              aria-hidden="true"
                            />
                          )}
                          {activityStatusLabel(relevant)}
                          {items.length > 1 ? ` 외 ${formatNumber(items.length - 1)}건` : ''}
                        </span>
                      </span>
                      <time dateTime={relevant.at} title={formatDate(relevant.at)}>
                        {navigationTimeLabel(relevant.at)}
                      </time>
                    </small>
                  </span>
                </button>
                {available.length > 0 && (
                  <IconButton
                    className="activity-nav-confirm"
                    label={`${title(chat)} 활동 ${formatNumber(available.length)}건 확인`}
                    title={'확인'}
                    icon={Check}
                    size={16}
                    onClick={() => onAcknowledge(available)}
                  />
                )}
              </div>
            );
          })
        }
      </ActivitySection>
      <ActivitySection id="running" label={'진행 중'} total={running.size}>
        {(limit) =>
          [...running].slice(0, limit).map(([chatId, info]) => {
            const chat = chatById.get(chatId)!;
            return (
              <div className="activity-nav-entry" key={chatId}>
                <button
                  type="button"
                  className={`activity-nav-link${selected === chatId ? ' selected' : ''}`}
                  aria-current={selected === chatId ? 'page' : undefined}
                  onClick={() => onSelect(chatId)}
                >
                  <ContentAvatar content={bots.get(chat.botId)} className="chat-row-avatar" />
                  <span className="activity-nav-copy">
                    <strong>{title(chat)}</strong>
                    <small>
                      {`${[...info.kinds].join(', ')} ${formatNumber(info.count)}개 진행 중`}
                    </small>
                  </span>
                </button>
                {onOpenTask ? (
                  <IconButton
                    className="activity-nav-running-btn"
                    label={`${title(chat)} 진행 중인 작업 현황 열기`}
                    title={'작업 현황'}
                    icon={RunningIcon}
                    size={16}
                    onClick={() => onOpenTask(chatId, undefined, { filter: 'running' })}
                  />
                ) : (
                  <span className="activity-nav-running-slot" aria-hidden="true">
                    <RunningIcon size={16} className="activity-spinner" />
                  </span>
                )}
              </div>
            );
          })
        }
      </ActivitySection>
      <ActivitySection
        id="recent"
        label={'최근 채팅'}
        total={recentWeek.length}
        hasContent={recent.length > 0}
        paginate={false}
        empty={'최근 채팅이 없어요.'}
      >
        {() => (
          <>
            {visibleRecent.items.length > 0 ? (
              groupRecentDates(visibleRecent.items, (chat) => chat.lastActivityAt, now).map(
                (group, index) => (
                  <div className="activity-nav-date-group" key={`${group.key}:${index}`}>
                    <h3>{recentDateGroupLabel(group)}</h3>
                    {group.items.map((chat) => (
                      <div className="activity-nav-chat-row" key={chat.id} data-chat-id={chat.id}>
                        <button
                          type="button"
                          className={`activity-nav-link${selected === chat.id ? ' selected' : ''}`}
                          aria-current={selected === chat.id ? 'page' : undefined}
                          onClick={() => onSelect(chat.id)}
                        >
                          <ContentAvatar
                            content={bots.get(chat.botId)}
                            className="chat-row-avatar"
                          />
                          <span className="activity-nav-copy">
                            <strong>{title(chat)}</strong>
                            <small className="activity-nav-detail">
                              <span>{botName(chat)}</span>
                              <time
                                dateTime={chat.lastActivityAt}
                                title={
                                  chat.lastActivityAt ? formatDate(chat.lastActivityAt) : undefined
                                }
                              >
                                {navigationTimeLabel(chat.lastActivityAt ?? '')}
                              </time>
                            </small>
                          </span>
                        </button>
                        <ChatActionMenu
                          chat={chat}
                          disabled={running.has(chat.id)}
                          onCopyChat={onCopyChat}
                          copying={copyingChats?.includes(chat.id)}
                          onRename={() => setRenamingChatId(chat.id)}
                          onChatsChanged={onChatsChanged}
                          onError={onError}
                        />
                      </div>
                    ))}
                  </div>
                )
              )
            ) : (
              <p className="activity-nav-empty">{'최근 일주일 채팅이 없어요.'}</p>
            )}
            {visibleRecent.remainingRecent > 0 ? (
              <button
                type="button"
                className="activity-nav-more"
                onClick={() =>
                  setRecentWeekLimit((current) => Math.min(current + 20, recentWeek.length))
                }
              >
                <ChevronDown size={14} aria-hidden="true" />
                {`${formatNumber(Math.min(20, visibleRecent.remainingRecent))}개 더 보기`}
              </button>
            ) : (
              visibleRecent.remainingOlder > 0 && (
                <button
                  type="button"
                  className="activity-nav-more"
                  onClick={() =>
                    setOlderChatLimit((current) => Math.min(current + 20, olderChats.length))
                  }
                >
                  <ChevronDown size={14} aria-hidden="true" />
                  {visibleRecent.items.length === 0 ? '이전 채팅 보기' : '이전 채팅 더 보기'}
                </button>
              )
            )}
          </>
        )}
      </ActivitySection>
      {error && (
        <p className="activity-nav-error" role="alert">
          {error}{' '}
          <button type="button" onClick={onRetry}>
            {'다시 시도'}
          </button>
        </p>
      )}
      <ChatTitleDialog
        chat={chats.find((chat) => chat.id === renamingChatId)}
        onChatsChanged={onChatsChanged}
        onClose={() => setRenamingChatId(null)}
      />
    </nav>
  );
}
