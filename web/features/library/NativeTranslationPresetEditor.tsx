import type { ReactNode } from 'react';
import type { NativeTranslationProgramV1 } from '../../../core/native-creative-program.js';
import type { PromptValue } from '../../../core/risu-prompt.js';
import { Badge } from '../../ui/Badge.js';
import { StudioPanel } from './EditorStudio.js';
import { NativePresetControlsEditor } from './NativePresetControlsEditor.js';
import { withOptionalTextField } from './native-editor-helpers.js';

export function NativeTranslationPresetEditor({
  program,
  onChange,
  values,
  onValuesChange,
  metadata,
}: {
  program: NativeTranslationProgramV1;
  onChange: (program: NativeTranslationProgramV1) => void;
  values?: Record<string, PromptValue>;
  onValuesChange?: (values: Record<string, PromptValue>) => void;
  metadata?: ReactNode;
}) {
  const setConstitution = (
    key: keyof NativeTranslationProgramV1['constitution'],
    value: string
  ) => {
    onChange({
      ...program,
      constitution: withOptionalTextField(program.constitution, key, value),
    });
  };

  const setHandoff = (value: string) => {
    onChange({
      ...program,
      direction: withOptionalTextField(program.direction, 'handoffMd', value),
    });
  };

  return (
    <div
      className="native-editor native-preset-editor"
      data-testid="native-translation-preset-editor"
    >
      <StudioPanel section="translation-principles">
        <div className="native-section-body">
          {metadata}
          {program.origin && (
            <div className="native-preset-origin-bar" data-testid="native-preset-origin">
              <Badge tone="info">
                {program.origin.family === 'hermeneia'
                  ? `Hermēneía ${program.origin.edition} 기반`
                  : `Uimori ${program.origin.edition}`}
              </Badge>
            </div>
          )}
          <div className="native-form-stack">
            <label>
              <span>{'서문과 번역 태도'}</span>
              <textarea
                className="native-preset-textarea"
                rows={5}
                placeholder="번역가의 역할과 관점"
                value={program.constitution.welcomeMd ?? ''}
                onChange={(event) => setConstitution('welcomeMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'핵심 번역 원칙'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={10}
                placeholder="원문의 시점, 인물별 말투, 의역 기준"
                value={program.constitution.principlesMd ?? ''}
                onChange={(event) => setConstitution('principlesMd', event.target.value)}
              />
            </label>
          </div>
        </div>
      </StudioPanel>

      <StudioPanel section="translation-craft">
        <div className="native-section-body">
          <div className="native-form-stack">
            <label>
              <span>{'한국어 문체와 호흡'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={10}
                placeholder="어순, 조사, 대사와 지문의 리듬"
                value={program.constitution.proseCraftMd ?? ''}
                onChange={(event) => setConstitution('proseCraftMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'출력 형식과 보존 규칙'}</span>
              <textarea
                className="native-preset-textarea"
                rows={8}
                placeholder="출력 형식, 마크다운과 에셋 태그 보존 규칙"
                value={program.constitution.contractMd ?? ''}
                onChange={(event) => setConstitution('contractMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'번역 요청 지시문'}</span>
              <textarea
                className="native-preset-textarea"
                rows={5}
                placeholder="원문과 참조 문맥 앞에 붙는 요청문"
                value={program.direction.handoffMd ?? ''}
                onChange={(event) => setHandoff(event.target.value)}
              />
            </label>
          </div>
        </div>
      </StudioPanel>

      <StudioPanel section="controls">
        <div className="native-section-body">
          <NativePresetControlsEditor
            program={program}
            values={values}
            onChangeProgram={onChange}
            onValuesChange={onValuesChange}
          />
        </div>
      </StudioPanel>
    </div>
  );
}
