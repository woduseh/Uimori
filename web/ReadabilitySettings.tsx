import { Switch } from './BooleanControls.js';
import { Prose } from './Prose.js';
import {
  DEFAULT_READABILITY,
  QUOTE_PAIRS,
  type ReadabilitySettings as ReadingStyle,
  type QuoteRole,
} from './reading-preferences.js';
import './reading.css';
import './settings-layout.css';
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
  return (
    <section className="reading-settings" aria-label={'읽기 스타일 설정'}>
      <section className="settings-group reading-settings-group" aria-label={'스타일과 간격'}>
        <header className="settings-group-heading">
          <h4>{'읽기 스타일'}</h4>
        </header>
        <div className="settings-group-body reading-settings-rows">
          <label>
            {'스타일'}
            <select
              aria-label={'읽기 스타일'}
              data-reading-setting="style"
              value={currentPreset(value)}
              onChange={(event) =>
                onChange({ ...preset(event.target.value), quoteRoles: value.quoteRoles })
              }
            >
              <option value="default">{'기본'}</option>
              <option value="relaxed">{'여유롭게'}</option>
              <option value="dialogue">{'대사 중심'}</option>
              <option value="custom" disabled>
                {'사용자 설정'}
              </option>
            </select>
          </label>
          <label>
            {'인용 강조'}
            <select
              aria-label={'인용 강조'}
              data-reading-setting="emphasis"
              value={value.emphasis}
              onChange={(event) =>
                onChange({ ...value, emphasis: event.target.value as ReadingStyle['emphasis'] })
              }
            >
              <option value="off">{'끄기'}</option>
              <option value="subtle">{'은은하게'}</option>
              <option value="strong">{'뚜렷하게'}</option>
            </select>
          </label>
          <div className="reading-spacing">
            <label>
              {'줄 간격'}
              <select
                aria-label={'줄 간격'}
                data-reading-setting="line-spacing"
                value={value.lineHeight ?? 'default'}
                onChange={(event) =>
                  onChange({
                    ...value,
                    lineHeight:
                      event.target.value === 'default' ? null : Number(event.target.value),
                  })
                }
              >
                <option value="default">{'기본'}</option>
                <option value="1.6">{'촘촘하게'}</option>
                <option value="1.9">{'보통'}</option>
                <option value="2.2">{'여유롭게'}</option>
              </select>
            </label>
            <label>
              {'문단 간격'}
              <select
                aria-label={'문단 간격'}
                data-reading-setting="paragraph-spacing"
                value={value.paragraphSpacing ?? 'default'}
                onChange={(event) =>
                  onChange({
                    ...value,
                    paragraphSpacing:
                      event.target.value === 'default' ? null : Number(event.target.value),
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
            <h4>{'대사와 생각'}</h4>
          </div>
        </header>
        <div className="settings-group-body reading-settings-rows">
          <label className="settings-row settings-row-toggle">
            <span>{'대사 줄바꿈'}</span>
            <span className="settings-row-control">
              <Switch
                data-reading-setting="dialogue"
                checked={value.dialogueBreaks}
                onChange={(event) => onChange({ ...value, dialogueBreaks: event.target.checked })}
              />
            </span>
          </label>
          <label className="settings-row settings-row-toggle">
            <span>{'생각 줄바꿈'}</span>
            <span className="settings-row-control">
              <Switch
                data-reading-setting="thought"
                checked={value.thoughtBreaks}
                onChange={(event) => onChange({ ...value, thoughtBreaks: event.target.checked })}
              />
            </span>
          </label>
          <details className="reading-quote-settings">
            <summary data-reading-setting="punctuation">{'표기별 스타일'}</summary>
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
          <h4>{'미리보기'}</h4>
        </header>
        <div className="reading-preview" aria-label={'읽기 스타일 미리보기'}>
          <div className="prose" data-testid="reading-preview">
            <Prose text={readingSample} reading={value} />
            <small className="muted">{readingSampleCredit}</small>
          </div>
        </div>
      </section>

      <div className="reading-settings-footer">
        <button
          type="button"
          data-reading-setting="reset"
          className="secondary"
          onClick={() => onChange(DEFAULT_READABILITY)}
        >
          {'읽기 스타일 초기화'}
        </button>
      </div>
    </section>
  );
}
