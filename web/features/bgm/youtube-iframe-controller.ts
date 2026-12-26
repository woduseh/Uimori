/**
 * CSP-safe YouTube IFrame Player controller using native window.postMessage.
 * Requires zero third-party script loading (`script-src 'self'` remains untouched).
 */

export const YT_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

export type YouTubeIframeCallbacks = {
  onReady?: () => void;
  onStateChange?: (state: number) => void;
  onError?: (code: number) => void;
};

const YOUTUBE_ORIGIN = 'https://www.youtube.com';

export function sendYouTubeCommand(
  iframe: HTMLIFrameElement | null,
  func: string,
  args: unknown[] = []
): void {
  if (!iframe?.contentWindow) return;
  try {
    iframe.contentWindow.postMessage(
      JSON.stringify({ event: 'command', func, args }),
      YOUTUBE_ORIGIN
    );
  } catch {}
}

export function handshakeYouTubeIframe(iframe: HTMLIFrameElement | null, widgetId: string): void {
  if (!iframe?.contentWindow) return;
  try {
    iframe.contentWindow.postMessage(
      JSON.stringify({ event: 'listening', id: widgetId, channel: 'widget' }),
      YOUTUBE_ORIGIN
    );
    iframe.contentWindow.postMessage(
      JSON.stringify({
        event: 'command',
        func: 'addEventListener',
        args: ['onReady'],
        id: widgetId,
        channel: 'widget',
      }),
      YOUTUBE_ORIGIN
    );
    iframe.contentWindow.postMessage(
      JSON.stringify({
        event: 'command',
        func: 'addEventListener',
        args: ['onStateChange'],
        id: widgetId,
        channel: 'widget',
      }),
      YOUTUBE_ORIGIN
    );
    iframe.contentWindow.postMessage(
      JSON.stringify({
        event: 'command',
        func: 'addEventListener',
        args: ['onError'],
        id: widgetId,
        channel: 'widget',
      }),
      YOUTUBE_ORIGIN
    );
  } catch {}
}

export function subscribeYouTubeMessages(
  getIframe: () => HTMLIFrameElement | null,
  callbacks: YouTubeIframeCallbacks
): () => void {
  if (typeof window === 'undefined') return () => {};

  const handler = (event: MessageEvent) => {
    if (event.origin !== YOUTUBE_ORIGIN && event.origin !== 'https://www.youtube-nocookie.com') {
      return;
    }
    const iframe = getIframe();
    if (!iframe?.contentWindow || event.source !== iframe.contentWindow) return;
    if (typeof event.data !== 'string' || !event.data.startsWith('{')) return;

    let parsed: { event?: string; info?: unknown };
    try {
      parsed = JSON.parse(event.data) as { event?: string; info?: unknown };
    } catch {
      return;
    }

    if (parsed.event === 'onReady') {
      callbacks.onReady?.();
      return;
    }
    if (parsed.event === 'onStateChange' && typeof parsed.info === 'number') {
      callbacks.onStateChange?.(parsed.info);
      return;
    }
    if (parsed.event === 'onError' && typeof parsed.info === 'number') {
      callbacks.onError?.(parsed.info);
      return;
    }
    if (
      parsed.event === 'infoDelivery' &&
      parsed.info &&
      typeof parsed.info === 'object' &&
      'playerState' in parsed.info &&
      typeof (parsed.info as { playerState?: unknown }).playerState === 'number'
    ) {
      callbacks.onStateChange?.((parsed.info as { playerState: number }).playerState);
    }
  };

  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}
