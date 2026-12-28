import { useId } from 'react';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import {
  ILLUSTRATION_ASPECT_SIZES,
  type IllustrationAspectMode,
  type IllustrationAspectSizeId,
} from '../../../core/illustration-compiler.js';
import type { IllustrationPromptSlotConfig } from '../../../core/illustration-presets.js';
import {
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_SAMPLERS,
  NOVELAI_SUGGESTED_MODELS,
  type NovelAIEffort,
  type NovelAINoiseSchedule,
  type NovelAIPresetRenderOverrides,
  type NovelAISampler,
  type NovelAIUcPreset,
} from '../../../core/novelai-settings.js';

export function PromptSlotFields({
  generatorLabel,
  value,
  prefixPlaceholder,
  negativePlaceholder,
  onChange,
}: {
  generatorLabel: string;
  value: IllustrationPromptSlotConfig;
  prefixPlaceholder: string;
  negativePlaceholder: string;
  onChange: (next: IllustrationPromptSlotConfig) => void;
}) {
  const toggleAspect = (id: IllustrationAspectSizeId) => {
    const exists = value.allowedAspects.includes(id);
    if (exists && value.allowedAspects.length <= 1) return;
    const next = exists
      ? value.allowedAspects.filter((item) => item !== id)
      : [...value.allowedAspects, id];
    onChange({ ...value, allowedAspects: next });
  };
  const hasFixedPreview =
    !!value.fixedPositivePrefix.trim() ||
    !!value.fixedPositiveSuffix.trim() ||
    !!value.fixedNegative.trim();

  return (
    <>
      <label className="full">
        {'고정 긍정 앞부분 (선택)'}
        <textarea
          aria-label={`${generatorLabel} 고정 긍정 앞부분`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={prefixPlaceholder}
          value={value.fixedPositivePrefix}
          onChange={(event) => onChange({ ...value, fixedPositivePrefix: event.target.value })}
        />
      </label>
      <label className="full">
        {'고정 긍정 뒷부분 (화풍, 작가, 품질 권장)'}
        <textarea
          aria-label={`${generatorLabel} 고정 긍정 뒷부분`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={'예: high complexity, year 2025, 0.7::artist:example ::'}
          value={value.fixedPositiveSuffix}
          onChange={(event) => onChange({ ...value, fixedPositiveSuffix: event.target.value })}
        />
      </label>
      <label className="full">
        {'고정 네거티브 (항상 제외)'}
        <textarea
          aria-label={`${generatorLabel} 고정 네거티브`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={negativePlaceholder}
          value={value.fixedNegative}
          onChange={(event) => onChange({ ...value, fixedNegative: event.target.value })}
        />
      </label>
      {hasFixedPreview && (
        <div
          className="full illustration-slot-preview"
          aria-label={`${generatorLabel} 프롬프트 조립 미리보기`}
        >
          <span className="illustration-slot-preview-label">{'프롬프트 조립 순서'}</span>
          <p className="illustration-slot-preview-line">
            {value.fixedPositivePrefix.trim() && (
              <span className="is-fixed">{value.fixedPositivePrefix.trim()}</span>
            )}
            <span className="is-dynamic">{'[장면 프롬프트]'}</span>
            {value.fixedPositiveSuffix.trim() && (
              <span className="is-fixed">{value.fixedPositiveSuffix.trim()}</span>
            )}
          </p>
          {value.fixedNegative.trim() && (
            <p className="illustration-slot-preview-neg">
              <span>{'제외'}</span>
              <span>{value.fixedNegative.trim()}</span>
            </p>
          )}
        </div>
      )}
      <label className="full">
        {'추가 제외 지침 (AI 참고용)'}
        <textarea
          aria-label={`${generatorLabel} 제외 프롬프트 지침`}
          className="illustration-fixed-slot"
          rows={3}
          maxLength={SOURCE_TEXT_MAX_CHARS}
          value={value.negativeGuidance}
          onChange={(event) => onChange({ ...value, negativeGuidance: event.target.value })}
        />
      </label>
      <label className="full">
        {'컷별 비율 선택'}
        <select
          aria-label={`${generatorLabel} 컷별 비율 선택`}
          value={value.aspectMode}
          onChange={(event) =>
            onChange({ ...value, aspectMode: event.target.value as IllustrationAspectMode })
          }
        >
          <option value="auto">{'장면 구도에 맞게 자동 선택'}</option>
          <option value="fixed">{'기본 설정/워크플로 크기 고정'}</option>
        </select>
      </label>
      {value.aspectMode === 'auto' && (
        <div className="full illustration-aspect-picker" role="group" aria-label={'허용 비율 목록'}>
          {ILLUSTRATION_ASPECT_SIZES.map((size) => {
            const active = value.allowedAspects.includes(size.id);
            return (
              <button
                key={size.id}
                type="button"
                className={active ? 'primary' : 'secondary'}
                aria-pressed={active}
                onClick={() => toggleAspect(size.id)}
              >
                {size.label}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

export function NovelAIRenderOverridesFields({
  value,
  onChange,
}: {
  value?: NovelAIPresetRenderOverrides;
  onChange: (next?: NovelAIPresetRenderOverrides) => void;
}) {
  const modelListId = useId();
  const overrides = value ?? {};
  const count = Object.keys(overrides).length;
  const update = <K extends keyof NovelAIPresetRenderOverrides>(
    key: K,
    nextValue: NovelAIPresetRenderOverrides[K] | undefined
  ) => {
    const next: NovelAIPresetRenderOverrides = { ...overrides };
    if (nextValue === undefined) delete next[key];
    else next[key] = nextValue;
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <details className="full illustration-preset-disclosure">
      <summary>
        <span>{'NovelAI 렌더 파라미터 덮어쓰기 (선택)'}</span>
        <small>{count ? `${count}개 설정됨` : '공용 생성 환경 따르기'}</small>
      </summary>
      <div className="illustration-override-grid">
        <label>
          {'모델 ID 덮어쓰기'}
          <input
            type="text"
            aria-label={'프리셋 NovelAI 모델 ID'}
            list={modelListId}
            spellCheck={false}
            placeholder="비워 두면 환경 설정 사용"
            value={overrides.model ?? ''}
            onChange={(event) => update('model', event.target.value.trim() || undefined)}
          />
          <datalist id={modelListId}>
            {NOVELAI_SUGGESTED_MODELS.map((modelId) => (
              <option key={modelId} value={modelId} />
            ))}
          </datalist>
        </label>
        <label>
          {'V5 노력도'}
          <select
            aria-label={'프리셋 NovelAI 노력도'}
            value={overrides.effort ?? ''}
            onChange={(event) =>
              update('effort', (event.target.value || undefined) as NovelAIEffort | undefined)
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="high">{'높음 (High)'}</option>
            <option value="medium">{'보통 (Medium, 14스텝)'}</option>
          </select>
        </label>
        <label>
          {'스텝 (1–50)'}
          <input
            type="number"
            aria-label={'프리셋 NovelAI 스텝'}
            min={1}
            max={50}
            step={1}
            placeholder="환경 설정"
            value={overrides.steps ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              update('steps', raw === '' ? undefined : Number(raw));
            }}
          />
        </label>
        <label>
          {'프롬프트 가이던스 (0–10)'}
          <input
            type="number"
            aria-label={'프리셋 NovelAI 프롬프트 가이던스'}
            min={0}
            max={10}
            step={0.1}
            placeholder="환경 설정"
            value={overrides.scale ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              update('scale', raw === '' ? undefined : Number(raw));
            }}
          />
        </label>
        <label>
          {'CFG 리스케일 (0–1)'}
          <input
            type="number"
            aria-label={'프리셋 NovelAI CFG 리스케일'}
            min={0}
            max={1}
            step={0.05}
            placeholder="환경 설정"
            value={overrides.cfgRescale ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              update('cfgRescale', raw === '' ? undefined : Number(raw));
            }}
          />
        </label>
        <label>
          {'샘플러'}
          <select
            aria-label={'프리셋 NovelAI 샘플러'}
            value={overrides.sampler ?? ''}
            onChange={(event) =>
              update('sampler', (event.target.value || undefined) as NovelAISampler | undefined)
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            {NOVELAI_SAMPLERS.map((sampler) => (
              <option key={sampler} value={sampler}>
                {sampler}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'노이즈 스케줄'}
          <select
            aria-label={'프리셋 NovelAI 노이즈 스케줄'}
            value={overrides.noiseSchedule ?? ''}
            onChange={(event) =>
              update(
                'noiseSchedule',
                (event.target.value || undefined) as NovelAINoiseSchedule | undefined
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            {NOVELAI_NOISE_SCHEDULES.map((schedule) => (
              <option key={schedule} value={schedule}>
                {schedule}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'품질 태그 자동 추가'}
          <select
            aria-label={'프리셋 NovelAI 품질 태그'}
            value={
              overrides.qualityToggle === undefined
                ? ''
                : overrides.qualityToggle
                  ? 'true'
                  : 'false'
            }
            onChange={(event) =>
              update(
                'qualityToggle',
                event.target.value === '' ? undefined : event.target.value === 'true'
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="true">{'켬 (Quality Toggle On)'}</option>
            <option value="false">{'끔 (고정 프롬프트 우선)'}</option>
          </select>
        </label>
        <label>
          {'기본 네거티브 프리셋'}
          <select
            aria-label={'프리셋 NovelAI 네거티브 프리셋'}
            value={overrides.ucPreset === undefined ? '' : String(overrides.ucPreset)}
            onChange={(event) =>
              update(
                'ucPreset',
                event.target.value === ''
                  ? undefined
                  : (Number(event.target.value) as NovelAIUcPreset)
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="0">{'강함 (Heavy)'}</option>
            <option value="1">{'약함 (Light)'}</option>
            <option value="2">{'없음 (None)'}</option>
          </select>
        </label>
        <label>
          {'다양성 부스트 (Variety+)'}
          <select
            aria-label={'프리셋 NovelAI 다양성 부스트'}
            value={
              overrides.varietyPlus === undefined ? '' : overrides.varietyPlus ? 'true' : 'false'
            }
            onChange={(event) =>
              update(
                'varietyPlus',
                event.target.value === '' ? undefined : event.target.value === 'true'
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="true">{'켬 (Variety+ On)'}</option>
            <option value="false">{'끔 (Variety+ Off)'}</option>
          </select>
        </label>
      </div>
    </details>
  );
}
