import { risuEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Compass } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  getOnboardingOptionValue,
  isOnboardingQuestionAnswered,
  parseOnboardingMultipleValue,
  RISU_ONBOARDING_ACTION_ATTR,
  RISU_ONBOARDING_VAR_MODE_ATTR,
  RISU_ONBOARDING_VAR_NAME_ATTR,
  RISU_ONBOARDING_VAR_VALUE_ATTR,
  toggleOnboardingMultipleValue,
  type ReaderRisuOnboarding,
  type RisuOnboardingQuestion,
} from '../../../core/risu-onboarding.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { queryKeys } from '../../lib/query-client.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import { sanitizeRisuOnboardingHtml } from './risu-onboarding-sanitize.js';
import './risu-onboarding.css';

const SHADOW_BASE_CSS = `
@layer uimori-onboarding-base {
  :host {
    display: block;
    min-width: 0;
    color: var(--text, #1e222d);
    font-family: var(--app-font-family, var(--font-sans, system-ui, sans-serif));
  }
  *, *::before, *::after {
    box-sizing: border-box;
  }
  img, video {
    max-width: 100%;
  }
  button {
    font: inherit;
    cursor: pointer;
  }
  .chattext {
    display: flow-root;
    min-width: 0;
    overflow-wrap: anywhere;
  }
}
`;

function isFormControl(
  el: Element
): el is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement
  );
}

function readViewportDimensions(): { viewportWidth?: number; viewportHeight?: number } {
  if (typeof window === 'undefined') return {};
  const width = Math.round(window.innerWidth);
  const height = Math.round(window.innerHeight);
  return width > 0 && height > 0 ? { viewportWidth: width, viewportHeight: height } : {};
}

function syncBoundElements(
  root: ParentNode,
  resolved: Record<string, string>,
  fillInputs: boolean
): void {
  const nodes = root.querySelectorAll<HTMLElement>(`[${RISU_ONBOARDING_VAR_NAME_ATTR}]`);
  for (const el of nodes) {
    const varName = el.getAttribute(RISU_ONBOARDING_VAR_NAME_ATTR);
    if (!varName) continue;
    const hasValue = Object.hasOwn(resolved, varName);
    const current = hasValue ? resolved[varName] : undefined;
    if (isFormControl(el)) {
      if (!fillInputs || current === undefined) continue;
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        const onValue =
          el.getAttribute(RISU_ONBOARDING_VAR_VALUE_ATTR) ??
          (el.type === 'checkbox' ? '1' : el.value);
        el.checked = current === onValue;
      } else {
        el.value = current;
      }
      continue;
    }
    const targetVal = el.getAttribute(RISU_ONBOARDING_VAR_VALUE_ATTR) ?? '';
    const isToggle = el.getAttribute(RISU_ONBOARDING_VAR_MODE_ATTR) === 'toggle';
    const selected =
      current !== undefined &&
      (isToggle
        ? parseOnboardingMultipleValue(current).includes(targetVal)
        : current === targetVal);
    el.classList.toggle('selected', selected);
    el.classList.toggle('x-risu-selected', selected);
  }
}

export function RisuOnboardingBanner({
  onboarding,
  onOpen,
}: {
  onboarding: ReaderRisuOnboarding;
  onOpen: () => void;
}) {
  if (!onboarding.pending) return null;
  const title = onboarding.title.trim() || '캐릭터 온보딩';
  const desc =
    onboarding.description.trim() || '채팅을 시작하기 전에 몇 가지 설정을 고를 수 있어요.';
  return (
    <div className="risu-onboarding-banner-wrap">
      <button
        type="button"
        className="risu-onboarding-banner"
        data-testid="risu-onboarding-banner"
        onClick={onOpen}
      >
        <Compass size={20} className="risu-onboarding-banner-icon" aria-hidden="true" />
        <span className="risu-onboarding-banner-copy">
          <span className="risu-onboarding-banner-title">{title}</span>
          <span className="risu-onboarding-banner-desc">{desc}</span>
        </span>
        <ChevronRight size={18} className="risu-onboarding-banner-chevron" aria-hidden="true" />
      </button>
    </div>
  );
}

