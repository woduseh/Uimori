import { useId, type ReactNode } from 'react';
import {
  NATIVE_MODULE_FORMAT,
  pruneNativeModuleImageId,
  type NativeModule,
} from '../../../core/native-module.js';
import {
  NATIVE_PERSONA_FORMAT,
  NATIVE_PERSONA_NOTE_MAX_CHARS,
  pruneNativePersonaImageId,
  type NativePersona,
} from '../../../core/native-persona.js';
import type { Content } from '../../../core/product.js';
import type {
  NativeModuleContentEditModel,
  NativePersonaContentEditModel,
} from '../../../core/resource-editing.js';
import {
  emptyTranslationGuide,
  hasTranslationGuideContent,
} from '../../../core/translation-guide.js';
import { formatNumber } from '../../lib/format.js';
import { IllustrationAppearanceEditor } from '../illustration/IllustrationAppearanceEditor.js';
import { TranslationGuideEditor } from '../story/TranslationGuideEditor.js';
import { StudioPanel } from './EditorStudio.js';
import { LinkedModulesEditor } from './LinkedModulesEditor.js';
import { withOptionalTextField } from './native-editor-helpers.js';
import {
  buildNativeDocumentsExcerpt,
  NativeContentDocumentsEditor,
  NativeContentImagesEditor,
  NativeContentPortraitEditor,
} from './native-content-subeditors.js';
import './native-editor.css';
import './narrative-studio.css';
import './studio-redesign.css';

