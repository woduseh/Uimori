import { useId, useMemo, useState } from 'react';
import type {
  NarrativeEntity,
  NarrativeEpistemic,
  VisibilityRule,
} from '../../../core/narrative-entities.js';
import {
  isValidNativeWorkId,
  NATIVE_WORK_MAX_DOCUMENTS,
  type NativeDocumentMode,
  type NativeWork,
  type NativeWorkDocument,
} from '../../../core/native-work.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { FieldError, useFormFieldIds } from '../../ui/FormField.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { AddIcon, DeleteIcon, PromptIcon, SearchIcon } from '../../ui/ui-icons.js';
import { VISIBILITY_KIND_LABELS } from '../story/narrative-labels.js';

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

function nextDocumentId(existing: readonly NativeWorkDocument[]): string {
  const taken = new Set(existing.map((doc) => doc.id));
  let index = existing.length + 1;
  while (taken.has(`doc_${index}`)) index++;
  return `doc_${index}`;
}

const MODE_OPTIONS: readonly { value: NativeDocumentMode; label: string }[] = [
  { value: 'canon', label: '항상 포함' },
  { value: 'on-demand', label: '필요할 때 조회' },
];

export function NativeWorkDocumentsPanel({
  work,
  entities,
  epistemics,
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  entities: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const summaryInputId = useId();
  const visibilitySelectId = useId();
  const secretSelectId = useId();
  const tagsInputId = useId();
  const bodyInputId = useId();

  const activeEntities = useMemo(() => entities.filter((e) => !e.archived), [entities]);
  const documents = work.documents ?? [];
  const [selectedDocId, setSelectedDocId] = useState<string>(() => documents[0]?.id ?? '');
  const [search, setSearch] = useState('');
  const [idDraft, setIdDraft] = useState<{ targetId: string; text: string } | null>(null);

  const selectedDoc = documents.find((item) => item.id === selectedDocId) ?? documents[0] ?? null;
  const activeIdDraft =
    selectedDoc && idDraft && idDraft.targetId === selectedDoc.id ? idDraft.text : null;
  const trimmedDraftId = activeIdDraft?.trim() ?? '';
  const idDraftInvalid =
    activeIdDraft !== null &&
    trimmedDraftId !== selectedDoc?.id &&
    (!trimmedDraftId ||
      !isValidNativeWorkId(trimmedDraftId) ||
      documents.some((d) => d.id === trimmedDraftId));
  const titleInvalid = selectedDoc !== null && !selectedDoc.title.trim();
  const titleField = useFormFieldIds({ invalid: titleInvalid });
  const docIdField = useFormFieldIds({ invalid: idDraftInvalid });

  const filteredDocuments = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (!q) return documents;
    return documents.filter((doc) =>
      `${doc.id} ${doc.title} ${doc.summary ?? ''} ${(doc.tags ?? []).join(' ')} ${doc.textMd}`
        .toLocaleLowerCase()
        .includes(q)
    );
  }, [documents, search]);

  function addDocument() {
    if (disabled || documents.length >= NATIVE_WORK_MAX_DOCUMENTS) return;
    const id = nextDocumentId(documents);
    const created: NativeWorkDocument = {
      id,
      title: `참고 문서 ${documents.length + 1}`,
      mode: 'on-demand',
      visibility: { kind: 'public' },
      textMd: '',
    };
    onChangeWork((current) => ({
      ...current,
      documents: [...(current.documents ?? []), created],
    }));
    setSelectedDocId(id);
  }

  function updateDocument(
    targetId: string,
    updater: (doc: NativeWorkDocument) => NativeWorkDocument
  ) {
    onChangeWork((current) => ({
      ...current,
      documents: (current.documents ?? []).map((doc) => (doc.id === targetId ? updater(doc) : doc)),
    }));
  }

  function removeDocument(targetId: string) {
    const remaining = documents.filter((doc) => doc.id !== targetId);
    onChangeWork((current) => {
      const next: NativeWork = { ...current };
      const filtered = (current.documents ?? []).filter((doc) => doc.id !== targetId);
      if (filtered.length > 0) next.documents = filtered;
      else delete next.documents;
      return next;
    });
    setSelectedDocId(remaining[0]?.id ?? '');
  }

  function changeVisibilityKind(doc: NativeWorkDocument, kind: VisibilityRule['kind']) {
    let nextRule: VisibilityRule;
    if (kind === 'public') nextRule = { kind: 'public' };
    else if (kind === 'author-only') nextRule = { kind: 'author-only' };
    else if (kind === 'known-by') {
      const firstEntity = activeEntities[0]?.id;
      nextRule = { kind: 'known-by', entityIds: firstEntity ? [firstEntity] : [] };
    } else {
      const firstSecret = epistemics[0]?.id ?? '';
      nextRule = { kind: 'requires-secret', secretId: firstSecret };
    }
    updateDocument(doc.id, (current) => ({ ...current, visibility: nextRule }));
  }

  if (documents.length === 0) {
    return (
      <div className="native-section-body">
        <EmptyState
          className="native-empty"
          title="등록한 참고 문서가 없어요"
          actions={
            <button
              type="button"
              className="primary"
              disabled={disabled}
              data-testid="native-document-add-empty"
              onClick={addDocument}
            >
              <AddIcon size={18} aria-hidden="true" />
              {'참고 문서 추가'}
            </button>
          }
        >
          {
            '이 작품만의 고유 규칙, 연표, 고유 체계, 조사 기록 등을 자유로운 마크다운 문서로 작성해 보세요. 항상 포함하거나 모델이 필요할 때 도구로 조회하게 할 수 있어요.'
          }
        </EmptyState>
      </div>
    );
  }

  const effectiveMode: NativeDocumentMode = selectedDoc?.mode ?? 'on-demand';
  const effectiveVisibility: VisibilityRule = selectedDoc?.visibility ?? { kind: 'public' };
  const displayedDocId = activeIdDraft ?? selectedDoc?.id ?? '';
  const visibilityEntities =
    effectiveVisibility.kind === 'known-by'
      ? entities.filter((e) => !e.archived || effectiveVisibility.entityIds.includes(e.id))
      : activeEntities;
  const relatedEntities = entities.filter(
    (e) => !e.archived || (selectedDoc?.entityIds ?? []).includes(e.id)
  );

  return (
    <div
      className="native-editor-split studio-entity-split"
      data-testid="native-work-documents-panel"
    >
      <div className="studio-mobile-switcher" aria-label="참고 문서 전환">
        <select
          aria-label="편집할 참고 문서 선택"
          value={selectedDoc?.id ?? ''}
          onChange={(event) => setSelectedDocId(event.target.value)}
        >
          {documents.map((doc) => (
            <option key={doc.id} value={doc.id}>
              {doc.title || doc.id}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="secondary"
          disabled={disabled || documents.length >= NATIVE_WORK_MAX_DOCUMENTS}
          onClick={addDocument}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'추가'}
        </button>
      </div>

      <div className="native-item-list studio-directory-rail">
        <div className="native-list-heading">
          <strong>{'참고 문서'}</strong>
          <button
            type="button"
            className="secondary"
            disabled={disabled || documents.length >= NATIVE_WORK_MAX_DOCUMENTS}
            data-testid="native-document-add-button"
            onClick={addDocument}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'추가'}
          </button>
        </div>

        {documents.length > 4 && (
          <div className="entity-list-filters">
            <div className="studio-search-box">
              <SearchIcon size={14} aria-hidden="true" />
              <input
                type="search"
                aria-label="참고 문서 검색"
                placeholder="제목, 요약, 본문으로 찾기"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </div>
        )}

        {filteredDocuments.map((doc) => {
          const modeLabel = (doc.mode ?? 'on-demand') === 'canon' ? '항상 포함' : '필요시 조회';
          const visKind = doc.visibility?.kind ?? 'public';
          return (
            <button
              key={doc.id}
              type="button"
              className="studio-opening-row"
              aria-current={selectedDoc?.id === doc.id ? 'true' : undefined}
              onClick={() => setSelectedDocId(doc.id)}
            >
              <span className="studio-opening-thumb" aria-hidden="true">
                <PromptIcon size={14} />
              </span>
              <span className="studio-opening-row-body">
                <span className="native-opening-row-head">
                  <strong className="studio-opening-row-title">{doc.title || doc.id}</strong>
                  <span className="studio-inline-tag">{modeLabel}</span>
                </span>
                <small className="studio-opening-excerpt">
                  {doc.summary?.trim()
                    ? doc.summary.trim()
                    : visKind !== 'public'
                      ? VISIBILITY_KIND_LABELS[visKind]
                      : doc.textMd.trim()
                        ? `${doc.textMd.trim().slice(0, 40)}…`
                        : '본문 비어 있음'}
                </small>
              </span>
            </button>
          );
        })}
      </div>

      {selectedDoc && (
        <div className="native-item-detail studio-detail-sheet">
          <div className="native-detail-heading studio-detail-bar">
            <h3>{selectedDoc.title || '참고 문서'}</h3>
            <button
              type="button"
              className="ghost"
              disabled={disabled}
              onClick={() => removeDocument(selectedDoc.id)}
            >
              <DeleteIcon size={16} aria-hidden="true" />
              {'삭제'}
            </button>
          </div>

          <div className="native-field-row">
            <label htmlFor={titleField.inputId}>
              <span>{'제목'}</span>
              <input
                {...titleField.controlProps}
                type="text"
                required
                maxLength={160}
                value={selectedDoc.title}
                placeholder="예: 섬의 조수 시간표와 종탑 규약"
                onChange={(event) =>
                  updateDocument(selectedDoc.id, (current) => ({
                    ...current,
                    title: event.target.value,
                  }))
                }
              />
              <FieldError id={titleField.errorId} live="polite" className="entity-helper-text">
                {titleInvalid ? '참고 문서 제목을 입력해 주세요.' : null}
              </FieldError>
            </label>
            <label htmlFor={docIdField.inputId}>
              <span>{'문서 식별자 (ID)'}</span>
              <input
                {...docIdField.controlProps}
                type="text"
                maxLength={64}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={displayedDocId}
                onBlur={() => setIdDraft(null)}
                onChange={(event) => {
                  const raw = event.target.value;
                  const nextId = raw.trim();
                  if (
                    isValidNativeWorkId(nextId) &&
                    (nextId === selectedDoc.id || !documents.some((d) => d.id === nextId))
                  ) {
                    if (nextId !== selectedDoc.id) {
                      onChangeWork((current) => ({
                        ...current,
                        documents: (current.documents ?? []).map((doc) =>
                          doc.id === selectedDoc.id ? { ...doc, id: nextId } : doc
                        ),
                      }));
                      setSelectedDocId(nextId);
                    }
                    setIdDraft(raw === nextId ? null : { targetId: nextId, text: raw });
                    return;
                  }
                  setIdDraft({ targetId: selectedDoc.id, text: raw });
                }}
              />
              <FieldError id={docIdField.errorId} live="polite" className="entity-helper-text">
                {idDraftInvalid
                  ? '영문, 숫자, 하이픈, 밑줄로 시작하는 64자 이하 고유 ID만 사용할 수 있어요.'
                  : null}
              </FieldError>
            </label>
          </div>

          <label htmlFor={summaryInputId}>
            <span>{'한 줄 요약 (색인 안내용)'}</span>
            <input
              id={summaryInputId}
              type="text"
              maxLength={400}
              value={selectedDoc.summary ?? ''}
              placeholder="모델이 언제 이 문서를 찾아 읽어야 하는지 짧게 적어 주세요."
              onChange={(event) =>
                updateDocument(selectedDoc.id, (current) => {
                  const next = { ...current };
                  if (event.target.value) next.summary = event.target.value;
                  else delete next.summary;
                  return next;
                })
              }
            />
          </label>

          <div className="studio-sub-group">
            <span className="studio-field-label">{'집필 전달 방식'}</span>
            <SegmentedControl
              label="참고 문서 전달 방식"
              value={effectiveMode}
              options={MODE_OPTIONS}
              onChange={(nextMode) =>
                updateDocument(selectedDoc.id, (current) => ({
                  ...current,
                  mode: nextMode,
                }))
              }
            />
            <small className="entity-helper-text">
              {effectiveMode === 'canon'
                ? '공개 범위가 충족되면 집필 요청 본문에 항상 포함돼요. 전체 공개 문서는 고정 프리픽스 캐시에 배치돼요.'
                : '색인에 제목과 요약만 알려 주고, 집필 모델이나 이야기 가이드가 필요할 때 도구로 전문을 조회해요.'}
            </small>
          </div>

          <div className="studio-sub-group">
            <label htmlFor={visibilitySelectId}>
              <span>{'공개 범위'}</span>
              <select
                id={visibilitySelectId}
                value={effectiveVisibility.kind}
                onChange={(event) =>
                  changeVisibilityKind(selectedDoc, event.target.value as VisibilityRule['kind'])
                }
              >
                <option value="public">{'전체 공개'}</option>
                {(activeEntities.length > 0 || effectiveVisibility.kind === 'known-by') && (
                  <option value="known-by">{'특정 인물이 아는 경우만'}</option>
                )}
                {(epistemics.length > 0 || effectiveVisibility.kind === 'requires-secret') && (
                  <option value="requires-secret">{'연동된 비밀이 해금된 경우만'}</option>
                )}
                <option value="author-only">{'작가와 에이전트 메모 전용 (모델 미전달)'}</option>
              </select>
            </label>

            {effectiveVisibility.kind === 'known-by' &&
              (visibilityEntities.length > 0 ? (
                <div className="native-chip-picker">
                  {visibilityEntities.map((entity) => {
                    const pressed = effectiveVisibility.entityIds.includes(entity.id);
                    return (
                      <Chip
                        key={entity.id}
                        aria-pressed={pressed}
                        onClick={() => {
                          const nextIds = toggleId(effectiveVisibility.entityIds, entity.id);
                          if (nextIds.length === 0) return;
                          updateDocument(selectedDoc.id, (current) => ({
                            ...current,
                            visibility: { kind: 'known-by', entityIds: nextIds },
                          }));
                        }}
                      >
                        {entity.archived ? `${entity.name} (보관됨)` : entity.name}
                      </Chip>
                    );
                  })}
                </div>
              ) : (
                <small className="entity-helper-text">
                  {
                    '선택 가능한 활성 인물이 없어요. 공개 범위를 변경하거나 인물 보관을 해제해 주세요.'
                  }
                </small>
              ))}

            {effectiveVisibility.kind === 'requires-secret' &&
              (epistemics.length > 0 ? (
                <div>
                  <label htmlFor={secretSelectId}>{'연동할 비밀'}</label>
                  <select
                    id={secretSelectId}
                    value={effectiveVisibility.secretId}
                    onChange={(event) =>
                      updateDocument(selectedDoc.id, (current) => ({
                        ...current,
                        visibility: { kind: 'requires-secret', secretId: event.target.value },
                      }))
                    }
                  >
                    {epistemics.map((secret) => (
                      <option key={secret.id} value={secret.id}>
                        {secret.title}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <small className="entity-helper-text">
                  {'연동 가능한 비밀이 없어요. 공개 범위를 변경하거나 비밀을 먼저 등록해 주세요.'}
                </small>
              ))}
          </div>

          <label htmlFor={tagsInputId}>
            <span>{'태그'}</span>
            <DelimitedListInput
              id={tagsInputId}
              placeholder="쉼표로 구분 (예: 규칙, 연표, 종탑)"
              value={selectedDoc.tags ?? []}
              onChange={(tags) =>
                updateDocument(selectedDoc.id, (current) => {
                  const next = { ...current };
                  if (tags.length > 0) next.tags = tags;
                  else delete next.tags;
                  return next;
                })
              }
            />
          </label>

          {relatedEntities.length > 0 && (
            <div className="studio-sub-group">
              <span className="entity-helper-text">{'관련 인물과 항목 연결'}</span>
              <div className="native-chip-picker">
                {relatedEntities.map((entity) => {
                  const active = (selectedDoc.entityIds ?? []).includes(entity.id);
                  return (
                    <Chip
                      key={entity.id}
                      aria-pressed={active}
                      onClick={() =>
                        updateDocument(selectedDoc.id, (current) => {
                          const nextIds = toggleId(current.entityIds ?? [], entity.id);
                          const next = { ...current };
                          if (nextIds.length > 0) next.entityIds = nextIds;
                          else delete next.entityIds;
                          return next;
                        })
                      }
                    >
                      {entity.archived ? `${entity.name} (보관됨)` : entity.name}
                    </Chip>
                  );
                })}
              </div>
            </div>
          )}

          <div className="studio-prose-block studio-prose-divider">
            <div className="studio-field-head">
              <label htmlFor={bodyInputId} className="studio-field-label">
                {'본문 (Markdown)'}
              </label>
              <span className="studio-char-count" aria-hidden="true">
                {`${formatNumber(selectedDoc.textMd.length)}자`}
              </span>
            </div>
            <textarea
              id={bodyInputId}
              className="studio-prose-area studio-prose-area-tall"
              rows={12}
              placeholder="자유로운 마크다운 형식으로 참고 설정이나 고유 규칙을 작성해 보세요."
              value={selectedDoc.textMd}
              onChange={(event) =>
                updateDocument(selectedDoc.id, (current) => ({
                  ...current,
                  textMd: event.target.value,
                }))
              }
            />
          </div>
        </div>
      )}
    </div>
  );
}
