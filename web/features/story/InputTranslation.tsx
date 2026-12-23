import { Check, Languages, Square, Undo2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { INPUT_TRANSLATION_LANGUAGES } from '../../../core/input-translation.js';
import type { InputTranslationState } from './useInputTranslation.js';
import { LoadingState } from '../../ui/LoadingState.js';
import {
  hideManualPopover,
  isPopoverBackdropClick,
  observeOutsideDismiss,
  showManualPopover,
  supportsPopover,
  type OutsideDismissController,
} from '../../ui/popover.js';
import './input-translation.css';
import '../../ui/activity-status.css';
const _ko_prompts_language: Record<string, string> = {
  en: '영어',
  ja: '일본어',
  ko: '한국어',
  zh: '중국어',
  fr: '프랑스어',
  de: '독일어',
  es: '스페인어',
};

type Props = { translation: InputTranslationState; disabled: boolean };
export function InputTranslationControls({
  translation,
  disabled,
  empty,
  inMenu = false,
}: Props & { empty: boolean; inMenu?: boolean }) {
  const languageMenu = useRef<HTMLDetailsElement>(null);
  const languageTrigger = useRef<HTMLElement>(null);
  const languagePanel = useRef<HTMLDivElement>(null);
  const outsideDismissRef = useRef<OutsideDismissController | null>(null);
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false);
  useLayoutEffect(() => {
    const panelEl = languagePanel.current;
    if (languageMenuOpen && languageMenu.current?.open) showManualPopover(panelEl);
    else hideManualPopover(panelEl);
    return () => hideManualPopover(panelEl);
  }, [languageMenuOpen]);
  useEffect(() => {
    if (disabled && languageMenu.current?.open) {
      languageMenu.current.open = false;
      setLanguageMenuOpen(false);
    }
  }, [disabled]);
  useEffect(() => {
    const controller = observeOutsideDismiss({
      isOpen: () => Boolean(languageMenu.current?.open),
      isOutside: (event) => {
        const menu = languageMenu.current;
        if (!menu) return false;
        return (
          isPopoverBackdropClick(event, languagePanel.current) ||
          event.target === menu ||
          !(event.target instanceof Node && menu.contains(event.target))
        );
      },
      onDismiss: () => {
        const menu = languageMenu.current;
        if (menu) menu.open = false;
      },
      onAbort: () => {
        const menu = languageMenu.current;
        if (menu && !menu.contains(document.activeElement)) {
          languageTrigger.current?.focus({ preventScroll: true });
        }
      },
      shouldSwallowClick: (event) => isPopoverBackdropClick(event, languagePanel.current),
      getGuardedDialog: (event) => {
        const enclosingDialog =
          languageMenu.current?.closest<HTMLDialogElement>('dialog:modal') ?? null;
        return enclosingDialog && event.target === enclosingDialog ? enclosingDialog : null;
      },
    });
    outsideDismissRef.current = controller;
    return () => {
      controller.dispose();
      if (outsideDismissRef.current === controller) outsideDismissRef.current = null;
    };
  }, []);
  const current =
    INPUT_TRANSLATION_LANGUAGES.find((language) => language.code === translation.language) ??
    INPUT_TRANSLATION_LANGUAGES[0];
  if (inMenu)
    return (
      <div
        className="composer-menu-group input-translation-menu-row"
        role="group"
        aria-label={'입력 번역 도구'}
      >
        <button
          type="button"
          data-closes-composer-menu
          disabled={disabled || empty}
          onClick={() => void translation.translate()}
        >
          <Languages size={18} aria-hidden="true" />
          {'입력 번역'}
        </button>
        <select
          aria-label={'입력 번역 언어 선택'}
          value={translation.language}
          disabled={disabled}
          onChange={(event) => translation.changeLanguage(event.target.value)}
        >
          {INPUT_TRANSLATION_LANGUAGES.map((language) => (
            <option key={language.code} value={language.code}>
              {_ko_prompts_language[language.code] ?? language.code}
            </option>
          ))}
        </select>
      </div>
    );
  return (
    <div className="input-translation-controls" role="group" aria-label={'입력 번역 도구'}>
      <button
        type="button"
        className="input-translation-button"
        aria-label={translation.busy ? '입력 번역 취소' : '입력 번역'}
        title={translation.busy ? '입력 번역 취소' : '입력 번역'}
        disabled={!translation.busy && (disabled || empty)}
        onClick={() => {
          if (translation.busy) translation.cancel();
          else void translation.translate();
        }}
      >
        {translation.busy ? (
          <Square size={16} aria-hidden="true" />
        ) : (
          <Languages size={18} aria-hidden="true" />
        )}
      </button>
      <details
        ref={languageMenu}
        className="input-translation-language-mobile"
        onToggle={(event) => {
          if (disabled && event.currentTarget.open) {
            event.currentTarget.open = false;
            setLanguageMenuOpen(false);
            return;
          }
          setLanguageMenuOpen(event.currentTarget.open);
        }}
        onBlur={(event) => {
          if (outsideDismissRef.current?.isPointerActive()) return;
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          languageTrigger.current?.focus();
        }}
      >
        <summary
          ref={languageTrigger}
          aria-disabled={disabled || undefined}
          aria-label={`입력 번역 언어: ${_ko_prompts_language[current.code] ?? current.code}`}
          title={`입력 번역 언어: ${_ko_prompts_language[current.code] ?? current.code}`}
          onClick={(event) => {
            if (disabled) event.preventDefault();
          }}
        >
          {current.code.toUpperCase()}
        </summary>
        <div
          ref={languagePanel}
          popover={supportsPopover ? 'manual' : undefined}
          className="input-translation-language-menu"
          role="group"
          aria-label={'입력 번역 언어 선택'}
        >
          {INPUT_TRANSLATION_LANGUAGES.map((language) => (
            <button
              key={language.code}
              type="button"
              aria-pressed={translation.language === language.code}
              disabled={disabled}
              onClick={(event) => {
                translation.changeLanguage(language.code);
                event.currentTarget.closest('details')?.removeAttribute('open');
                languageTrigger.current?.focus();
              }}
            >
              {_ko_prompts_language[language.code] ?? language.code}
              {translation.language === language.code && <Check size={16} aria-hidden="true" />}
            </button>
          ))}
        </div>
      </details>
    </div>
  );
}

