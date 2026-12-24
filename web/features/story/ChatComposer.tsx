import {
  createContext,
  useContext,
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
  onBlur,
  value,
  ...props
}: InputProps) {
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? ownRef;
  const setGrown = useContext(ComposerGrowth);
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
  const resizeRef = useRef<() => void>(() => {});
  resizeRef.current = () => {
    const node = ref.current;
    if (!node) return;
    const form = node.closest('form.composer');
    const wasGrown = form?.classList.contains('grown');
    if (wasGrown) form?.classList.remove('grown');
    node.style.height = 'auto';
    const style = getComputedStyle(node);
    const single = Math.max(
      Number.parseFloat(style.minHeight),
      Number.parseFloat(style.lineHeight) +
        Number.parseFloat(style.paddingTop) +
        Number.parseFloat(style.paddingBottom)
    );
    const grown = !!value && (String(value).includes('\n') || node.scrollHeight > single + 1);
    if (wasGrown) form?.classList.add('grown');
    setGrown(grown);
    const maxHeight = computeComposerMaxHeight(node.ownerDocument?.defaultView);
    node.style.height = `${Math.min(node.scrollHeight, maxHeight)}px`;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure textarea height whenever value changes.
  useLayoutEffect(() => {
    resizeRef.current();
  }, [value]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const win = node.ownerDocument?.defaultView;
    let previousWidth = node.getBoundingClientRect().width;
    let previousViewport = getVisualViewportBounds(win);
    const observer = new ResizeObserver(() => {
      const width = node.getBoundingClientRect().width;
      if (width === previousWidth) return;
      previousWidth = width;
      resizeRef.current();
    });
    observer.observe(node);
    let frame = 0;
    const scheduleResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => resizeRef.current());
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
      observer.disconnect();
      unsubscribeViewport();
    };
  }, [ref]);
  return <textarea {...props} ref={ref} rows={1} value={value} {...submitHandlers} />;
}
