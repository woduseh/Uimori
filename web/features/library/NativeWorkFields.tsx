import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import type { NativeWork } from '../../../core/native-work.js';
import { PACKAGE_IMAGE_MIMES } from '../../../core/package-images.js';
import { NATIVE_WORK_FORMAT } from '../../../core/product.js';
import type { NativeWorkContentEditModel } from '../../../core/resource-editing.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Chip } from '../../ui/Chip.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CloseIcon, EditIcon, FolderIcon, UploadIcon } from '../../ui/ui-icons.js';
import { TranslationGuideEditor } from '../story/TranslationGuideEditor.js';
import { ContentAvatar } from './ContentAvatar.js';
import { StudioPanel } from './EditorStudio.js';
import { LinkedModulesEditor } from './LinkedModulesEditor.js';
import { NativeWorkAssetsPanel } from './NativeWorkAssetsPanel.js';
import { NativeWorkControlsEditor } from './NativeWorkControlsEditor.js';
import { NativeWorkDocumentsPanel } from './NativeWorkDocumentsPanel.js';
import { NativeWorkOpeningsPanel } from './NativeWorkOpeningsPanel.js';
import { NativeWorkPolicySection } from './NativeWorkPolicySection.js';
import { NativeWorkPresentationEditor } from './NativeWorkPresentationEditor.js';
import { NativeWorkViewsMediaPanel } from './NativeWorkViewsMediaPanel.js';
import { maxPackageImages, uploadPackageImage } from './package-image-upload.js';
import './native-editor.css';
import './narrative-studio.css';
import './studio-redesign.css';

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

function NativeWorkPortraitEditor({
  contentId,
  revision,
  title,
  work,
  disabled,
  onChangeWork,
  onBusyChange,
  children,
}: {
  contentId: string;
  revision: number;
  title: string;
  work: NativeWork;
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
  onBusyChange: (busy: boolean) => void;
  children?: ReactNode;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function uploadPortrait(file: File) {
    if (disabled || uploadRef.current) return;
    if (work.images.length >= maxPackageImages) {
      setError('작품 하나에 이미지를 더 추가할 수 없어요.');
      return;
    }
    const controller = new AbortController();
    uploadRef.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    onBusyChange(true);
    try {
      const image = await uploadPackageImage(file, controller.signal, 'profile');
      if (controller.signal.aborted) return;
      onChangeWork((current) => ({
        ...current,
        images: [...current.images, image],
        portraitImageId: image.id,
      }));
      setNotice('대표 이미지로 추가했어요.');
    } catch (caught) {
      if (!controller.signal.aborted) setError(toUiMessage(caught, '업로드하지 못했어요.'));
    } finally {
      uploadRef.current = null;
      setBusy(false);
      onBusyChange(false);
    }
  }

  return (
    <section className="package-portrait-editor" aria-label="대표 이미지 설정">
      <div className="package-portrait-media">
        <ContentAvatar
          className="package-portrait-avatar"
          content={{
            format: NATIVE_WORK_FORMAT,
            id: contentId,
            revision,
            title,
            description: '',
            kind: 'bot',
            work,
          }}
        />
        <ActionMenu
          label="대표 이미지 변경"
          icon={EditIcon}
          align="start"
          className="package-portrait-menu"
        >
          <div className="action-menu-group">
            <button
              type="button"
              disabled={disabled || busy}
              onClick={() => fileInput.current?.click()}
            >
              <UploadIcon size={18} aria-hidden="true" />
              {'이미지 업로드'}
            </button>
            {work.portraitImageId && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => {
                  onChangeWork((current) => {
                    const next = { ...current };
                    delete next.portraitImageId;
                    return next;
                  });
                  setNotice('대표 지정을 해제했어요.');
                }}
              >
                <CloseIcon size={18} aria-hidden="true" />
                {'대표 이미지 해제'}
              </button>
            )}
          </div>
        </ActionMenu>
      </div>
      <div className="package-portrait-identity">{children}</div>
      <input
        ref={fileInput}
        type="file"
        hidden
        accept={PACKAGE_IMAGE_MIMES.join(',')}
        aria-label="대표 이미지 업로드"
        disabled={disabled || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void uploadPortrait(file);
        }}
      />
      {(busy || notice || error) && (
        <div className="package-portrait-status">
          {busy && <LoadingState presentation="inline" label="대표 이미지를 업로드하고 있어요…" />}
          {notice && <NoticeBanner>{notice}</NoticeBanner>}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        </div>
      )}
    </section>
  );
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
  overview?: ReactNode;
}) {
  const descId = useId();
  const premiseId = useId();
  const worldId = useId();

  const work = value.work;
  const policy = work.defaultPolicy;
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
                placeholder="서재 목록에 표시할 짧은 소개를 적어 보세요."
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
                placeholder="이야기가 시작되는 상황, 중심 갈등, 분위기를 자유롭게 적어 보세요."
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
                placeholder="배경, 시대상, 규칙 등 작품 전체의 전제를 자유로운 글로 정리해 보세요."
                value={work.worldMd}
                onChange={(event) =>
                  updateWork((current) => ({ ...current, worldMd: event.target.value }))
                }
              />
            </div>
          </div>

          <aside className="studio-dossier-rail" aria-label="작품 개요와 설정">
            <div className="studio-dossier-identity">
              <NativeWorkPortraitEditor
                contentId={saved?.id ?? 'new-work'}
                revision={saved?.revision ?? 1}
                title={value.title}
                work={work}
                disabled={disabled}
                onChangeWork={updateWork}
                onBusyChange={onPortraitBusy}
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
              </NativeWorkPortraitEditor>
            </div>

            <NativeWorkPolicySection
              compact
              policy={policy}
              characters={characters}
              policyInheritance={work.policyInheritance}
              onChangeInheritance={(updater) =>
                updateWork((current) => {
                  const nextInheritance = updater(current.policyInheritance ?? {});
                  const next: NativeWork = { ...current };
                  if (Object.values(nextInheritance).some(Boolean)) {
                    next.policyInheritance = nextInheritance;
                  } else {
                    delete next.policyInheritance;
                  }
                  return next;
                })
              }
              onChangePolicy={(updater) =>
                updateWork((current) => ({
                  ...current,
                  defaultPolicy: updater(current.defaultPolicy),
                }))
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

      <StudioPanel section="assets">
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
