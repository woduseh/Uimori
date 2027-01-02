import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import type { NativeWork } from '../../../core/native-work.js';
import { NATIVE_WORK_FORMAT } from '../../../core/product.js';
import type { NativeWorkContentEditModel } from '../../../core/resource-editing.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { CodeField } from '../../ui/CodeField.js';
import {
  codeFieldName,
  revealEditorTarget,
  type EditorJumpTarget,
  type EditorReveal,
} from '../../ui/code-field-reveal.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { CheckIcon, CopyIcon, FolderIcon } from '../../ui/ui-icons.js';
import { TranslationGuideEditor } from '../story/TranslationGuideEditor.js';
import { StudioPanel, useStudioCurrentSection } from './EditorStudio.js';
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
import {
  useAnchorArrival,
  type ResourceAnchor,
  type ResourceAnchorRequest,
} from './resource-anchor.js';
import { nativeWorkSectionRegistry, type NativeWorkSection } from './studio-sections.js';
import './native-editor.css';
import './narrative-studio.css';
import './studio-redesign.css';

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

let nativeJumpEpoch = 0;

function nativeAnchorSection(anchor: ResourceAnchor): NativeWorkSection {
  if (anchor.section === 'lore') return 'documents';
  const path = anchor.path ?? '';
  return nativeWorkSectionRegistry.find((entry) => entry.owns(path))?.id ?? 'basic';
}

