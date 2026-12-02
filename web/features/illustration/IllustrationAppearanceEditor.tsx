import { ImagePlus, Plus, Trash2, Unlink } from 'lucide-react';
import { useState } from 'react';
import type { IllustrationAppearanceProfile } from '../../../core/illustration-profiles.js';
import type { PackageImage } from '../../../core/package-images.js';
import { IconButton } from '../../ui/IconButton.js';
import { ImageChoiceDialog } from '../../ImageChoiceDialog.js';
import { NativeDeleteDialog } from '../../NativeDeleteDialog.js';

import '../../illustration-appearance.css';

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
  const remove = (id: string) => onChange(value.filter((item) => item.id !== id));
  const edit = (id: string, change: Partial<IllustrationAppearanceProfile>) =>
    onChange(value.map((profile) => (profile.id === id ? { ...profile, ...change } : profile)));
  const selected = value.find((profile) => profile.id === picking);
  return (
    <section className="appearance-editor" aria-label={'기본 인물 외형'}>
      {value.map((profile) => {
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
                    .join(' · ')}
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
      <button
        type="button"
        className="appearance-add"
        disabled={value.length >= 32}
        onClick={() => onChange([...value, { id: crypto.randomUUID(), name: '', appearance: '' }])}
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
