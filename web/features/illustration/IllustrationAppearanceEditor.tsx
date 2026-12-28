import {
  MAX_ILLUSTRATION_APPEARANCE_CHARS,
  MAX_ILLUSTRATION_OUTFITS,
  MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS,
  MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS,
} from '#contracts';
import type { IllustrationOutfitSlot } from '../../../core/illustration.js';
import { Crop, ImagePlus, Plus, Search, Trash2, Unlink } from 'lucide-react';
import { useState } from 'react';
import {
  MAX_ILLUSTRATION_PROFILES,
  illustrationProfileNameKey,
  type IllustrationAppearanceProfile,
} from '../../../core/illustration-profiles.js';
import {
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { IconButton } from '../../ui/IconButton.js';
import { IllustrationCropDialog } from './IllustrationCropDialog.js';
import { ImageChoiceDialog } from './ImageChoiceDialog.js';
import { NativeDeleteDialog } from '../library/NativeDeleteDialog.js';

import './illustration-appearance.css';

const APPEARANCE_PAGE_SIZE = 20;

// Risu card extensions are checked for JSON compatibility before serialization.
function applyProfilePatch<T extends object>(value: T, patch: Partial<T>): T {
  const next = { ...value, ...patch };
  for (const key in patch) {
    if (patch[key] === undefined) delete next[key];
  }
  return next;
}

export function IllustrationAppearanceEditor({
  value,
  images,
  onChange,
}: {
  value: IllustrationAppearanceProfile[];
  images: PackageImage[];
  onChange: (value: IllustrationAppearanceProfile[]) => void;
}) {
  const [picking, setPicking] = useState<string | null>(null);
  const [cropping, setCropping] = useState<string | null>(null);
  const [removing, setRemoving] = useState<IllustrationAppearanceProfile | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(APPEARANCE_PAGE_SIZE);
  const remove = (id: string) => onChange(value.filter((item) => item.id !== id));
  const edit = (id: string, change: Partial<IllustrationAppearanceProfile>) =>
    onChange(
      value.map((profile) => (profile.id === id ? applyProfilePatch(profile, change) : profile))
    );
  const selected = value.find((profile) => profile.id === picking);
  const croppingProfile = value.find((profile) => profile.id === cropping);
  const croppingImage = croppingProfile
    ? images.find(
        (item) =>
          item.id === croppingProfile.referenceImageId ||
          item.title === croppingProfile.referenceImageId
      )
    : undefined;
  const normalizedQuery = illustrationProfileNameKey(searchQuery);
  const showSearch = value.length >= 6 || normalizedQuery.length > 0;
  const filteredProfiles = normalizedQuery
    ? value.filter((profile) => {
        if (!profile.name.trim()) return true;
        return illustrationProfileNameKey(profile.name).includes(normalizedQuery);
      })
    : value;
  const renderedProfiles = normalizedQuery
    ? filteredProfiles
    : filteredProfiles.slice(0, visibleLimit);
  const hiddenCount = filteredProfiles.length - renderedProfiles.length;
  return (
    <section className="appearance-editor" aria-label={'기본 인물 외형'}>
      {showSearch && (
        <div className="appearance-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            placeholder={'인물 이름으로 검색…'}
            aria-label={'기본 인물 외형 검색'}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          <span className="appearance-search-count">
            {normalizedQuery
              ? `${filteredProfiles.length} / ${value.length}명`
              : `총 ${value.length}명`}
          </span>
        </div>
      )}
      {filteredProfiles.length === 0 && normalizedQuery ? (
        <p className="appearance-empty">{'검색어와 일치하는 인물이 없어요.'}</p>
      ) : null}
      {renderedProfiles.map((profile) => {
        const image = images.find(
          (item) => item.id === profile.referenceImageId || item.title === profile.referenceImageId
        );
        return (
          <div className="appearance-row" key={profile.id}>
            <div className="appearance-portrait">
              <button
                type="button"
                className="secondary appearance-image-picker"
                aria-label={'참조 이미지 선택'}
                disabled={!images.length}
                onClick={() => setPicking(profile.id)}
              >
                {image ? (
                  <img
                    src={packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash))}
                    alt={image.title}
                  />
                ) : (
                  <ImagePlus size={24} aria-hidden="true" />
                )}
              </button>
              {image && (
                <IconButton
                  icon={Crop}
                  className={profile.referenceCrop ? 'primary' : 'secondary'}
                  label={profile.referenceCrop ? '크롭 영역 변경' : '영역 크롭'}
                  onClick={() => setCropping(profile.id)}
                />
              )}
              {profile.referenceImageId && (
                <IconButton
                  icon={Unlink}
                  label={'이미지 연결 해제'}
                  onClick={() => {
                    onChange(
                      value.map((item) => {
                        if (item.id !== profile.id) return item;
                        const next = { ...item };
                        delete next.referenceImageId;
                        delete next.referenceCrop;
                        return next;
                      })
                    );
                  }}
                />
              )}
            </div>
            <div className="appearance-fields">
              <label>
                {'이름'}
                <input
                  value={profile.name}
                  maxLength={200}
                  onChange={(event) => edit(profile.id, { name: event.target.value })}
                />
              </label>
              <label>
                {'외형'}
                <textarea
                  rows={3}
                  value={profile.appearance}
                  maxLength={MAX_ILLUSTRATION_APPEARANCE_CHARS}
                  onChange={(event) => edit(profile.id, { appearance: event.target.value })}
                />
              </label>
              <ProfileOutfits
                profile={profile}
                images={images}
                onChange={(patch) => edit(profile.id, patch)}
              />
            </div>
            <IconButton
              icon={Trash2}
              label={'인물 삭제'}
              onClick={() =>
                profile.name.trim() ||
                profile.appearance.trim() ||
                profile.referenceImageId ||
                profile.outfits?.length
                  ? setRemoving(profile)
                  : remove(profile.id)
              }
            />
          </div>
        );
      })}
      {hiddenCount > 0 && (
        <div className="appearance-pagination">
          <button
            type="button"
            className="secondary"
            onClick={() => setVisibleLimit((limit) => limit + APPEARANCE_PAGE_SIZE)}
          >
            {`더 보기 (${renderedProfiles.length} / ${filteredProfiles.length}명)`}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => setVisibleLimit(filteredProfiles.length)}
          >
            {'전체 펼치기'}
          </button>
        </div>
      )}
      <button
        type="button"
        className="appearance-add"
        disabled={value.length >= MAX_ILLUSTRATION_PROFILES}
        onClick={() => {
          setSearchQuery('');
          setVisibleLimit((limit) => Math.max(limit, value.length + 1));
          onChange([...value, { id: crypto.randomUUID(), name: '', appearance: '' }]);
        }}
      >
        <Plus size={18} aria-hidden="true" />
        {'인물 추가'}
      </button>
      <ImageChoiceDialog
        open={!!selected}
        images={images.map((image) => ({
          id: image.id,
          title: image.title,
          description: image.description,
          url: packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash)),
        }))}
        selectedId={
          images.find(
            (item) =>
              item.id === selected?.referenceImageId || item.title === selected?.referenceImageId
          )?.id ?? selected?.referenceImageId
        }
        onChoose={(id) => {
          if (selected && selected.referenceImageId !== id)
            edit(selected.id, { referenceImageId: id, referenceCrop: undefined });
        }}
        onClose={() => setPicking(null)}
      />
      {croppingProfile && croppingImage && (
        <IllustrationCropDialog
          open
          imageUrl={packageImageBlobUrl(croppingImage.blobHash)}
          imageTitle={croppingImage.title}
          initialCrop={croppingProfile.referenceCrop}
          onApply={(crop) => edit(croppingProfile.id, { referenceCrop: crop })}
          onClose={() => setCropping(null)}
        />
      )}
      <NativeDeleteDialog
        target={removing ? removing.name.trim() || '이름' : null}
        action={'인물 삭제'}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) remove(removing.id);
          setRemoving(null);
        }}
      />
    </section>
  );
}