export function NativeWorkFields({
  saved,
  value,
  entities,
  epistemics = [],
  narrativeCount,
  folder,
  disabled,
  anchor = null,
  reveal = null,
  idPrefix,
  onSelect,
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
  anchor?: ResourceAnchorRequest | null;
  reveal?: EditorReveal | null;
  idPrefix?: string;
  onSelect?: (section: NativeWorkSection) => void;
  onChange: (updater: (current: NativeWorkContentEditModel) => NativeWorkContentEditModel) => void;
  onPortraitBusy: (busy: boolean) => void;
}) {
  const descId = useId();
  const premiseId = useId();
  const worldId = useId();
  const currentSection = useStudioCurrentSection();
  const [jump, setJump] = useState<{
    section: NativeWorkSection;
    index: number | null;
    field: string | null;
    path?: string;
    epoch: number;
  } | null>(null);
  const [sourceScope, setSourceScope] = useState<'work' | 'full'>('work');
  const [copiedJson, setCopiedJson] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const arrival = useRef<AbortController | null>(null);
  const revealed = useRef(0);
  useEffect(
    () => () => {
      arrival.current?.abort();
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  function jumpTo(use: EditorJumpTarget) {
    const target = use.section as NativeWorkSection;
    onSelect?.(target);
    if (target === 'documents' || target === 'openings' || target === 'views') {
      setJump({
        section: target,
        index: use.item,
        field: use.field,
        ...(use.path ? { path: use.path } : {}),
        epoch: --nativeJumpEpoch,
      });
    }
    arrival.current?.abort();
    arrival.current = new AbortController();
    revealEditorTarget(
      () => (idPrefix ? document.getElementById(`${idPrefix}-${target}-panel`) : null),
      use,
      target === 'documents'
        ? '.native-detail-heading'
        : '.native-item-detail, .studio-writing-sheet',
      arrival.current.signal
    );
  }
  const revealTarget = useStableHandler(jumpTo);
  useEffect(() => {
    if (!reveal || revealed.current === reveal.epoch) return;
    revealed.current = reveal.epoch;
    revealTarget(reveal);
  }, [reveal, revealTarget]);

  useAnchorArrival(
    anchor,
    (target) => {
      const targetSection = nativeAnchorSection(target);
      const panel = idPrefix ? document.getElementById(`${idPrefix}-${targetSection}-panel`) : null;
      return target.index !== null ? (panel?.querySelector('.native-item-detail') ?? panel) : panel;
    },
    (target) => {
      const targetSection = nativeAnchorSection(target);
      onSelect?.(targetSection);
      if (
        target.index !== null &&
        (targetSection === 'documents' || targetSection === 'openings')
      ) {
        setJump({
          section: targetSection,
          index: target.index,
          field: null,
          epoch: --nativeJumpEpoch,
        });
      }
    }
  );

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
  const castSummary = useMemo(() => {
    const parts: string[] = [];
    if (work.protagonistIds.length > 0)
      parts.push(`주연 ${formatNumber(work.protagonistIds.length)}`);
    if (work.defaultCastIds.length > 0)
      parts.push(`등장 ${formatNumber(work.defaultCastIds.length)}`);
    if (work.defaultLocationId) parts.push('장소 지정');
    return parts.length > 0 ? parts.join(' / ') : '미지정';
  }, [work.protagonistIds.length, work.defaultCastIds.length, work.defaultLocationId]);
  const linkedModulesCount = work.modules?.length ?? 0;
  const linkedModulesSummary =
    linkedModulesCount > 0 ? `${formatNumber(linkedModulesCount)}개` : '미설정';

  const translationGenerateLoreExcerpt = useMemo(() => {
    if (currentSection !== 'translation') return '';
    const entityEntries = activeEntities.map((entity) => {
      const tr = entity.projection.translation;
      const lines = [
        entity.aliases.length ? `별칭: ${entity.aliases.join(', ')}` : '',
        tr?.sourceTerm || tr?.targetTerm
          ? `표기: ${tr.sourceTerm ?? entity.name} -> ${tr.targetTerm ?? ''}`
          : '',
        tr?.registerMd?.trim() ? `말투: ${tr.registerMd.trim()}` : '',
        entity.summaryMd.trim(),
        entity.sceneBriefMd.trim(),
      ].filter(Boolean);
      return {
        id: `entity:${entity.slug}`,
        title: `${entity.name} (${entity.kind})`,
        textMd: lines.join('\n'),
        mode: 'always' as const,
        enabled: true,
      };
    });
    const docEntries = (work.documents ?? []).map((doc) => ({
      id: doc.id,
      title: doc.title,
      textMd: doc.textMd,
      mode: doc.mode === 'canon' ? ('always' as const) : ('on-demand' as const),
      enabled: true,
    }));
    return buildNativeDocumentsExcerpt([...entityEntries, ...docEntries]);
  }, [currentSection, activeEntities, work.documents]);

  const defaultOpeningText = useMemo(() => {
    const preferred =
      typeof work.defaultOpeningId === 'string'
        ? work.openings.find((item) => item.id === work.defaultOpeningId)
        : undefined;
    return (preferred ?? work.openings[0])?.textMd ?? '';
  }, [work.defaultOpeningId, work.openings]);

  const sourceJsonText = useMemo(() => {
    if (currentSection !== 'source') return '';
    const payload =
      sourceScope === 'work'
        ? {
            format: NATIVE_WORK_FORMAT,
            title: value.title,
            description: value.description,
            work,
          }
        : {
            format: NATIVE_WORK_FORMAT,
            ...(saved ? { id: saved.id, revision: saved.revision } : {}),
            title: value.title,
            description: value.description,
            work,
            entities,
            epistemics,
          };
    return JSON.stringify(payload, null, 2);
  }, [
    currentSection,
    sourceScope,
    value.title,
    value.description,
    work,
    saved,
    entities,
    epistemics,
  ]);

  const documentsFocus =
    jump?.section === 'documents' && jump.index !== null
      ? { index: jump.index, epoch: jump.epoch }
      : null;
  const openingsFocus =
    jump?.section === 'openings' && jump.index !== null
      ? { index: jump.index, epoch: jump.epoch }
      : null;
  const viewsFocus =
    jump?.section === 'views'
      ? {
          subTab:
            jump.path?.startsWith('/work/presentation/css') ||
            jump.field === 'readerCss' ||
            jump.field === 'viewCss'
              ? ('css' as const)
              : jump.path?.startsWith('/work/scripts') || jump.field === 'source'
                ? ('scripts' as const)
                : jump.path?.startsWith('/work/fonts')
                  ? ('fonts' as const)
                  : jump.path?.startsWith('/work/audio')
                    ? ('audio' as const)
                    : ('views' as const),
          index: jump.index,
          epoch: jump.epoch,
        }
      : null;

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
              <CodeField
                id={premiseId}
                language="markdown"
                font="body"
                name={codeFieldName('basic', null, 'premiseMd')}
                aria-label="작품의 출발점"
                className="studio-prose-area"
                rows={6}
                disabled={disabled}
                placeholder="시작 상황이나 중심 갈등"
                value={work.premiseMd}
                onChange={(premiseMd) => updateWork((current) => ({ ...current, premiseMd }))}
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
              <CodeField
                id={worldId}
                language="markdown"
                font="body"
                name={codeFieldName('basic', null, 'worldMd')}
                aria-label="세계관"
                className="studio-prose-area studio-prose-area-tall"
                rows={8}
                disabled={disabled}
                placeholder="배경, 시대상, 세계의 규칙"
                value={work.worldMd}
                onChange={(worldMd) => updateWork((current) => ({ ...current, worldMd }))}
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
          focus={documentsFocus}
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
          focus={openingsFocus}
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

      <StudioPanel section="translation">
        <div
          className="native-section-body studio-wide-canvas"
          data-testid="native-work-translation-panel"
        >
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
              firstMessage: defaultOpeningText,
              loreExcerpt: translationGenerateLoreExcerpt,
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
      </StudioPanel>

      <StudioPanel section="views">
        <NativeWorkViewsMediaPanel
          work={work}
          disabled={disabled}
          focus={viewsFocus}
          onChangeWork={updateWork}
        />
      </StudioPanel>

      <StudioPanel section="assets" className="native-assets-panel">
        <NativeWorkAssetsPanel
          work={work}
          entities={entities}
          epistemics={epistemics}
          disabled={disabled}
          onBusyChange={onPortraitBusy}
          onChangeWork={updateWork}
        />
      </StudioPanel>

      <StudioPanel section="source">
        <div
          className="native-section-body studio-wide-canvas"
          data-testid="native-work-source-panel"
        >
          <div className="studio-writing-sheet">
            <div className="studio-field-head">
              <div>
                <h3 className="studio-field-label">{'네이티브 작품 JSON 소스 (읽기 전용)'}</h3>
                <p className="entity-helper-text">
                  {
                    '현재 편집 중인 작품 구조의 직렬화 결과를 확인하고 복사할 수 있어요. 편집은 각 전용 탭에서 안전하게 진행해 주세요.'
                  }
                </p>
              </div>
              <div className="form-actions">
                <SegmentedControl<'work' | 'full'>
                  label="JSON 소스 범위"
                  size="compact"
                  value={sourceScope}
                  options={[
                    { value: 'work', label: '작품 정의' },
                    { value: 'full', label: '인물과 비밀 포함' },
                  ]}
                  onChange={setSourceScope}
                />
                <button
                  type="button"
                  className="secondary"
                  data-testid="native-work-source-copy"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(sourceJsonText)
                      .then(() => {
                        setCopiedJson(true);
                        if (copyTimerRef.current !== null)
                          window.clearTimeout(copyTimerRef.current);
                        copyTimerRef.current = window.setTimeout(() => setCopiedJson(false), 1800);
                      })
                      .catch(() => {});
                  }}
                >
                  {copiedJson ? (
                    <CheckIcon size={16} aria-hidden="true" />
                  ) : (
                    <CopyIcon size={16} aria-hidden="true" />
                  )}
                  {copiedJson ? '복사됨' : 'JSON 복사'}
                </button>
              </div>
            </div>
            <pre className="studio-json-source-pre">{sourceJsonText}</pre>
          </div>
        </div>
      </StudioPanel>
    </div>
  );
}
