import { useId, useRef, useState } from 'react';
import {
  withNativeWorkAudioTracks,
  type NativeWork,
  type NativeWorkAudioTheme,
  type NativeWorkAudioTrack,
  type NativeWorkFont,
} from '../../../core/native-work.js';
import {
  DEFAULT_WORK_AUDIO_CROSSFADE_MS,
  MAX_WORK_AUDIO_CROSSFADE_MS,
  MAX_WORK_AUDIO_GUIDE_CHARS,
  MAX_WORK_AUDIO_THEME_TRACKS,
  MAX_WORK_AUDIO_THEMES,
  MAX_WORK_AUDIO_TRACKS,
  MAX_WORK_CUSTOM_CSS_CHARS,
  MAX_WORK_FONTS,
  uniqueMediaSlug,
} from '../../../core/package-media.js';
import { formatNumber } from '../../lib/format.js';
import { CodeField } from '../../ui/CodeField.js';
import { codeFieldName } from '../../ui/code-field-reveal.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { AddIcon, DeleteIcon, UploadIcon } from '../../ui/ui-icons.js';
import { slugifyMediaId } from './package-media-upload.js';

export function DraftCommitInput({
  committedValue,
  disabled,
  placeholder,
  ariaLabel,
  maxLength,
  normalize,
  onCommit,
}: {
  committedValue: string;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  maxLength?: number;
  normalize: (raw: string) => string | null;
  onCommit: (validValue: string) => void;
}) {
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  const displayValue = draft && draft.base === committedValue ? draft.text : committedValue;

  return (
    <input
      type="text"
      aria-label={ariaLabel}
      value={displayValue}
      disabled={disabled}
      placeholder={placeholder}
      maxLength={maxLength}
      onChange={(e) => {
        const raw = e.target.value;
        const valid = normalize(raw);
        if (valid !== null && valid !== committedValue) {
          onCommit(valid);
          setDraft(valid === raw ? null : { base: valid, text: raw });
        } else {
          setDraft({ base: committedValue, text: raw });
        }
      }}
      onBlur={() => {
        setDraft(null);
      }}
    />
  );
}

