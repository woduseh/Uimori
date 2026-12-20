import type { ReactNode } from 'react';
import type { NativeTranslationProgramV1 } from '../../../core/native-creative-program.js';
import type { PromptValue } from '../../../core/risu-prompt.js';
import { Badge } from '../../ui/Badge.js';
import { StudioPanel } from './EditorStudio.js';
import { NativePresetControlsEditor } from './NativePresetControlsEditor.js';

function updateSectionText(value: string, apply: (trimmedOrRaw: string | undefined) => void) {
  apply(value.length > 0 ? value : undefined);
}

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
    updateSectionText(value, (next) => {
      const constitution = { ...program.constitution };
      if (next !== undefined) constitution[key] = next;
      else delete constitution[key];
      onChange({ ...program, constitution });
    });
  };

  const setHandoff = (value: string) => {
    updateSectionText(value, (next) => {
      const direction = { ...program.direction };
      if (next !== undefined) direction.handoffMd = next;
      else delete direction.handoffMd;
      onChange({ ...program, direction });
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
              <span className="entity-helper-text">
                {'CBS 없이 직접 컴파일되며 시스템 지침 캐시 경계가 자동으로 유지돼요.'}
              </span>
            </div>
          )}
          <div className="native-form-stack">
            <label>
              <span>{'서문과 번역 태도'}</span>
              <textarea
                className="native-preset-textarea"
                rows={5}
                placeholder="번역가가 원문을 대하는 기본 태도와 시선을 적어 보세요."
                value={program.constitution.welcomeMd ?? ''}
                onChange={(event) => setConstitution('welcomeMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'핵심 번역 원칙'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={10}
                placeholder="정확성과 자연스러움의 균형, 인물 목소리 보존, 시점과 거리감 유지 기준을 적어 보세요."
                value={program.constitution.principlesMd ?? ''}
                onChange={(event) => setConstitution('principlesMd', event.target.value)}
              />
            </label>
          </div>
          <p className="entity-helper-text">
            {
              '네이티브 번역 프리셋은 .risup 무손실 내보내기를 지원하지 않아요. .uimori 자료 파일로 내보내면 그대로 보존돼요.'
            }
          </p>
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
                placeholder="어순, 리듬, 조사 선택, 번역투 회피, 대사와 지문 다듬기 기준을 적어 보세요."
                value={program.constitution.proseCraftMd ?? ''}
                onChange={(event) => setConstitution('proseCraftMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'출력 형식과 보존 규칙'}</span>
              <textarea
                className="native-preset-textarea"
                rows={8}
                placeholder="마크다운, HTML, 코드 블록, 에셋 태그 보존 규칙과 번역문 단독 출력 계약을 적어 보세요."
                value={program.constitution.contractMd ?? ''}
                onChange={(event) => setConstitution('contractMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'번역 요청 지시문'}</span>
              <textarea
                className="native-preset-textarea"
                rows={5}
                placeholder="원문과 참조 문맥 바로 앞에 붙는 실행 요청 문구예요."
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
