import { ChevronDown, ChevronUp, Music, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extractNativeMediaTokens } from '../../../core/native-media.js';
import type {
  NativeWorkAudioDefinition,
  NativeWorkAudioTheme,
  NativeWorkAudioTrack,
} from '../../../core/native-work.js';
import type { Source } from '../../../core/types.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { IconButton } from '../../ui/IconButton.js';
import { subscribeWorkAudioCommands } from './work-audio-events.js';
import './work-audio-player.css';

const SILENCE_KEYWORDS = new Set(['off', 'stop', 'none', 'silence', 'mute', '무음', '정지']);

function normKey(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase();
}

function readStoredVolume(): number {
  try {
    const raw = Number(localStorage.getItem(storageKeys.workAudioVolume));
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  } catch {}
  return 0.65;
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {}
  return fallback;
}

function dailySeedIndex(length: number): number {
  if (length <= 1) return 0;
  const day = Math.floor(Date.now() / 86_400_000);
  return Math.abs(day) % length;
}

type ResolvedBgmSelection =
  | { kind: 'silence' }
  | {
      kind: 'track';
      track: NativeWorkAudioTrack;
      themeId?: string;
      theme?: NativeWorkAudioTheme;
    };

function resolveAudioTarget(
  audio: NativeWorkAudioDefinition,
  rawQuery: string,
  expectedKind: 'bgm' | 'sfx'
): ResolvedBgmSelection | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;
  const key = normKey(trimmed);
  if (expectedKind === 'bgm' && SILENCE_KEYWORDS.has(key)) {
    return { kind: 'silence' };
  }

  const tracks = audio.tracks ?? [];
  const matchingKindTracks = tracks.filter((t) => (t.kind ?? 'bgm') === expectedKind);
  const directTrack =
    matchingKindTracks.find(
      (t) =>
        normKey(t.id) === key ||
        normKey(t.title) === key ||
        (t.aliases ?? []).some((a) => normKey(a) === key)
    ) ??
    tracks.find(
      (t) =>
        normKey(t.id) === key ||
        normKey(t.title) === key ||
        (t.aliases ?? []).some((a) => normKey(a) === key)
    );
  if (directTrack) {
    return { kind: 'track', track: directTrack };
  }

  if (expectedKind === 'bgm' && audio.themes) {
    const themeEntry = Object.entries(audio.themes).find(
      ([themeId, theme]) =>
        normKey(themeId) === key || (theme.label && normKey(theme.label) === key)
    );
    if (themeEntry) {
      const [themeId, theme] = themeEntry;
      const pool = theme.trackIds
        .map((id) => tracks.find((t) => t.id === id))
        .filter((t): t is NativeWorkAudioTrack => Boolean(t));
      if (pool.length > 0) {
        const idx = theme.dailyFirstTrack ? dailySeedIndex(pool.length) : 0;
        return { kind: 'track', track: pool[idx]!, themeId, theme };
      }
    }
  }
  return null;
}

