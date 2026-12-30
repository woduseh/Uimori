import { parseOwnJson } from './json.js';
import { openResponseStreamChannel, responseStreamCursors } from './response-stream-bridge.js';

export type LiveFrame =
  | { event: 'chats'; seq: number; chatId: string | null; kind: string; entityId: string | null }
  | { event: 'invalidate'; name: string; seq?: number };
export type LiveSignal = LiveFrame | 'resync' | 'visible';
export type LiveBuildInfo = { buildId: string; version: string | null };
export type LiveState = 'open' | 'connecting' | 'down';

export type LiveSource = {
  readyState?: number;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
};
export type LiveEnvironment = {
  connect(url: string): LiveSource;
  hidden(): boolean;
  online(): boolean;
  listen(event: 'visibilitychange' | 'online' | 'offline', listener: () => void): void;
};
export type LiveChatMessageMeta = { acpReattach?: boolean };
export type LiveChatHandler = {
  open(): void;
  error(): void;
  message(data: string, meta?: LiveChatMessageMeta): void;
};
export type LiveAcpHandler = { open(): void; error(): void; message(data: string): void };

export const liveDelay = {
  downAfterClosed: 3000,
  downAfterSilence: 40_000,
  reopen: { first: 1000, longest: 30_000 },
};
const CLOSED = 2;
const globalFrames = ['chats', 'invalidate'] as const;

