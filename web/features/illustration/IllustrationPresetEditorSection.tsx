import { Copy, Image, Maximize, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { type RefObject, useId } from 'react';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { IllustrationDirectingMode } from '../../../core/illustration-compiler.js';
import {
  ILLUSTRATION_WORKFLOW_MAX_CHARS,
  type IllustrationPresetDefinition,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
} from '../../../core/illustration-presets.js';
import { PACKAGE_IMAGE_BANNER_WIDTH, PACKAGE_IMAGE_MIMES } from '../../../core/package-images.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  ILLUSTRATION_PRESET_STARTERS,
  presetPreviewOriginalUrl,
  presetPreviewThumbnailUrl,
} from './illustration-preset-ui.js';
import { NovelAIRenderOverridesFields, PromptSlotFields } from './PresetRenderFields.js';

export type IllustrationPresetDraft = {
  id: string | null;
  revision?: number;
  model: IllustrationPresetDefinition;
  folderId: string | null;
  initialFolderId: string | null;
  previewImageHash: string | null;
  initialPreviewImageHash: string | null;
  pendingPreviewFile?: File | null;
  needsPreviewFile?: boolean;
};

export function IllustrationPresetEditorSection({
  editorRef,
  draft,
  folders,
  dirty,
  busy,
  saving,
  conflict,
  deleted,
  workflowError,
  onClearWorkflowError,
  onPatch,
  onFolderChange,
  pendingPreviewUrl,
  onOpenPreviewPicker,
  onPickPreviewFile,
  onClearPreview,
  onInspectPreview,
  onApplyStarter,
  onSave,
  onClose,
}: {
  editorRef: RefObject<HTMLElement | null>;
  draft: IllustrationPresetDraft;
  folders: IllustrationPresetFolder[];
  dirty: boolean;
  busy: boolean;
  saving: boolean;
  conflict: boolean;
  deleted: boolean;
  workflowError: string | null;
  onClearWorkflowError: () => void;
  onPatch: (nextPatch: Partial<IllustrationPresetDefinition>) => void;
  onFolderChange: (folderId: string | null) => void;
  pendingPreviewUrl: string | null;
  onOpenPreviewPicker: () => void;
  onPickPreviewFile: (file: File) => void;
  onClearPreview: () => void;
  onInspectPreview: (imageSrc: string) => void;
  onApplyStarter: (model: IllustrationPresetDefinition) => void;
  onSave: (asCopy?: boolean) => void;
  onClose: () => void;
}) {
  const editorId = useId();
  const previewThumbSrc =
    pendingPreviewUrl ??
    presetPreviewThumbnailUrl(draft.previewImageHash, PACKAGE_IMAGE_BANNER_WIDTH);
  const previewOriginalSrc = pendingPreviewUrl ?? presetPreviewOriginalUrl(draft.previewImageHash);

  return (
    <section
      ref={editorRef}
      className="settings-group illustration-preset-editor"
      aria-label={'삽화 프리셋 편집기'}
    >
      <div className="illustration-preset-editor-heading">
        <div>
          <h4>{draft.id ? '프리셋 편집' : '새 프리셋'}</h4>
          {!conflict && !deleted && (
            <small role="status">{saving ? '저장 중…' : dirty ? '저장 전' : '저장됨'}</small>
          )}
        </div>
        <div className="illustration-preset-actions illustration-preset-editor-actions">
          {draft.id && (
            <IconButton
              label={'사본으로 저장'}
              icon={Copy}
              size={18}
              className="secondary"
              disabled={busy}
              onClick={() => onSave(true)}
            />
          )}
          <SaveButton
            type="button"
            label={'프리셋 저장'}
            aria-busy={saving}
            disabled={busy || !dirty || conflict || deleted}
            onClick={() => onSave(false)}
          />
          <IconButton label={'편집기 닫기'} icon={X} disabled={busy} onClick={onClose} />
        </div>
      </div>
      {!draft.id && (
        <div className="illustration-starter-bar" role="group" aria-label={'빠른 프리셋 템플릿'}>
          <span className="illustration-starter-label">
            <Sparkles size={14} aria-hidden="true" />
            {'빠른 시작'}
          </span>
          {ILLUSTRATION_PRESET_STARTERS.map((starter) => (
            <button
              key={starter.id}
              type="button"
              className="secondary illustration-starter-button"
              disabled={busy}
              onClick={() => onApplyStarter(starter.build())}
            >
              <span
                className="illustration-generator-dot"
                data-generator={starter.generator}
                aria-hidden="true"
              />
              {starter.label}
            </button>
          ))}
        </div>
      )}
      {(conflict || deleted) && (
        <NoticeBanner tone="error">
          {`${
            deleted
              ? '이 프리셋이 다른 곳에서 삭제됐어요.'
              : '저장된 프리셋이 다른 곳에서 바뀌었어요.'
          } 사본으로 저장하거나 편집을 닫고 최신 항목을 다시 열어 주세요.`}
        </NoticeBanner>
      )}
      <fieldset
        className="control-grid settings-group-body illustration-preset-editor-body"
        disabled={busy}
      >
        <label className="full">
          {'프리셋 이름'}{' '}
          <input
            aria-label={'삽화 프리셋 이름'}
            value={draft.model.title}
            maxLength={100}
            onChange={(event) => onPatch({ title: event.target.value })}
          />
        </label>
        <label className="full">
          {'설명 (선택)'}{' '}
          <input
            aria-label={'삽화 프리셋 설명'}
            value={draft.model.description}
            maxLength={2000}
            onChange={(event) => onPatch({ description: event.target.value })}
          />
        </label>
        <div className="full illustration-editor-preview-field">
          <span className="illustration-editor-preview-label">{'그림체 미리보기 (선택)'}</span>
          {draft.needsPreviewFile && (
            <NoticeBanner>
              {draft.previewImageHash
                ? '교체할 파일은 복구할 수 없어 기존 미리보기를 유지했어요. 교체하려면 파일을 다시 선택해 주세요.'
                : '미리보기 파일은 복구할 수 없어요. 등록하려면 파일을 다시 선택해 주세요.'}
            </NoticeBanner>
          )}
          <div className="illustration-editor-preview-row">
            {previewThumbSrc && previewOriginalSrc ? (
              <button
                type="button"
                className="illustration-editor-preview-thumb"
                aria-label={'등록할 그림체 미리보기 크게 보기'}
                onClick={() => onInspectPreview(previewOriginalSrc)}
              >
                <img src={previewThumbSrc} alt="" decoding="async" />
                <span className="illustration-preset-banner-zoom" aria-hidden="true">
                  <Maximize size={14} />
                </span>
              </button>
            ) : (
              <div className="illustration-editor-preview-empty" aria-hidden="true">
                <Image size={20} />
              </div>
            )}
            <div className="illustration-editor-preview-controls">
              <div className="illustration-editor-preview-buttons">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={onOpenPreviewPicker}
                >
                  <Image size={16} aria-hidden="true" />
                  {'삽화에서 고르기'}
                </button>
                <label className={`secondary file-picker-button${busy ? ' is-disabled' : ''}`}>
                  <Upload size={16} aria-hidden="true" />
                  {'이미지 업로드'}
                  <input
                    type="file"
                    accept={PACKAGE_IMAGE_MIMES.join(',')}
                    aria-label={'편집 중인 프리셋 미리보기 이미지 업로드'}
                    disabled={busy}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (file) onPickPreviewFile(file);
                    }}
                  />
                </label>
                {previewThumbSrc && (
                  <button
                    type="button"
                    className="secondary danger"
                    disabled={busy}
                    onClick={onClearPreview}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                    {'제거'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
        <label className="full">
          {'폴더'}
          <select
            aria-label={'삽화 프리셋 폴더'}
            value={draft.folderId ?? ''}
            onChange={(event) => onFolderChange(event.target.value || null)}
          >
            <option value="">{'미분류'}</option>
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.title}
              </option>
            ))}
          </select>
        </label>
        <label className="full">
          {'생성기'}{' '}
          <select
            aria-label={'프리셋 삽화 생성기'}
            value={draft.model.generator}
            onChange={(event) =>
              onPatch({
                generator: event.target.value as IllustrationPresetGenerator,
              })
            }
          >
            <option value="codex">{'Codex (GPT), ChatGPT 구독의 이미지 생성'}</option>
            <option value="comfyui">{'ComfyUI, 원격 PC의 API'}</option>
            <option value="novelai">{'NovelAI, Persistent API 토큰'}</option>
          </select>
        </label>
        <label className="full">
          {'기본 연출 모드'}
          <select
            aria-label={'프리셋 기본 연출 모드'}
            value={draft.model.directingMode ?? 'standard'}
            onChange={(event) => {
              const nextMode = event.target.value as IllustrationDirectingMode;
              onPatch({
                directingMode: nextMode === 'standard' ? undefined : nextMode,
              });
            }}
          >
            <option value="standard">{'표준 (Standard, 문학적 기본 구도)'}</option>
            <option value="pov">{'1인칭 시점 (POV, 페르소나 시점)'}</option>
            <option value="ensemble">{'다인물 군상 (Ensemble, 인물 분리 강조)'}</option>
            <option value="comic">{'만화와 말풍선 (Comic, 원문 대사 허용)'}</option>
          </select>
        </label>
        <label className="full">
          {'그림 지침'}{' '}
          <textarea
            aria-label={'삽화 그림 지침'}
            className="illustration-style-guidance"
            rows={8}
            maxLength={SOURCE_TEXT_MAX_CHARS}
            value={draft.model.styleGuidance}
            placeholder={'예: 차분한 색감, 부드러운 빛, 깔끔한 선화. 과도한 빛 번짐은 피해 주세요.'}
            onChange={(event) => onPatch({ styleGuidance: event.target.value })}
          />
        </label>
        <details className="full illustration-preset-disclosure">
          <summary>{'작성 예시'}</summary>
          <div className="illustration-preset-help">
            <pre>
              {
                '핵심 특징:\n- 차분한 색감\n- 부드러운 방향성 조명\n- 깔끔하고 섬세한 선화\n\n표현 방식:\n- 불투명한 재질은 뒤의 형태가 비치지 않게 한다.\n- 윤곽과 겹침을 또렷하게 표현한다.\n\n피할 표현:\n- 점처럼 깨지는 가장자리\n- 과도한 빛 번짐'
              }
            </pre>
            <p>
              <strong>{'Anima 예시:'}</strong>{' '}
            </p>
            <pre>
              {
                'ComfyUI에서 Anima용 프롬프트를 작성할 때:\n단순한 외형은 태그로, 복잡한 관계와 표현 조건은 자연어로 설명한다.\n일반 태그에는 언더스코어 대신 공백을 사용한다.'
              }
            </pre>
          </div>
        </details>
        {draft.model.generator === 'novelai' && (
          <fieldset
            className="full control-grid illustration-preset-novelai"
            aria-label={'NovelAI 설정'}
          >
            <PromptSlotFields
              generatorLabel="NovelAI"
              value={draft.model.novelai}
              prefixPlaceholder="선택 입력 (비워두면 인물과 장면 태그가 맨 앞에 옴)"
              negativePlaceholder="예: blurry, monochrome, watermark"
              onChange={(next) =>
                onPatch({
                  novelai: {
                    ...next,
                    ...(draft.model.novelai.renderOverrides
                      ? { renderOverrides: draft.model.novelai.renderOverrides }
                      : {}),
                  },
                })
              }
            />
            <NovelAIRenderOverridesFields
              value={draft.model.novelai.renderOverrides}
              onChange={(nextOverrides) =>
                onPatch({
                  novelai: {
                    ...draft.model.novelai,
                    ...(nextOverrides
                      ? { renderOverrides: nextOverrides }
                      : { renderOverrides: undefined }),
                  },
                })
              }
            />
          </fieldset>
        )}
        {(draft.model.generator === 'comfyui' || workflowError) && (
          <fieldset
            className="full control-grid illustration-preset-comfyui"
            aria-label={'ComfyUI 설정'}
          >
            <PromptSlotFields
              generatorLabel="ComfyUI"
              value={draft.model.comfyui}
              prefixPlaceholder="예: masterpiece, best quality, score_7, @artist"
              negativePlaceholder="예: worst quality, low quality, score_1, score_2, score_3"
              onChange={(next) => onPatch({ comfyui: { ...draft.model.comfyui, ...next } })}
            />
            <label className="full">
              {'워크플로 JSON (API 형식)'}{' '}
              <textarea
                aria-label={'ComfyUI 워크플로 JSON'}
                data-workflow-editor
                aria-invalid={workflowError ? true : undefined}
                aria-describedby={workflowError ? `${editorId}-workflow-error` : undefined}
                rows={10}
                maxLength={ILLUSTRATION_WORKFLOW_MAX_CHARS}
                value={draft.model.comfyui.workflow}
                placeholder={'ComfyUI에서 내보낸 API 형식 JSON'}
                onChange={(event) => {
                  onClearWorkflowError();
                  onPatch({
                    comfyui: {
                      ...draft.model.comfyui,
                      workflow: event.target.value,
                    },
                  });
                }}
              />
              {workflowError && (
                <small id={`${editorId}-workflow-error`} className="error">
                  {workflowError}
                </small>
              )}
            </label>
            <details className="full illustration-preset-disclosure">
              <summary>{'워크플로 도움말'}</summary>
              <div className="illustration-preset-help">
                <p>
                  {`기본 자리표시자: ${'{{prompt}}'}, ${'{{negative}}'}, ${'{{seed}}'}, ${'{{width}}'}, ${'{{height}}'}. Risu 호환 자리표시자(${'{{risu_prompt}}'}, ${'{{risu_neg}}'})와 보조 시드(${'{{seed_2}}'})도 그대로 사용할 수 있어요.`}
                </p>
                <p>
                  {`참고 이미지 업로드: LoadImage 노드에 ${'{{ref_character}}'}, ${'{{ref_style}}'}, ${'{{ref_outfit}}'}를 넣으면 채팅에 등록된 참고 이미지를 ComfyUI /upload/image로 자동 올려 파일명을 채워요.`}
                </p>
                <p>
                  {
                    '상대 ComfyUI에도 같은 모델, LoRA, 커스텀 노드가 필요해요. 워크플로 내용은 그대로 내보내므로 직접 넣은 비밀값이나 개인 경로가 없는지 확인해 주세요.'
                  }
                </p>
              </div>
            </details>
          </fieldset>
        )}
      </fieldset>
    </section>
  );
}
