import {
  type NativeWorkAudioTrack,
  type NativeWorkAudioTheme,
  type NativeWorkAudioDefinition,
  type NativeWork,
} from './native-work-model.js';
import {
  fail,
  plainRecord,
  plainObject,
  validId,
  uniqueIdList,
  trimmedText,
  uniqueTagList,
  choice,
  numberInRange,
  validBlobHash,
} from './native-work-validation.js';
import {
  MAX_WORK_AUDIO_CROSSFADE_MS,
  MAX_WORK_AUDIO_GUIDE_CHARS,
  MAX_WORK_AUDIO_THEME_TRACKS,
  MAX_WORK_AUDIO_THEMES,
  MAX_WORK_AUDIO_TRACKS,
  PACKAGE_AUDIO_MIMES,
} from './package-media.js';

export function validateNativeWorkAudio(value: unknown): NativeWorkAudioDefinition | undefined {
  const raw = plainObject(value, ['guideMd', 'tracks', 'themes'], 'NATIVE_WORK_AUDIO_FIELDS');
  const out: NativeWorkAudioDefinition = {};
  if (raw.guideMd !== undefined) {
    if (typeof raw.guideMd !== 'string' || raw.guideMd.length > MAX_WORK_AUDIO_GUIDE_CHARS) {
      fail('NATIVE_WORK_AUDIO_GUIDE');
    }
    if (raw.guideMd.trim()) out.guideMd = raw.guideMd;
  }
  const trackIds = new Set<string>();
  if (raw.tracks !== undefined) {
    if (!Array.isArray(raw.tracks) || raw.tracks.length > MAX_WORK_AUDIO_TRACKS) {
      fail('NATIVE_WORK_AUDIO_TRACKS_LIST');
    }
    const tracks: NativeWorkAudioTrack[] = raw.tracks.map((item) => {
      const t = plainObject(
        item,
        [
          'id',
          'kind',
          'title',
          'subtitle',
          'blobHash',
          'mime',
          'volume',
          'loop',
          'aliases',
          'tags',
        ],
        'NATIVE_WORK_AUDIO_TRACK_FIELDS'
      );
      const id = validId(t.id, 'NATIVE_WORK_AUDIO_TRACK_ID');
      if (trackIds.has(id)) fail('NATIVE_WORK_AUDIO_TRACK_DUPLICATE_ID');
      trackIds.add(id);
      if (t.kind !== 'bgm' && t.kind !== 'sfx') fail('NATIVE_WORK_AUDIO_TRACK_KIND');
      const track: NativeWorkAudioTrack = {
        id,
        kind: t.kind,
        title: trimmedText(t.title, 160, 'NATIVE_WORK_AUDIO_TRACK_TITLE'),
        blobHash: validBlobHash(t.blobHash, 'NATIVE_WORK_AUDIO_TRACK_BLOB_HASH'),
        mime: choice(t.mime, PACKAGE_AUDIO_MIMES, 'NATIVE_WORK_AUDIO_TRACK_MIME'),
      };
      if (t.subtitle !== undefined) {
        if (typeof t.subtitle !== 'string' || t.subtitle.length > 160) {
          fail('NATIVE_WORK_AUDIO_TRACK_SUBTITLE');
        }
        if (t.subtitle.trim()) track.subtitle = t.subtitle.trim();
      }
      if (t.volume !== undefined) {
        track.volume = numberInRange(t.volume, 0, 1, 'NATIVE_WORK_AUDIO_TRACK_VOLUME');
      }
      if (t.loop !== undefined) {
        if (typeof t.loop !== 'boolean') fail('NATIVE_WORK_AUDIO_TRACK_LOOP');
        track.loop = t.loop;
      }
      if (t.aliases !== undefined) {
        const aliases = uniqueTagList(t.aliases, 24, 'NATIVE_WORK_AUDIO_TRACK_ALIASES', 80);
        if (aliases.length > 0) track.aliases = aliases;
      }
      if (t.tags !== undefined) {
        const tags = uniqueTagList(t.tags, 24, 'NATIVE_WORK_AUDIO_TRACK_TAGS', 80);
        if (tags.length > 0) track.tags = tags;
      }
      return track;
    });
    if (tracks.length > 0) out.tracks = tracks;
  }
  if (raw.themes !== undefined) {
    const rawThemes = plainRecord(raw.themes, 'NATIVE_WORK_AUDIO_THEMES');
    const keys = Reflect.ownKeys(rawThemes);
    if (keys.length > MAX_WORK_AUDIO_THEMES) fail('NATIVE_WORK_AUDIO_THEMES_LIMIT');
    const ids = keys.map((key) => validId(key, 'NATIVE_WORK_AUDIO_THEME_ID'));
    const themes: Record<string, NativeWorkAudioTheme> = {};
    for (const key of ids) {
      const th = plainObject(
        rawThemes[key],
        ['label', 'trackIds', 'crossfadeMs'],
        'NATIVE_WORK_AUDIO_THEME_FIELDS'
      );
      const label = trimmedText(th.label, 120, 'NATIVE_WORK_AUDIO_THEME_LABEL');
      const refs = uniqueIdList(
        th.trackIds,
        MAX_WORK_AUDIO_THEME_TRACKS,
        'NATIVE_WORK_AUDIO_THEME_TRACKS'
      );
      if (refs.length === 0 || refs.some((ref) => !trackIds.has(ref))) {
        fail('NATIVE_WORK_AUDIO_THEME_TRACK_REFERENCE');
      }
      const theme: NativeWorkAudioTheme = {
        label,
        trackIds: refs,
      };
      if (th.crossfadeMs !== undefined) {
        if (
          typeof th.crossfadeMs !== 'number' ||
          !Number.isSafeInteger(th.crossfadeMs) ||
          th.crossfadeMs < 0 ||
          th.crossfadeMs > MAX_WORK_AUDIO_CROSSFADE_MS
        ) {
          fail('NATIVE_WORK_AUDIO_THEME_CROSSFADE');
        }
        theme.crossfadeMs = th.crossfadeMs;
      }
      themes[key] = theme;
    }
    if (ids.length > 0) out.themes = themes;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function withNativeWorkAudioTracks(
  work: NativeWork,
  tracks: NativeWorkAudioTrack[]
): NativeWork {
  // Explicit pools may use an effect as ambient sound. Only remove links to deleted tracks.
  const keep = new Set(tracks.map((t) => t.id));
  const themes: Record<string, NativeWorkAudioTheme> = {};
  for (const [id, theme] of Object.entries(work.audio?.themes ?? {})) {
    const trackIds = theme.trackIds.filter((trackId) => keep.has(trackId));
    if (trackIds.length) themes[id] = { ...theme, trackIds };
  }
  const next = { ...work };
  if (!tracks.length && !work.audio?.guideMd) {
    delete next.audio;
  } else {
    next.audio = {
      ...(work.audio?.guideMd ? { guideMd: work.audio.guideMd } : {}),
      ...(tracks.length ? { tracks } : {}),
      ...(Object.keys(themes).length ? { themes } : {}),
    };
  }
  return next;
}

export function renderNativeWorkAudioGuide(audio?: NativeWorkAudioDefinition): string {
  if (!audio) return '';
  const guide = audio.guideMd?.trim();
  const bgmTracks: NativeWorkAudioTrack[] = [];
  const sfxTracks: NativeWorkAudioTrack[] = [];
  for (const track of audio.tracks ?? []) {
    if (track.kind === 'bgm') bgmTracks.push(track);
    else if (track.kind === 'sfx') sfxTracks.push(track);
  }
  if (!bgmTracks.length && !sfxTracks.length && !guide) return '';

  const lines: string[] = guide ? [guide] : [];
  const themeEntries = Object.entries(audio.themes ?? {});
  if (themeEntries.length > 0) {
    lines.push(
      `Available BGM themes (emit \`{{bgm::ThemeId}}\` inline or set \`sceneState.bgm\`; use \`{{bgm::stop}}\` for silence): ${themeEntries
        .map(([id, th]) => `\`${id}\` (${th.label})`)
        .join(', ')}`
    );
  } else if (bgmTracks.length > 0) {
    lines.push(
      `Available BGM tracks (emit \`{{bgm::TrackId}}\` inline or set \`sceneState.bgm\`; use \`{{bgm::stop}}\` for silence): ${bgmTracks
        .map((t) => `\`${t.id}\` (${t.title})`)
        .join(', ')}`
    );
  }
  if (sfxTracks.length > 0) {
    lines.push(
      `Available sound effects (emit \`{{sfx::SfxId}}\` at the moment of the sound): ${sfxTracks
        .map((t) => `\`${t.id}\` (${t.title})`)
        .join(', ')}`
    );
  }
  return lines.join('\n');
}