export function createLiveStream(environment: LiveEnvironment) {
  let source: LiveSource | undefined;
  let responses: ReturnType<typeof openResponseStreamChannel> | undefined;
  let chat: { chatId: string; handler: LiveChatHandler } | undefined;
  let connectedChat: typeof chat;
  let acpReattachChat: typeof chat;
  let acp: { sessionId: string; handler: LiveAcpHandler } | undefined;
  let current: LiveState = 'connecting';
  let paused = false;
  let lastHeardAt = Date.now();
  let queued = false,
    reopenFailures = 0,
    chatSwitchPending = false;
  let seen:
    | {
        instanceId: string;
        chatsSeq: number;
        invalidations: number;
        buildId?: string;
        version?: string;
      }
    | undefined;
  let latestBuild: LiveBuildInfo | undefined;
  let downTimer: ReturnType<typeof setTimeout> | undefined,
    silenceTimer: ReturnType<typeof setTimeout> | undefined,
    reopenTimer: ReturnType<typeof setTimeout> | undefined;
  const subscribers = new Set<{
    match: (frame: LiveFrame) => boolean;
    onSignal: (signal: LiveSignal) => void;
  }>();
  const stateListeners = new Set<(state: LiveState) => void>();
  const buildListeners = new Set<(build: LiveBuildInfo) => void>();

  const setState = (next: LiveState) => {
    if (current === next) return;
    current = next;
    for (const listener of [...stateListeners]) listener(next);
  };
  const signal = (value: LiveSignal) => {
    for (const subscriber of [...subscribers])
      if (typeof value === 'string' || subscriber.match(value)) subscriber.onSignal(value);
  };
  const armSilenceWatchdog = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      silenceTimer = undefined;
      if (!source) return;
      const attached = chat;
      const attachedAcp = acp;
      acpReattachChat = undefined;
      responses?.disconnected();
      attached?.handler.error();
      attachedAcp?.handler.error();
      close();
      clearTimeout(downTimer);
      downTimer = undefined;
      setState('down');
      if (environment.online() && !environment.hidden()) scheduleReopen();
    }, liveDelay.downAfterSilence);
  };
  const heard = () => {
    lastHeardAt = Date.now();
    clearTimeout(downTimer);
    downTimer = undefined;
    armSilenceWatchdog();
    reopenFailures = 0;
    setState('open');
  };
  const waiting = () => {
    clearTimeout(silenceTimer);
    silenceTimer = undefined;
    if (current === 'open') setState('connecting');
    downTimer ??= setTimeout(() => setState('down'), liveDelay.downAfterClosed);
  };
  const close = () => {
    clearTimeout(silenceTimer);
    silenceTimer = undefined;
    connectedChat = undefined;
    const closing = source;
    source = undefined;
    closing?.close();
    responses?.close();
    responses = undefined;
  };
  const scheduleReopen = () => {
    if (paused || reopenTimer) return;
    const delay = Math.min(
      liveDelay.reopen.longest,
      liveDelay.reopen.first * 2 ** Math.min(reopenFailures++, 5)
    );
    reopenTimer = setTimeout(open, delay);
  };
  const open = () => {
    close();
    clearTimeout(reopenTimer);
    reopenTimer = undefined;
    const attached = chat;
    const attachedAcp = acp;
    const pendingAcpReattach =
      acpReattachChat !== undefined && acpReattachChat === attached && seen !== undefined;
    acpReattachChat = undefined;
    if (paused) return;
    if (!environment.online()) {
      clearTimeout(downTimer);
      downTimer = undefined;
      setState('down');
      return;
    }
    let acpReattachExpected = pendingAcpReattach && seen ? { ...seen } : undefined;
    let acpReattachVerified = false;
    const query = new URLSearchParams();
    if (attached) query.set('chat', attached.chatId);
    if (attachedAcp) query.set('acp', attachedAcp.sessionId);
    const cursors = responseStreamCursors();
    if (cursors) query.set('streamAfter', cursors);
    const search = query.toString();
    const own = environment.connect(`/api/events${search ? `?${search}` : ''}`);
    const pushed = openResponseStreamChannel();
    source = own;
    responses = pushed;
    waiting();
    armSilenceWatchdog();
    own.onopen = () => {
      if (source !== own) return;
      heard();
      connectedChat = attached;
      pushed.connected();
      attached?.handler.open();
      attachedAcp?.handler.open();
    };
    own.onerror = () => {
      if (source !== own) return;
      connectedChat = undefined;
      acpReattachExpected = undefined;
      acpReattachVerified = false;
      pushed.disconnected();
      attached?.handler.error();
      attachedAcp?.handler.error();
      waiting();
      if (own.readyState === CLOSED) scheduleReopen();
    };
    own.onmessage = (event) => {
      if (source !== own) return;
      heard();
      const acpReattach = acpReattachVerified;
      acpReattachVerified = false;
      acpReattachExpected = undefined;
      attached?.handler.message(event.data, acpReattach ? { acpReattach: true } : undefined);
    };
    own.addEventListener('acp', (event) => {
      if (source !== own) return;
      heard();
      attachedAcp?.handler.message(event.data);
    });
    own.addEventListener('stream', (event) => {
      if (source !== own) return;
      heard();
      pushed.deliver(event.data);
    });
    own.addEventListener('keepalive', () => {
      if (source === own) heard();
    });
    own.addEventListener('live', (event) => {
      if (source !== own) return;
      heard();
      let tail: NonNullable<typeof seen>;
      try {
        tail = parseOwnJson(event.data) as NonNullable<typeof seen>;
      } catch {
        acpReattachExpected = undefined;
        acpReattachVerified = false;
        signal('resync');
        return;
      }
      if (
        acpReattachExpected &&
        acpReattachExpected.instanceId === tail.instanceId &&
        acpReattachExpected.invalidations === tail.invalidations
      ) {
        acpReattachVerified = true;
      } else {
        acpReattachVerified = false;
      }
      acpReattachExpected = undefined;
      if (typeof tail.buildId === 'string' && tail.buildId) {
        latestBuild = {
          buildId: tail.buildId,
          version: typeof tail.version === 'string' && tail.version ? tail.version : null,
        };
        for (const listener of [...buildListeners]) listener(latestBuild);
      }
      const wasChatSwitch = chatSwitchPending;
      chatSwitchPending = false;
      const previous = seen;
      const caughtUp =
        previous?.instanceId === tail.instanceId &&
        previous.chatsSeq === tail.chatsSeq &&
        previous.invalidations === tail.invalidations;
      seen = tail;
      if (!previous || caughtUp) return;
      if (wasChatSwitch && previous.instanceId === tail.instanceId) {
        if (tail.invalidations !== previous.invalidations) {
          signal('resync');
          return;
        }
        if (tail.chatsSeq !== previous.chatsSeq) {
          signal({
            event: 'chats',
            seq: tail.chatsSeq,
            chatId: null,
            kind: 'chat.updated',
            entityId: null,
          });
        }
        return;
      }
      signal('resync');
    });
    for (const name of globalFrames)
      own.addEventListener(name, (event) => {
        if (source !== own) return;
        heard();
        let frame: LiveFrame;
        try {
          frame = { ...(parseOwnJson(event.data) as object), event: name } as LiveFrame;
        } catch {
          signal('resync');
          return;
        }
        if (seen && Number.isSafeInteger(frame.seq)) {
          const position = frame.seq!;
          if (frame.event === 'chats') seen.chatsSeq = Math.max(seen.chatsSeq, position);
          else seen.invalidations = Math.max(seen.invalidations, position);
        }
        signal(frame);
      });
  };
  const reconnect = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      open();
    });
  };

  environment.listen('online', () => {
    if (paused) return;
    reopenFailures = 0;
    reconnect();
  });
  environment.listen('offline', () => {
    const attached = chat;
    const attachedAcp = acp;
    acpReattachChat = undefined;
    close();
    clearTimeout(reopenTimer);
    reopenTimer = undefined;
    attached?.handler.error();
    attachedAcp?.handler.error();
    clearTimeout(silenceTimer);
    clearTimeout(downTimer);
    silenceTimer = downTimer = undefined;
    setState('down');
  });
  environment.listen('visibilitychange', () => {
    if (environment.hidden()) return;
    const stale = Date.now() - lastHeardAt > liveDelay.downAfterSilence;
    if (
      !paused &&
      environment.online() &&
      (reopenTimer || !source || source.readyState === CLOSED || current === 'down' || stale)
    ) {
      reopenFailures = 0;
      open();
    }
    signal('visible');
  });
  reconnect();

  return {
    attachChat(chatId: string, handler: LiveChatHandler) {
      const attached = { chatId, handler };
      if (current === 'open') chatSwitchPending = true;
      acpReattachChat = undefined;
      chat = attached;
      reconnect();
      return () => {
        if (chat !== attached) return;
        if (current === 'open') chatSwitchPending = true;
        acpReattachChat = undefined;
        chat = undefined;
        reconnect();
      };
    },
    attachAcp(sessionId: string, handler: LiveAcpHandler) {
      const attached = { sessionId, handler };
      if (current === 'open') {
        chatSwitchPending = true;
        if (chat && chat === connectedChat && seen) acpReattachChat = chat;
      }
      acp = attached;
      reconnect();
      return () => {
        if (acp !== attached) return;
        if (current === 'open') {
          chatSwitchPending = true;
          if (chat && chat === connectedChat && seen) acpReattachChat = chat;
        }
        acp = undefined;
        reconnect();
      };
    },
    subscribe(match: (frame: LiveFrame) => boolean, onSignal: (signal: LiveSignal) => void) {
      const subscriber = { match, onSignal };
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    announce(frame: LiveFrame) {
      signal(frame);
    },
    pause() {
      paused = true;
      acpReattachChat = undefined;
      close();
      clearTimeout(reopenTimer);
      clearTimeout(downTimer);
      reopenTimer = downTimer = undefined;
      setState('down');
    },
    reopenNow() {
      paused = false;
      acpReattachChat = undefined;
      reopenFailures = 0;
      open();
      signal('resync');
    },
    state: () => current,
    watchState(listener: (state: LiveState) => void) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    watchBuild(listener: (build: LiveBuildInfo) => void) {
      buildListeners.add(listener);
      if (latestBuild) listener(latestBuild);
      return () => {
        buildListeners.delete(listener);
      };
    },
  };
}

export type LiveStream = ReturnType<typeof createLiveStream>;

let shared: LiveStream | undefined;
export function liveStream() {
  shared ??= createLiveStream({
    connect: (url) => new EventSource(url),
    hidden: () => document.hidden,
    online: () => navigator.onLine,
    listen: (event, listener) =>
      (event === 'visibilitychange' ? document : window).addEventListener(event, listener),
  });
  return shared;
}

export function announceLocalChange(frame: LiveFrame, options: { echoed: boolean }) {
  if (!shared || (options.echoed && shared.state() === 'open')) return;
  shared.announce(frame);
}