export function NativePersonaFields({
  saved,
  value,
  disabled,
  overview,
  onChange,
  onPortraitBusy,
}: {
  saved: { id: string; revision: number } | null;
  value: NativePersonaContentEditModel;
  disabled: boolean;
  overview?: ReactNode;
  onChange: (
    updater: (current: NativePersonaContentEditModel) => NativePersonaContentEditModel
  ) => void;
  onPortraitBusy: (busy: boolean) => void;
}) {
  const descId = useId();
  const profileId = useId();
  const noteId = useId();
  const persona = value.persona;

  const updatePersona = (updater: (current: NativePersona) => NativePersona) => {
    onChange((current) => ({ ...current, persona: updater(current.persona) }));
  };

  const previewContent: Content = {
    format: NATIVE_PERSONA_FORMAT,
    id: saved?.id ?? 'draft-persona',
    revision: saved?.revision ?? 1,
    kind: 'persona',
    title: value.title,
    description: value.description,
    persona,
  };

  return (
    <div className="native-editor" data-testid="native-persona-editor">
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
                disabled={disabled}
                onChange={(event) =>
                  onChange((current) => ({ ...current, description: event.target.value }))
                }
              />
            </div>

            <div className="studio-prose-block studio-prose-divider">
              <div className="studio-field-head">
                <label htmlFor={profileId} className="studio-field-label">
                  {'페르소나 프로필'}
                </label>
                <span className="studio-char-count" aria-hidden="true">
                  {`${formatNumber(persona.profileMd.length)}자`}
                </span>
              </div>
              <textarea
                id={profileId}
                className="studio-prose-area"
                rows={18}
                placeholder="주인공의 성향, 배경, 말투, 외형 특징을 자유로운 마크다운으로 작성해 보세요."
                value={persona.profileMd}
                disabled={disabled}
                onChange={(event) =>
                  updatePersona((current) => ({ ...current, profileMd: event.target.value }))
                }
              />
            </div>

            <div className="studio-prose-block studio-prose-divider">
              <div className="studio-field-head">
                <label htmlFor={noteId} className="studio-field-label">
                  {'구분 메모'}
                </label>
                <span className="studio-char-count" aria-hidden="true">
                  {`${formatNumber(persona.note?.length ?? 0)} / ${formatNumber(NATIVE_PERSONA_NOTE_MAX_CHARS)}`}
                </span>
              </div>
              <textarea
                id={noteId}
                aria-describedby={`${noteId}-hint`}
                className="studio-prose-area studio-prose-area-sm"
                rows={3}
                maxLength={NATIVE_PERSONA_NOTE_MAX_CHARS}
                placeholder="동명이인이나 설정이 다른 페르소나를 구분할 단서를 적어 보세요."
                value={persona.note ?? ''}
                disabled={disabled}
                onChange={(event) => {
                  const note = event.currentTarget.value;
                  updatePersona((current) => withOptionalTextField(current, 'note', note));
                }}
              />
              <small className="muted" id={`${noteId}-hint`}>
                {
                  '집필 모델에는 보내지 않아요. 백업에 포함되며 도우미가 자료를 조회할 때 읽을 수 있어요.'
                }
              </small>
            </div>
          </div>

          <aside className="studio-side-rail">
            <NativeContentPortraitEditor
              previewContent={previewContent}
              images={persona.images}
              portraitImageId={persona.portraitImageId}
              disabled={disabled}
              onBusyChange={onPortraitBusy}
              onAddPortrait={(image) =>
                updatePersona((current) => ({
                  ...current,
                  images: [...current.images, image],
                  portraitImageId: image.id,
                }))
              }
              onSelectPortrait={(imageId) => {
                let widenedUse = false;
                updatePersona((current) => ({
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
                updatePersona((current) => {
                  const next = { ...current };
                  delete next.portraitImageId;
                  return next;
                })
              }
            >
              {overview}
            </NativeContentPortraitEditor>
            <LinkedModulesEditor
              selfId={saved?.id}
              modules={persona.modules ?? []}
              disabled={disabled}
              onChange={(nextModules) =>
                updatePersona((current) => {
                  const next: NativePersona = { ...current };
                  if (nextModules.length > 0) next.modules = nextModules;
                  else delete next.modules;
                  return next;
                })
              }
            />
          </aside>
        </div>
      </StudioPanel>

      <StudioPanel section="documents">
        <NativeContentDocumentsEditor
          documents={persona.documents ?? []}
          loreActivationMode={persona.loreActivationMode}
          emptyTitle="등록한 추가 문서가 없어요"
          emptyDescription="페르소나의 세부 과거사나 조건부 기억처럼 필요할 때만 참조할 보조 문서를 추가할 수 있어요."
          defaultNewMode="on-demand"
          disabled={disabled}
          onChange={(nextDocuments, nextMode) =>
            updatePersona((current) => {
              const next: NativePersona = { ...current };
              if (nextDocuments.length > 0) next.documents = nextDocuments;
              else delete next.documents;
              if (nextMode) next.loreActivationMode = nextMode;
              else delete next.loreActivationMode;
              return next;
            })
          }
        />
      </StudioPanel>

      <StudioPanel section="appearances" className="native-section-body">
        <IllustrationAppearanceEditor
          key={saved?.id ?? 'draft-persona'}
          images={persona.images}
          value={persona.appearanceProfiles ?? []}
          onChange={(profiles) =>
            updatePersona((current) => {
              const next: NativePersona = { ...current };
              if (profiles.length > 0) next.appearanceProfiles = profiles;
              else delete next.appearanceProfiles;
              return next;
            })
          }
        />
      </StudioPanel>

      <StudioPanel section="translation" className="native-section-body">
        <TranslationGuideEditor
          value={persona.translationGuide ?? emptyTranslationGuide()}
          generateContext={{
            kind: 'persona',
            title: value.title,
            description: persona.profileMd,
            personality: '',
            scenario: '',
            firstMessage: '',
            loreExcerpt: buildNativeDocumentsExcerpt(persona.documents ?? []),
          }}
          onChange={(guide) =>
            updatePersona((current) => {
              const next: NativePersona = { ...current };
              if (hasTranslationGuideContent(guide)) next.translationGuide = guide;
              else delete next.translationGuide;
              return next;
            })
          }
        />
      </StudioPanel>

      <StudioPanel section="assets">
        <NativeContentImagesEditor
          images={persona.images}
          portraitImageId={persona.portraitImageId}
          disabled={disabled}
          onAddImages={(added) =>
            updatePersona((current) => ({
              ...current,
              images: [...current.images, ...added],
              ...(!current.portraitImageId && added[0]?.allowedUse !== 'inline'
                ? { portraitImageId: added[0]!.id }
                : {}),
            }))
          }
          onUpdateImage={(imageId, updater) =>
            updatePersona((current) => ({
              ...current,
              images: current.images.map((img) => (img.id === imageId ? updater(img) : img)),
            }))
          }
          onSelectPortrait={(imageId) =>
            updatePersona((current) => {
              const next: NativePersona = {
                ...current,
                images: current.images.map((img) =>
                  img.id === imageId && img.allowedUse === 'inline'
                    ? { ...img, allowedUse: 'both' }
                    : img
                ),
              };
              if (imageId) next.portraitImageId = imageId;
              else delete next.portraitImageId;
              return next;
            })
          }
          onDeleteImage={(imageId) =>
            updatePersona((current) => pruneNativePersonaImageId(current, imageId))
          }
        />
      </StudioPanel>
    </div>
  );
}

export function NativeModuleFields({
  saved,
  value,
  disabled,
  overview,
  onChange,
  onPortraitBusy,
}: {
  saved: { id: string; revision: number } | null;
  value: NativeModuleContentEditModel;
  disabled: boolean;
  overview?: ReactNode;
  onChange: (
    updater: (current: NativeModuleContentEditModel) => NativeModuleContentEditModel
  ) => void;
  onPortraitBusy: (busy: boolean) => void;
}) {
  const descId = useId();
  const mod = value.module;

  const updateModule = (updater: (current: NativeModule) => NativeModule) => {
    onChange((current) => ({ ...current, module: updater(current.module) }));
  };

  const previewContent: Content = {
    format: NATIVE_MODULE_FORMAT,
    id: saved?.id ?? 'draft-module',
    revision: saved?.revision ?? 1,
    kind: 'module',
    title: value.title,
    description: value.description,
    module: mod,
  };

  return (
    <div className="native-editor" data-testid="native-module-editor">
      <StudioPanel section="documents">
        <NativeContentDocumentsEditor
          documents={mod.documents}
          loreActivationMode={mod.loreActivationMode}
          emptyTitle="등록한 모듈 문서가 없어요"
          emptyDescription="보조 세계관 설정, 인연 로어, Story UI 지침 등을 마크다운 문서로 추가해 여러 작품과 채팅에 연결해 보세요."
          defaultNewMode="always"
          disabled={disabled}
          onChange={(nextDocuments, nextMode) =>
            updateModule((current) => {
              const next: NativeModule = {
                ...current,
                documents: nextDocuments,
              };
              if (nextMode) next.loreActivationMode = nextMode;
              else delete next.loreActivationMode;
              return next;
            })
          }
        />
      </StudioPanel>

      <StudioPanel section="basic">
        <div className="native-section-body studio-wide-canvas studio-basic-desk">
          <div className="studio-writing-sheet">
            <div className="studio-prose-block">
              <div className="studio-field-head">
                <label htmlFor={descId} className="studio-field-label">
                  {'모듈 소개'}
                </label>
                <span className="studio-char-count" aria-hidden="true">
                  {`${formatNumber(value.description.length)} / 4,000`}
                </span>
              </div>
              <textarea
                id={descId}
                className="studio-prose-area"
                rows={8}
                maxLength={4000}
                placeholder="이 모듈이 담고 있는 보조 설정이나 Story UI 구성의 목적을 적어 보세요."
                value={value.description}
                disabled={disabled}
                onChange={(event) =>
                  onChange((current) => ({ ...current, description: event.target.value }))
                }
              />
            </div>
          </div>

          <aside className="studio-side-rail">
            <NativeContentPortraitEditor
              previewContent={previewContent}
              images={mod.images}
              portraitImageId={mod.portraitImageId}
              disabled={disabled}
              onBusyChange={onPortraitBusy}
              onAddPortrait={(image) =>
                updateModule((current) => ({
                  ...current,
                  images: [...current.images, image],
                  portraitImageId: image.id,
                }))
              }
              onSelectPortrait={(imageId) => {
                let widenedUse = false;
                updateModule((current) => ({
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
                updateModule((current) => {
                  const next = { ...current };
                  delete next.portraitImageId;
                  return next;
                })
              }
            >
              {overview}
            </NativeContentPortraitEditor>
            <LinkedModulesEditor
              selfId={saved?.id}
              modules={mod.modules ?? []}
              disabled={disabled}
              onChange={(nextModules) =>
                updateModule((current) => {
                  const next: NativeModule = { ...current };
                  if (nextModules.length > 0) next.modules = nextModules;
                  else delete next.modules;
                  return next;
                })
              }
            />
          </aside>
        </div>
      </StudioPanel>

      <StudioPanel section="translation" className="native-section-body">
        <TranslationGuideEditor
          value={mod.translationGuide ?? emptyTranslationGuide()}
          generateContext={{
            kind: 'module',
            title: value.title,
            description: value.description,
            personality: '',
            scenario: '',
            firstMessage: '',
            loreExcerpt: buildNativeDocumentsExcerpt(mod.documents),
          }}
          onChange={(guide) =>
            updateModule((current) => {
              const next: NativeModule = { ...current };
              if (hasTranslationGuideContent(guide)) next.translationGuide = guide;
              else delete next.translationGuide;
              return next;
            })
          }
        />
      </StudioPanel>

      <StudioPanel section="appearances" className="native-section-body">
        <IllustrationAppearanceEditor
          key={saved?.id ?? 'draft-module'}
          images={mod.images}
          value={mod.appearanceProfiles ?? []}
          onChange={(profiles) =>
            updateModule((current) => {
              const next: NativeModule = { ...current };
              if (profiles.length > 0) next.appearanceProfiles = profiles;
              else delete next.appearanceProfiles;
              return next;
            })
          }
        />
      </StudioPanel>

      <StudioPanel section="assets">
        <NativeContentImagesEditor
          images={mod.images}
          portraitImageId={mod.portraitImageId}
          disabled={disabled}
          onAddImages={(added) =>
            updateModule((current) => ({
              ...current,
              images: [...current.images, ...added],
              ...(!current.portraitImageId && added[0]?.allowedUse !== 'inline'
                ? { portraitImageId: added[0]!.id }
                : {}),
            }))
          }
          onUpdateImage={(imageId, updater) =>
            updateModule((current) => ({
              ...current,
              images: current.images.map((img) => (img.id === imageId ? updater(img) : img)),
            }))
          }
          onSelectPortrait={(imageId) =>
            updateModule((current) => {
              const next: NativeModule = {
                ...current,
                images: current.images.map((img) =>
                  img.id === imageId && img.allowedUse === 'inline'
                    ? { ...img, allowedUse: 'both' }
                    : img
                ),
              };
              if (imageId) next.portraitImageId = imageId;
              else delete next.portraitImageId;
              return next;
            })
          }
          onDeleteImage={(imageId) =>
            updateModule((current) => pruneNativeModuleImageId(current, imageId))
          }
        />
      </StudioPanel>
    </div>
  );
}