export function InputTranslationFeedback({ translation, disabled }: Props) {
  if (
    !translation.busy &&
    translation.original === null &&
    !translation.candidate &&
    !translation.error
  )
    return null;
  return (
    <section className="input-translation-feedback" aria-label={'입력 번역 상태'}>
      {translation.busy && <LoadingState presentation="placeholder" label={'입력 번역 중…'} />}
      {translation.original !== null && (
        <div className="input-translation-original">
          <details>
            <summary>{'번역 전 원문 보기'}</summary>
            <pre>{translation.original}</pre>
          </details>
          <button
            type="button"
            className="link-button"
            disabled={disabled}
            onClick={translation.restore}
          >
            <Undo2 size={14} aria-hidden="true" />
            {'되돌리기'}
          </button>
        </div>
      )}
      {translation.candidate && (
        <details className="input-translation-candidate" open>
          <summary>{'이전 초안의 번역 (현재 입력 유지)'}</summary>
          <pre>{translation.candidate.text}</pre>
          <details>
            <summary>{'번역에 사용한 초안'}</summary>
            <pre>{translation.candidate.source}</pre>
          </details>
          <div className="input-translation-candidate-actions">
            <button
              type="button"
              className="link-button"
              disabled={disabled}
              onClick={translation.applyCandidate}
            >
              {'이 번역으로 입력 바꾸기'}
            </button>
            <button type="button" className="link-button" onClick={translation.dismissCandidate}>
              {'닫기'}
            </button>
          </div>
        </details>
      )}
      {translation.error && (
        <p className="error" role="alert">
          {translation.error}
        </p>
      )}
    </section>
  );
}
