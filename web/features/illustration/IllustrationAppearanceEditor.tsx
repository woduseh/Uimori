import { ImagePlus, Plus, Search, Trash2, Unlink } from 'lucide-react';
import { useState } from 'react';
import {
  MAX_ILLUSTRATION_PROFILES,
  illustrationProfileNameKey,
  type IllustrationAppearanceProfile,
} from '../../../core/illustration-profiles.js';
import type { PackageImage } from '../../../core/package-images.js';
import { IconButton } from '../../ui/IconButton.js';
import { ImageChoiceDialog } from './ImageChoiceDialog.js';
import { NativeDeleteDialog } from '../library/NativeDeleteDialog.js';

import './illustration-appearance.css';

const APPEARANCE_PAGE_SIZE = 20;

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
  const [removing, setRemoving] = useState<IllustrationAppearanceProfile | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(APPEARANCE_PAGE_SIZE);
  const remove = (id: string) => onChange(value.filter((item) => item.id !== id));
  const edit = (id: string, change: Partial<IllustrationAppearanceProfile>) =>
    onChange(value.map((profile) => (profile.id === id ? { ...profile, ...change } : profile)));
  const selected = value.find((profile) => profile.id === picking);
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
                  <img src={`/api/package-image-blobs/${image.blobHash}`} alt={image.title} />
                ) : (
                  <ImagePlus size={24} aria-hidden="true" />
                )}
              </button>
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
                  maxLength={2000}
                  onChange={(event) => edit(profile.id, { appearance: event.target.value })}
                />
              </label>
              {(profile.gender || (profile.outfits?.length ?? 0) > 0) && (
                <p className="appearance-meta">
                  {[
                    profile.gender === 'girl'
                      ? '여성 (girl)'
                      : profile.gender === 'boy'
                        ? '남성 (boy)'
                        : profile.gender === 'other'
                          ? '기타 (other)'
                          : null,
                    profile.outfits?.length
                      ? `복장 ${profile.outfits.length}종 (${profile.outfits.map((slot) => slot.label).join(', ')})`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                </p>
              )}
            </div>
            <IconButton
              icon={Trash2}
              label={'인물 삭제'}
              onClick={() =>
                profile.name.trim() || profile.appearance.trim() || profile.referenceImageId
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
          url: `/api/package-image-blobs/${image.blobHash}`,
        }))}
        selectedId={
          images.find(
            (item) =>
              item.id === selected?.referenceImageId || item.title === selected?.referenceImageId
          )?.id ?? selected?.referenceImageId
        }
        onChoose={(id) => {
          if (selected) edit(selected.id, { referenceImageId: id });
        }}
        onClose={() => setPicking(null)}
      />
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