export const WorkAudioPlayer = memo(function WorkAudioPlayer({
  chatId,
  headRevision,
  audio,
  sources,
  headWorkStateRevision = 0,
  workStateBgm,
}: {
  chatId: string;
  headRevision?: string | null;
  audio: NativeWorkAudioDefinition;
  sources: readonly Source[];
  headWorkStateRevision?: number;
  workStateBgm?: string | null;
}) {
  const bgmTracks = useMemo(
    () => (audio.tracks ?? []).filter((t) => (t.kind ?? 'bgm') === 'bgm'),
    [audio.tracks]
  );

  const [volume, setVolume] = useState<number>(readStoredVolume);
  const [muted, setMuted] = useState<boolean>(() =>
    readStoredBool(storageKeys.workAudioMuted, false)
  );
  const [autoSelect, setAutoSelect] = useState<boolean>(() =>
    readStoredBool(storageKeys.workAudioAutoSelect, true)
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTrack, setActiveTrack] = useState<NativeWorkAudioTrack | null>(null);
  const [activeThemeId, setActiveThemeId] = useState<string | undefined>(undefined);
  const [isPlaying, setIsPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  const deckARef = useRef<HTMLAudioElement | null>(null);
  const deckBRef = useRef<HTMLAudioElement | null>(null);
  const activeDeckRef = useRef<'A' | 'B'>('A');
  const fadeRafRef = useRef<number | null>(null);
  const transitionSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const activeSfxSetRef = useRef<Set<HTMLAudioElement>>(new Set());
  const activeTrackRef = useRef<NativeWorkAudioTrack | null>(null);
  const activeThemeIdRef = useRef<string | undefined>(undefined);
  const manualPauseRef = useRef(false);
  const seenSfxKeysRef = useRef<Set<string> | null>(null);
  const lastChatIdRef = useRef<string>('');
  const seededHeadIdRef = useRef<string | null>(null);

  const effectiveDeckGain = useCallback(
    (track: NativeWorkAudioTrack | null, vol: number, isMuted: boolean) => {
      if (isMuted || vol <= 0) return 0;
      const trackScale = track?.volume ?? 1;
      return Math.min(1, Math.max(0, vol * vol * trackScale));
    },
    []
  );

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const getDeckElement = useCallback((deck: 'A' | 'B') => {
    return deck === 'A' ? deckARef.current : deckBRef.current;
  }, []);

  const cancelFade = useCallback(() => {
    if (fadeRafRef.current !== null) {
      cancelAnimationFrame(fadeRafRef.current);
      fadeRafRef.current = null;
    }
  }, []);

  const stopAllSfx = useCallback(() => {
    for (const sfx of activeSfxSetRef.current) {
      try {
        sfx.pause();
      } catch {}
    }
    activeSfxSetRef.current.clear();
  }, []);

  const stopAllBgm = useCallback(
    (crossfadeMs = 800) => {
      transitionSeqRef.current += 1;
      cancelFade();
      const currentEl = getDeckElement(activeDeckRef.current);
      activeTrackRef.current = null;
      activeThemeIdRef.current = undefined;
      setActiveTrack(null);
      setActiveThemeId(undefined);
      setIsPlaying(false);
      if (!currentEl || currentEl.paused) return;

      const startVol = currentEl.volume;
      if (crossfadeMs <= 0 || startVol <= 0.005) {
        currentEl.pause();
        currentEl.volume = 0;
        return;
      }
      const seq = transitionSeqRef.current;
      const started = performance.now();
      const tick = (now: number) => {
        if (unmountedRef.current || transitionSeqRef.current !== seq) return;
        const t = Math.min(1, (now - started) / crossfadeMs);
        currentEl.volume = Math.max(0, startVol * (1 - t));
        if (t < 1) {
          fadeRafRef.current = requestAnimationFrame(tick);
        } else {
          currentEl.pause();
          currentEl.volume = 0;
          fadeRafRef.current = null;
        }
      };
      fadeRafRef.current = requestAnimationFrame(tick);
    },
    [cancelFade, getDeckElement]
  );

  const transitionToTrack = useCallback(
    (
      track: NativeWorkAudioTrack,
      options: { themeId?: string; crossfadeMs?: number; userInitiated?: boolean } = {}
    ) => {
      if (unmountedRef.current) return;
      if (options.userInitiated) {
        manualPauseRef.current = false;
      } else if (manualPauseRef.current) {
        activeTrackRef.current = track;
        activeThemeIdRef.current = options.themeId;
        setActiveTrack(track);
        setActiveThemeId(options.themeId);
        return;
      }

      const currentTrack = activeTrackRef.current;
      const currentEl = getDeckElement(activeDeckRef.current);
      if (currentTrack?.id === track.id && currentEl && !currentEl.paused) {
        activeThemeIdRef.current = options.themeId;
        setActiveThemeId(options.themeId);
        return;
      }

      transitionSeqRef.current += 1;
      const seq = transitionSeqRef.current;
      cancelFade();
      const nextDeckKey: 'A' | 'B' = activeDeckRef.current === 'A' ? 'B' : 'A';
      const prevEl = currentEl;
      const nextEl = getDeckElement(nextDeckKey);
      if (!nextEl) return;

      activeDeckRef.current = nextDeckKey;
      activeTrackRef.current = track;
      activeThemeIdRef.current = options.themeId;
      setActiveTrack(track);
      setActiveThemeId(options.themeId);

      const url = `/api/package-media-blobs/${track.blobHash}`;
      if (!nextEl.src.endsWith(url)) {
        nextEl.src = url;
      }
      const theme = options.themeId ? audio.themes?.[options.themeId] : undefined;
      const hasThemePool = Boolean(
        theme && (theme.trackIds.length > 1 || theme.followUpThemeIds?.length)
      );
      nextEl.loop = hasThemePool ? false : track.loop !== false;
      const targetGain = effectiveDeckGain(track, volumeRef.current, mutedRef.current);
      const fadeMs =
        options.crossfadeMs ?? theme?.crossfadeMs ?? (prevEl && !prevEl.paused ? 1100 : 350);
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
              const liveTarget = effectiveDeckGain(track, volumeRef.current, mutedRef.current);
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
    [audio.themes, cancelFade, effectiveDeckGain, getDeckElement]
  );

  const playOneShotSfx = useCallback(
    (query: string) => {
      if (unmountedRef.current || mutedRef.current || volumeRef.current <= 0) return;
      const resolved = resolveAudioTarget(audio, query, 'sfx');
      if (!resolved || resolved.kind !== 'track') return;
      const sfxEl = new Audio(`/api/package-media-blobs/${resolved.track.blobHash}`);
      sfxEl.volume = effectiveDeckGain(resolved.track, volumeRef.current, mutedRef.current);
      activeSfxSetRef.current.add(sfxEl);
      const cleanup = () => {
        activeSfxSetRef.current.delete(sfxEl);
      };
      sfxEl.addEventListener('ended', cleanup, { once: true });
      sfxEl.addEventListener('error', cleanup, { once: true });
      void sfxEl.play().catch(cleanup);
    },
    [audio, effectiveDeckGain]
  );

  useEffect(() => {
    try {
      localStorage.setItem(storageKeys.workAudioVolume, String(volume));
      localStorage.setItem(storageKeys.workAudioMuted, String(muted));
    } catch {}
    if (muted || volume <= 0) {
      stopAllSfx();
    } else {
      for (const sfx of activeSfxSetRef.current) {
        sfx.volume = Math.min(1, Math.max(0, volume * volume));
      }
    }
    const el = getDeckElement(activeDeckRef.current);
    if (el && activeTrackRef.current && fadeRafRef.current === null) {
      el.volume = effectiveDeckGain(activeTrackRef.current, volume, muted);
    }
  }, [volume, muted, effectiveDeckGain, getDeckElement, stopAllSfx]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKeys.workAudioAutoSelect, String(autoSelect));
    } catch {}
  }, [autoSelect]);

  const handleDeckEnded = useCallback(
    (deck: 'A' | 'B') => {
      if (activeDeckRef.current !== deck || unmountedRef.current) return;
      const currentThemeId = activeThemeIdRef.current;
      const currentTrack = activeTrackRef.current;
      if (!currentThemeId || !audio.themes?.[currentThemeId]) {
        setIsPlaying(false);
        return;
      }
      const theme = audio.themes[currentThemeId]!;
      const tracks = audio.tracks ?? [];
      const candidateThemeIds = theme.followUpThemeIds?.length
        ? theme.followUpThemeIds
        : [currentThemeId];
      const nextThemeId =
        candidateThemeIds[Math.floor(Math.random() * candidateThemeIds.length)] ?? currentThemeId;
      const nextTheme = audio.themes[nextThemeId] ?? theme;
      const pool = nextTheme.trackIds
        .map((id) => tracks.find((t) => t.id === id))
        .filter((t): t is NativeWorkAudioTrack => Boolean(t));
      if (pool.length === 0) {
        setIsPlaying(false);
        return;
      }
      const filtered =
        pool.length > 1 && currentTrack ? pool.filter((t) => t.id !== currentTrack.id) : pool;
      const picked = filtered[Math.floor(Math.random() * filtered.length)] ?? pool[0]!;
      transitionToTrack(picked, { themeId: nextThemeId, crossfadeMs: nextTheme.crossfadeMs });
    },
    [audio.themes, audio.tracks, transitionToTrack]
  );

  // Auto-resolve BGM cue respecting explicit workState.bgm overrides on the active head scene!
  const latestAutoBgmQuery = useMemo(() => {
    if (headWorkStateRevision > 0 && workStateBgm !== undefined) {
      return workStateBgm === null ? 'off' : workStateBgm;
    }
    const headSource =
      headRevision !== undefined && headRevision !== null
        ? sources.find((s) => s.id === headRevision)
        : sources.at(-1);
    if (headSource) {
      const headTokens = extractNativeMediaTokens(headSource.text, { kinds: ['bgm'] });
      if (headTokens.length > 0) {
        return headTokens.at(-1)!.alias;
      }
    }
    if (workStateBgm !== undefined) {
      return workStateBgm === null ? 'off' : workStateBgm;
    }
    for (let i = sources.length - 1; i >= 0; i--) {
      const tokens = extractNativeMediaTokens(sources[i]!.text, { kinds: ['bgm'] });
      if (tokens.length > 0) {
        return tokens.at(-1)!.alias;
      }
    }
    return null;
  }, [sources, headRevision, headWorkStateRevision, workStateBgm]);

  useEffect(() => {
    if (!autoSelect || latestAutoBgmQuery === null) return;
    const resolved = resolveAudioTarget(audio, latestAutoBgmQuery, 'bgm');
    if (!resolved) return;
    if (resolved.kind === 'silence') {
      stopAllBgm();
    } else {
      transitionToTrack(resolved.track, {
        themeId: resolved.themeId,
        crossfadeMs: resolved.theme?.crossfadeMs,
      });
    }
  }, [audio, autoSelect, latestAutoBgmQuery, stopAllBgm, transitionToTrack]);

  // Deduplicated SFX cue playback ONLY on newly arrived active head scene tokens (never on pagination!)
  useEffect(() => {
    if (lastChatIdRef.current !== chatId) {
      lastChatIdRef.current = chatId;
      seededHeadIdRef.current = headRevision ?? null;
      stopAllSfx();
      const initialSeen = new Set<string>();
      for (const src of sources) {
        const sfxTokens = extractNativeMediaTokens(src.text, { kinds: ['sfx'] });
        sfxTokens.forEach((tok, idx) => {
          initialSeen.add(`${src.id}:${idx}:${tok.alias}`);
        });
      }
      seenSfxKeysRef.current = initialSeen;
      return;
    }
    if (!seenSfxKeysRef.current) {
      seenSfxKeysRef.current = new Set();
    }
    if (!headRevision || !autoSelect) return;
    const head = sources.find((s) => s.id === headRevision);
    if (!head) return;

    // Only play SFX when a NEW head scene arrives after initial chat mount (not when loading existing head)
    if (seededHeadIdRef.current === null) {
      seededHeadIdRef.current = headRevision;
      const sfxTokens = extractNativeMediaTokens(head.text, { kinds: ['sfx'] });
      sfxTokens.forEach((tok, idx) => {
        seenSfxKeysRef.current!.add(`${head.id}:${idx}:${tok.alias}`);
      });
      return;
    }

    const sfxTokens = extractNativeMediaTokens(head.text, { kinds: ['sfx'] });
    sfxTokens.forEach((tok, idx) => {
      const key = `${head.id}:${idx}:${tok.alias}`;
      if (!seenSfxKeysRef.current!.has(key)) {
        seenSfxKeysRef.current!.add(key);
        playOneShotSfx(tok.alias);
      }
    });
  }, [chatId, headRevision, sources, autoSelect, playOneShotSfx, stopAllSfx]);

  useEffect(() => {
    return subscribeWorkAudioCommands((cmd) => {
      if (cmd.chatId && cmd.chatId !== chatId) return;
      if (cmd.type === 'playSfx') {
        playOneShotSfx(cmd.track);
      } else if (cmd.type === 'playBgm') {
        if (cmd.track === null || SILENCE_KEYWORDS.has(normKey(cmd.track))) {
          stopAllBgm();
        } else {
          const resolved = resolveAudioTarget(audio, cmd.track, 'bgm');
          if (resolved?.kind === 'track') {
            transitionToTrack(resolved.track, {
              themeId: resolved.themeId,
              crossfadeMs: resolved.theme?.crossfadeMs,
              userInitiated: true,
            });
          }
        }
      }
    });
  }, [audio, chatId, playOneShotSfx, stopAllBgm, transitionToTrack]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      transitionSeqRef.current += 1;
      cancelFade();
      stopAllSfx();
      deckARef.current?.pause();
      deckBRef.current?.pause();
    };
  }, [cancelFade, stopAllSfx]);

  const togglePlayPause = () => {
    const el = getDeckElement(activeDeckRef.current);
    if (isPlaying && el && !el.paused) {
      manualPauseRef.current = true;
      el.pause();
      setIsPlaying(false);
      return;
    }
    manualPauseRef.current = false;
    if (activeTrack) {
      transitionToTrack(activeTrack, {
        themeId: activeThemeId,
        userInitiated: true,
        crossfadeMs: 0,
      });
    } else if (bgmTracks.length > 0) {
      transitionToTrack(bgmTracks[0]!, { userInitiated: true, crossfadeMs: 0 });
    }
  };

  if (!audio.tracks?.length) return null;

  return (
    <aside
      className="work-audio-dock"
      aria-label="작품 오디오 플레이어"
      data-testid="work-audio-dock"
    >
      <audio ref={deckARef} preload="none" onEnded={() => handleDeckEnded('A')} hidden />
      <audio ref={deckBRef} preload="none" onEnded={() => handleDeckEnded('B')} hidden />
      <div className="work-audio-bar">
        <Music size={16} aria-hidden="true" />
        <div className="work-audio-meta">
          <span className="work-audio-title">
            {activeTrack ? activeTrack.title : '작품 BGM 대기 중'}
          </span>
          {activeTrack?.subtitle && (
            <span className="work-audio-subtitle">{activeTrack.subtitle}</span>
          )}
        </div>
        {autoplayBlocked && activeTrack && (
          <button
            type="button"
            className="secondary work-audio-unlock-btn"
            onClick={() =>
              transitionToTrack(activeTrack, {
                themeId: activeThemeId,
                userInitiated: true,
                crossfadeMs: 0,
              })
            }
          >
            {'소리 켜기'}
          </button>
        )}
        <div className="work-audio-controls">
          <IconButton
            icon={isPlaying ? Pause : Play}
            label={isPlaying ? 'BGM 일시정지' : 'BGM 재생'}
            size={16}
            onClick={togglePlayPause}
          />
          <IconButton
            icon={muted || volume === 0 ? VolumeX : Volume2}
            label={muted ? '음소거 해제' : '음소거'}
            size={16}
            onClick={() => setMuted((prev) => !prev)}
          />
          <input
            type="range"
            className="work-audio-volume"
            aria-label="BGM 음량"
            min={0}
            max={1}
            step={0.02}
            value={muted ? 0 : volume}
            onChange={(e) => {
              const next = Number(e.target.value);
              setVolume(next);
              if (next > 0 && muted) setMuted(false);
            }}
          />
          {bgmTracks.length > 0 && (
            <IconButton
              icon={drawerOpen ? ChevronUp : ChevronDown}
              label={drawerOpen ? '트랙 목록 접기' : '트랙 목록 열기'}
              size={16}
              onClick={() => setDrawerOpen((prev) => !prev)}
            />
          )}
        </div>
      </div>
      {drawerOpen && bgmTracks.length > 0 && (
        <div className="work-audio-drawer">
          <div className="work-audio-drawer-head">
            <span className="muted">{`트랙 ${bgmTracks.length}곡`}</span>
            <label className="ui-meta-row">
              <input
                type="checkbox"
                checked={autoSelect}
                onChange={(e) => setAutoSelect(e.target.checked)}
              />
              <span>{'장면 자동 선곡'}</span>
            </label>
          </div>
          <div className="work-audio-track-list">
            {bgmTracks.map((track) => (
              <button
                key={track.id}
                type="button"
                className="work-audio-track-pill"
                data-active={activeTrack?.id === track.id ? 'true' : 'false'}
                onClick={() => transitionToTrack(track, { userInitiated: true })}
              >
                {track.title}
              </button>
            ))}
          </div>
        </div>
      )}
    </aside>
  );
});
