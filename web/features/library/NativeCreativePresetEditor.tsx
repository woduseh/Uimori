import type { ReactNode } from 'react';
import type { NativeCreativeProgramV1 } from '../../../core/native-creative-program.js';
import type { PromptValue } from '../../../core/risu-prompt.js';
import { Badge } from '../../ui/Badge.js';
import { StudioPanel } from './EditorStudio.js';
import { NativePresetControlsEditor } from './NativePresetControlsEditor.js';
import { NativeWorkPolicySection } from './NativeWorkPolicySection.js';

function updateSectionText(value: string, apply: (trimmedOrRaw: string | undefined) => void) {
  apply(value.length > 0 ? value : undefined);
}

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
    updateSectionText(value, (next) => {
      const constitution = { ...program.constitution };
      if (next !== undefined) constitution[key] = next;
      else delete constitution[key];
      onChange({ ...program, constitution });
    });
  };

  const setDirection = (key: keyof NativeCreativeProgramV1['direction'], value: string) => {
    updateSectionText(value, (next) => {
      const direction = { ...program.direction };
      if (next !== undefined) direction[key] = next;
      else delete direction[key];
      onChange({ ...program, direction });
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
              <span className="entity-helper-text">
                {'문구를 자유롭게 고쳐도 의미론적 창작 엔진으로 그대로 동작해요.'}
              </span>
            </div>
          )}
          <div className="native-form-stack">
            <label>
              <span>{'서문과 창작 태도'}</span>
              <textarea
                className="native-preset-textarea"
                rows={6}
                placeholder="이 프리셋이 이야기를 대하는 기본 태도와 시선을 적어 보세요."
                value={program.constitution.welcomeMd ?? ''}
                onChange={(event) => setConstitution('welcomeMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'핵심 집필 원칙'}</span>
              <textarea
                className="native-preset-textarea native-preset-textarea-tall"
                rows={10}
                placeholder="서사 전개, 사건의 인과, 묘사의 밀도 등 변하지 않는 집필 원칙을 정리해 보세요."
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
                  placeholder="OOC나 작업 보조 등 일반 서사 집필 계약을 대체할 특수 모드 지침이에요."
                  value={program.constitution.modeContractMd}
                  onChange={(event) => setConstitution('modeContractMd', event.target.value)}
                />
              </label>
            )}
          </div>
          <p className="entity-helper-text">
            {
              '네이티브 창작 프리셋은 .risup 무손실 내보내기를 지원하지 않아요. .uimori 자료 파일로 내보내면 그대로 보존돼요.'
            }
          </p>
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
                placeholder="인물의 내면과 행동 일관성, 대화와 감정선, 공간과 세계관 묘사 기준을 적어 보세요."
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
                placeholder="문장 호흡, 어휘 선택, 감각 묘사, 대화와 서술의 균형을 자유롭게 적어 보세요."
                value={program.constitution.proseCraftMd ?? ''}
                onChange={(event) => setConstitution('proseCraftMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'응답 연출과 분량'}</span>
              <textarea
                className="native-preset-textarea"
                rows={6}
                placeholder="언어, 어조, 장르 결, 한 장면의 호흡과 밀도 기준을 적어 보세요."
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
                placeholder="독자가 선호하는 분위기, 집중해서 보여 주고 싶은 요소, 피하고 싶은 습관을 적어 보세요."
                value={program.direction.readerPreferencesMd ?? ''}
                onChange={(event) => setDirection('readerPreferencesMd', event.target.value)}
              />
            </label>
            <label>
              <span>{'장면 마감과 이어쓰기 지침'}</span>
              <textarea
                className="native-preset-textarea"
                rows={6}
                placeholder="원고를 이어 쓰거나 장면을 여운 있게 마무리할 때 참고할 마지막 지침이에요."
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
          <p className="entity-helper-text">
            {
              '작품에서 ‘프리셋 따르기’를 고른 항목에 이 기본 집필 방식이 적용돼요. 작품에서 직접 지정한 항목은 작품 설정이 우선해요.'
            }
          </p>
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
