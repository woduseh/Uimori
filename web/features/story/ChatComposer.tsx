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
import { useTextareaSubmit } from '../../ui/useTextareaSubmit.js';

export function sendKeyLabel(enterSend: boolean) {
  if (enterSend) return 'Enter';
  return isApplePlatform() ? 'Cmd+Enter' : 'Ctrl+Enter';
}

const ComposerGrowth = createContext<(grown: boolean) => void>(() => {});

export function ChatComposer({ className = '', children, ...props }: ComponentProps<'form'>) {
  const [grown, setGrown] = useState(false);
  return (
    <ComposerGrowth.Provider value={setGrown}>
      <form {...props} className={`composer${grown ? ' grown' : ''} ${className}`}>
        {children}
      </form>
    </ComposerGrowth.Provider>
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
    const maxHeight = Math.min(Math.round((globalThis.innerHeight || 900) * 0.45), 440);
    node.style.height = `${Math.min(node.scrollHeight, maxHeight)}px`;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure textarea height whenever value changes.
  useLayoutEffect(() => {
    resizeRef.current();
  }, [value]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let previousWidth = node.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const width = node.getBoundingClientRect().width;
      if (width === previousWidth) return;
      previousWidth = width;
      resizeRef.current();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return <textarea {...props} ref={ref} rows={1} value={value} {...submitHandlers} />;
}
