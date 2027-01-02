import { useId, useMemo } from 'react';
import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import type { NativeWork } from '../../../core/native-work.js';
import { NATIVE_WORK_FORMAT } from '../../../core/product.js';
import type { NativeWorkContentEditModel } from '../../../core/resource-editing.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { FolderIcon } from '../../ui/ui-icons.js';
import { TranslationGuideEditor } from '../story/TranslationGuideEditor.js';
import { StudioPanel } from './EditorStudio.js';
import { LinkedModulesEditor } from './LinkedModulesEditor.js';
import { NativeWorkAssetsPanel } from './NativeWorkAssetsPanel.js';
import { NativeWorkControlsEditor } from './NativeWorkControlsEditor.js';
import { NativeWorkDocumentsPanel } from './NativeWorkDocumentsPanel.js';
import { NativeWorkOpeningsPanel } from './NativeWorkOpeningsPanel.js';
import { NativeWorkPolicySection } from './NativeWorkPolicySection.js';
import { NativeWorkPresentationEditor } from './NativeWorkPresentationEditor.js';
import { NativeWorkViewsMediaPanel } from './NativeWorkViewsMediaPanel.js';
import { GenericPortraitEditor } from './PackagePortraitEditor.js';
import { buildNativeDocumentsExcerpt } from './native-content-subeditors.js';
import './native-editor.css';
import './narrative-studio.css';
import './studio-redesign.css';

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

