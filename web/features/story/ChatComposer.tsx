import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';

import { isApplePlatform } from '../../lib/shortcut-bindings.js';
import {
  getVisualViewportBounds,
  subscribeVisualViewport,
  type ViewportWindowLike,
} from '../../lib/visual-viewport.js';
import { useTextareaSubmit } from '../../ui/useTextareaSubmit.js';
import { revealTextareaCaret } from '../../ui/textarea-position.js';
import { MOBILE_VIEWPORT_MAX_WIDTH } from '../../ui/window-viewport.js';

export function computeComposerMaxHeight(win?: ViewportWindowLike | null): number {
  const viewport = getVisualViewportBounds(win);
  const height = viewport.height || 900;
  const layoutWidth = win?.innerWidth ?? viewport.width;
  const mobile = layoutWidth > 0 && layoutWidth <= MOBILE_VIEWPORT_MAX_WIDTH;
  return mobile
    ? Math.min(Math.round(height * 0.38), 240)
    : Math.min(Math.round(height * 0.45), 440);
}

export function sendKeyLabel(enterSend: boolean) {
  if (enterSend) return 'Enter';
  return isApplePlatform() ? 'Cmd+Enter' : 'Ctrl+Enter';
}

const ComposerGrowth = createContext<(grown: boolean) => void>(() => {});
const ComposerGrownState = createContext(false);

export function useComposerGrown(): boolean {
  return useContext(ComposerGrownState);
}

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('field-sizing', 'content')
    : false;

export function ChatComposer({ className = '', children, ...props }: ComponentProps<'form'>) {
  const [grown, setGrown] = useState(false);
  return (
    <ComposerGrownState value={grown}>
      <ComposerGrowth value={setGrown}>
        <form {...props} className={`composer${grown ? ' grown' : ''} ${className}`}>
          {children}
        </form>
      </ComposerGrowth>
    </ComposerGrownState>
  );
}

function measureSingleLineHeight(node: HTMLTextAreaElement) {
  const style = getComputedStyle(node);
  return Math.max(
    Number.parseFloat(style.minHeight) || 0,
    (Number.parseFloat(style.lineHeight) || 0) +
      (Number.parseFloat(style.paddingTop) || 0) +
      (Number.parseFloat(style.paddingBottom) || 0)
  );
}

function wraps(node: HTMLTextAreaElement, single: number) {
  return node.scrollHeight > single + 1;
}

type GrowthMetrics = {
  singleHeight: number;
  singleHeightGrown: number;
  width: number;
  valueLength: number;
};

function needsOwnRow(
  node: HTMLTextAreaElement,
  form: Element,
  metrics: GrowthMetrics,
  widthGrew: boolean
) {
  const text = node.value;
  if (!text) {
    metrics.valueLength = 0;
    return false;
  }
  const previousLength = metrics.valueLength;
  metrics.valueLength = text.length;
  if (text.includes('\n')) return true;

  const isGrown = form.classList.contains('grown');
  // Once grown, adding more characters on the same/narrower width cannot fit back on one line;
  // skip removing/re-adding `.grown` (which forces a double style+layout pass per keystroke).
  if (isGrown && !widthGrew && text.length >= previousLength) return true;

  let currentSingle = isGrown ? metrics.singleHeightGrown : metrics.singleHeight;
  if (currentSingle <= 0) {
    currentSingle = measureSingleLineHeight(node);
    if (isGrown) metrics.singleHeightGrown = currentSingle;
    else metrics.singleHeight = currentSingle;
  }
  if (wraps(node, currentSingle)) return true;
  if (!isGrown) return false;
  // Only a single visual line in the wide row might fit between the buttons.
  form.classList.remove('grown');
  if (metrics.singleHeight <= 0) {
    metrics.singleHeight = measureSingleLineHeight(node);
  }
  const grown = wraps(node, metrics.singleHeight);
  form.classList.add('grown');
  return grown;
}

type InputProps = Omit<ComponentProps<'textarea'>, 'ref' | 'rows'> & {
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  enterSend: boolean;
  resetKey?: string;
  onSend: (currentValue?: string) => void;
};

