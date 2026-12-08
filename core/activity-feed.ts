import type { ChatActivityCount } from './chat-activity.js';

export type ActivityFeedItem = {
  chatId: string;
  acknowledgementKey: string;
  kind: 'main' | 'translation' | 'illustration';
  status: string;
  at: string;
  sourceId: string | null;
  representation: 'original' | 'translation';
  actionable: boolean;
  canAcknowledge: boolean;
};

export type ActivityFeed = {
  items: ActivityFeedItem[];
  running: ChatActivityCount[];
};