export function NativeWorkFields({
  saved,
  value,
  entities,
  epistemics = [],
  narrativeCount,
  folder,
  disabled,
  onChange,
  onPortraitBusy,
}: {
  saved: { id: string; revision: number } | null;
  value: NativeWorkContentEditModel;
  entities: readonly NarrativeEntity[];
  epistemics?: readonly NarrativeEpistemic[];
  narrativeCount?: number;
  folder?: string;
  disabled: boolean;
  onChange: (updater: (current: NativeWorkContentEditModel) => NativeWorkContentEditModel) => void;
  onPortraitBusy: (busy: boolean) => void;
}) {
  const descId = useId();
  const premiseId = useId();
  const worldId = useId();

  const work = value.work;
  const activeEntities = useMemo(() => entities.filter((e) => !e.archived), [entities]);
  const characters = useMemo(
    () => activeEntities.filter((e) => e.kind === 'character'),
    [activeEntities]
  );
  const locations = useMemo(
    () => activeEntities.filter((e) => e.kind === 'location'),
    [activeEntities]
  );
  const resolvedNarrativeCount = narrativeCount ?? activeEntities.length;
  const translationTermsCount = work.extraTranslationTerms?.length ?? 0;
  const hasTranslationInstructions = Boolean(work.translationInstructionsMd?.trim());
  const castSummary = useMemo(() => {
    const parts: string[] = [];
    if (work.protagonistIds.length > 0)
      parts.push(`주연 ${formatNumber(work.protagonistIds.length)}`);
    if (work.defaultCastIds.length > 0)
      parts.push(`등장 ${formatNumber(work.defaultCastIds.length)}`);
    if (work.defaultLocationId) parts.push('장소 지정');
    return parts.length > 0 ? parts.join(' / ') : '미지정';
  }, [work.protagonistIds.length, work.defaultCastIds.length, work.defaultLocationId]);
  const translationSummary = useMemo(() => {
    const parts: string[] = [];
    if (hasTranslationInstructions) parts.push('지침');
    if (translationTermsCount > 0) parts.push(`표기 ${formatNumber(translationTermsCount)}개`);
    return parts.length > 0 ? parts.join(' / ') : '미설정';
  }, [hasTranslationInstructions, translationTermsCount]);
  const linkedModulesCount = work.modules?.length ?? 0;
  const linkedModulesSummary =
    linkedModulesCount > 0 ? `${formatNumber(linkedModulesCount)}개` : '미설정';

  const updateWork = (updater: (current: NativeWork) => NativeWork) => {
    onChange((current) => ({ ...current, work: updater(current.work) }));
  };

  return (
    <div className="native-editor">
      <StudioPanel section="basic">
        <div className="native-section-body studio-wide-canvas studio-basic-desk">
          <div className="studio-writing-sheet">
            <div className="studio-prose-block">
              <div className="studio-field-head">
                <label htmlFor={descId} className="studio-field-label">
                  {'한 줄 소개'}
                </label>
                <span className="studio-char-count" aria-hidden="true">
                  {`${formatNumber(value.description.length)} / 500`}
                </span>
              </div>
              <input
                id={descId}
                type="text"
                maxLength={500}
                placeholder="서재에 표시할 짧은 소개"
                value={value.description}
                onChange={(event) =>
                  onChange((current) => ({ ...current, description: event.target.value }))
                }
              />
            </div>

            <div className="studio-prose-block studio-prose-divider">
              <div className="studio-field-head">
                <label htmlFor={premiseId} className="studio-field-label">
                  {'작품의 출발점'}
                </label>
                <span className="studio-char-count" aria-hidden="true">
                  {`${formatNumber(work.premiseMd.length)}자`}
                </span>
              </div>
              <textarea
                id={premiseId}
                className="studio-prose-area"
                rows={6}
                placeholder="시작 상황이나 중심 갈등"
                value={work.premiseMd}
                onChange={(event) =>
                  updateWork((current) => ({ ...current, premiseMd: event.target.value }))
                }
              />
            </div>

            <div className="studio-prose-block studio-prose-divider">
              <div className="studio-field-head">
                <label htmlFor={worldId} className="studio-field-label">
                  {'세계관'}
                </label>
                <span className="studio-char-count" aria-hidden="true">
                  {`${formatNumber(work.worldMd.length)}자`}
                </span>
              </div>
              <textarea
                id={worldId}
                className="studio-prose-area studio-prose-area-tall"
                rows={8}
                placeholder="배경, 시대상, 세계의 규칙"
                value={work.worldMd}
                onChange={(event) =>
                  updateWork((current) => ({ ...current, worldMd: event.target.value }))
                }
              />
            </div>
          </div>

          <aside className="studio-dossier-rail" aria-label="작품 개요와 설정">
            <div className="studio-dossier-identity">
              <GenericPortraitEditor
                scope={`${saved?.id ?? 'new-work'}@${saved?.revision ?? 1}`}
                previewContent={{
                  format: NATIVE_WORK_FORMAT,
                  id: saved?.id ?? 'new-work',
                  revision: saved?.revision ?? 1,
                  title: value.title,
                  description: '',
                  kind: 'bot',
                  work,
                }}
                images={work.images}
                portraitImageId={work.portraitImageId}
                disabled={disabled}
                onDirtyChange={onPortraitBusy}
                onAddPortrait={(image) =>
                  updateWork((current) => ({
                    ...current,
                    images: [...current.images, image],
                    portraitImageId: image.id,
                  }))
                }
                onSelectPortrait={(imageId) => {
                  let widenedUse = false;
                  updateWork((current) => ({
                    ...current,
                    images: current.images.map((img) => {
                      if (img.id === imageId && img.allowedUse === 'inline') {
                        widenedUse = true;
                        return { ...img, allowedUse: 'both' };
                      }
                      return img;
                    }),
                    portraitImageId: imageId,
                  }));
                  return { widenedUse };
                }}
                onClearPortrait={() =>
                  updateWork((current) => {
                    const next = { ...current };
                    delete next.portraitImageId;
                    return next;
                  })
                }
              >
                <div className="studio-dossier-meta">
                  {folder && (
                    <span className="studio-dossier-folder">
                      <FolderIcon size={14} aria-hidden="true" />
                      <span>{folder}</span>
                    </span>
                  )}
                  <dl className="studio-stat-grid">
                    <div className="studio-stat-cell">
                      <dt>{'인물과 세계'}</dt>
                      <dd>{formatNumber(resolvedNarrativeCount)}</dd>
                    </div>
                    <div className="studio-stat-cell">
                      <dt>{'첫 장면'}</dt>
                      <dd>{formatNumber(work.openings.length)}</dd>
                    </div>
                    {(work.documents?.length ?? 0) > 0 && (
                      <div className="studio-stat-cell">
                        <dt>{'참고 문서'}</dt>
                        <dd>{formatNumber(work.documents?.length ?? 0)}</dd>
                      </div>
                    )}
                    <div className="studio-stat-cell">
                      <dt>{'작품 옵션'}</dt>
                      <dd>{formatNumber(work.controls?.length ?? 0)}</dd>
                    </div>
                    <div className="studio-stat-cell">
                      <dt>{'에셋'}</dt>
                      <dd>{formatNumber(work.images.length)}</dd>
                    </div>
                  </dl>
                </div>
              </GenericPortraitEditor>
            </div>

            <NativeWorkPolicySection
              policy={work.policy}
              characters={characters}
              onChange={(policy) =>
                updateWork((current) => {
                  const next = { ...current };
                  if (policy) next.policy = policy;
                  else delete next.policy;
                  return next;
                })
              }
            />

            <div className="studio-dossier-disclosures">
              {(activeEntities.length > 0 ||
                work.protagonistIds.length > 0 ||
                work.defaultCastIds.length > 0 ||
                Boolean(work.defaultLocationId)) && (
                <details className="native-advanced studio-disclosure">
                  <summary>
                    <span>{'기본 주연과 장소'}</span>
                    <span className="studio-summary-meta">{castSummary}</span>
                  </summary>
                  <div className="entity-disclosure-body">
                    {(characters.length > 0 ||
                      work.protagonistIds.length > 0 ||
                      work.defaultCastIds.length > 0) && (
                      <>
                        <div className="studio-sub-group">
                          <span className="entity-helper-text">{'주연 인물'}</span>
                          <div className="native-chip-picker">
                            {[
                              ...characters,
                              ...work.protagonistIds
                                .filter((id) => !characters.some((e) => e.id === id))
                                .map((id) => ({
                                  id,
                                  name: `${entities.find((e) => e.id === id)?.name ?? id} (해제 가능)`,
                                })),
                            ].map((entity) => {
                              const active = work.protagonistIds.includes(entity.id);
                              return (
                                <Chip
                                  key={entity.id}
                                  aria-pressed={active}
                                  onClick={() =>
                                    updateWork((current) => ({
                                      ...current,
                                      protagonistIds: toggleId(current.protagonistIds, entity.id),
                                    }))
                                  }
                                >
                                  {entity.name}
                                </Chip>
                              );
                            })}
                          </div>
                        </div>
                        <div className="studio-sub-group">
                          <span className="entity-helper-text">{'기본 등장 인물'}</span>
                          <div className="native-chip-picker">
                            {[
                              ...characters,
                              ...work.defaultCastIds
                                .filter((id) => !characters.some((e) => e.id === id))
                                .map((id) => ({
                                  id,
                                  name: `${entities.find((e) => e.id === id)?.name ?? id} (해제 가능)`,
                                })),
                            ].map((entity) => {
                              const active = work.defaultCastIds.includes(entity.id);
                              return (
                                <Chip
                                  key={entity.id}
                                  aria-pressed={active}
                                  onClick={() =>
                                    updateWork((current) => ({
                                      ...current,
                                      defaultCastIds: toggleId(current.defaultCastIds, entity.id),
                                    }))
                                  }
                                >
                                  {entity.name}
                                </Chip>
                              );
                            })}
                          </div>
                        </div>
                      </>
                    )}
                    {(locations.length > 0 || Boolean(work.defaultLocationId)) && (
                      <label>
                        <span>{'기본 장소'}</span>
                        <select
                          value={work.defaultLocationId ?? ''}
                          onChange={(event) => {
                            const nextLocation = event.target.value;
                            updateWork((current) => {
                              const next = { ...current };
                              if (nextLocation) next.defaultLocationId = nextLocation;
                              else delete next.defaultLocationId;
                              return next;
                            });
                          }}
                        >
                          <option value="">{'지정 안 함'}</option>
                          {work.defaultLocationId &&
                            !locations.some((entity) => entity.id === work.defaultLocationId) && (
                              <option value={work.defaultLocationId}>
                                {`${entities.find((e) => e.id === work.defaultLocationId)?.name ?? work.defaultLocationId} (보관 또는 누락)`}
                              </option>
                            )}
                          {locations.map((entity) => (
                            <option key={entity.id} value={entity.id}>
                              {entity.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                </details>
              )}

              <details
                className="native-advanced studio-disclosure"
                data-testid="native-work-modules-disclosure"
              >
                <summary>
                  <span>{'연결 모듈'}</span>
                  <span className="studio-summary-meta">{linkedModulesSummary}</span>
                </summary>
                <div className="entity-disclosure-body">
                  <LinkedModulesEditor
                    compact
                    selfId={saved?.id}
                    modules={work.modules ?? []}
                    disabled={disabled}
                    onChange={(nextModules) =>
                      updateWork((current) => {
                        const next: NativeWork = { ...current };
                        if (nextModules.length > 0) next.modules = nextModules;
                        else delete next.modules;
                        return next;
                      })
                    }
                  />
                </div>
              </details>

              <details
                className="native-advanced studio-disclosure"
                data-testid="native-work-translation-disclosure"
              >
                <summary>
                  <span>{'번역 지침'}</span>
                  <span className="studio-summary-meta">{translationSummary}</span>
                </summary>
                <div className="entity-disclosure-body">
                  <p className="entity-helper-text">
                    {
                      '작품 전체의 번역 문체 지침과 인물 외 고유명사 표기를 함께 관리해요. 인물별 번역 투영과 자동으로 합쳐져요.'
                    }
                  </p>
                  <TranslationGuideEditor
                    value={{
                      instructions: work.translationInstructionsMd ?? '',
                      terms: work.extraTranslationTerms ?? [],
                    }}
                    generateContext={{
                      kind: 'bot',
                      title: value.title,
                      description: work.premiseMd,
                      personality: '',
                      scenario: work.worldMd,
                      firstMessage: work.openings[0]?.textMd ?? '',
                      loreExcerpt: buildNativeDocumentsExcerpt(
                        (work.documents ?? []).map((doc) => ({
                          id: doc.id,
                          title: doc.title,
                          textMd: doc.textMd,
                          mode: doc.mode === 'canon' ? 'always' : 'on-demand',
                          enabled: true,
                        }))
                      ),
                    }}
                    onChange={(guide) =>
                      updateWork((current) => {
                        const next: NativeWork = { ...current };
                        if (guide.instructions) next.translationInstructionsMd = guide.instructions;
                        else delete next.translationInstructionsMd;
                        if (guide.terms.length) next.extraTranslationTerms = guide.terms;
                        else delete next.extraTranslationTerms;
                        return next;
                      })
                    }
                  />
                </div>
              </details>
            </div>
          </aside>
        </div>
      </StudioPanel>

      <StudioPanel section="documents">
        <NativeWorkDocumentsPanel
          work={work}
          entities={entities}
          epistemics={epistemics}
          disabled={disabled}
          onChangeWork={updateWork}
        />
      </StudioPanel>

      <StudioPanel section="openings">
        <NativeWorkOpeningsPanel
          saved={saved}
          title={value.title}
          description={value.description}
          work={work}
          activeEntities={activeEntities}
          characters={characters}
          locations={locations}
          onChangeWork={updateWork}
        />
      </StudioPanel>

      <StudioPanel section="controls">
        <NativeWorkControlsEditor work={work} disabled={disabled} onChangeWork={updateWork} />
      </StudioPanel>

      <StudioPanel section="presentation">
        <NativeWorkPresentationEditor
          work={work}
          entities={activeEntities}
          disabled={disabled}
          onChangeWork={updateWork}
        />
      </StudioPanel>

      <StudioPanel section="views">
        <NativeWorkViewsMediaPanel work={work} disabled={disabled} onChangeWork={updateWork} />
      </StudioPanel>

      <StudioPanel section="assets" className="native-assets-panel">
        <NativeWorkAssetsPanel
          work={work}
          entities={entities}
          epistemics={epistemics}
          disabled={disabled}
          onChangeWork={updateWork}
        />
      </StudioPanel>
    </div>
  );
}
