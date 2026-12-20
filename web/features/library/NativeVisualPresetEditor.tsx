import { useState } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import {
  isValidNativeWorkId,
  NATIVE_VISUAL_ATMOSPHERES,
  NATIVE_VISUAL_MAX_PRESET_ACTORS,
  NATIVE_VISUAL_MAX_PRESETS,
  NATIVE_VISUAL_PRESET_MODES,
  type NativeVisualPreset,
  type NativeWork,
} from '../../../core/native-work.js';
import { formatNumber } from '../../lib/format.js';
import { VISUAL_ATMOSPHERE_LABELS, VISUAL_PRESET_MODE_LABELS } from './visual-labels.js';

type PresetMap = Record<string, NativeVisualPreset>;

export function NativeVisualPresetEditor({
  work,
  entities,
  disabled,
  onChange,
}: {
  work: NativeWork;
  entities: readonly NarrativeEntity[];
  disabled: boolean;
  onChange: (presets: PresetMap) => void;
}) {
  const presets = work.visuals?.presets ?? {};
  const ids = Object.keys(presets);
  const [selected, setSelected] = useState('');
  const [newId, setNewId] = useState('');
  const [open, setOpen] = useState(false);
  const id = Object.hasOwn(presets, selected) ? selected : ids[0];
  const preset = id ? presets[id] : undefined;
  const links = id ? work.openings.filter((opening) => opening.visualPresetId === id) : [];
  const available = isValidNativeWorkId(newId) && !Object.hasOwn(presets, newId);
  const actors = preset?.actors ?? [];
  const edit = (changes: Partial<NativeVisualPreset>) => {
    if (!preset) return;
    const next = { ...preset, ...changes };
    for (const key of Object.keys(changes) as (keyof NativeVisualPreset)[]) {
      if (next[key] === undefined) delete next[key];
    }
    onChange({ ...presets, [id]: next });
  };

  const images =
    open && preset
      ? work.images.filter(
          (image) =>
            image.allowedUse !== 'profile' && work.visuals?.assets?.[image.id]?.use !== 'hidden'
        )
      : [];
  const characters = entities.filter((entity) => entity.kind === 'character');
  const imageOptions = (current?: string) => (
    <>
      {current && !images.some((image) => image.id === current) && (
        <option value={current}>{`${current} (사용 불가)`}</option>
      )}
      {images.map((image) => (
        <option key={image.id} value={image.id}>{`${image.title} (${image.id})`}</option>
      ))}
    </>
  );
  const characterOptions = (current?: string) => (
    <>
      {current && !characters.some((entity) => entity.id === current) && (
        <option value={current}>{`${current} (보관 또는 누락)`}</option>
      )}
      {characters.map((entity) => (
        <option key={entity.id} value={entity.id}>
          {entity.name}
        </option>
      ))}
    </>
  );

  return (
    <details
      className="native-advanced studio-disclosure"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span>{'첫 장면 시각 프리셋'}</span>
        <span className="studio-summary-meta">{`${formatNumber(ids.length)}개`}</span>
      </summary>
      <div className="entity-disclosure-body">
        <p className="entity-helper-text">
          {'무대 구도를 저장해 두고 첫 장면 탭의 시각 프리셋에서 연결하거나 미리 볼 수 있어요.'}
        </p>
        <div className="native-presentation-add-row">
          <label>
            <span>{'새 프리셋 ID'}</span>
            <input
              value={newId}
              placeholder="예: rain-stage"
              maxLength={64}
              disabled={disabled}
              onChange={(event) => setNewId(event.target.value.trim())}
            />
          </label>
          <button
            type="button"
            className="secondary"
            disabled={disabled || !available || ids.length >= NATIVE_VISUAL_MAX_PRESETS}
            onClick={() => {
              onChange({ ...presets, [newId]: { mode: 'stage' } });
              setSelected(newId);
              setNewId('');
            }}
          >
            {'프리셋 추가'}
          </button>
        </div>
        {newId && !available && (
          <p className="entity-helper-text">
            {Object.hasOwn(presets, newId)
              ? '이미 쓰고 있는 ID예요.'
              : '영문, 숫자, 밑줄, 하이픈, 마침표를 사용하세요. 마침표로 시작할 수 없어요.'}
          </p>
        )}
        {open && preset && (
          <>
            <div className="native-presentation-add-row">
              <label>
                <span>{'편집할 시각 프리셋'}</span>
                <select
                  value={id}
                  disabled={disabled}
                  onChange={(event) => setSelected(event.target.value)}
                >
                  {ids.map((key) => (
                    <option key={key} value={key}>
                      {key}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="secondary"
                disabled={disabled || links.length > 0}
                onClick={() => {
                  const next = { ...presets };
                  delete next[id];
                  onChange(next);
                  setSelected('');
                }}
              >
                {'프리셋 삭제'}
              </button>
            </div>
            {links.length > 0 && (
              <p className="entity-helper-text">
                {`첫 장면 ${formatNumber(links.length)}개에 연결돼 있어요. 삭제하려면 먼저 연결을 해제하세요.`}
              </p>
            )}
            <div className="native-work-grid-2">
              <label>
                <span>{'연출 모드'}</span>
                <select
                  disabled={disabled}
                  value={preset.mode ?? ''}
                  onChange={(e) =>
                    edit({ mode: (e.target.value || undefined) as NativeVisualPreset['mode'] })
                  }
                >
                  <option value="">{'자동'}</option>
                  {NATIVE_VISUAL_PRESET_MODES.map((m) => (
                    <option key={m} value={m}>
                      {VISUAL_PRESET_MODE_LABELS[m]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>{'프리셋 분위기'}</span>
                <select
                  disabled={disabled}
                  value={preset.atmosphere ?? ''}
                  onChange={(e) =>
                    edit({
                      atmosphere: (e.target.value || undefined) as NativeVisualPreset['atmosphere'],
                    })
                  }
                >
                  <option value="">{'작품 기본값'}</option>
                  {NATIVE_VISUAL_ATMOSPHERES.map((v) => (
                    <option key={v} value={v}>
                      {VISUAL_ATMOSPHERE_LABELS[v]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {preset.mode !== 'none' && (
              <>
                <label>
                  <span>{'무대 배경 이미지'}</span>
                  <select
                    value={preset.backdropImageId ?? ''}
                    disabled={disabled}
                    onChange={(e) => edit({ backdropImageId: e.target.value || undefined })}
                  >
                    <option value="">{'자동'}</option>
                    {imageOptions(preset.backdropImageId)}
                  </select>
                </label>
                {actors.map((actor, index) => (
                  <div className="studio-sub-group" key={index}>
                    <div className="studio-field-head">
                      <strong>{`배우 ${index + 1}`}</strong>
                      <button
                        type="button"
                        className="secondary"
                        disabled={disabled}
                        aria-label={`배우 ${index + 1} 삭제`}
                        onClick={() => {
                          const rest = actors.filter((_, i) => i !== index);
                          const focus = preset.focusIndex;
                          edit({
                            actors: rest.length ? rest : undefined,
                            focusIndex:
                              focus === undefined || focus === index
                                ? undefined
                                : focus > index
                                  ? focus - 1
                                  : focus,
                          });
                        }}
                      >
                        {'삭제'}
                      </button>
                    </div>
                    <div className="native-work-grid-2">
                      <label>
                        <span>{'배우 이미지'}</span>
                        <select
                          disabled={disabled}
                          value={actor.imageId}
                          onChange={(e) =>
                            edit({
                              actors: actors.with(index, { ...actor, imageId: e.target.value }),
                            })
                          }
                        >
                          {imageOptions(actor.imageId)}
                        </select>
                      </label>
                      <label>
                        <span>{'연결 인물'}</span>
                        <select
                          disabled={disabled}
                          value={actor.entityId ?? ''}
                          onChange={(e) =>
                            edit({
                              actors: actors.with(
                                index,
                                e.target.value
                                  ? { ...actor, entityId: e.target.value }
                                  : { imageId: actor.imageId }
                              ),
                            })
                          }
                        >
                          <option value="">{'에셋 설정 따름'}</option>
                          {characterOptions(actor.entityId)}
                        </select>
                      </label>
                    </div>
                  </div>
                ))}
                {actors.length < NATIVE_VISUAL_MAX_PRESET_ACTORS && (
                  <label>
                    <span>{'배우 추가'}</span>
                    <select
                      value=""
                      disabled={disabled || !images.length}
                      onChange={(e) => edit({ actors: [...actors, { imageId: e.target.value }] })}
                    >
                      <option value="" disabled>
                        {images.length ? '이미지 선택' : '본문용 이미지를 먼저 추가하세요'}
                      </option>
                      {imageOptions()}
                    </select>
                  </label>
                )}
                {(actors.length > 0 || preset.focusEntityId) && (
                  <>
                    <div className="native-work-grid-2">
                      <label>
                        <span>{'우선 초점 인물'}</span>
                        <select
                          disabled={disabled}
                          value={preset.focusEntityId ?? ''}
                          onChange={(e) => edit({ focusEntityId: e.target.value || undefined })}
                        >
                          <option value="">{'지정 안 함'}</option>
                          {characterOptions(preset.focusEntityId)}
                        </select>
                      </label>
                      <label>
                        <span>{'기본 초점 위치'}</span>
                        <select
                          disabled={disabled}
                          value={preset.focusIndex ?? ''}
                          onChange={(e) =>
                            edit({
                              focusIndex:
                                e.target.value === '' ? undefined : Number(e.target.value),
                            })
                          }
                        >
                          <option value="">{'지정 안 함'}</option>
                          {actors.map((_, index) => (
                            <option key={index} value={index}>{`배우 ${index + 1}`}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <p className="entity-helper-text">
                      {
                        '공개 가능한 배우를 순서대로 최대 3명까지 보여줘요. 우선 초점 인물이 없으면 기본 초점 위치를 사용해요.'
                      }
                    </p>
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>
    </details>
  );
}
