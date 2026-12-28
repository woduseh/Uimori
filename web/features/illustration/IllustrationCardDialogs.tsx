import { illustrationEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Crop, SlidersHorizontal } from 'lucide-react';
import { type RefObject, useEffect, useState } from 'react';
import {
  ILLUSTRATION_ASPECT_SIZES,
  canReuseIllustrationPrompt,
  type IllustrationAspectSizeId,
  type IllustrationDirectingMode,
} from '../../../core/illustration-compiler.js';
import type {
  Illustration,
  IllustrationCropRect,
  IllustrationDetail,
  IllustrationReferenceRole,
  IllustrationReferences,
} from '../../../core/illustration.js';
import {
  type IllustrationPresetCatalog,
  resolveEffectiveIllustrationPreset,
} from '../../../core/illustration-presets.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { callEndpoint } from '../../lib/api.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { IllustrationCropDialog } from './IllustrationCropDialog.js';
import { queryKeys } from '../../lib/query-client.js';
import { Dialog } from '../../ui/Dialog.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useAction } from '../../lib/useAction.js';
import { IllustrationPresetPicker } from '../workspace/deferred-panels.js';
import { IllustrationUsageLine } from './IllustrationActivity.js';
import type { IllustrationActionFn } from './IllustrationTaskCard.js';
import {
  illustrationDirectingModeLabels,
  illustrationGeneratorLabels,
} from './illustration-labels.js';
import {
  ILLUSTRATION_GENERATOR_META,
  illustrationPresetSelectGroups,
  postIllustrationPresetOrganization,
} from './illustration-preset-ui.js';
import './illustration-preset-preview.css';

const IMG2IMG_TIERS = [
  { strength: 0.35, label: '미세 교정 (0.35)' },
  { strength: 0.55, label: '표정과 복장 (0.55)' },
  { strength: 0.72, label: '구도 유지 (0.72)' },
] as const;

function InspectorBlock({ title, text, note }: { title: string; text: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div className="illustration-inspector-head">
        <h4>{title}</h4>
        <button
          type="button"
          className="secondary illustration-inspector-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? '복사됨' : '복사'}
        </button>
      </div>
      <pre>{note ? `${text}\n${note}` : text}</pre>
    </>
  );
}