function CustomFloatingButtonShadow({ html }: { html: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  const sanitized = useMemo(() => sanitizeRisuOnboardingHtml(html), [html]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadowRef.current = shadow;
    const style = document.createElement('style');
    style.textContent = SHADOW_BASE_CSS;
    const container = document.createElement('div');
    container.className = 'chattext risu-onboarding-floating-inner';
    container.innerHTML = sanitized;
    shadow.replaceChildren(style, container);
  }, [sanitized]);

  return <div ref={hostRef} />;
}

export function RisuOnboardingFloatingButton({
  chatId,
  onboarding,
  refreshKey,
  onOpen,
}: {
  chatId: string;
  onboarding: ReaderRisuOnboarding;
  refreshKey: string;
  onOpen: () => void;
}) {
  const customQuery = useQuery({
    queryKey: queryKeys.risuOnboardingFab(chatId, refreshKey),
    queryFn: ({ signal }) =>
      callEndpoint(
        risuEndpoints.renderOnboarding,
        { chatId, target: 'floating-button', ...readViewportDimensions() },
        signal
      ),
    enabled: onboarding.floatingButton && onboarding.hasFloatingButtonHTML,
    staleTime: 0,
  });

  if (!onboarding.floatingButton) return null;
  const label = onboarding.title.trim() || '캐릭터 온보딩';

  if (onboarding.hasFloatingButtonHTML) {
    const html = customQuery.data?.html ?? '';
    if (!html) return null;
    return (
      <div className="risu-onboarding-fab-host">
        <div
          className="risu-onboarding-fab-custom"
          data-testid="risu-onboarding-fab-custom"
          role="button"
          tabIndex={0}
          title={label}
          aria-label={label}
          onClick={onOpen}
          onKeyDown={(event) => {
            if (isImeCompositionEvent(event)) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onOpen();
            }
          }}
        >
          <CustomFloatingButtonShadow html={html} />
        </div>
      </div>
    );
  }

  return (
    <div className="risu-onboarding-fab-host">
      <button
        type="button"
        className="risu-onboarding-fab"
        data-testid="risu-onboarding-fab"
        title={label}
        aria-label={label}
        onClick={onOpen}
      >
        <Compass size={16} aria-hidden="true" />
        <span>{label}</span>
      </button>
    </div>
  );
}

