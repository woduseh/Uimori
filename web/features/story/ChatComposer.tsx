import {
  createContext,
  useCallback,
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

function wraps(node: HTMLTextAreaElement) {
  const style = getComputedStyle(node);
  const single = Math.max(
    Number.parseFloat(style.minHeight),
    Number.parseFloat(style.lineHeight) +
      Number.parseFloat(style.paddingTop) +
      Number.parseFloat(style.paddingBottom)
  );
  return node.scrollHeight > single + 1;
}

function needsOwnRow(node: HTMLTextAreaElement, form: Element) {
  if (!node.value) return false;
  if (node.value.includes('\n') || wraps(node)) return true;
  if (!form.classList.contains('grown')) return false;
  // Only a single visual line in the wide row might fit between the buttons.
  form.classList.remove('grown');
  const grown = wraps(node);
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
  const resize = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    const form = node.closest('form.composer');
    const autoSize = form && CSS.supports('field-sizing', 'content');
    if (!autoSize) node.style.height = 'auto';
    if (form) setGrown(needsOwnRow(node, form));
    if (autoSize) return;
    const maxHeight = computeComposerMaxHeight(node.ownerDocument.defaultView);
    node.style.height = `${Math.min(node.scrollHeight, maxHeight)}px`;
  }, [ref, setGrown]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure textarea height whenever value changes.
  useLayoutEffect(resize, [resize, value]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let previousSize = node.getBoundingClientRect();
    const observer = new ResizeObserver(() => {
      const size = node.getBoundingClientRect();
      const narrower = size.width < previousSize.width;
      const shorter = size.height < previousSize.height;
      if (size.width !== previousSize.width) resize();
      previousSize = size;
      if ((narrower || shorter) && node === node.ownerDocument.activeElement) {
        revealTextareaCaret(node);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, resize]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || (node.closest('form.composer') && CSS.supports('field-sizing', 'content'))) return;
    const win = node.ownerDocument.defaultView;
    let previousViewport = getVisualViewportBounds(win);
    let frame = 0;
    const scheduleResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(resize);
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
  return <textarea {...props} ref={ref} rows={1} value={value} {...submitHandlers} />;
}
