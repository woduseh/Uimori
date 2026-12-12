import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import './scroll-strip.css';

type Overflow = { start: boolean; end: boolean };

export function ScrollStrip({
  className = '',
  children,
  ...props
}: ComponentPropsWithoutRef<'div'>) {
  const viewport = useRef<HTMLDivElement>(null);
  const revealed = useRef<Element | null>(null);
  const [overflow, setOverflow] = useState<Overflow>({ start: false, end: false });
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const revealSelected = () => {
      const selected = element.querySelector<HTMLElement>(
        '[aria-selected="true"], [aria-checked="true"], [aria-pressed="true"]'
      );
      if (!selected || selected === revealed.current || element.clientWidth === 0) return;
      const instant =
        revealed.current === null ||
        (typeof matchMedia === 'function' &&
          matchMedia('(prefers-reduced-motion: reduce)').matches);
      revealed.current = selected;
      const offset =
        selected.getBoundingClientRect().left -
        element.getBoundingClientRect().left +
        element.scrollLeft;
      element.scrollTo({
        left: offset - (element.clientWidth - selected.offsetWidth) / 2,
        behavior: instant ? 'instant' : 'smooth',
      });
    };
    const measure = () => {
      revealSelected();
      const start = element.scrollLeft > 1;
      const end = element.scrollLeft < element.scrollWidth - element.clientWidth - 1;
      setOverflow((old) => (old.start === start && old.end === end ? old : { start, end }));
    };
    const observed = new Set<Element>();
    const resize = new ResizeObserver(measure);
    const syncChildren = () => {
      const current = new Set<Element>([element, ...element.children]);
      for (const node of observed) {
        if (!current.has(node)) {
          resize.unobserve(node);
          observed.delete(node);
        }
      }
      for (const node of current) {
        if (!observed.has(node)) {
          resize.observe(node);
          observed.add(node);
        }
      }
      measure();
    };
    const mutation = new MutationObserver(syncChildren);
    mutation.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'aria-checked', 'aria-pressed'],
    });
    syncChildren();
    element.addEventListener('scroll', measure, { passive: true });
    return () => {
      mutation.disconnect();
      resize.disconnect();
      element.removeEventListener('scroll', measure);
    };
  }, []);
  const scroll = (direction: 1 | -1) => {
    const element = viewport.current;
    if (element) element.scrollBy({ left: direction * element.clientWidth * 0.75 });
  };
  return (
    <div
      className="scroll-strip"
      data-overflow-start={overflow.start || undefined}
      data-overflow-end={overflow.end || undefined}
    >
      <div {...props} ref={viewport} className={`scroll-strip-viewport ${className}`}>
        {children}
      </div>
      <button
        type="button"
        className="scroll-strip-button start"
        tabIndex={-1}
        aria-hidden="true"
        disabled={!overflow.start}
        onClick={() => scroll(-1)}
      >
        <ChevronLeft size={18} />
      </button>
      <button
        type="button"
        className="scroll-strip-button end"
        tabIndex={-1}
        aria-hidden="true"
        disabled={!overflow.end}
        onClick={() => scroll(1)}
      >
        <ChevronRight size={18} />
      </button>
    </div>
  );
}