function ProfileOutfits({
  profile,
  images,
  onChange,
}: {
  profile: IllustrationAppearanceProfile;
  images: PackageImage[];
  onChange: (patch: Partial<IllustrationAppearanceProfile>) => void;
}) {
  const outfits = profile.outfits ?? [];
  const [selected, setSelected] = useState<string>();
  const [picking, setPicking] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [removing, setRemoving] = useState(false);
  const activeId = profile.activeOutfitId ?? outfits[0]?.id;
  const slot =
    outfits.find((o) => o.id === selected) ?? outfits.find((o) => o.id === activeId) ?? outfits[0];
  const update = (patch: Partial<IllustrationOutfitSlot>) =>
    onChange({ outfits: outfits.map((o) => (o === slot ? applyProfilePatch(o, patch) : o)) });
  const add = () => {
    const id = crypto.randomUUID();
    onChange({
      outfits: [...outfits, { id, label: `복장 ${outfits.length + 1}`, prompt: '' }],
      activeOutfitId: activeId ?? id,
    });
    setSelected(id);
  };
  const linked =
    images.find((i) => i.id === slot?.referenceImageId) ??
    images.find((i) => i.title === slot?.referenceImageId);
  return (
    <>
      <label>
        {'성별'}
        <select
          value={profile.gender ?? ''}
          onChange={(e) =>
            onChange({
              gender: (e.target.value || undefined) as IllustrationAppearanceProfile['gender'],
            })
          }
        >
          <option value="">{'미지정'}</option>
          <option value="girl">{'여성 (girl)'}</option>
          <option value="boy">{'남성 (boy)'}</option>
          <option value="other">{'기타 (other)'}</option>
        </select>
      </label>
      <details className="appearance-outfits">
        <summary>
          {outfits.length
            ? `복장 ${outfits.length}종 (${outfits.map((o) => o.label).join(', ')})`
            : '복장 설정'}
        </summary>
        <div className="appearance-fields">
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              onClick={add}
              disabled={outfits.length >= MAX_ILLUSTRATION_OUTFITS}
            >
              <Plus size={16} aria-hidden="true" />
              {'복장 추가'}
            </button>
            {slot && (
              <button type="button" className="secondary" onClick={() => setRemoving(true)}>
                {'복장 삭제'}
              </button>
            )}
          </div>
          {slot && (
            <>
              <label>
                {'편집할 복장'}
                <select value={slot.id} onChange={(e) => setSelected(e.target.value)}>
                  {outfits.map((o) => (
                    <option key={o.id} value={o.id}>
                      {(o.label || '이름 없음') + (o.id === activeId ? ' (기본)' : '')}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {'복장 이름'}
                <input
                  maxLength={MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS}
                  value={slot.label}
                  onChange={(e) => update({ label: e.target.value })}
                />
              </label>
              <label>
                {'복장 설명'}
                <textarea
                  rows={3}
                  maxLength={MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS}
                  value={slot.prompt}
                  onChange={(e) => update({ prompt: e.target.value })}
                />
              </label>
              <div className="form-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={slot.id === activeId}
                  onClick={() => onChange({ activeOutfitId: slot.id })}
                >
                  {slot.id === activeId ? '기본 복장' : '기본 복장으로 지정'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!images.length}
                  onClick={() => setPicking(true)}
                >
                  {linked?.title ??
                    slot.referenceImageId ??
                    slot.referenceRef ??
                    '복장 이미지 선택'}
                </button>
                {linked && (
                  <button
                    type="button"
                    className={slot.referenceCrop ? 'primary' : 'secondary'}
                    onClick={() => setCropping(true)}
                  >
                    <Crop size={14} aria-hidden="true" />
                    {slot.referenceCrop ? '크롭됨 (영역 변경)' : '영역 크롭'}
                  </button>
                )}
                {(slot.referenceImageId || slot.referenceRef) && (
                  <IconButton
                    icon={Unlink}
                    label="복장 이미지 연결 해제"
                    onClick={() =>
                      update({
                        referenceRef: undefined,
                        referenceImageId: undefined,
                        referenceCrop: undefined,
                      })
                    }
                  />
                )}
              </div>
              {picking && (
                <ImageChoiceDialog
                  open
                  images={images.map((i) => ({
                    id: i.id,
                    title: i.title,
                    description: i.description,
                    url: packageImageThumbnailUrl(packageImageBlobUrl(i.blobHash)),
                  }))}
                  selectedId={linked?.id}
                  onChoose={(id) => {
                    if (id !== slot.referenceImageId || slot.referenceRef)
                      update({
                        referenceImageId: id,
                        referenceRef: undefined,
                        referenceCrop: undefined,
                      });
                  }}
                  onClose={() => setPicking(false)}
                />
              )}
              {cropping && linked && (
                <IllustrationCropDialog
                  open
                  imageUrl={packageImageBlobUrl(linked.blobHash)}
                  imageTitle={linked.title}
                  initialCrop={slot.referenceCrop}
                  onApply={(crop) => update({ referenceCrop: crop })}
                  onClose={() => setCropping(false)}
                />
              )}
              {removing && (
                <NativeDeleteDialog
                  target={slot.label || '복장'}
                  action="복장 삭제"
                  onCancel={() => setRemoving(false)}
                  onConfirm={() => {
                    const next = outfits.filter((o) => o !== slot);
                    onChange({
                      outfits: next.length ? next : undefined,
                      activeOutfitId: slot.id === activeId ? next[0]?.id : activeId,
                    });
                    setRemoving(false);
                    setSelected(undefined);
                  }}
                />
              )}
            </>
          )}
        </div>
      </details>
    </>
  );
}