export function IllustrationRedrawDialog({
  job,
  picture,
  botId,
  busy,
  act,
  changeRequest,
  onChangeRequest,
  openerRef,
  onClose,
}: {
  job: Illustration;
  picture?: Illustration;
  botId?: string;
  busy: boolean;
  act: IllustrationActionFn;
  changeRequest: string;
  onChangeRequest: (value: string) => void;
  openerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [keepSeed, setKeepSeed] = useState(false);
  const [aspectOverride, setAspectOverride] = useState<'' | IllustrationAspectSizeId>('');
  const [presetId, setPresetId] = useState('');
  const [presetPickerOpen, setPresetPickerOpen] = useState(false);
  const [directingMode, setDirectingMode] = useState<'' | IllustrationDirectingMode>('');
  const [reusePrompt, setReusePrompt] = useState(false);
  const [useImg2Img, setUseImg2Img] = useState(false);
  const [img2imgStrength, setImg2ImgStrength] = useState<number>(0.55);
  const [redrawError, setRedrawError] = useState<string | null>(null);

  const presetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
  });
  const presetScope = { chatId: job.chatId, botId };
  const effectivePreset = presetsQuery.data
    ? resolveEffectiveIllustrationPreset(presetsQuery.data, presetScope)
    : null;
  const selectedPresetValid =
    !presetId ||
    !presetsQuery.data ||
    presetsQuery.data.presets.some((item) => item.id === presetId);
  useEffect(() => {
    if (!selectedPresetValid) setPresetId('');
  }, [selectedPresetValid]);
  const effectivePresetId = selectedPresetValid ? presetId : '';
  const targetPreset = effectivePresetId
    ? presetsQuery.data?.presets.find((item) => item.id === effectivePresetId)
    : effectivePreset?.preset;
  const targetGenerator = targetPreset?.generator ?? picture?.generator ?? job.generator;
  const codex = targetGenerator === 'codex';
  const original = picture ?? job;
  const previousMode = original.diagnostic?.compiled?.directingMode;
  const samePreset = original.preset?.id === targetPreset?.id;
  const hasPrompt = !!(original.hasStoredPrompt || original.diagnostic?.prompt);
  const reuseAvailable =
    !!targetPreset &&
    hasPrompt &&
    !changeRequest.trim() &&
    canReuseIllustrationPrompt(
      { generator: original.generator, preset: original.preset, directingMode: previousMode },
      {
        generator: targetGenerator,
        preset: targetPreset,
        directingMode: directingMode || (samePreset ? previousMode : targetPreset.directingMode),
      }
    );
  const willReuse = reuseAvailable && reusePrompt;
  const canImg2Img = !!picture?.images.length && targetGenerator === 'novelai';
  const currentPresetOptionLabel = effectivePreset?.preset
    ? `현재 적용: ${illustrationPresetTitle(effectivePreset.preset)} (${ILLUSTRATION_GENERATOR_META[effectivePreset.preset.generator].shortLabel})`
    : presetsQuery.data
      ? '적용된 기본 프리셋 없음 (선택 필요)'
      : '현재 적용 프리셋';
  const missingEffectivePreset =
    !!presetsQuery.data && !effectivePreset?.preset && !effectivePresetId;
  const currentSeed = original.diagnostic?.compiled?.seed ?? original.diagnostic?.novelai?.seed;

  return (
    <>
      <Dialog
        open
        onClose={() => {
          if (!busy) {
            onClose();
            queueMicrotask(() => openerRef.current?.focus());
          }
        }}
        onAfterClose={() => openerRef.current?.focus()}
        title={'현재 설정으로 다시 그리기'}
      >
        <label>
          {'변경 요청 (선택)'}
          <textarea
            rows={3}
            maxLength={8000}
            value={changeRequest}
            disabled={busy}
            onChange={(event) => {
              const next = event.target.value;
              onChangeRequest(next);
              if (next.trim()) setReusePrompt(false);
            }}
          />
        </label>
        <fieldset className="illustration-reroll-options" disabled={busy}>
          {!codex && (
            <label>
              {'비율 변경'}
              <select
                aria-label={'리롤 비율 변경'}
                value={aspectOverride}
                onChange={(event) => {
                  const next = event.target.value as '' | IllustrationAspectSizeId;
                  setAspectOverride(next);
                  if (next && !changeRequest.trim()) setReusePrompt(true);
                }}
              >
                <option value="">{'비율 지정 안 함'}</option>
                {ILLUSTRATION_ASPECT_SIZES.map((size) => (
                  <option key={size.id} value={size.id}>
                    {size.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="illustration-reroll-field">
            <span>{'화풍 프리셋'}</span>
            <div className="illustration-preset-select-row">
              <select
                aria-label={'리롤 화풍 프리셋'}
                value={effectivePresetId}
                onChange={(event) => {
                  const next = event.target.value;
                  setPresetId(next);
                  if (next && !changeRequest.trim()) setReusePrompt(true);
                }}
              >
                <option value="">{currentPresetOptionLabel}</option>
                {illustrationPresetSelectGroups(presetsQuery.data).map((group) => (
                  <optgroup key={group.key} label={group.label}>
                    {group.presets.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {`${illustrationPresetTitle(preset)} (${ILLUSTRATION_GENERATOR_META[preset.generator].shortLabel})`}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <button
                type="button"
                className="secondary illustration-preset-browse-btn"
                aria-label={'리롤 화풍 프리셋 찾아보기'}
                title={'폴더와 종류별로 프리셋 찾아보기'}
                disabled={busy}
                onPointerEnter={() => IllustrationPresetPicker.preload()}
                onClick={() => setPresetPickerOpen(true)}
              >
                <SlidersHorizontal size={16} aria-hidden="true" />
              </button>
            </div>
            {missingEffectivePreset && (
              <p className="illustration-preset-missing-note">
                {'적용된 기본 프리셋이 없어요. 다시 그릴 프리셋을 골라 주세요.'}
              </p>
            )}
            {!presetsQuery.data && (
              <LoadingState
                presentation="inline"
                loading={presetsQuery.isPending}
                label={'프리셋 목록을 불러오는 중이에요…'}
                error={presetsQuery.error ? toUiMessage(presetsQuery.error) : null}
                onRetry={() => void presetsQuery.refetch()}
              />
            )}
          </div>
          <label>
            {'연출 모드'}
            <select
              aria-label={'리롤 연출 모드'}
              value={directingMode}
              onChange={(event) =>
                setDirectingMode(event.target.value as '' | IllustrationDirectingMode)
              }
            >
              <option value="">{'현재/프리셋 기본'}</option>
              <option value="standard">{'표준 (Standard)'}</option>
              <option value="pov">{'1인칭 시점 (POV)'}</option>
              <option value="ensemble">{'다인물 군상 (Ensemble)'}</option>
              <option value="comic">{'만화와 말풍선 (Comic)'}</option>
            </select>
          </label>
        </fieldset>
        <div className="illustration-reroll-checks">
          {!codex && (
            <label className="illustration-reroll-check">
              <input
                type="checkbox"
                aria-label={'시드 고정'}
                checked={keepSeed}
                disabled={busy || currentSeed === undefined}
                onChange={(event) => {
                  setKeepSeed(event.target.checked);
                  if (event.target.checked && !changeRequest.trim()) setReusePrompt(true);
                }}
              />
              <span>
                {currentSeed !== undefined ? `시드 고정 (${currentSeed})` : '시드 고정 (시드 없음)'}
              </span>
            </label>
          )}
          <label className="illustration-reroll-check">
            <input
              type="checkbox"
              aria-label={'프롬프트 재사용'}
              checked={willReuse}
              disabled={busy || !reuseAvailable}
              onChange={(event) => setReusePrompt(event.target.checked)}
            />
            <span>{'프롬프트 재사용 (AI 재작성 생략)'}</span>
          </label>
          {canImg2Img && (
            <label className="illustration-reroll-check">
              <input
                type="checkbox"
                aria-label={'현재 구도 유지 (img2img)'}
                checked={useImg2Img}
                disabled={busy}
                onChange={(event) => setUseImg2Img(event.target.checked)}
              />
              <span>{'현재 구도 유지 (img2img)'}</span>
            </label>
          )}
        </div>
        {targetPreset && !reuseAvailable && (
          <p className="muted">
            {!hasPrompt
              ? '재사용할 프롬프트가 저장되어 있지 않아요.'
              : '선택한 설정이나 변경 요청을 반영하려면 새 프롬프트가 필요해요.'}
            {' 다시 그리면 삽화 프롬프트 모델도 호출돼요.'}
          </p>
        )}
        {canImg2Img && useImg2Img && (
          <div className="illustration-img2img-panel">
            <div className="illustration-img2img-tiers" role="group" aria-label={'구도 변화 강도'}>
              {IMG2IMG_TIERS.map((tier) => (
                <button
                  key={tier.strength}
                  type="button"
                  className={img2imgStrength === tier.strength ? 'primary' : 'secondary'}
                  aria-pressed={img2imgStrength === tier.strength}
                  disabled={busy}
                  onClick={() => setImg2ImgStrength(tier.strength)}
                >
                  {tier.label}
                </button>
              ))}
            </div>
            <p className="illustration-img2img-note">
              {'낮을수록 원본 그림에 가깝고, 높을수록 구도만 남기고 새로 그려요.'}
            </p>
          </div>
        )}
        {redrawError && (
          <p className="error" role="alert">
            {redrawError}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            {'닫기'}
          </button>
          <button
            type="button"
            disabled={busy || !targetPreset}
            onClick={() => {
              const trimmedChange = changeRequest.trim();
              const body = {
                ...(trimmedChange ? { changeRequest: trimmedChange } : {}),
                ...(!codex && keepSeed && currentSeed !== undefined ? { keepSeed: true } : {}),
                ...(!codex && aspectOverride ? { aspectOverride } : {}),
                ...(effectivePresetId ? { presetId: effectivePresetId } : {}),
                ...(directingMode ? { directingMode } : {}),
                ...(willReuse ? { reusePrompt: true } : {}),
                ...(canImg2Img && useImg2Img ? { img2imgStrength } : {}),
              };
              void act(
                () =>
                  callEndpoint(illustrationEndpoints.regenerateIllustration, {
                    id: picture?.id ?? job.id,
                    ...body,
                  }),
                () => {
                  onClose();
                  onChangeRequest('');
                },
                setRedrawError
              );
            }}
          >
            {busy ? '예약 중…' : '현재 설정으로 다시 그리기'}
          </button>
        </div>
      </Dialog>
      {presetPickerOpen && (
        <IllustrationPresetPicker
          open={presetPickerOpen}
          mode="pick"
          title={'리롤 화풍 프리셋 선택'}
          scope={presetScope}
          selectedPresetId={effectivePresetId}
          onPick={(nextId) => {
            setPresetId(nextId);
            if (nextId && !changeRequest.trim()) setReusePrompt(true);
          }}
          onClose={() => setPresetPickerOpen(false)}
        />
      )}
    </>
  );
}

export type IllustrationPromoteTarget = {
  id: string;
  images: { id: string; url: string; caption?: string }[];
};

export function IllustrationPromoteDialog({
  chatId,
  picture,
  initialImageId,
  onClose,
  onPromoted,
}: {
  chatId: string;
  picture?: IllustrationPromoteTarget;
  initialImageId?: string;
  onClose: () => void;
  onPromoted: (notice: string) => void;
}) {
  const queryClient = useQueryClient();
  const images = picture?.images ?? [];
  const [selectedImageId, setSelectedImageId] = useState(
    () => initialImageId ?? images[0]?.id ?? ''
  );
  const selectedImage = images.find((image) => image.id === selectedImageId) ?? images[0];
  const [promoteRole, setPromoteRole] = useState<IllustrationReferenceRole>('character');
  const [promoteProfileId, setPromoteProfileId] = useState('');
  const [promoteOutfitValue, setPromoteOutfitValue] = useState('');
  const [promoteCrop, setPromoteCrop] = useState<IllustrationCropRect | undefined>(undefined);
  const [promoteCropOpen, setPromoteCropOpen] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const promoteAction = useAction();

  const promoteReferencesQuery = useQuery<IllustrationReferences>({
    queryKey: queryKeys.illustrationReferences(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.readReferences,
        { id: chatId },
        signal
      ) as unknown as Promise<IllustrationReferences>,
  });
  const promoteProfiles = promoteReferencesQuery.data?.characterProfiles ?? [];
  const promoteOutfitOptions = promoteProfiles.flatMap((profile) =>
    (profile.outfits ?? []).map((slot) => ({
      value: `${profile.id}::${slot.id}`,
      label: `${profile.name}: ${slot.label}`,
    }))
  );

  return (
    <>
      <Dialog
        open
        onClose={() => {
          if (!promoteAction.busy) onClose();
        }}
        title={'레퍼런스로 승격'}
        className="illustration-promote-dialog"
      >
        {selectedImage && (
          <div className="illustration-promote-preview">
            <img src={selectedImage.url} alt={selectedImage.caption || '승격할 삽화'} />
            <div className="illustration-promote-preview-actions">
              <button
                type="button"
                className={promoteCrop ? 'primary' : 'secondary'}
                disabled={promoteAction.busy}
                onClick={() => setPromoteCropOpen(true)}
              >
                <Crop size={16} aria-hidden="true" />
                {promoteCrop ? '크롭됨 (영역 변경)' : '영역 크롭 (선택)'}
              </button>
              <p className="illustration-promote-note">
                {'이 컷을 채팅 참고 이미지로 등록해 다음 생성에서 일관성을 유지해요.'}
              </p>
            </div>
          </div>
        )}
        {images.length > 1 && (
          <div
            className="illustration-preview-assign-variants"
            role="group"
            aria-label={'승격할 삽화 컷 선택'}
          >
            {images.map((image, index) => {
              const isSelected = image.id === selectedImage?.id;
              return (
                <button
                  key={image.id}
                  type="button"
                  className={`illustration-preview-assign-variant${isSelected ? ' is-selected' : ''}`}
                  aria-label={`컷 ${index + 1} 선택`}
                  aria-pressed={isSelected}
                  disabled={promoteAction.busy}
                  onClick={() => {
                    if (image.id !== selectedImage?.id) {
                      setSelectedImageId(image.id);
                      setPromoteCrop(undefined);
                    }
                  }}
                >
                  <img src={image.url} alt="" loading="lazy" decoding="async" />
                </button>
              );
            })}
          </div>
        )}
        <div className="illustration-promote-roles" role="group" aria-label={'승격할 참고 역할'}>
          {(
            [
              { value: 'character', label: '캐릭터 디자인' },
              { value: 'outfit', label: '의상 (V5)' },
              { value: 'style', label: '그림체' },
            ] as const
          ).map((item) => (
            <button
              key={item.value}
              type="button"
              className={promoteRole === item.value ? 'primary' : 'secondary'}
              aria-pressed={promoteRole === item.value}
              disabled={promoteAction.busy}
              onClick={() => setPromoteRole(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {promoteRole === 'character' && promoteProfiles.length > 0 && (
          <label className="illustration-promote-field">
            {'연결할 인물 (선택)'}
            <select
              aria-label={'연결할 인물'}
              value={promoteProfileId}
              disabled={promoteAction.busy}
              onChange={(event) => setPromoteProfileId(event.target.value)}
            >
              <option value="">{'일반 캐릭터 레퍼런스로만 추가'}</option>
              {promoteProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {promoteRole === 'outfit' && promoteOutfitOptions.length > 0 && (
          <label className="illustration-promote-field">
            {'연결할 의상 슬롯 (선택)'}
            <select
              aria-label={'연결할 의상 슬롯'}
              value={promoteOutfitValue}
              disabled={promoteAction.busy}
              onChange={(event) => setPromoteOutfitValue(event.target.value)}
            >
              <option value="">{'일반 의상 레퍼런스로만 추가'}</option>
              {promoteOutfitOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {promoteError && (
          <p className="error" role="alert">
            {promoteError}
          </p>
        )}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={promoteAction.busy}
            onClick={onClose}
          >
            {'닫기'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={promoteAction.busy || !picture || !selectedImage}
            onClick={() => {
              if (!picture || !selectedImage) return;
              const [outfitProfileId, outfitId] =
                promoteRole === 'outfit' && promoteOutfitValue
                  ? promoteOutfitValue.split('::')
                  : [];
              const targetProfileId =
                promoteRole === 'character'
                  ? promoteProfileId || undefined
                  : outfitProfileId || undefined;
              void promoteAction.run(
                async () => {
                  setPromoteError(null);
                  await callEndpoint(illustrationEndpoints.promoteReference, {
                    id: picture.id,
                    imageId: selectedImage.id,
                    role: promoteRole,
                    ...(targetProfileId ? { profileId: targetProfileId } : {}),
                    ...(outfitId ? { outfitId } : {}),
                    ...(promoteCrop ? { crop: promoteCrop } : {}),
                  });
                  await queryClient.invalidateQueries({
                    queryKey: queryKeys.illustrationReferences(chatId),
                  });
                  onPromoted('이 컷을 삽화 참고 이미지로 승격했어요.');
                },
                { onError: setPromoteError }
              );
            }}
          >
            {promoteAction.busy ? '승격 중…' : '레퍼런스로 승격'}
          </button>
        </div>
      </Dialog>
      {promoteCropOpen && selectedImage && (
        <IllustrationCropDialog
          open={promoteCropOpen}
          imageUrl={selectedImage.url}
          imageTitle={selectedImage.caption || '생성 삽화'}
          initialCrop={promoteCrop}
          onApply={setPromoteCrop}
          onClose={() => setPromoteCropOpen(false)}
        />
      )}
    </>
  );
}

export type IllustrationPresetPreviewTarget = {
  id?: string;
  preset?: { id: string } | null;
  images: { id: string; url: string; hash: string; caption?: string }[];
};

export function IllustrationPresetPreviewAssignDialog({
  chatId,
  botId,
  picture,
  initialImageId,
  onClose,
  onAssigned,
}: {
  chatId: string;
  botId?: string;
  picture: IllustrationPresetPreviewTarget;
  initialImageId?: string;
  onClose: () => void;
  onAssigned: (notice: string) => void;
}) {
  const queryClient = useQueryClient();
  const [selectedImageIndex, setSelectedImageIndex] = useState(() => {
    if (!initialImageId) return 0;
    const found = picture.images.findIndex((image) => image.id === initialImageId);
    return found >= 0 ? found : 0;
  });
  const [presetId, setPresetId] = useState('');
  const [assignError, setAssignError] = useState<string | null>(null);
  const assignAction = useAction();

  const presetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
  });
  const catalog = presetsQuery.data ?? null;
  const effective = catalog ? resolveEffectiveIllustrationPreset(catalog, { chatId, botId }) : null;

  useEffect(() => {
    if (!catalog?.presets.length) return;
    const liveIds = new Set(catalog.presets.map((item) => item.id));
    if (presetId && liveIds.has(presetId)) return;
    if (picture.preset?.id && liveIds.has(picture.preset.id)) {
      setPresetId(picture.preset.id);
    } else if (effective?.preset && liveIds.has(effective.preset.id)) {
      setPresetId(effective.preset.id);
    } else {
      setPresetId(catalog.presets[0]!.id);
    }
  }, [catalog, effective, picture.preset?.id, presetId]);

  const selectedImage = picture.images[selectedImageIndex] ?? picture.images[0];
  const targetPreset =
    catalog?.presets.find((item) => item.id === presetId) ?? catalog?.presets[0] ?? null;
  const alreadyAssigned = Boolean(
    selectedImage &&
      targetPreset &&
      catalog?.preferences.presetPreviews[targetPreset.id] === selectedImage.hash
  );
  const loadError = presetsQuery.error ? toUiMessage(presetsQuery.error) : null;

  return (
    <Dialog
      open
      onClose={() => {
        if (!assignAction.busy) onClose();
      }}
      title={'프리셋 미리보기로 등록'}
      className="illustration-preview-assign-dialog"
    >
      {selectedImage && (
        <div className="illustration-preview-assign-stage">
          <img src={selectedImage.url} alt={selectedImage.caption || '등록할 삽화'} />
        </div>
      )}
      {picture.images.length > 1 && (
        <div
          className="illustration-preview-assign-variants"
          role="group"
          aria-label={'등록할 삽화 컷 선택'}
        >
          {picture.images.map((image, index) => (
            <button
              key={image.id}
              type="button"
              className={`illustration-preview-assign-variant${index === selectedImageIndex ? ' is-selected' : ''}`}
              aria-label={`컷 ${index + 1} 선택`}
              aria-pressed={index === selectedImageIndex}
              disabled={assignAction.busy}
              onClick={() => setSelectedImageIndex(index)}
            >
              <img src={image.url} alt="" loading="lazy" decoding="async" />
            </button>
          ))}
        </div>
      )}
      {presetsQuery.isPending && !catalog ? (
        <LoadingState presentation="inline" loading label={'프리셋 목록을 불러오는 중이에요…'} />
      ) : loadError ? (
        <p className="error" role="alert">
          {loadError}
        </p>
      ) : !catalog?.presets.length ? (
        <p className="muted">{'미리보기를 등록할 삽화 프리셋이 없어요.'}</p>
      ) : (
        <label className="illustration-promote-field">
          {'미리보기를 적용할 프리셋'}
          <select
            aria-label={'미리보기를 적용할 프리셋'}
            value={targetPreset?.id ?? ''}
            disabled={assignAction.busy}
            onChange={(event) => setPresetId(event.target.value)}
          >
            {illustrationPresetSelectGroups(catalog).map((group) => (
              <optgroup key={group.key} label={group.label}>
                {group.presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {`${illustrationPresetTitle(preset)} (${ILLUSTRATION_GENERATOR_META[preset.generator].shortLabel})`}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      )}
      {assignError && (
        <p className="error" role="alert">
          {assignError}
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={assignAction.busy} onClick={onClose}>
          {'닫기'}
        </button>
        <button
          type="button"
          className="primary"
          disabled={assignAction.busy || !selectedImage || !targetPreset || alreadyAssigned}
          onClick={() => {
            if (!selectedImage || !targetPreset) return;
            void assignAction.run(
              async () => {
                setAssignError(null);
                await postIllustrationPresetOrganization({
                  action: 'set-preview',
                  presetId: targetPreset.id,
                  imageHash: selectedImage.hash,
                });
                await queryClient.invalidateQueries({
                  queryKey: queryKeys.illustrationPresets,
                });
                onAssigned(
                  `「${illustrationPresetTitle(targetPreset)}」 프리셋의 그림체 미리보기로 등록했어요.`
                );
              },
              { onError: setAssignError }
            );
          }}
        >
          {assignAction.busy
            ? '등록 중…'
            : alreadyAssigned
              ? '이미 미리보기로 사용 중'
              : '미리보기로 등록'}
        </button>
      </div>
    </Dialog>
  );
}

export function IllustrationDetailDialog({
  detailJob,
  onClose,
}: {
  detailJob: Illustration;
  onClose: () => void;
}) {
  const detailQuery = useQuery<IllustrationDetail>({
    queryKey: queryKeys.illustrationDetail(
      detailJob.id,
      `${detailJob.status}:${detailJob.updatedAt}`
    ),
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.readIllustration,
        { id: detailJob.id },
        signal
      ) as unknown as Promise<IllustrationDetail>,
  });
  const detail = detailQuery.data ?? null;
  const detailError = detailQuery.error ? toUiMessage(detailQuery.error) : null;

  return (
    <Dialog open onClose={onClose} title={'삽화 생성 상세'} className="source-info-dialog">
      {detailError ? (
        <LoadingState presentation="inline" loading={false} error={detailError} />
      ) : detail ? (
        <div className="illustration-diagnostic">
          <p>
            {`${illustrationGeneratorLabels[detail.generator] ?? '가져온 삽화'}, ${String(detail.origin) === 'automatic' ? '자동' : '직접 요청'}, ${detail.attempt}번째 시도`}
          </p>
          {detail.diagnostic?.compiled && (
            <div className="illustration-inspector-meta" aria-label={'컴파일 요약'}>
              {detail.diagnostic.compiled.model && (
                <span className="illustration-inspector-chip">
                  {detail.diagnostic.compiled.model}
                </span>
              )}
              {detail.diagnostic.compiled.width && detail.diagnostic.compiled.height && (
                <span className="illustration-inspector-chip">
                  {`${detail.diagnostic.compiled.width}×${detail.diagnostic.compiled.height}`}
                </span>
              )}
              <span className="illustration-inspector-chip">
                {`연출: ${illustrationDirectingModeLabels[detail.diagnostic.compiled.directingMode]}`}
              </span>
              {detail.diagnostic.compiled.seed !== undefined && (
                <span className="illustration-inspector-chip">
                  {`시드 ${detail.diagnostic.compiled.seed}`}
                </span>
              )}
              {detail.diagnostic.compiled.seed2 !== undefined &&
                detail.diagnostic.compiled.seed2 !== detail.diagnostic.compiled.seed && (
                  <span className="illustration-inspector-chip">
                    {`시드2 ${detail.diagnostic.compiled.seed2}`}
                  </span>
                )}
              {detail.diagnostic.compiled.references ? (
                <span className="illustration-inspector-chip">
                  {`참조 ${detail.diagnostic.compiled.references}장`}
                </span>
              ) : null}
              {detail.diagnostic.compiled.reusedPrompt && (
                <span className="illustration-inspector-chip">{'프롬프트 재사용'}</span>
              )}
              {detail.diagnostic.compiled.img2imgStrength !== undefined && (
                <span className="illustration-inspector-chip">
                  {`구도 유지 (${detail.diagnostic.compiled.img2imgStrength})`}
                </span>
              )}
            </div>
          )}
          {detail.error && <p>{`오류 코드: ${detail.error}`}</p>}
          {detail.modelTitle && (
            <p className="ui-meta-row">
              <span>{detail.generator === 'codex' ? '모델' : '프롬프트 모델'}</span>
              <span>{detail.modelTitle}</span>
            </p>
          )}
          {detail.usage && <IllustrationUsageLine usage={detail.usage} />}
          {detail.preset && (
            <p>
              {`프리셋: ${illustrationPresetTitle(detail.preset)}, 수정 번호 ${detail.preset.revision}`}
            </p>
          )}
          {detail.diagnostic?.codex?.unavailableReason && (
            <p>{`Codex 응답: ${detail.diagnostic.codex.unavailableReason}`}</p>
          )}
          {(detail.diagnostic?.compiled || detail.diagnostic?.prompt) && (
            <>
              <InspectorBlock
                title={
                  detail.generator === 'codex'
                    ? '프롬프트 모델이 작성한 초안'
                    : '최종 긍정 프롬프트'
                }
                text={detail.diagnostic.compiled?.prompt ?? detail.diagnostic.prompt?.prompt ?? ''}
              />
              {(detail.diagnostic.compiled?.negativePrompt ||
                detail.diagnostic.prompt?.negativePrompt) && (
                <InspectorBlock
                  title={'최종 네거티브'}
                  text={
                    detail.diagnostic.compiled?.negativePrompt ||
                    detail.diagnostic.prompt?.negativePrompt ||
                    ''
                  }
                />
              )}
              {!!(
                detail.diagnostic.compiled?.characters?.length ??
                detail.diagnostic.prompt?.characters?.length
              ) && (
                <>
                  {(
                    detail.diagnostic.compiled?.characters ??
                    detail.diagnostic.prompt?.characters ??
                    []
                  ).map((character, index) => (
                    <InspectorBlock
                      key={`${index}:${character.prompt}`}
                      title={
                        character.position
                          ? character.position === 'auto'
                            ? `인물 ${index + 1} (자동 배치)`
                            : `인물 ${index + 1} (${character.position.x}, ${character.position.y})`
                          : `인물 ${index + 1}`
                      }
                      text={character.prompt}
                      note={character.negativePrompt ? `− ${character.negativePrompt}` : undefined}
                    />
                  ))}
                </>
              )}
            </>
          )}
          {detail.diagnostic?.revisedPrompt && (
            <InspectorBlock
              title={'Codex가 반환한 수정 프롬프트'}
              text={detail.diagnostic.revisedPrompt}
            />
          )}
          {detail.diagnostic?.comfyui && (
            <pre>{JSON.stringify(detail.diagnostic.comfyui, null, 2)}</pre>
          )}
          {detail.diagnostic?.novelai && (
            <pre>{JSON.stringify(detail.diagnostic.novelai, null, 2)}</pre>
          )}
          {!!detail.diagnostic?.retries.length && (
            <p>{`자동 및 수동 재요청 ${detail.diagnostic.retries.length}회`}</p>
          )}
          {!detail.diagnostic && <p>{'저장된 추가 생성 정보가 없어요.'}</p>}
        </div>
      ) : (
        <LoadingState presentation="inline" label={'생성 정보를 불러오는 중이에요…'} />
      )}
    </Dialog>
  );
}
