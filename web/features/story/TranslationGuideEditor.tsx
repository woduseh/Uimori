import { readerEndpoints } from '#contracts';
import { Plus, Sparkles, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  TRANSLATION_GUIDE_LIMITS,
  type TranslationGuide,
} from '../../../core/translation-guide.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import './translation-guide.css';

type TranslationGuideGenerateContext = {
  kind?: 'bot' | 'persona' | 'module';
  title: string;
  description?: string;
  personality?: string;
  scenario?: string;
  firstMessage?: string;
  loreExcerpt?: string;
};

export function TranslationGuideEditor({
  value,
  onChange,
  generateContext,
}: {
  value: TranslationGuide;
  onChange: (value: TranslationGuide) => void;
  generateContext?: TranslationGuideGenerateContext;
}) {
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  const term = (index: number, change: Partial<TranslationGuide['terms'][number]>) =>
    onChange({
      ...value,
      terms: value.terms.map((item, i) => (i === index ? { ...item, ...change } : item)),
    });

  async function generateDraft() {
    if (!generateContext || generating) return;
    setGenerating(true);
    setGenerateError(null);
    try {
      const clampedContext = {
        ...generateContext,
        title: generateContext.title.slice(0, 200),
        ...(generateContext.description !== undefined
          ? { description: generateContext.description.slice(0, 40_000) }
          : {}),
        ...(generateContext.personality !== undefined
          ? { personality: generateContext.personality.slice(0, 16_000) }
          : {}),
        ...(generateContext.scenario !== undefined
          ? { scenario: generateContext.scenario.slice(0, 16_000) }
          : {}),
        ...(generateContext.firstMessage !== undefined
          ? { firstMessage: generateContext.firstMessage.slice(0, 16_000) }
          : {}),
        ...(generateContext.loreExcerpt !== undefined
          ? { loreExcerpt: generateContext.loreExcerpt.slice(0, 32_000) }
          : {}),
      };
      const response = await callEndpoint(readerEndpoints.generateTranslationGuide, {
        ...clampedContext,
        existingGuide: value.instructions.trim() || value.terms.length ? value : undefined,
      });
      onChange(response.guide);
    } catch (error) {
      setGenerateError(toUiMessage(error, '번역 가이드 초안을 만들지 못했어요.'));
    } finally {
      setGenerating(false);
    }
  }

  return (
    <section className="translation-guide-editor" aria-label={'번역 지침 편집기'}>
      {generateContext && (
        <div className="translation-guide-actions">
          <button
            type="button"
            className="secondary"
            disabled={generating}
            aria-busy={generating}
            onClick={() => void generateDraft()}
          >
            <Sparkles size={16} aria-hidden="true" />
            {generating ? 'AI가 번역 가이드 초안을 작성하는 중…' : 'AI로 번역 가이드 자동 생성'}
          </button>
          <span className="muted">
            {'자료 설정과 로어북을 읽어 말투, 호칭, 고유명사 표기 초안을 채워줘요.'}
          </span>
        </div>
      )}
      {generateError && <NoticeBanner tone="error">{generateError}</NoticeBanner>}
      <label>
        {'말투와 문체 지침'}
        <textarea
          aria-label={'번역 지침'}
          rows={6}
          placeholder={
            '예: 미라는 평소 담담하게 말하고 로언에게는 존댓말을 사용해요. 원문에서 의도적으로 말투가 바뀌면 그 변화를 보존해 주세요.'
          }
          value={value.instructions}
          maxLength={TRANSLATION_GUIDE_LIMITS.instructions}
          onChange={(e) => onChange({ ...value, instructions: e.target.value })}
        />
      </label>
      <div className="translation-guide-terms-heading">
        <div>
          <h3>{'이름과 용어 표기'}</h3>
        </div>
        <IconButton
          className="secondary"
          icon={Plus}
          size={18}
          label={'표기 추가'}
          disabled={value.terms.length >= TRANSLATION_GUIDE_LIMITS.terms}
          onClick={() =>
            onChange({ ...value, terms: [...value.terms, { source: '', target: '' }] })
          }
        />
      </div>
      {value.terms.length > 0 && (
        <div className="translation-guide-terms">
          <div className="translation-guide-term-columns" aria-hidden="true">
            <span>{'원문 표기'}</span>
            <span>{'사용할 표기'}</span>
            <span>{'조건과 설명'}</span>
          </div>
          {value.terms.map((item, index) => (
            <div
              className="translation-guide-term"
              role="group"
              aria-label={`표기 ${formatNumber(Number(index + 1))}`}
              key={index}
            >
              <input
                aria-label={`표기 ${index + 1} 원문`}
                value={item.source}
                maxLength={TRANSLATION_GUIDE_LIMITS.term}
                placeholder="Mira"
                onChange={(e) => term(index, { source: e.target.value })}
              />
              <input
                aria-label={`표기 ${index + 1} 번역`}
                value={item.target}
                maxLength={TRANSLATION_GUIDE_LIMITS.term}
                placeholder={'미라'}
                onChange={(e) => term(index, { target: e.target.value })}
              />
              <input
                className="translation-guide-term-note"
                aria-label={`표기 ${index + 1} 조건과 설명`}
                value={item.note ?? ''}
                maxLength={TRANSLATION_GUIDE_LIMITS.note}
                placeholder={'인물 이름일 때만 적용'}
                onChange={(e) => term(index, { note: e.target.value })}
              />
              <IconButton
                type="button"
                className="ghost"
                icon={Trash2}
                size={16}
                label={`표기 ${index + 1} 삭제`}
                onClick={() =>
                  onChange({ ...value, terms: value.terms.filter((_, i) => i !== index) })
                }
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