export function ComposerInput({
  inputRef,
  enterSend,
  resetKey,
  onSend,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onFocus,
  onBlur,
  value,
  ...props
}: InputProps) {
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? ownRef;
  const setGrown = useContext(ComposerGrowth);
  const growthMetrics = useRef<GrowthMetrics>({
    singleHeight: 0,
    singleHeightGrown: 0,
    width: 0,
    valueLength: 0,
  });
  const submitHandlers = useTextareaSubmit({
    ref,
    enterSend,
    disabled: props.disabled,
    readOnly: props.readOnly,
    resetKey,
    onSubmit: onSend,
    onKeyDown,
    onCompositionStart,
    onCompositionEnd,
    onBlur,
  });
  const resize = useCallback(
    (widthGrew = false) => {
      const node = ref.current;
      if (!node) return;
      const form = node.closest('form.composer');
      const nativeFieldSizing =
        SUPPORTS_FIELD_SIZING && (Boolean(form) || node.classList.contains('acp-composer-input'));
      if (!nativeFieldSizing) node.style.height = 'auto';
      if (form) setGrown(needsOwnRow(node, form, growthMetrics.current, widthGrew));
      if (nativeFieldSizing) return;
      const maxHeight = computeComposerMaxHeight(node.ownerDocument.defaultView);
      node.style.height = `${Math.min(node.scrollHeight, maxHeight)}px`;
    },
    [ref, setGrown]
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure textarea height whenever value changes.
  useLayoutEffect(() => {
    resize(false);
  }, [resize, value]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let previousSize = node.getBoundingClientRect();
    growthMetrics.current.width = previousSize.width;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0];
      const nextWidth = box ? box.inlineSize : node.getBoundingClientRect().width;
      const nextHeight = box ? box.blockSize : node.getBoundingClientRect().height;
      const widthChanged = Math.abs(nextWidth - previousSize.width) > 0.5;
      const widthGrew = nextWidth > previousSize.width + 0.5;
      const narrower = nextWidth < previousSize.width - 0.5;
      const shorter = nextHeight < previousSize.height - 0.5;
      if (widthChanged) {
        growthMetrics.current.singleHeight = 0;
        growthMetrics.current.singleHeightGrown = 0;
        growthMetrics.current.width = nextWidth;
        resize(widthGrew);
      }
      previousSize = { ...previousSize, width: nextWidth, height: nextHeight };
      if ((narrower || shorter) && node === node.ownerDocument.activeElement) {
        revealTextareaCaret(node);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, resize]);
  useLayoutEffect(() => {
    const node = ref.current;
    const nativeFieldSizing =
      SUPPORTS_FIELD_SIZING &&
      Boolean(
        node && (node.closest('form.composer') || node.classList.contains('acp-composer-input'))
      );
    if (!node || nativeFieldSizing) return;
    const win = node.ownerDocument.defaultView;
    let previousViewport = getVisualViewportBounds(win);
    let frame = 0;
    const scheduleResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => resize(false));
    };
    const unsubscribeViewport = subscribeVisualViewport(
      () => {
        const next = getVisualViewportBounds(win);
        if (next.height === previousViewport.height && next.width === previousViewport.width)
          return;
        previousViewport = next;
        scheduleResize();
      },
      win,
      { scroll: false }
    );
    return () => {
      cancelAnimationFrame(frame);
      unsubscribeViewport();
    };
  }, [ref, resize]);
  useEffect(
    () => () => {
      const workspace = ref.current?.closest('.composer-dock')?.closest('.story-workspace');
      workspace?.removeAttribute('data-composer-focused');
    },
    [ref]
  );
  return (
    <textarea
      {...props}
      ref={ref}
      rows={1}
      value={value}
      {...submitHandlers}
      onFocus={(event) => {
        const workspace = event.currentTarget
          .closest('.composer-dock')
          ?.closest('.story-workspace');
        workspace?.setAttribute('data-composer-focused', 'true');
        onFocus?.(event);
      }}
      onBlur={(event) => {
        const workspace = event.currentTarget
          .closest('.composer-dock')
          ?.closest('.story-workspace');
        workspace?.removeAttribute('data-composer-focused');
        submitHandlers.onBlur(event);
      }}
    />
  );
}
