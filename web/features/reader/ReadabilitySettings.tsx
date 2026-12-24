import { SettingLabel } from '../settings/setting-fields.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Prose } from './Prose.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  DEFAULT_READABILITY,
  QUOTE_PAIRS,
  type ReadabilityLineHeight,
  type ReadabilityParagraphSpacing,
  type ReadabilitySettings as ReadingStyle,
  type QuoteRole,
} from './reading-preferences.js';
import './reading.css';
import '../../ui/settings-layout.css';
import { readingSample, readingSampleCredit } from './reading-sample.js';
const preset = (name: string): ReadingStyle => ({
  ...DEFAULT_READABILITY,
  ...(name === 'dialogue' ? { emphasis: 'subtle', dialogueBreaks: true } : {}),
  ...(name === 'relaxed' ? { lineHeight: 2.2, paragraphSpacing: 1.5 } : {}),
});
function currentPreset(value: ReadingStyle) {
  return (
    ['default', 'relaxed', 'dialogue'].find((name) => {
      const expected = preset(name);
      return (
        value.emphasis === expected.emphasis &&
        value.dialogueBreaks === expected.dialogueBreaks &&
        value.thoughtBreaks === expected.thoughtBreaks &&
        value.lineHeight === expected.lineHeight &&
        value.paragraphSpacing === expected.paragraphSpacing
      );
    }) ?? 'custom'
  );
}

export function ReadabilitySettings({
  value,
  onChange,
}: {
  value: ReadingStyle;
  onChange: (value: ReadingStyle) => void;
}) {
  const activePreset = currentPreset(value);
  return (
    <section className="reading-settings" aria-label={'읽기 스타일 설정'}>
      <section className="settings-group reading-settings-group" aria-label={'스타일과 간격'}>
        <header className="settings-group-heading">
          <h3>{'읽기 스타일'}</h3>
          {activePreset === 'custom' && <small className="muted">{'사용자 설정'}</small>}
        </header>
        <div className="settings-group-body reading-settings-rows">
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="style" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'default' | 'relaxed' | 'dialogue'>
                label={'읽기 스타일'}
                value={activePreset}
                options={[
                  { value: 'default', label: '기본' },
                  { value: 'relaxed', label: '여유롭게' },
                  { value: 'dialogue', label: '대사 중심' },
                ]}
                onChange={(next) => onChange({ ...preset(next), quoteRoles: value.quoteRoles })}
              />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="emphasis" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<ReadingStyle['emphasis']>
                label={'인용 강조'}
                value={value.emphasis}
                options={[
                  { value: 'off', label: '끄기' },
                  { value: 'subtle', label: '은은하게' },
                  { value: 'strong', label: '뚜렷하게' },
                ]}
                onChange={(emphasis) => onChange({ ...value, emphasis })}
              />
            </span>
          </div>
          <div className="settings-field-grid reading-spacing">
            <label className="settings-field-cell">
              <SettingLabel name="line" as="span" className="settings-field-label" />
              <select
                aria-label={'줄 간격'}
                value={value.lineHeight ?? 'default'}
                onChange={(event) =>
                  onChange({
                    ...value,
                    lineHeight:
                      event.target.value === 'default'
                        ? null
                        : (Number(event.target.value) as ReadabilityLineHeight),
                  })
                }
              >
                <option value="default">{'기본'}</option>
                <option value="1.6">{'촘촘하게'}</option>
                <option value="1.9">{'보통'}</option>
                <option value="2.2">{'여유롭게'}</option>
              </select>
            </label>
            <label className="settings-field-cell">
              <SettingLabel name="paragraph" as="span" className="settings-field-label" />
              <select
                aria-label={'문단 간격'}
                value={value.paragraphSpacing ?? 'default'}
                onChange={(event) =>
                  onChange({
                    ...value,
                    paragraphSpacing:
                      event.target.value === 'default'
                        ? null
                        : (Number(event.target.value) as ReadabilityParagraphSpacing),
                  })
                }
              >
                <option value="default">{'기본'}</option>
                <option value="0.5">{'좁게'}</option>
                <option value="1">{'보통'}</option>
                <option value="1.5">{'여유롭게'}</option>
                <option value="2">{'넓게'}</option>
              </select>
            </label>
          </div>
        </div>
      </section>

      <section className="settings-group reading-settings-group" aria-label={'대사와 생각'}>
        <header className="settings-group-heading">
          <div>
            <h3 data-setting="dialogueAndThought">{'대사와 생각'}</h3>
          </div>
        </header>
        <div className="settings-group-body reading-settings-rows">
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <SettingLabel name="dialogue" />
            </span>
            <span className="settings-row-control">
              <Switch
                checked={value.dialogueBreaks}
                onChange={(event) => onChange({ ...value, dialogueBreaks: event.target.checked })}
              />
            </span>
          </label>
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <SettingLabel name="thought" />
            </span>
            <span className="settings-row-control">
              <Switch
                checked={value.thoughtBreaks}
                onChange={(event) => onChange({ ...value, thoughtBreaks: event.target.checked })}
              />
            </span>
          </label>
          <details className="reading-quote-settings">
            <SettingLabel name="quotes" as="summary" />
            <div className="reading-quote-rules">
              {QUOTE_PAIRS.map(({ id, labelKey }) => (
                <label key={id}>
                  {labelKey}
                  <select
                    aria-label={`${labelKey} 스타일`}
                    value={value.quoteRoles[id]}
                    onChange={(event) =>
                      onChange({
                        ...value,
                        quoteRoles: { ...value.quoteRoles, [id]: event.target.value as QuoteRole },
                      })
                    }
                  >
                    <option value="dialogue">{'대사'}</option>
                    <option value="thought">{'생각'}</option>
                    <option value="quote">{'일반 인용'}</option>
                    <option value="off">{'처리 안 함'}</option>
                  </select>
                </label>
              ))}
            </div>
          </details>
        </div>
      </section>

      <section
        className="settings-group reading-settings-group reading-preview-group"
        aria-label={'미리보기'}
      >
        <header className="settings-group-heading">
          <h3>{'미리보기'}</h3>
        </header>
        <div className="reading-preview" aria-label={'읽기 스타일 미리보기'}>
          <div className="prose" data-testid="reading-preview">
            <Prose text={readingSample} reading={value} />
            <small className="muted">{readingSampleCredit}</small>
          </div>
        </div>
      </section>

      <div className="reading-settings-footer">
        <button type="button" className="secondary" onClick={() => onChange(DEFAULT_READABILITY)}>
          {'읽기 스타일 초기화'}
        </button>
      </div>
    </section>
  );
}
