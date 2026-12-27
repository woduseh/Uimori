import type { ReactNode } from 'react';
import type { NativeCreativeProgramV1 } from '../../../core/native-creative-program.js';
import type { PromptValue } from '../../../core/risu-prompt.js';
import { Badge } from '../../ui/Badge.js';
import { StudioPanel } from './EditorStudio.js';
import { NativePresetControlsEditor } from './NativePresetControlsEditor.js';
import { NativeWorkPolicySection } from './NativeWorkPolicySection.js';
import { withOptionalTextField } from './native-editor-helpers.js';

export function NativeCreativePresetEditor({
  program,
  onChange,
  values,
  onValuesChange,
  metadata,
}: {
  program: NativeCreativeProgramV1;
  onChange: (program: NativeCreativeProgramV1) => void;
  values?: Record<string, PromptValue>;
  onValuesChange?: (values: Record<string, PromptValue>) => void;
  metadata?: ReactNode;
}) {
  const setConstitution = (key: keyof NativeCreativeProgramV1['constitution'], value: string) => {
    onChange({
      ...program,
      constitution: withOptionalTextField(program.constitution, key, value),
    });
  };

  const setDirection = (key: keyof NativeCreativeProgramV1['direction'], value: string) => {
    onChange({
      ...program,
      direction: withOptionalTextField(program.direction, key, value),
    });
  };

  return (
    <div className="native-editor native-preset-editor" data-testid="native-creative-preset-editor">
      <StudioPanel section="philosophy">
        <div className="native-section-body">
          {metadata}
          {program.origin && (
            <div className="native-preset-origin-bar" data-testid="native-preset-origin">
              <Badge tone="info">
                {program.origin.family === 'pheme'
                  ? `Phēmē ${program.origin.edition} 기반`
                  : `Uimori ${program.origin.edition}`}
              </Badge>
            </div>
          )}
          <div className="native-form-stack">
            <label>
              <span>{'서문과 창작 태도'}</span>
              <textarea
                className="native-preset-textarea"
                rows={6}
                placeholder="이야기를 바라보는 관점과 작가의 역할"
                value={program.constitution.welcomeMd ?? ''}
                onChange={(event) => setConstitution('welcomeMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'핵심 집필 원칙'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={10}
                placeholder="사건의 인과, 전개 속도, 묘사의 밀도"
                value={program.constitution.creativePrinciplesMd ?? ''}
                onChange={(event) => setConstitution('creativePrinciplesMd', event.target.value)}
              />
            </label>
            {program.constitution.modeContractMd !== undefined && (
              <label>
                <span>{'모드 계약 (특수 작업 지침)'}</span>
                <textarea
                  className="native-preset-textarea"
                  rows={6}
                  placeholder="OOC나 작업 보조 모드에서 대신 따를 지침"
                  value={program.constitution.modeContractMd}
                  onChange={(event) => setConstitution('modeContractMd', event.target.value)}
                />
              </label>
            )}
          </div>
        </div>
      </StudioPanel>

      <StudioPanel section="character">
        <div className="native-section-body">
          <div className="native-form-stack">
            <label>
              <span>{'인물과 세계 묘사 원칙'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={12}
                placeholder="인물의 행동과 감정선, 세계관을 묘사하는 기준"
                value={program.constitution.characterCraftMd ?? ''}
                onChange={(event) => setConstitution('characterCraftMd', event.target.value)}
              />
            </label>
          </div>
        </div>
      </StudioPanel>

      <StudioPanel section="prose">
        <div className="native-section-body">
          <div className="native-form-stack">
            <label>
              <span>{'문체와 리듬'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={10}
                placeholder="문장 호흡, 어휘, 대화와 서술의 균형"
                value={program.constitution.proseCraftMd ?? ''}
                onChange={(event) => setConstitution('proseCraftMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'응답 연출과 분량'}</span>
              <textarea
                className="native-preset-textarea"
                rows={6}
                placeholder="언어, 어조, 장르, 장면 길이"
                value={program.direction.responseStyleMd ?? ''}
                onChange={(event) => setDirection('responseStyleMd', event.target.value)}
              />
            </label>
          </div>
        </div>
      </StudioPanel>

      <StudioPanel section="preferences">
        <div className="native-section-body">
          <div className="native-form-stack">
            <label>
              <span>{'독자 취향과 강조 요소'}</span>
              <textarea
                className="native-preset-textarea"
                rows={8}
                placeholder="강조할 분위기와 피할 표현"
                value={program.direction.readerPreferencesMd ?? ''}
                onChange={(event) => setDirection('readerPreferencesMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'장면 마감과 이어쓰기 지침'}</span>
              <textarea
                className="native-preset-textarea"
                rows={6}
                placeholder="이어 쓰기와 장면 마무리 지침"
                value={program.direction.handoffMd ?? ''}
                onChange={(event) => setDirection('handoffMd', event.target.value)}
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

      <StudioPanel section="policy">
        <div className="native-section-body">
          <p className="entity-helper-text">{'작품에서 ‘프리셋 따르기’를 고른 항목에 적용돼요.'}</p>
          <NativeWorkPolicySection
            presetMode
            policy={program.defaultPolicy}
            characters={[]}
            onChangePolicy={(updater) =>
              onChange({
                ...program,
                defaultPolicy: updater(program.defaultPolicy),
              })
            }
          />
        </div>
      </StudioPanel>
    </div>
  );
}
