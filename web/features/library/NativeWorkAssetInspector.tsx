import { useEffect, useId, useMemo, useState } from 'react';
import type {
  NarrativeEntity,
  NarrativeEpistemic,
  VisibilityRule,
} from '../../../core/narrative-entities.js';
import {
  NATIVE_VISUAL_ROLES,
  NATIVE_VISUAL_USES,
  type NativeVisualAsset,
  type NativeVisualRole,
  type NativeVisualUse,
  type NativeWork,
} from '../../../core/native-work.js';
import { packageImageBlobUrl, type PackageImage } from '../../../core/package-images.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { CheckIcon, CopyIcon, DeleteIcon } from '../../ui/ui-icons.js';
import { VISIBILITY_KIND_LABELS } from '../story/narrative-labels.js';
import { VISUAL_ROLE_LABELS, VISUAL_USE_LABELS } from './visual-labels.js';

const SAFE_OUTFIT_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;

export function hasAssetExtraMeta(asset: NativeVisualAsset): boolean {
  return Boolean(
    asset.entityId ||
      asset.locationId ||
      asset.outfitId ||
      asset.expression ||
      asset.event ||
      asset.aliases?.length ||
      asset.tags?.length ||
      asset.use ||
      (asset.visibility && asset.visibility.kind !== 'public') ||
      asset.framing ||
      asset.alt
  );
}

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

