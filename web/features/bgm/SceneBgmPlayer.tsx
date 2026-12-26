import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Lock,
  LockOpen,
  Music,
  Pause,
  Play,
  RefreshCw,
  SkipForward,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { bgmEndpoints } from '#contracts';
import {
  jamendoStreamPath,
  youtubeEmbedUrl,
  type BgmProviderMode,
  type BgmTrack,
  type ChatBgmState,
} from '../../../core/bgm.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  handshakeYouTubeIframe,
  sendYouTubeCommand,
  subscribeYouTubeMessages,
  YT_STATE,
} from './youtube-iframe-controller.js';
import './scene-bgm-player.css';

const DEFAULT_VOLUME = 0.65;
const JAMENDO_CROSSFADE_MS = 1_100;
const YOUTUBE_FADE_MS = 700;

function readStoredVolume(): number {
  try {
    const stored = localStorage.getItem(storageKeys.workAudioVolume);
    if (!stored?.trim()) return DEFAULT_VOLUME;
    const raw = Number(stored);
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  } catch {}
  return DEFAULT_VOLUME;
}

function readStoredMuted(): boolean {
  try {
    return localStorage.getItem(storageKeys.workAudioMuted) === 'true';
  } catch {}
  return false;
}

function formatDuration(sec: number | null): string {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function providerShortLabel(provider: BgmTrack['provider']): string {
  return provider === 'youtube' ? 'YT' : 'Jamendo';
}

export const SceneBgmPlayer = memo(function SceneBgmPlayer({
  chatId,
  hasScenes,
  hasWorkAudio,
}: {
  chatId: string;
  hasScenes: boolean;
  hasWorkAudio: boolean;
}) {
  const queryClient = useQueryClient();
  const widgetId = useId();

  const settingsQuery = useQuery({
    queryKey: queryKeys.bgmSettings,
    queryFn: ({ signal }) => callEndpoint(bgmEndpoints.readSettings, {}, signal),
    staleTime: 30_000,
  });

  const chatBgmQuery = useQuery({
    queryKey: queryKeys.chatBgm(chatId),
    queryFn: ({ signal }) => callEndpoint(bgmEndpoints.readChatState, { chatId }, signal),
    enabled: Boolean(chatId),
  });

  const settings = settingsQuery.data;
  const state = chatBgmQuery.data;

  const [volume, setVolume] = useState<number>(readStoredVolume);
  const [muted, setMuted] = useState<boolean>(readStoredMuted);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [ytReady, setYtReady] = useState(false);
  const [ytVideoId, setYtVideoId] = useState<string | null>(null);

  const deckARef = useRef<HTMLAudioElement | null>(null);
  const deckBRef = useRef<HTMLAudioElement | null>(null);
  const activeDeckRef = useRef<'A' | 'B'>('A');
  const fadeRafRef = useRef<number | null>(null);
  const ytFadeRafRef = useRef<number | null>(null);
  const ytIframeRef = useRef<HTMLIFrameElement | null>(null);
  const ytPlayGuardTimerRef = useRef<number | null>(null);
  const transitionSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const manualPauseRef = useRef(false);
  const playingTrackKeyRef = useRef<string | null>(null);
  const lastChatIdRef = useRef<string>(chatId);
  const autoSkippedErrorsRef = useRef<Set<string>>(new Set());

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const stateRef = useRef<ChatBgmState | undefined>(state);
  stateRef.current = state;

  const effectiveGain = useCallback((vol: number, isMuted: boolean) => {
    if (isMuted || vol <= 0) return 0;
    return Math.min(1, Math.max(0, vol * vol));
  }, []);

  const effectiveYouTubeVolume = useCallback((vol: number, isMuted: boolean) => {
    if (isMuted || vol <= 0) return 0;
    return Math.round(Math.min(100, Math.max(0, vol * vol * 100)));
  }, []);

  const cancelJamendoFade = useCallback(() => {
    if (fadeRafRef.current !== null) {
      cancelAnimationFrame(fadeRafRef.current);
      fadeRafRef.current = null;
    }
  }, []);

  const cancelYouTubeFade = useCallback(() => {
    if (ytFadeRafRef.current !== null) {
      cancelAnimationFrame(ytFadeRafRef.current);
      ytFadeRafRef.current = null;
    }
    if (ytPlayGuardTimerRef.current !== null) {
      clearTimeout(ytPlayGuardTimerRef.current);
      ytPlayGuardTimerRef.current = null;
    }
  }, []);

  const getDeck = useCallback((deck: 'A' | 'B') => {
    return deck === 'A' ? deckARef.current : deckBRef.current;
  }, []);

  const stopJamendo = useCallback(
    (fadeMs = 600) => {
      transitionSeqRef.current += 1;
      cancelJamendoFade();
      const el = getDeck(activeDeckRef.current);
      if (!el || el.paused) return;
      const startVol = el.volume;
      if (fadeMs <= 0 || startVol <= 0.005) {
        el.pause();
        el.volume = 0;
        return;
      }
      const seq = transitionSeqRef.current;
      const started = performance.now();
      const tick = (now: number) => {
        if (unmountedRef.current || transitionSeqRef.current !== seq) return;
        const t = Math.min(1, (now - started) / fadeMs);
        el.volume = Math.max(0, startVol * (1 - t));
        if (t < 1) {
          fadeRafRef.current = requestAnimationFrame(tick);
        } else {
          el.pause();
          el.volume = 0;
          fadeRafRef.current = null;
        }
      };
      fadeRafRef.current = requestAnimationFrame(tick);
    },
    [cancelJamendoFade, getDeck]
  );

  const stopYouTube = useCallback(() => {
    cancelYouTubeFade();
    sendYouTubeCommand(ytIframeRef.current, 'pauseVideo');
  }, [cancelYouTubeFade]);

  const fadeYouTubeToTarget = useCallback(
    (durationMs = YOUTUBE_FADE_MS) => {
      cancelYouTubeFade();
      const target = effectiveYouTubeVolume(volumeRef.current, mutedRef.current);
      if (mutedRef.current || target === 0) {
        sendYouTubeCommand(ytIframeRef.current, 'mute');
        sendYouTubeCommand(ytIframeRef.current, 'setVolume', [0]);
        return;
      }
      sendYouTubeCommand(ytIframeRef.current, 'unMute');
      if (durationMs <= 0) {
        sendYouTubeCommand(ytIframeRef.current, 'setVolume', [target]);
        return;
      }
      const started = performance.now();
      const tick = (now: number) => {
        if (unmountedRef.current) return;
        const t = Math.min(1, (now - started) / durationMs);
        const liveTarget = effectiveYouTubeVolume(volumeRef.current, mutedRef.current);
        sendYouTubeCommand(ytIframeRef.current, 'setVolume', [Math.round(liveTarget * t)]);
        if (t < 1) {
          ytFadeRafRef.current = requestAnimationFrame(tick);
        } else {
          ytFadeRafRef.current = null;
        }
      };
      ytFadeRafRef.current = requestAnimationFrame(tick);
    },
    [cancelYouTubeFade, effectiveYouTubeVolume]
  );

  const playJamendoTrack = useCallback(
    (track: BgmTrack, options: { userInitiated?: boolean; crossfadeMs?: number } = {}) => {
      if (unmountedRef.current) return;
      stopYouTube();
      if (options.userInitiated) manualPauseRef.current = false;
      else if (manualPauseRef.current) return;

      const currentEl = getDeck(activeDeckRef.current);
      if (playingTrackKeyRef.current === track.key && currentEl && !currentEl.paused) {
        return;
      }

      transitionSeqRef.current += 1;
      const seq = transitionSeqRef.current;
      cancelJamendoFade();

      const nextDeckKey: 'A' | 'B' = activeDeckRef.current === 'A' ? 'B' : 'A';
      const prevEl = currentEl;
      const nextEl = getDeck(nextDeckKey);
      if (!nextEl) return;

      activeDeckRef.current = nextDeckKey;
      playingTrackKeyRef.current = track.key;

      const url = jamendoStreamPath(track.trackId);
      if (!nextEl.src.endsWith(url)) {
        nextEl.src = url;
      }
      nextEl.loop = false;

      const targetGain = effectiveGain(volumeRef.current, mutedRef.current);
      const fadeMs = options.crossfadeMs ?? (prevEl && !prevEl.paused ? JAMENDO_CROSSFADE_MS : 350);
      nextEl.volume = fadeMs > 0 ? 0 : targetGain;
      nextEl.currentTime = 0;

      const playPromise = nextEl.play();
      if (playPromise) {
        playPromise
          .then(() => {
            if (unmountedRef.current || transitionSeqRef.current !== seq) {
              nextEl.pause();
              nextEl.volume = 0;
              return;
            }
            setAutoplayBlocked(false);
            setIsPlaying(true);
            if (fadeMs <= 0) {
              if (prevEl && prevEl !== nextEl) {
                prevEl.pause();
                prevEl.volume = 0;
              }
              nextEl.volume = targetGain;
              return;
            }
            const prevStartVol = prevEl && !prevEl.paused ? prevEl.volume : 0;
            const started = performance.now();
            const tick = (now: number) => {
              if (unmountedRef.current || transitionSeqRef.current !== seq) return;
              const t = Math.min(1, (now - started) / fadeMs);
              const liveTarget = effectiveGain(volumeRef.current, mutedRef.current);
              nextEl.volume = Math.min(1, liveTarget * t);
              if (prevEl && prevEl !== nextEl && !prevEl.paused) {
                prevEl.volume = Math.max(0, prevStartVol * (1 - t));
              }
              if (t < 1) {
                fadeRafRef.current = requestAnimationFrame(tick);
              } else {
                if (prevEl && prevEl !== nextEl) {
                  prevEl.pause();
                  prevEl.volume = 0;
                }
                fadeRafRef.current = null;
              }
            };
            fadeRafRef.current = requestAnimationFrame(tick);
          })
          .catch((err: unknown) => {
            if (unmountedRef.current || transitionSeqRef.current !== seq) return;
            const name = err instanceof DOMException ? err.name : '';
            if (name === 'NotAllowedError') {
              setAutoplayBlocked(true);
              setIsPlaying(false);
            }
          });
      }
    },
    [cancelJamendoFade, effectiveGain, getDeck, stopYouTube]
  );

  const playYouTubeTrack = useCallback(
    (track: BgmTrack, options: { userInitiated?: boolean } = {}) => {
      if (unmountedRef.current) return;
      stopJamendo(400);
      if (options.userInitiated) manualPauseRef.current = false;
      else if (manualPauseRef.current) return;

      playingTrackKeyRef.current = track.key;
      setAutoplayBlocked(false);

      if (!ytVideoId) {
        setYtReady(false);
        setYtVideoId(track.trackId);
        return;
      }

      if (ytReady && ytIframeRef.current) {
        sendYouTubeCommand(ytIframeRef.current, 'setVolume', [0]);
        sendYouTubeCommand(ytIframeRef.current, 'loadVideoById', [track.trackId]);
        sendYouTubeCommand(ytIframeRef.current, 'playVideo');
        fadeYouTubeToTarget();
        if (ytPlayGuardTimerRef.current !== null) clearTimeout(ytPlayGuardTimerRef.current);
        ytPlayGuardTimerRef.current = window.setTimeout(() => {
          if (!unmountedRef.current && playingTrackKeyRef.current === track.key) {
            setIsPlaying((playing) => {
              if (!playing && !manualPauseRef.current) {
                setAutoplayBlocked(true);
              }
              return playing;
            });
          }
        }, 2_200);
      } else {
        setYtReady(false);
        setYtVideoId(track.trackId);
      }
    },
    [fadeYouTubeToTarget, stopJamendo, ytReady, ytVideoId]
  );

  const advanceNext = useCallback(
    async (blockCurrent = false) => {
      if (actionBusy) return;
      setActionBusy(true);
      setActionError(null);
      try {
        const next = await callEndpoint(bgmEndpoints.advanceChatBgm, { chatId, blockCurrent });
        queryClient.setQueryData(queryKeys.chatBgm(chatId), next);
        if (blockCurrent) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.bgmSettings });
        }
      } catch (error) {
        setActionError(toUiMessage(error));
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, chatId, queryClient]
  );

  const selectFresh = useCallback(
    async (providerMode?: BgmProviderMode) => {
      if (actionBusy) return;
      setActionBusy(true);
      setActionError(null);
      try {
        const next = await callEndpoint(bgmEndpoints.selectChatBgm, {
          chatId,
          force: true,
          ...(providerMode ? { providerMode } : {}),
        });
        queryClient.setQueryData(queryKeys.chatBgm(chatId), next);
      } catch (error) {
        setActionError(toUiMessage(error));
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, chatId, queryClient]
  );

  const patchChatBgm = useCallback(
    async (patch: {
      enabled?: boolean | null;
      providerOverride?: BgmProviderMode | null;
      locked?: boolean;
      currentTrackKey?: string | null;
      clearTrack?: boolean;
    }) => {
      if (actionBusy) return;
      setActionBusy(true);
      setActionError(null);
      try {
        const next = await callEndpoint(bgmEndpoints.updateChatState, {
          chatId,
          ...patch,
        });
        queryClient.setQueryData(queryKeys.chatBgm(chatId), next);
      } catch (error) {
        setActionError(toUiMessage(error));
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, chatId, queryClient]
  );

  // Sync volume & mute to active audio backend
  useEffect(() => {
    try {
      localStorage.setItem(storageKeys.workAudioVolume, String(volume));
      localStorage.setItem(storageKeys.workAudioMuted, String(muted));
    } catch {}
    const el = getDeck(activeDeckRef.current);
    if (el && fadeRafRef.current === null) {
      el.volume = effectiveGain(volume, muted);
    }
    if (ytIframeRef.current && ytReady && ytFadeRafRef.current === null) {
      const ytVol = effectiveYouTubeVolume(volume, muted);
      if (muted || ytVol === 0) {
        sendYouTubeCommand(ytIframeRef.current, 'mute');
      } else {
        sendYouTubeCommand(ytIframeRef.current, 'unMute');
        sendYouTubeCommand(ytIframeRef.current, 'setVolume', [ytVol]);
      }
    }
  }, [volume, muted, effectiveGain, effectiveYouTubeVolume, getDeck, ytReady]);

  // Listen for YouTube IFrame postMessage events
  useEffect(() => {
    return subscribeYouTubeMessages(() => ytIframeRef.current, {
      onReady: () => {
        setYtReady(true);
        const current = stateRef.current?.currentTrack;
        if (current?.provider === 'youtube' && !manualPauseRef.current) {
          sendYouTubeCommand(ytIframeRef.current, 'setVolume', [0]);
          sendYouTubeCommand(ytIframeRef.current, 'playVideo');
          fadeYouTubeToTarget();
        }
      },
      onStateChange: (ytState) => {
        if (ytState === YT_STATE.PLAYING) {
          setIsPlaying(true);
          setAutoplayBlocked(false);
        } else if (ytState === YT_STATE.PAUSED) {
          setIsPlaying(false);
        } else if (ytState === YT_STATE.ENDED) {
          setIsPlaying(false);
          const current = stateRef.current;
          if (current && current.candidates.length > 1) {
            void advanceNext(false);
          } else if (current?.currentTrack?.provider === 'youtube') {
            sendYouTubeCommand(ytIframeRef.current, 'seekTo', [0, true]);
            sendYouTubeCommand(ytIframeRef.current, 'playVideo');
          }
        }
      },
      onError: (code) => {
        // Error 100 / 101 / 150 / 153: unavailable or embed restricted -> auto-skip candidate
        const currentTrack = stateRef.current?.currentTrack;
        if (!currentTrack || currentTrack.provider !== 'youtube') return;
        if (autoSkippedErrorsRef.current.has(currentTrack.key)) {
          setIsPlaying(false);
          setActionError(
            `YouTube 재생이 제한된 영상이에요 (코드 ${code}). 다른 후보를 선택해 주세요.`
          );
          return;
        }
        autoSkippedErrorsRef.current.add(currentTrack.key);
        const candidates = stateRef.current?.candidates ?? [];
        if (candidates.length > 1) {
          void advanceNext(false);
        } else {
          setIsPlaying(false);
          setActionError(`YouTube 재생이 제한된 영상이에요 (코드 ${code}).`);
        }
      },
    });
  }, [advanceNext, fadeYouTubeToTarget]);

  // React to server-side currentTrack changes
  const currentTrack = state?.currentTrack ?? null;
  const currentStatus = state?.status ?? 'idle';

  useEffect(() => {
    if (!currentTrack || currentStatus === 'silent') {
      playingTrackKeyRef.current = null;
      stopJamendo(700);
      stopYouTube();
      setIsPlaying(false);
      setAutoplayBlocked(false);
      return;
    }
    if (currentTrack.provider === 'jamendo') {
      playJamendoTrack(currentTrack);
    } else {
      playYouTubeTrack(currentTrack);
    }
  }, [currentStatus, currentTrack, playJamendoTrack, playYouTubeTrack, stopJamendo, stopYouTube]);

  // Reset per-chat playback state on chat switch
  useEffect(() => {
    if (lastChatIdRef.current === chatId) return;
    lastChatIdRef.current = chatId;
    autoSkippedErrorsRef.current.clear();
    playingTrackKeyRef.current = null;
    manualPauseRef.current = false;
    setActionError(null);
    stopJamendo(0);
    stopYouTube();
    setIsPlaying(false);
    setAutoplayBlocked(false);
  }, [chatId, stopJamendo, stopYouTube]);

  // Android Chrome PWA Media Session integration (notification bar & earphone buttons)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (!currentTrack) {
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }
    if (typeof MediaMetadata !== 'undefined') {
      ms.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: `${currentTrack.artist} (Uimori BGM)`,
        album: state?.mood ?? '장면 자동 BGM',
        ...(currentTrack.thumbnailUrl
          ? { artwork: [{ src: currentTrack.thumbnailUrl, sizes: '320x180', type: 'image/jpeg' }] }
          : {}),
      });
    }
    ms.playbackState = isPlaying ? 'playing' : 'paused';
    try {
      ms.setActionHandler('play', () => {
        manualPauseRef.current = false;
        if (currentTrack.provider === 'jamendo') {
          playJamendoTrack(currentTrack, { userInitiated: true, crossfadeMs: 0 });
        } else {
          sendYouTubeCommand(ytIframeRef.current, 'playVideo');
          fadeYouTubeToTarget(0);
          setIsPlaying(true);
        }
      });
      ms.setActionHandler('pause', () => {
        manualPauseRef.current = true;
        if (currentTrack.provider === 'jamendo') {
          getDeck(activeDeckRef.current)?.pause();
        } else {
          sendYouTubeCommand(ytIframeRef.current, 'pauseVideo');
        }
        setIsPlaying(false);
      });
      ms.setActionHandler(
        'nexttrack',
        (state?.candidates.length ?? 0) > 1 ? () => void advanceNext(false) : null
      );
    } catch {}
    return () => {
      try {
        ms.setActionHandler('play', null);
        ms.setActionHandler('pause', null);
        ms.setActionHandler('nexttrack', null);
      } catch {}
    };
  }, [
    advanceNext,
    currentTrack,
    fadeYouTubeToTarget,
    getDeck,
    isPlaying,
    playJamendoTrack,
    state?.candidates.length,
    state?.mood,
  ]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      transitionSeqRef.current += 1;
      cancelJamendoFade();
      cancelYouTubeFade();
      deckARef.current?.pause();
      deckBRef.current?.pause();
    };
  }, [cancelJamendoFade, cancelYouTubeFade]);

  const handleJamendoEnded = useCallback(
    (deck: 'A' | 'B') => {
      if (activeDeckRef.current !== deck || unmountedRef.current) return;
      const current = stateRef.current;
      if (current && current.candidates.length > 1) {
        void advanceNext(false);
      } else if (current?.currentTrack?.provider === 'jamendo') {
        const el = getDeck(deck);
        if (el) {
          el.currentTime = 0;
          void el.play().catch(() => setIsPlaying(false));
        }
      } else {
        setIsPlaying(false);
      }
    },
    [advanceNext, getDeck]
  );

  const togglePlayPause = () => {
    if (!currentTrack) {
      if (hasScenes) void selectFresh();
      return;
    }
    if (isPlaying) {
      manualPauseRef.current = true;
      if (currentTrack.provider === 'jamendo') {
        getDeck(activeDeckRef.current)?.pause();
      } else {
        sendYouTubeCommand(ytIframeRef.current, 'pauseVideo');
      }
      setIsPlaying(false);
      return;
    }
    manualPauseRef.current = false;
    setAutoplayBlocked(false);
    if (currentTrack.provider === 'jamendo') {
      playJamendoTrack(currentTrack, { userInitiated: true, crossfadeMs: 0 });
    } else {
      if (ytReady && ytIframeRef.current) {
        sendYouTubeCommand(ytIframeRef.current, 'playVideo');
        fadeYouTubeToTarget(0);
      } else {
        playYouTubeTrack(currentTrack, { userInitiated: true });
      }
    }
  };

  const ytOrigin = typeof window !== 'undefined' ? window.location.origin : undefined;
  const ytSrc = useMemo(
    () => (ytVideoId ? youtubeEmbedUrl(ytVideoId, ytOrigin) : null),
    [ytOrigin, ytVideoId]
  );

  // Respect native work audio priority and stay hidden when auto-BGM is completely off & unused
  if (!settings) return null;
  const effectiveEnabled = state?.enabled ?? settings.enabled;
  if (hasWorkAudio && settings.preferWorkBgm && state?.enabled !== true) {
    return null;
  }
  const hasAnyKey =
    settings.credentials.jamendo.configured || settings.credentials.youtube.configured;
  const hasVisibleState =
    effectiveEnabled || Boolean(currentTrack) || state?.status === 'selecting';
  if (!hasVisibleState) return null;
  if (!hasAnyKey && !currentTrack) return null;

  const isSelecting = state?.status === 'selecting' || actionBusy;
  const candidates = state?.candidates ?? [];
  const effectiveProviderMode = state?.providerOverride ?? settings.providerMode;

  return (
    <aside
      className="scene-bgm-dock"
      aria-label="자동 장면 BGM 플레이어"
      data-testid="scene-bgm-dock"
    >
      <audio
        ref={deckARef}
        preload="none"
        onEnded={() => handleJamendoEnded('A')}
        onError={() => {
          if (activeDeckRef.current === 'A' && currentTrack?.provider === 'jamendo') {
            setIsPlaying(false);
          }
        }}
        hidden
      />
      <audio
        ref={deckBRef}
        preload="none"
        onEnded={() => handleJamendoEnded('B')}
        onError={() => {
          if (activeDeckRef.current === 'B' && currentTrack?.provider === 'jamendo') {
            setIsPlaying(false);
          }
        }}
        hidden
      />

      {/* Keep YouTube iframe mounted when YouTube track is active; expand visually inside drawer */}
      {ytSrc && (
        <div
          className={
            drawerOpen && currentTrack?.provider === 'youtube'
              ? 'scene-bgm-yt-frame scene-bgm-yt-frame--visible'
              : 'scene-bgm-yt-frame scene-bgm-yt-frame--compact'
          }
        >
          <iframe
            ref={ytIframeRef}
            title={currentTrack?.title ?? 'YouTube BGM'}
            src={ytSrc}
            allow="autoplay; encrypted-media; picture-in-picture"
            referrerPolicy="strict-origin-when-cross-origin"
            onLoad={() => handshakeYouTubeIframe(ytIframeRef.current, widgetId)}
          />
        </div>
      )}

      <div className="scene-bgm-bar">
        <span className="scene-bgm-lead-icon" aria-hidden="true">
          {isSelecting ? <Sparkles size={16} /> : <Music size={16} />}
        </span>
        <div className="scene-bgm-meta">
          <div className="scene-bgm-title-row">
            <span className="scene-bgm-title">
              {isSelecting
                ? '장면에 어울리는 BGM을 찾는 중…'
                : currentTrack
                  ? currentTrack.title
                  : state?.status === 'silent'
                    ? '정적 유지 중'
                    : '자동 BGM 대기 중'}
            </span>
            {currentTrack && (
              <span className="scene-bgm-badge">{providerShortLabel(currentTrack.provider)}</span>
            )}
          </div>
          {(state?.reason || currentTrack?.artist) && (
            <span className="scene-bgm-subtitle">
              {state?.reason
                ? state.reason
                : `${currentTrack?.artist ?? ''}${currentTrack?.durationSec ? ` (${formatDuration(currentTrack.durationSec)})` : ''}`}
            </span>
          )}
        </div>

        {autoplayBlocked && currentTrack && (
          <button
            type="button"
            className="secondary scene-bgm-unlock-btn"
            onClick={togglePlayPause}
          >
            {'소리 켜기'}
          </button>
        )}

        <div className="scene-bgm-controls">
          <IconButton
            icon={isPlaying ? Pause : Play}
            label={isPlaying ? 'BGM 일시정지' : 'BGM 재생'}
            size={16}
            disabled={!currentTrack && (!hasScenes || isSelecting)}
            onClick={togglePlayPause}
          />
          {candidates.length > 1 && (
            <IconButton
              icon={SkipForward}
              label="다음 후보 곡"
              size={16}
              disabled={actionBusy}
              onClick={() => void advanceNext(false)}
            />
          )}
          <IconButton
            icon={muted || volume === 0 ? VolumeX : Volume2}
            label={muted || volume === 0 ? '음소거 해제' : '음소거'}
            size={16}
            onClick={() => {
              if (volume === 0) setVolume(DEFAULT_VOLUME);
              setMuted(!muted && volume > 0);
            }}
          />
          <input
            type="range"
            className="scene-bgm-volume"
            aria-label="BGM 음량"
            min={0}
            max={1}
            step={0.01}
            value={muted ? 0 : volume}
            onChange={(e) => {
              const next = Number(e.target.value);
              setVolume(next);
              if (next > 0 && muted) setMuted(false);
            }}
          />
          <IconButton
            icon={drawerOpen ? ChevronUp : ChevronDown}
            label={drawerOpen ? 'BGM 서랍 접기' : 'BGM 서랍 열기'}
            size={16}
            onClick={() => setDrawerOpen((prev) => !prev)}
          />
        </div>
      </div>

      {(actionError || state?.error) && (
        <p className="scene-bgm-error" role="status">
          {actionError ?? `선곡 안내: ${state?.error}`}
        </p>
      )}

      {drawerOpen && (
        <div className="scene-bgm-drawer">
          <div className="scene-bgm-drawer-actions">
            <button
              type="button"
              className="secondary scene-bgm-chip"
              disabled={!hasScenes || isSelecting}
              onClick={() => void selectFresh()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>{'지금 장면으로 다시 찾기'}</span>
            </button>
            {currentTrack && (
              <>
                <button
                  type="button"
                  className="secondary scene-bgm-chip"
                  data-active={state?.locked ? 'true' : 'false'}
                  disabled={actionBusy}
                  onClick={() => void patchChatBgm({ locked: !state?.locked })}
                >
                  {state?.locked ? (
                    <Lock size={14} aria-hidden="true" />
                  ) : (
                    <LockOpen size={14} aria-hidden="true" />
                  )}
                  <span>{state?.locked ? '곡 고정됨' : '이 곡 고정'}</span>
                </button>
                <button
                  type="button"
                  className="secondary scene-bgm-chip"
                  disabled={actionBusy}
                  onClick={() => void advanceNext(true)}
                >
                  <Ban size={14} aria-hidden="true" />
                  <span>{'이 곡 제외'}</span>
                </button>
                <a
                  href={currentTrack.externalUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="secondary scene-bgm-chip scene-bgm-link"
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  <span>{'원본 열기'}</span>
                </a>
              </>
            )}
          </div>

          <div className="scene-bgm-drawer-prefs">
            <label className="scene-bgm-drawer-volume">
              <span className="muted">{'음량'}</span>
              <input
                type="range"
                aria-label="BGM 세부 음량"
                min={0}
                max={1}
                step={0.01}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setVolume(next);
                  if (next > 0 && muted) setMuted(false);
                }}
              />
            </label>
            <label className="scene-bgm-toggle">
              <input
                type="checkbox"
                checked={effectiveEnabled}
                disabled={actionBusy}
                onChange={(e) => void patchChatBgm({ enabled: e.target.checked })}
              />
              <span>{'이 채팅 자동 선곡'}</span>
            </label>
            <label className="scene-bgm-provider-select">
              <span className="muted">{'제공자'}</span>
              <select
                aria-label="이 채팅 BGM 제공자"
                value={effectiveProviderMode}
                disabled={actionBusy}
                onChange={(e) =>
                  void patchChatBgm({
                    providerOverride: e.target.value as BgmProviderMode,
                  })
                }
              >
                <option value="youtube-then-jamendo">{'YouTube 우선'}</option>
                <option value="jamendo-then-youtube">{'Jamendo 우선'}</option>
                <option value="jamendo">{'Jamendo만'}</option>
                <option value="youtube">{'YouTube만'}</option>
              </select>
            </label>
          </div>

          {candidates.length > 0 && (
            <div className="scene-bgm-candidates" role="list" aria-label="선곡 후보 목록">
              {candidates.map((track) => {
                const active = track.key === currentTrack?.key;
                return (
                  <button
                    key={track.key}
                    type="button"
                    role="listitem"
                    className="scene-bgm-candidate"
                    data-active={active ? 'true' : 'false'}
                    disabled={actionBusy}
                    onClick={() => void patchChatBgm({ currentTrackKey: track.key })}
                  >
                    <span className="scene-bgm-candidate-title">{track.title}</span>
                    <span className="scene-bgm-candidate-meta">
                      {`${providerShortLabel(track.provider)}, ${track.artist}${track.durationSec ? ` (${formatDuration(track.durationSec)})` : ''}`}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </aside>
  );
});