export function NativeWorkCssSubpanel({
  work,
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const readerCssId = useId();
  const viewCssId = useId();

  return (
    <div className="studio-writing-sheet">
      <div className="studio-prose-block">
        <div className="studio-field-head">
          <label htmlFor={readerCssId} className="studio-field-label">
            {'작품 리더 스테이지 CSS (readerCss)'}
          </label>
          <span className="studio-char-count">
            {`${formatNumber(work.presentation?.css?.readerCss?.length ?? 0)} / ${formatNumber(MAX_WORK_CUSTOM_CSS_CHARS)}`}
          </span>
        </div>
        <p className="entity-helper-text">{'본문 영역([data-work-reader-stage])에만 적용돼요.'}</p>
        <CodeField
          id={readerCssId}
          language="css"
          font="mono"
          name={codeFieldName('views', null, 'readerCss')}
          aria-label="작품 리더 스테이지 CSS (readerCss)"
          className="studio-prose-area"
          rows={10}
          disabled={disabled}
          spellCheck={false}
          maxLength={MAX_WORK_CUSTOM_CSS_CHARS}
          placeholder={
            '.prose { font-family: "MyWorkFont", serif; }\n.prose blockquote { border-inline-start-color: var(--accent); }'
          }
          value={work.presentation?.css?.readerCss ?? ''}
          onChange={(readerCss) =>
            onChangeWork((current) => {
              const viewCss = current.presentation?.css?.viewCss;
              const nextPres = { ...current.presentation };
              if (readerCss.trim() || viewCss?.trim()) {
                nextPres.css = {
                  ...(readerCss ? { readerCss } : {}),
                  ...(viewCss ? { viewCss } : {}),
                };
              } else {
                delete nextPres.css;
              }
              return {
                ...current,
                presentation: Object.keys(nextPres).length > 0 ? nextPres : undefined,
              };
            })
          }
        />
      </div>

      <div className="studio-prose-block studio-prose-divider">
        <div className="studio-field-head">
          <label htmlFor={viewCssId} className="studio-field-label">
            {'모든 커스텀 뷰 공통 CSS (viewCss)'}
          </label>
          <span className="studio-char-count">
            {`${formatNumber(work.presentation?.css?.viewCss?.length ?? 0)} / ${formatNumber(MAX_WORK_CUSTOM_CSS_CHARS)}`}
          </span>
        </div>
        <p className="entity-helper-text">
          {'이 작품의 모든 <ui:*> Shadow DOM 뷰에 공통 디자인 토큰과 유틸리티 클래스로 주입돼요.'}
        </p>
        <CodeField
          id={viewCssId}
          language="css"
          font="mono"
          name={codeFieldName('views', null, 'viewCss')}
          aria-label="모든 커스텀 뷰 공통 CSS (viewCss)"
          className="studio-prose-area"
          rows={8}
          disabled={disabled}
          spellCheck={false}
          maxLength={MAX_WORK_CUSTOM_CSS_CHARS}
          placeholder={
            ':host { --brand-gold: #c9a25f; }\n.badge { border-radius: 999px; padding: 0.15rem 0.55rem; }'
          }
          value={work.presentation?.css?.viewCss ?? ''}
          onChange={(viewCss) =>
            onChangeWork((current) => {
              const readerCss = current.presentation?.css?.readerCss;
              const nextPres = { ...current.presentation };
              if (readerCss?.trim() || viewCss.trim()) {
                nextPres.css = {
                  ...(readerCss ? { readerCss } : {}),
                  ...(viewCss ? { viewCss } : {}),
                };
              } else {
                delete nextPres.css;
              }
              return {
                ...current,
                presentation: Object.keys(nextPres).length > 0 ? nextPres : undefined,
              };
            })
          }
        />
      </div>
    </div>
  );
}

export function NativeWorkFontsSubpanel({
  fonts,
  disabled,
  uploadBusy,
  onUploadFiles,
  onChangeWork,
}: {
  fonts: readonly NativeWorkFont[];
  disabled: boolean;
  uploadBusy: boolean;
  onUploadFiles: (files: FileList | null) => Promise<void>;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const fontFileInputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="studio-prose-block">
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          disabled={disabled || uploadBusy || fonts.length >= MAX_WORK_FONTS}
          onClick={() => fontFileInputRef.current?.click()}
        >
          <UploadIcon size={16} aria-hidden="true" />
          {'웹폰트 파일 업로드 (.woff2 / .woff / .ttf / .otf)'}
        </button>
        <input
          ref={fontFileInputRef}
          type="file"
          hidden
          multiple
          accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf"
          onChange={(e) => {
            const list = e.target.files;
            void onUploadFiles(list);
            e.target.value = '';
          }}
        />
      </div>

      {fonts.length === 0 ? (
        <EmptyState title="내장된 웹폰트가 없어요">
          {'서체는 .uimori에 포함돼요. 작품 CSS와 커스텀 뷰에서 font-family로 지정해요.'}
        </EmptyState>
      ) : (
        <div className="studio-prose-block">
          {fonts.map((font, idx) => (
            <div key={font.id} className="studio-writing-sheet">
              <div className="studio-field-head">
                <strong>{font.title}</strong>
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() =>
                    onChangeWork((current) => {
                      const next = (current.fonts ?? []).filter((_, i) => i !== idx);
                      const updated = { ...current };
                      if (next.length > 0) updated.fonts = next;
                      else delete updated.fonts;
                      return updated;
                    })
                  }
                >
                  <DeleteIcon size={16} aria-hidden="true" />
                  {'삭제'}
                </button>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))',
                  gap: '0.65rem',
                }}
              >
                <label>
                  <span className="studio-field-label">{'CSS font-family 이름'}</span>
                  <DraftCommitInput
                    committedValue={font.family}
                    disabled={disabled}
                    maxLength={80}
                    normalize={(raw) => {
                      const family = raw.replace(/["\\]/gu, '').trim();
                      return family.length > 0 ? family : null;
                    }}
                    onCommit={(family) => {
                      onChangeWork((current) => {
                        const list = [...(current.fonts ?? [])];
                        list[idx] = { ...font, family };
                        return { ...current, fonts: list };
                      });
                    }}
                  />
                </label>
                <label>
                  <span className="studio-field-label">{'굵기 범위 (font-weight)'}</span>
                  <input
                    type="text"
                    value={font.weight ?? '100 900'}
                    disabled={disabled}
                    placeholder="400 또는 100 900"
                    onChange={(e) =>
                      onChangeWork((current) => {
                        const list = [...(current.fonts ?? [])];
                        list[idx] = { ...font, weight: e.target.value || undefined };
                        return { ...current, fonts: list };
                      })
                    }
                  />
                </label>
              </div>
              <p
                style={{
                  fontFamily: `"${font.family}", serif`,
                  fontSize: '1.05rem',
                  margin: '0.4rem 0 0',
                }}
              >
                {'달빛이 스며든 서재에서 첫 문장이 깨어난다 — The quick brown fox 12345'}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function NativeWorkAudioSubpanel({
  guideMd = '',
  audioTracks,
  audioThemes,
  disabled,
  uploadBusy,
  onUploadFiles,
  onChangeWork,
}: {
  guideMd?: string;
  audioTracks: readonly NativeWorkAudioTrack[];
  audioThemes: Readonly<Record<string, NativeWorkAudioTheme>>;
  disabled: boolean;
  uploadBusy: boolean;
  onUploadFiles: (files: FileList | null) => Promise<void>;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const audioFileInputRef = useRef<HTMLInputElement>(null);
  const guideId = useId();
  const bgmTracks = audioTracks.filter((track) => track.kind === 'bgm');
  const [newThemeIdInput, setNewThemeIdInput] = useState('');

  return (
    <div className="studio-prose-block">
      <div className="studio-writing-sheet">
        <div className="studio-field-head">
          <label htmlFor={guideId} className="studio-field-label">
            {'오디오 집필 지침'}
          </label>
          <span className="studio-char-count">
            {`${formatNumber(guideMd.length)} / ${formatNumber(MAX_WORK_AUDIO_GUIDE_CHARS)}`}
          </span>
        </div>
        <p className="entity-helper-text">
          {
            '봇 에셋을 사용할 때 집필 모델에 전달해요. 배경음악이나 효과음을 넣을 장면을 설명해 주세요.'
          }
        </p>
        <textarea
          id={guideId}
          className="studio-prose-area"
          rows={4}
          disabled={disabled}
          maxLength={MAX_WORK_AUDIO_GUIDE_CHARS}
          placeholder="예를 들어 해가 지면 {{bgm::night}}를 한 번 넣어 주세요."
          value={guideMd}
          onChange={(e) => {
            const text = e.target.value;
            onChangeWork((current) => {
              const next = { ...current, audio: { ...current.audio } };
              if (text) next.audio.guideMd = text;
              else delete next.audio.guideMd;
              if (!text && !next.audio.tracks?.length) {
                const { audio: _removed, ...rest } = next;
                return rest;
              }
              return next;
            });
          }}
        />
      </div>
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          disabled={disabled || uploadBusy || audioTracks.length >= MAX_WORK_AUDIO_TRACKS}
          onClick={() => audioFileInputRef.current?.click()}
        >
          <UploadIcon size={16} aria-hidden="true" />
          {'오디오 트랙 업로드 (MP3 / OGG / WAV / FLAC / M4A)'}
        </button>
        <input
          ref={audioFileInputRef}
          type="file"
          hidden
          multiple
          accept=".mp3,.ogg,.oga,.opus,.wav,.webm,.m4a,.mp4,.aac,.flac,audio/*"
          onChange={(e) => {
            const list = e.target.files;
            void onUploadFiles(list);
            e.target.value = '';
          }}
        />
      </div>

      {audioTracks.length === 0 ? (
        <EmptyState title="내장된 오디오 트랙이 없어요">
          {
            'BGM과 효과음(SFX)을 업로드하면 장면의 {{bgm::테마}}, {{sfx::효과음}}, 집필 자동 Writeback, 0토큰 UI 버튼에서 크로스페이드로 재생돼요.'
          }
        </EmptyState>
      ) : (
        <div className="studio-prose-block">
          {audioTracks.map((track, idx) => (
            <div key={`${track.blobHash}-${idx}`} className="studio-writing-sheet">
              <div className="studio-field-head">
                <strong>{`${track.title} (${track.id})`}</strong>
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() =>
                    onChangeWork((current) =>
                      withNativeWorkAudioTracks(
                        current,
                        (current.audio?.tracks ?? []).filter((t) => t.id !== track.id)
                      )
                    )
                  }
                >
                  <DeleteIcon size={16} aria-hidden="true" />
                  {'삭제'}
                </button>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
                  gap: '0.6rem',
                }}
              >
                <label>
                  <span className="studio-field-label">{'트랙 ID (태그용 슬러그)'}</span>
                  <DraftCommitInput
                    committedValue={track.id}
                    disabled={disabled}
                    maxLength={48}
                    normalize={(raw) => {
                      const slug = raw
                        .toLowerCase()
                        .replace(/[^a-z0-9_-]+/gu, '-')
                        .replace(/^-+|-+$/gu, '')
                        .slice(0, 48);
                      if (!slug || !/^[a-z0-9][a-z0-9_-]*$/u.test(slug)) return null;
                      const usedByOthers = new Set(
                        audioTracks.filter((_, i) => i !== idx).map((t) => t.id)
                      );
                      return uniqueMediaSlug(usedByOthers, slug);
                    }}
                    onCommit={(nextId) => {
                      onChangeWork((current) => {
                        const list = [...(current.audio?.tracks ?? [])];
                        const oldId = list[idx]?.id ?? track.id;
                        list[idx] = { ...track, id: nextId };
                        const prevThemes = current.audio?.themes;
                        let nextThemes = prevThemes;
                        if (prevThemes && oldId !== nextId) {
                          nextThemes = Object.fromEntries(
                            Object.entries(prevThemes).map(([thId, th]) => [
                              thId,
                              th.trackIds.includes(oldId)
                                ? {
                                    ...th,
                                    trackIds: Array.from(
                                      new Set(th.trackIds.map((id) => (id === oldId ? nextId : id)))
                                    ),
                                  }
                                : th,
                            ])
                          );
                        }
                        return {
                          ...current,
                          audio: {
                            ...current.audio,
                            tracks: list,
                            ...(nextThemes !== undefined ? { themes: nextThemes } : {}),
                          },
                        };
                      });
                    }}
                  />
                </label>
                <label>
                  <span className="studio-field-label">{'제목'}</span>
                  <input
                    type="text"
                    value={track.title}
                    disabled={disabled}
                    maxLength={160}
                    onChange={(e) =>
                      onChangeWork((current) => {
                        const list = [...(current.audio?.tracks ?? [])];
                        list[idx] = { ...track, title: e.target.value };
                        return {
                          ...current,
                          audio: { ...current.audio, tracks: list },
                        };
                      })
                    }
                  />
                </label>
                <label>
                  <span className="studio-field-label">{'종류'}</span>
                  <select
                    value={track.kind}
                    disabled={disabled}
                    onChange={(e) => {
                      const kind = e.target.value as 'bgm' | 'sfx';
                      onChangeWork((current) => {
                        const list = [...(current.audio?.tracks ?? [])];
                        list[idx] = {
                          ...track,
                          kind,
                          loop: kind === 'bgm',
                        };
                        return { ...current, audio: { ...current.audio, tracks: list } };
                      });
                    }}
                  >
                    <option value="bgm">{'BGM (배경음악)'}</option>
                    <option value="sfx">{'SFX (효과음)'}</option>
                  </select>
                </label>
              </div>
              <audio
                controls
                preload="none"
                src={`/api/package-media-blobs/${track.blobHash}`}
                style={{ width: '100%', height: '2.1rem', marginTop: '0.45rem' }}
              />
            </div>
          ))}

          <div className="studio-writing-sheet">
            <div className="studio-field-head">
              <strong>{`BGM 테마 풀 (${Object.keys(audioThemes).length})`}</strong>
              <div className="form-actions">
                <input
                  type="text"
                  placeholder="새 테마 ID (예: night, battle)"
                  maxLength={120}
                  value={newThemeIdInput}
                  disabled={disabled}
                  onChange={(e) => setNewThemeIdInput(e.target.value)}
                />
                <button
                  type="button"
                  className="secondary"
                  disabled={
                    disabled ||
                    bgmTracks.length === 0 ||
                    Object.keys(audioThemes).length >= MAX_WORK_AUDIO_THEMES
                  }
                  onClick={() => {
                    const raw = slugifyMediaId(newThemeIdInput || 'theme', 'theme');
                    const themeId = uniqueMediaSlug(new Set(Object.keys(audioThemes)), raw);
                    const firstBgm = bgmTracks[0];
                    if (!firstBgm) return;
                    onChangeWork((current) => ({
                      ...current,
                      audio: {
                        ...current.audio,
                        tracks: current.audio?.tracks ?? [],
                        themes: {
                          ...current.audio?.themes,
                          [themeId]: {
                            label: newThemeIdInput.trim() || themeId,
                            trackIds: [firstBgm.id],
                            crossfadeMs: DEFAULT_WORK_AUDIO_CROSSFADE_MS,
                          },
                        },
                      },
                    }));
                    setNewThemeIdInput('');
                  }}
                >
                  <AddIcon size={16} aria-hidden="true" />
                  {'테마 추가'}
                </button>
              </div>
            </div>
            {!bgmTracks.length && (
              <p className="entity-helper-text">{'새 테마를 추가하려면 BGM 트랙이 필요해요.'}</p>
            )}
            {Object.entries(audioThemes).map(([themeId, theme]) => (
              <div key={themeId} className="studio-prose-block studio-prose-divider">
                <div className="studio-field-head">
                  <span>{`{{bgm::${themeId}}} — ${theme.label}`}</span>
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled}
                    onClick={() =>
                      onChangeWork((current) => {
                        const nextThemes = { ...current.audio?.themes };
                        delete nextThemes[themeId];
                        return {
                          ...current,
                          audio: {
                            ...current.audio,
                            tracks: current.audio?.tracks ?? [],
                            themes: Object.keys(nextThemes).length > 0 ? nextThemes : undefined,
                          },
                        };
                      })
                    }
                  >
                    <DeleteIcon size={14} aria-hidden="true" />
                    {'테마 삭제'}
                  </button>
                </div>
                <label>
                  <span className="studio-field-label">{'크로스페이드 (밀리초)'}</span>
                  <input
                    type="number"
                    min={0}
                    max={MAX_WORK_AUDIO_CROSSFADE_MS}
                    step={1}
                    placeholder="자동"
                    disabled={disabled}
                    value={theme.crossfadeMs ?? ''}
                    onChange={(e) => {
                      const input = e.target;
                      const nextTheme = { ...theme };
                      if (input.value === '') delete nextTheme.crossfadeMs;
                      else if (input.validity.valid) nextTheme.crossfadeMs = input.valueAsNumber;
                      else return;
                      onChangeWork((current) => ({
                        ...current,
                        audio: {
                          ...current.audio,
                          themes: { ...current.audio?.themes, [themeId]: nextTheme },
                        },
                      }));
                    }}
                  />
                </label>
                <p className="entity-helper-text">
                  {
                    '곡이 바뀔 때 두 곡이 겹쳐 흐르는 시간이에요. 0이면 바로 바뀌고 비워 두면 자동으로 조절해요.'
                  }
                </p>
                <div className="form-actions">
                  {audioTracks
                    .filter((t) => t.kind === 'bgm' || theme.trackIds.includes(t.id))
                    .map((t) => {
                      const checked = theme.trackIds.includes(t.id);
                      return (
                        <label key={t.id} className="ui-meta-row">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={
                              disabled ||
                              (checked
                                ? theme.trackIds.length <= 1
                                : theme.trackIds.length >= MAX_WORK_AUDIO_THEME_TRACKS)
                            }
                            onChange={() =>
                              onChangeWork((current) => {
                                const nextIds = checked
                                  ? theme.trackIds.filter((id) => id !== t.id)
                                  : [...theme.trackIds, t.id];
                                if (nextIds.length === 0) return current;
                                return {
                                  ...current,
                                  audio: {
                                    ...current.audio,
                                    tracks: current.audio?.tracks ?? [],
                                    themes: {
                                      ...current.audio?.themes,
                                      [themeId]: { ...theme, trackIds: nextIds },
                                    },
                                  },
                                };
                              })
                            }
                          />
                          <span>{t.kind === 'sfx' ? `${t.title} (효과음)` : t.title}</span>
                        </label>
                      );
                    })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