export function RisuOnboardingModal({
  open,
  chatId,
  onboarding,
  disabled = false,
  onClose,
  onRefresh,
}: {
  open: boolean;
  chatId: string;
  onboarding: ReaderRisuOnboarding;
  disabled?: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const shadowHostRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  const titleId = useId();
  const requestSeq = useRef(0);
  const isOpenRef = useRef(open);
  isOpenRef.current = open;

  const questions = useMemo<RisuOnboardingQuestion[]>(
    () => (onboarding.questions ?? []).filter((q) => q.varName.trim().length > 0),
    [onboarding.questions]
  );
  const isHtmlMode = onboarding.mode === 'html';
  const isFullCustom = isHtmlMode && onboarding.fullCustomHTML;

  const [loading, setLoading] = useState(open);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [resolvedVars, setResolvedVars] = useState<Record<string, string>>({});
  const [renderedHtml, setRenderedHtml] = useState('');
  const [showRequiredErrors, setShowRequiredErrors] = useState(false);
  const [hasCustomCloseAction, setHasCustomCloseAction] = useState(false);

  const resolvedVarsRef = useRef(resolvedVars);
  resolvedVarsRef.current = resolvedVars;
  const dirtyHtmlVarsRef = useRef<Record<string, string>>({});
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const missingQuestionIds = useMemo(() => {
    if (isHtmlMode) return new Set<string>();
    return new Set(
      questions
        .filter((q) => q.required && !isOnboardingQuestionAnswered(q, answers))
        .map((q) => q.id)
    );
  }, [isHtmlMode, questions, answers]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      isOpenRef.current = false;
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // Fallback light-dismiss when native `closedby="any"` is unavailable (Modern Web Guidance)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && !busyRef.current) onClose();
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const seq = ++requestSeq.current;
    dirtyHtmlVarsRef.current = {};
    setLoading(true);
    setError(null);
    setShowRequiredErrors(false);
    void callEndpoint(
      risuEndpoints.renderOnboarding,
      { chatId, target: 'modal', ...readViewportDimensions() },
      controller.signal
    )
      .then((res) => {
        if (controller.signal.aborted || seq !== requestSeq.current) return;
        setResolvedVars(res.resolved);
        if (isHtmlMode) {
          setRenderedHtml(res.html);
        } else {
          const initial: Record<string, string> = {};
          for (const q of questions) {
            if (Object.hasOwn(res.resolved, q.varName)) {
              initial[q.varName] = res.resolved[q.varName]!;
            }
          }
          setAnswers(initial);
        }
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || seq !== requestSeq.current) return;
        setError(toUiMessage(caught, '온보딩 화면을 불러오지 못했어요.'));
      })
      .finally(() => {
        if (!controller.signal.aborted && seq === requestSeq.current) setLoading(false);
      });
    return () => controller.abort();
  }, [open, chatId, isHtmlMode, questions]);

  const notifyAfterChange = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.chatVariables(chatId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.risuOnboardingFabPrefix(chatId) }),
    ]);
    await onRefresh();
  };

  const runAction = async (
    action: 'done' | 'skip',
    setVars?: Record<string, string>
  ): Promise<void> => {
    if (busyRef.current || disabledRef.current) return;
    setBusy(true);
    setError(null);
    requestSeq.current += 1;
    const dirtySnapshot =
      isHtmlMode && action === 'done' ? { ...dirtyHtmlVarsRef.current } : undefined;
    const mergedSet: Record<string, string> | undefined =
      dirtySnapshot || setVars ? { ...dirtySnapshot, ...setVars } : undefined;
    try {
      await callEndpoint(risuEndpoints.applyOnboarding, {
        chatId,
        action,
        ...(mergedSet && Object.keys(mergedSet).length > 0 ? { set: mergedSet } : {}),
      });
      if (action === 'skip') {
        dirtyHtmlVarsRef.current = {};
      } else if (mergedSet) {
        for (const [key, value] of Object.entries(mergedSet)) {
          if (dirtyHtmlVarsRef.current[key] === value) {
            delete dirtyHtmlVarsRef.current[key];
          }
        }
      }
      await notifyAfterChange();
      onClose();
    } catch (caught) {
      setError(toUiMessage(caught, '온보딩 설정을 저장하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  };

  const commitHtmlVariables = async (
    vars: Record<string, string>,
    options: { renderModal: boolean } = { renderModal: true }
  ): Promise<void> => {
    if (disabledRef.current || Object.keys(vars).length === 0) return;
    const seq = ++requestSeq.current;
    const savedScrollTop = bodyRef.current?.scrollTop ?? 0;
    const nextResolved = { ...resolvedVarsRef.current, ...vars };
    resolvedVarsRef.current = nextResolved;
    setResolvedVars(nextResolved);
    if (shadowRef.current) {
      syncBoundElements(shadowRef.current, nextResolved, false);
    }
    setError(null);
    try {
      const res = await callEndpoint(risuEndpoints.applyOnboarding, {
        chatId,
        action: 'set-vars',
        set: vars,
        renderModal: options.renderModal,
        ...readViewportDimensions(),
      });
      for (const [key, value] of Object.entries(vars)) {
        if (dirtyHtmlVarsRef.current[key] === value) {
          delete dirtyHtmlVarsRef.current[key];
        }
      }
      if (seq !== requestSeq.current) return;
      setResolvedVars(res.resolved);
      if (options.renderModal && res.html !== undefined) {
        setRenderedHtml(res.html);
      }
      void notifyAfterChange();
      if (options.renderModal) {
        requestAnimationFrame(() => {
          if (bodyRef.current) bodyRef.current.scrollTop = savedScrollTop;
        });
      }
    } catch (caught) {
      if (seq !== requestSeq.current) return;
      setError(toUiMessage(caught, '변수를 저장하지 못했어요.'));
    }
  };

  const actionHandlersRef = useRef({
    runAction,
    commitHtmlVariables,
    onClose,
  });
  actionHandlersRef.current = { runAction, commitHtmlVariables, onClose };

  const sanitizedHtml = useMemo(
    () => (isHtmlMode && renderedHtml ? sanitizeRisuOnboardingHtml(renderedHtml) : ''),
    [isHtmlMode, renderedHtml]
  );

  // Mount and bind Shadow DOM for HTML mode
  useLayoutEffect(() => {
    if (!open || !isHtmlMode || !shadowHostRef.current) return;
    const host = shadowHostRef.current;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadowRef.current = shadow;
    const style = document.createElement('style');
    style.textContent = SHADOW_BASE_CSS;
    const container = document.createElement('div');
    container.className = 'chattext risu-onboarding-html';
    container.innerHTML = sanitizedHtml;
    shadow.replaceChildren(style, container);
    syncBoundElements(container, resolvedVarsRef.current, true);
    setHasCustomCloseAction(
      Boolean(
        container.querySelector(
          `[${RISU_ONBOARDING_ACTION_ATTR}="done" i], [${RISU_ONBOARDING_ACTION_ATTR}="skip" i], [${RISU_ONBOARDING_ACTION_ATTR}="close" i]`
        )
      )
    );

    const readControlValue = (target: Element): { varName: string; value: string } | null => {
      if (!isFormControl(target) || !target.hasAttribute(RISU_ONBOARDING_VAR_NAME_ATTR)) {
        return null;
      }
      const varName = target.getAttribute(RISU_ONBOARDING_VAR_NAME_ATTR);
      if (!varName) return null;
      const fixedValue = target.getAttribute(RISU_ONBOARDING_VAR_VALUE_ATTR);
      if (target instanceof HTMLInputElement && target.type === 'checkbox') {
        return { varName, value: target.checked ? (fixedValue ?? '1') : '0' };
      }
      if (target instanceof HTMLInputElement && target.type === 'radio') {
        if (!target.checked) return null;
        return { varName, value: fixedValue ?? target.value };
      }
      return { varName, value: target.value };
    };

    const handleClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const varTarget = target?.closest?.(`[${RISU_ONBOARDING_VAR_NAME_ATTR}]`);
      const actionTarget = target?.closest?.(`[${RISU_ONBOARDING_ACTION_ATTR}]`);

      let pendingSet: Record<string, string> | undefined;
      if (varTarget && container.contains(varTarget) && !isFormControl(varTarget)) {
        event.preventDefault();
        const varName = varTarget.getAttribute(RISU_ONBOARDING_VAR_NAME_ATTR);
        if (varName) {
          const varValue = varTarget.getAttribute(RISU_ONBOARDING_VAR_VALUE_ATTR) ?? '';
          const nextValue =
            varTarget.getAttribute(RISU_ONBOARDING_VAR_MODE_ATTR) === 'toggle'
              ? toggleOnboardingMultipleValue(resolvedVarsRef.current[varName], varValue)
              : varValue;
          pendingSet = { [varName]: nextValue };
        }
      }

      if (actionTarget && container.contains(actionTarget)) {
        const action = actionTarget.getAttribute(RISU_ONBOARDING_ACTION_ATTR)?.toLowerCase();
        if (action === 'done') {
          event.preventDefault();
          void actionHandlersRef.current.runAction('done', pendingSet);
          return;
        }
        if (action === 'skip') {
          event.preventDefault();
          void actionHandlersRef.current.runAction('skip');
          return;
        }
        if (action === 'close') {
          event.preventDefault();
          const flushVars = { ...dirtyHtmlVarsRef.current, ...pendingSet };
          if (Object.keys(flushVars).length > 0) {
            void actionHandlersRef.current.commitHtmlVariables(flushVars, { renderModal: false });
          }
          actionHandlersRef.current.onClose();
          return;
        }
      }

      if (pendingSet) {
        void actionHandlersRef.current.commitHtmlVariables(pendingSet, { renderModal: true });
      }
    };

    const handleInput = (event: Event) => {
      const parsed = readControlValue(event.target as Element);
      if (!parsed) return;
      dirtyHtmlVarsRef.current[parsed.varName] = parsed.value;
      const nextResolved = { ...resolvedVarsRef.current, [parsed.varName]: parsed.value };
      resolvedVarsRef.current = nextResolved;
      setResolvedVars(nextResolved);
      syncBoundElements(container, nextResolved, false);
    };

    const handleChange = (event: Event) => {
      if (busyRef.current) return;
      const parsed = readControlValue(event.target as Element);
      if (!parsed) return;
      dirtyHtmlVarsRef.current[parsed.varName] = parsed.value;
      void actionHandlersRef.current.commitHtmlVariables(
        { [parsed.varName]: parsed.value },
        { renderModal: true }
      );
    };

    container.addEventListener('click', handleClick);
    container.addEventListener('input', handleInput);
    container.addEventListener('change', handleChange);
    return () => {
      container.removeEventListener('click', handleClick);
      container.removeEventListener('input', handleInput);
      container.removeEventListener('change', handleChange);
    };
  }, [open, isHtmlMode, sanitizedHtml]);

  const title = onboarding.title.trim() || '캐릭터 온보딩';

  const handleFormSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (missingQuestionIds.size > 0) {
      setShowRequiredErrors(true);
      const firstInvalid = event.currentTarget.querySelector<HTMLElement>('[data-invalid="true"]');
      firstInvalid?.focus();
      return;
    }
    void runAction('done', answers);
  };

  return (
    <dialog
      ref={dialogRef}
      {...{ closedby: 'any' }}
      className={`risu-onboarding-dialog${isFullCustom ? ' is-full-custom' : ''}`}
      data-testid="risu-onboarding-dialog"
      aria-labelledby={isFullCustom ? undefined : titleId}
      aria-label={isFullCustom ? title : undefined}
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (isOpenRef.current) onClose();
      }}
    >
      {!isFullCustom && (
        <header className="risu-onboarding-header">
          <Compass size={20} className="risu-onboarding-banner-icon" aria-hidden="true" />
          <h1 id={titleId} className="risu-onboarding-header-title">
            {title}
          </h1>
          <IconButton
            className="secondary"
            label={`${title} 닫기`}
            icon={CloseIcon}
            disabled={busy}
            onClick={onClose}
          />
        </header>
      )}

      <div ref={bodyRef} className="risu-onboarding-body">
        {isFullCustom &&
          !loading &&
          !hasCustomCloseAction &&
          (Boolean(renderedHtml) || Boolean(error)) && (
            <div
              className="risu-onboarding-fallback-actions"
              data-testid="risu-onboarding-fallback-actions"
            >
              <button
                type="button"
                className="secondary"
                data-testid="risu-onboarding-fallback-skip"
                disabled={busy || disabled}
                onClick={() => void runAction('skip')}
              >
                {'건너뛰기'}
              </button>
              <button
                type="button"
                className="primary"
                data-testid="risu-onboarding-fallback-done"
                disabled={busy || disabled}
                onClick={() => void runAction('done')}
              >
                {'완료'}
              </button>
              <button
                type="button"
                className="ghost icon-button risu-onboarding-fallback-close"
                data-testid="risu-onboarding-fallback-close"
                aria-label={`${title} 닫기`}
                disabled={busy}
                onClick={onClose}
              >
                <CloseIcon size={16} aria-hidden="true" />
              </button>
            </div>
          )}

        {error && (
          <p className="risu-onboarding-status" role="alert">
            {error}
          </p>
        )}

        {isHtmlMode ? (
          <>
            {loading && !renderedHtml && (
              <p className="risu-onboarding-loading" role="status">
                {'온보딩 화면을 준비하고 있어요...'}
              </p>
            )}
            <div
              ref={shadowHostRef}
              className="risu-onboarding-html-host"
              data-testid="risu-onboarding-html-host"
              hidden={loading && !renderedHtml}
            />
          </>
        ) : (
          <form
            id={`${titleId}-form`}
            className="risu-onboarding-form"
            noValidate
            onSubmit={handleFormSubmit}
          >
            {onboarding.description.trim() && (
              <p className="risu-onboarding-desc">{onboarding.description}</p>
            )}
            {questions.map((question) => {
              const invalid = showRequiredErrors && missingQuestionIds.has(question.id);
              const errorId = `${titleId}-err-${question.id}`;
              const current = answers[question.varName] ?? '';
              if (question.type === 'text') {
                const inputId = `${titleId}-input-${question.id}`;
                return (
                  <div key={question.id} className="risu-onboarding-question">
                    <label htmlFor={inputId} className="risu-onboarding-question-title">
                      {question.title || question.varName}
                      {question.required && (
                        <span className="risu-onboarding-required" aria-hidden="true">
                          {'*'}
                        </span>
                      )}
                    </label>
                    {question.description.trim() && (
                      <p className="risu-onboarding-question-desc">{question.description}</p>
                    )}
                    <input
                      id={inputId}
                      type="text"
                      className="risu-onboarding-text-input"
                      name={question.varName}
                      value={current}
                      placeholder={question.placeholder}
                      required={question.required}
                      disabled={busy || disabled}
                      aria-invalid={invalid ? 'true' : undefined}
                      aria-describedby={invalid ? errorId : undefined}
                      data-invalid={invalid ? 'true' : undefined}
                      onChange={(event) => {
                        const nextVal = event.target.value;
                        setAnswers((prev) => ({ ...prev, [question.varName]: nextVal }));
                      }}
                    />
                    {invalid && (
                      <p id={errorId} className="risu-onboarding-field-error" role="alert">
                        {'필수 항목을 입력해 주세요.'}
                      </p>
                    )}
                  </div>
                );
              }
              const selectedMultiple =
                question.type === 'multiple' ? parseOnboardingMultipleValue(current) : [];
              return (
                <fieldset
                  key={question.id}
                  className="risu-onboarding-question"
                  aria-describedby={invalid ? errorId : undefined}
                >
                  <legend className="risu-onboarding-question-title">
                    {question.title || question.varName}
                    {question.required && (
                      <span className="risu-onboarding-required" aria-hidden="true">
                        {'*'}
                      </span>
                    )}
                  </legend>
                  {question.description.trim() && (
                    <p className="risu-onboarding-question-desc">{question.description}</p>
                  )}
                  <div className="risu-onboarding-options">
                    {question.options.map((option, optIdx) => {
                      const optVal = getOnboardingOptionValue(option);
                      const checked =
                        question.type === 'multiple'
                          ? selectedMultiple.includes(optVal)
                          : current === optVal;
                      const optId = `${titleId}-${question.id}-opt-${optIdx}`;
                      return (
                        <label
                          key={`${optIdx}:${optVal}`}
                          htmlFor={optId}
                          className={`risu-onboarding-option${checked ? ' is-selected' : ''}`}
                        >
                          <input
                            id={optId}
                            type={question.type === 'multiple' ? 'checkbox' : 'radio'}
                            name={`${titleId}-${question.id}`}
                            value={optVal}
                            checked={checked}
                            disabled={busy || disabled}
                            data-invalid={invalid && optIdx === 0 ? 'true' : undefined}
                            onChange={() => {
                              setAnswers((prev) => ({
                                ...prev,
                                [question.varName]:
                                  question.type === 'multiple'
                                    ? toggleOnboardingMultipleValue(prev[question.varName], optVal)
                                    : optVal,
                              }));
                            }}
                          />
                          <span>{option.label || optVal}</span>
                        </label>
                      );
                    })}
                  </div>
                  {invalid && (
                    <p id={errorId} className="risu-onboarding-field-error" role="alert">
                      {'필수 항목을 선택해 주세요.'}
                    </p>
                  )}
                </fieldset>
              );
            })}
          </form>
        )}
      </div>

      {!isFullCustom && (
        <footer className="risu-onboarding-footer">
          <button
            type="button"
            className="secondary"
            data-testid="risu-onboarding-skip"
            disabled={busy || disabled}
            onClick={() => void runAction('skip')}
          >
            {'건너뛰기'}
          </button>
          {isHtmlMode ? (
            <button
              type="button"
              className="primary"
              data-testid="risu-onboarding-done"
              disabled={busy || disabled}
              onClick={() => void runAction('done')}
            >
              {'완료'}
            </button>
          ) : (
            <button
              type="submit"
              form={`${titleId}-form`}
              className="primary"
              data-testid="risu-onboarding-done"
              disabled={busy || disabled}
            >
              {'완료'}
            </button>
          )}
        </footer>
      )}
    </dialog>
  );
}