export function NativeWorkAssetInspector({
  work,
  selectedImage,
  selectedAsset,
  selectedRoleInfo,
  activeEntities,
  characters,
  locations,
  epistemics,
  entityById,
  primaryCopyTag,
  copiedKey,
  disabled,
  onCopy,
  onChangeWork,
  onUpdateVisuals,
  onSetPortrait,
  onDelete,
}: {
  work: NativeWork;
  selectedImage: PackageImage;
  selectedAsset: NativeVisualAsset | undefined;
  selectedRoleInfo: { role: NativeVisualRole; inferredRole: NativeVisualRole; explicit: boolean };
  activeEntities: readonly NarrativeEntity[];
  characters: readonly NarrativeEntity[];
  locations: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  entityById: ReadonlyMap<string, NarrativeEntity>;
  primaryCopyTag: string;
  copiedKey: string | null;
  disabled: boolean;
  onCopy: (key: string, text: string) => void;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
  onUpdateVisuals: (
    imageId: string,
    inferredRole: NativeVisualRole,
    updater: (current: NativeVisualAsset) => NativeVisualAsset | null
  ) => void;
  onSetPortrait: (imageId: string) => void;
  onDelete: (imageId: string) => void;
}) {
  const outfitListId = useId();
  const [outfitDraft, setOutfitDraft] = useState('');
  const [outfitError, setOutfitError] = useState<string | null>(null);
  const [visibilityHint, setVisibilityHint] = useState<string | null>(null);

  const selectedImageId = selectedImage.id;
  const selectedOutfitId = selectedAsset?.outfitId ?? '';

  useEffect(() => {
    setOutfitDraft(selectedImageId ? selectedOutfitId : '');
    setOutfitError(null);
    setVisibilityHint(null);
  }, [selectedImageId, selectedOutfitId]);

  const selectedLinkedEntity = selectedAsset?.entityId
    ? entityById.get(selectedAsset.entityId)
    : undefined;
  const linkedEntityOutfits = selectedLinkedEntity?.projection.illustration?.outfits ?? [];

  const advancedMetaSummary = useMemo(() => {
    if (!selectedAsset) return '';
    const parts: string[] = [];
    if (selectedAsset.entityId) {
      parts.push(entityById.get(selectedAsset.entityId)?.name ?? selectedAsset.entityId);
    }
    if (selectedAsset.outfitId) parts.push(selectedAsset.outfitId);
    if (selectedAsset.expression) parts.push(selectedAsset.expression);
    if (selectedAsset.visibility && selectedAsset.visibility.kind !== 'public') {
      parts.push(VISIBILITY_KIND_LABELS[selectedAsset.visibility.kind]);
    }
    return parts.join(', ');
  }, [selectedAsset, entityById]);

  const selectedVisibilityKind: VisibilityRule['kind'] =
    selectedAsset?.visibility?.kind ?? 'public';

  return (
    <aside
      className="studio-asset-inspector"
      aria-label="선택한 에셋 편집"
      data-testid="native-asset-inspector"
    >
      <div className="studio-asset-inspector-preview">
        <img src={packageImageBlobUrl(selectedImage.blobHash)} alt={selectedImage.title} />
        {work.portraitImageId === selectedImage.id && (
          <Badge tone="accent" className="studio-asset-inspector-badge">
            {'대표 이미지'}
          </Badge>
        )}
      </div>

      <div className="studio-asset-copy-bar">
        <button
          type="button"
          className="secondary studio-copy-chip"
          disabled={!primaryCopyTag}
          onClick={() => primaryCopyTag && onCopy('tag', primaryCopyTag)}
        >
          {copiedKey === 'tag' ? (
            <CheckIcon size={14} aria-hidden="true" />
          ) : (
            <CopyIcon size={14} aria-hidden="true" />
          )}
          <span>
            {copiedKey === 'tag' ? '태그 복사됨' : primaryCopyTag || '본문 태그 사용 불가'}
          </span>
        </button>
        <button
          type="button"
          className="ghost studio-copy-id"
          onClick={() => onCopy('id', selectedImage.id)}
        >
          {copiedKey === 'id' ? 'ID 복사됨' : 'ID 복사'}
        </button>
      </div>

      <label>
        <span>{'이름'}</span>
        <input
          type="text"
          maxLength={200}
          disabled={disabled}
          value={selectedImage.title}
          onChange={(event) => {
            const nextTitle = event.target.value;
            onChangeWork((current) => ({
              ...current,
              images: current.images.map((img) =>
                img.id === selectedImage.id ? { ...img, title: nextTitle } : img
              ),
            }));
          }}
        />
      </label>

      <label>
        <span>{'설명'}</span>
        <textarea
          rows={2}
          maxLength={2000}
          disabled={disabled}
          placeholder="선택 입력"
          value={selectedImage.description}
          onChange={(event) => {
            const nextDesc = event.target.value;
            onChangeWork((current) => ({
              ...current,
              images: current.images.map((img) =>
                img.id === selectedImage.id ? { ...img, description: nextDesc } : img
              ),
            }));
          }}
        />
      </label>

      <label>
        <span>{'사용 위치'}</span>
        <select
          disabled={disabled}
          value={selectedImage.allowedUse}
          onChange={(event) => {
            const allowedUse = event.target.value as PackageImage['allowedUse'];
            onChangeWork((current) => {
              const next: NativeWork = {
                ...current,
                images: current.images.map((img) =>
                  img.id === selectedImage.id ? { ...img, allowedUse } : img
                ),
              };
              if (allowedUse === 'inline' && next.portraitImageId === selectedImage.id) {
                delete next.portraitImageId;
              }
              return next;
            });
          }}
        >
          <option value="profile">{'대표 이미지 전용'}</option>
          <option value="inline">{'본문 전용'}</option>
          <option value="both">{'대표 이미지와 본문'}</option>
        </select>
      </label>

      <div className="studio-asset-visual-section">
        <div className="studio-asset-visual-grid">
          <label>
            <span>{'역할'}</span>
            <select
              aria-label="에셋 역할"
              disabled={disabled}
              value={selectedAsset?.role ?? ''}
              onChange={(event) => {
                const nextRole = event.target.value as NativeVisualRole | '';
                onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => {
                  if (!nextRole) {
                    const withoutRole: NativeVisualAsset = {
                      ...current,
                      role: selectedRoleInfo.inferredRole,
                    };
                    return hasAssetExtraMeta(withoutRole) ? withoutRole : null;
                  }
                  return { ...current, role: nextRole };
                });
              }}
            >
              <option value="">
                {`자동 추론 (${VISUAL_ROLE_LABELS[selectedRoleInfo.inferredRole]})`}
              </option>
              {NATIVE_VISUAL_ROLES.map((role) => (
                <option key={role} value={role}>
                  {VISUAL_ROLE_LABELS[role]}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>{'사용 방식'}</span>
            <select
              aria-label="에셋 사용 방식"
              disabled={disabled}
              value={selectedAsset?.use ?? ''}
              onChange={(event) => {
                const nextUse = event.target.value as NativeVisualUse | '';
                onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => {
                  const next = { ...current };
                  if (nextUse) next.use = nextUse;
                  else delete next.use;
                  return next;
                });
              }}
            >
              <option value="">{'기본 (자동)'}</option>
              {NATIVE_VISUAL_USES.map((use) => (
                <option key={use} value={use}>
                  {VISUAL_USE_LABELS[use]}
                </option>
              ))}
            </select>
          </label>
        </div>

        <details
          className="native-advanced studio-disclosure studio-asset-advanced"
          data-testid="asset-visual-advanced"
        >
          <summary>
            <span>{'비주얼 상세 설정'}</span>
            {advancedMetaSummary && (
              <span className="studio-summary-meta">{advancedMetaSummary}</span>
            )}
          </summary>
          <div className="entity-disclosure-body">
            {activeEntities.length > 0 && (
              <label>
                <span>{'인물 연결'}</span>
                <select
                  aria-label="인물 연결"
                  disabled={disabled}
                  value={selectedAsset?.entityId ?? ''}
                  onChange={(event) => {
                    const entityId = event.target.value;
                    onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => {
                      const next = { ...current };
                      if (entityId) next.entityId = entityId;
                      else delete next.entityId;
                      return next;
                    });
                  }}
                >
                  <option value="">{'연결 안 함'}</option>
                  {(characters.length > 0 ? characters : activeEntities).map((entity) => (
                    <option key={entity.id} value={entity.id}>
                      {entity.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {locations.length > 0 &&
              (selectedRoleInfo.role === 'background' || Boolean(selectedAsset?.locationId)) && (
                <label>
                  <span>{'장소 연결'}</span>
                  <select
                    aria-label="장소 연결"
                    disabled={disabled}
                    value={selectedAsset?.locationId ?? ''}
                    onChange={(event) => {
                      const locationId = event.target.value;
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => {
                          const next = { ...current };
                          if (locationId) next.locationId = locationId;
                          else delete next.locationId;
                          return next;
                        }
                      );
                    }}
                  >
                    <option value="">{'연결 안 함'}</option>
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

            <div className="studio-asset-visual-grid">
              <label>
                <span>{'의상 ID'}</span>
                <input
                  type="text"
                  aria-label="의상 ID"
                  maxLength={64}
                  spellCheck={false}
                  list={linkedEntityOutfits.length > 0 ? outfitListId : undefined}
                  disabled={disabled}
                  placeholder="예: school, home"
                  value={outfitDraft}
                  onChange={(event) => {
                    const raw = event.target.value;
                    setOutfitDraft(raw);
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      setOutfitError(null);
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => {
                          const next = { ...current };
                          delete next.outfitId;
                          return next;
                        }
                      );
                      return;
                    }
                    if (!SAFE_OUTFIT_ID_RE.test(trimmed)) {
                      setOutfitError('영문, 숫자, 하이픈, 밑줄만 사용할 수 있어요.');
                      return;
                    }
                    setOutfitError(null);
                    onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => ({
                      ...current,
                      outfitId: trimmed,
                    }));
                  }}
                />
                {linkedEntityOutfits.length > 0 && (
                  <datalist id={outfitListId}>
                    {linkedEntityOutfits.map((outfit) => (
                      <option key={outfit.id} value={outfit.id}>
                        {outfit.name}
                      </option>
                    ))}
                  </datalist>
                )}
                {outfitError && (
                  <span className="error" role="alert">
                    {outfitError}
                  </span>
                )}
              </label>

              <label>
                <span>{'표정'}</span>
                <input
                  type="text"
                  aria-label="표정"
                  maxLength={80}
                  disabled={disabled}
                  placeholder="예: smile, blush"
                  value={selectedAsset?.expression ?? ''}
                  onChange={(event) => {
                    const nextExpr = event.target.value;
                    onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => {
                      const next = { ...current };
                      if (nextExpr.trim()) next.expression = nextExpr;
                      else delete next.expression;
                      return next;
                    });
                  }}
                  onBlur={(event) => {
                    const trimmed = event.target.value.trim();
                    if (trimmed && trimmed !== event.target.value) {
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => ({ ...current, expression: trimmed })
                      );
                    }
                  }}
                />
              </label>
            </div>

            <label>
              <span>{'대체 텍스트 (alt)'}</span>
              <input
                type="text"
                aria-label="대체 텍스트"
                maxLength={300}
                disabled={disabled}
                placeholder="장면 설명이나 접근성 안내"
                value={selectedAsset?.alt ?? ''}
                onChange={(event) => {
                  const nextAlt = event.target.value;
                  onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => {
                    const next = { ...current };
                    if (nextAlt.trim()) next.alt = nextAlt;
                    else delete next.alt;
                    return next;
                  });
                }}
                onBlur={(event) => {
                  const trimmed = event.target.value.trim();
                  if (trimmed && trimmed !== event.target.value) {
                    onUpdateVisuals(selectedImage.id, selectedRoleInfo.inferredRole, (current) => ({
                      ...current,
                      alt: trimmed,
                    }));
                  }
                }}
              />
            </label>

            <div className="studio-sub-group">
              <label>
                <span>{'공개 조건'}</span>
                <select
                  aria-label="에셋 공개 조건"
                  disabled={disabled}
                  value={selectedVisibilityKind}
                  onChange={(event) => {
                    const kind = event.target.value as VisibilityRule['kind'];
                    setVisibilityHint(null);
                    if (kind === 'public') {
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => {
                          const next = { ...current };
                          delete next.visibility;
                          return next;
                        }
                      );
                      return;
                    }
                    if (kind === 'author-only') {
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => ({
                          ...current,
                          visibility: { kind: 'author-only' },
                        })
                      );
                      return;
                    }
                    if (kind === 'known-by') {
                      const fallbackId =
                        selectedAsset?.entityId ?? characters[0]?.id ?? activeEntities[0]?.id;
                      if (!fallbackId) {
                        setVisibilityHint(
                          '인물과 세계 탭에서 먼저 인물을 추가한 뒤 지정할 수 있어요.'
                        );
                        return;
                      }
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => ({
                          ...current,
                          visibility: { kind: 'known-by', entityIds: [fallbackId] },
                        })
                      );
                      return;
                    }
                    if (kind === 'requires-secret') {
                      const firstSecretId = epistemics[0]?.id;
                      if (!firstSecretId) {
                        setVisibilityHint(
                          '인물과 세계 탭의 비밀과 인식에서 먼저 비밀을 추가해 주세요.'
                        );
                        return;
                      }
                      onUpdateVisuals(
                        selectedImage.id,
                        selectedRoleInfo.inferredRole,
                        (current) => ({
                          ...current,
                          visibility: { kind: 'requires-secret', secretId: firstSecretId },
                        })
                      );
                    }
                  }}
                >
                  {(['public', 'known-by', 'requires-secret', 'author-only'] as const).map(
                    (kind) => (
                      <option key={kind} value={kind}>
                        {VISIBILITY_KIND_LABELS[kind]}
                      </option>
                    )
                  )}
                </select>
              </label>

              {visibilityHint && (
                <p className="entity-helper-text" role="status">
                  {visibilityHint}
                </p>
              )}

              {selectedAsset?.visibility?.kind === 'known-by' &&
                (characters.length > 0 || activeEntities.length > 0) && (
                  <div className="native-chip-picker" role="group" aria-label="인지 인물">
                    {(characters.length > 0 ? characters : activeEntities).map((entity) => {
                      const activeIds =
                        selectedAsset.visibility?.kind === 'known-by'
                          ? selectedAsset.visibility.entityIds
                          : [];
                      const active = activeIds.includes(entity.id);
                      return (
                        <Chip
                          key={entity.id}
                          aria-pressed={active}
                          disabled={disabled}
                          onClick={() => {
                            const nextIds = toggleId(activeIds, entity.id);
                            if (nextIds.length === 0) {
                              setVisibilityHint(
                                '특정 인물만 공개 조건에는 최소 1명의 인물이 필요해요.'
                              );
                              return;
                            }
                            setVisibilityHint(null);
                            onUpdateVisuals(
                              selectedImage.id,
                              selectedRoleInfo.inferredRole,
                              (current) => ({
                                ...current,
                                visibility: { kind: 'known-by', entityIds: nextIds },
                              })
                            );
                          }}
                        >
                          {entity.name}
                        </Chip>
                      );
                    })}
                  </div>
                )}

              {selectedAsset?.visibility?.kind === 'requires-secret' &&
                (epistemics.length > 0 ? (
                  <label>
                    <span>{'연동 비밀'}</span>
                    <select
                      aria-label="에셋 연동 비밀"
                      disabled={disabled}
                      value={selectedAsset.visibility.secretId}
                      onChange={(event) => {
                        const secretId = event.target.value;
                        onUpdateVisuals(
                          selectedImage.id,
                          selectedRoleInfo.inferredRole,
                          (current) => ({
                            ...current,
                            visibility: { kind: 'requires-secret', secretId },
                          })
                        );
                      }}
                    >
                      {epistemics.map((ep) => (
                        <option key={ep.id} value={ep.id}>
                          {ep.title}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p className="entity-helper-text">
                    {`연동된 비밀 ID: ${selectedAsset.visibility.secretId}`}
                  </p>
                ))}
            </div>
          </div>
        </details>
      </div>

      <div className="studio-asset-inspector-actions">
        {work.portraitImageId === selectedImage.id ? (
          <Badge tone="accent">{'대표 이미지'}</Badge>
        ) : (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() => onSetPortrait(selectedImage.id)}
          >
            {'대표로 지정'}
          </button>
        )}
        <button
          type="button"
          className="ghost"
          disabled={disabled}
          onClick={() => onDelete(selectedImage.id)}
        >
          <DeleteIcon size={16} aria-hidden="true" />
          {'삭제'}
        </button>
      </div>
    </aside>
  );
}
