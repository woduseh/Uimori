import type { LucideIcon } from 'lucide-react';
import { Fragment, useEffect, useRef } from 'react';
import { ScrollStrip } from './ScrollStrip.js';

export type SettingsSectionStripItem = {
  id: string;
  label: string;
  icon: LucideIcon;
  group?: string;
  panelId?: string;
};

export function SettingsSectionStrip({
  label,
  items,
  value,
  onSelect,
  idPrefix,
}: {
  label: string;
  items: readonly SettingsSectionStripItem[];
  value: string;
  onSelect: (id: string) => void;
  idPrefix?: string;
}) {
  const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
  const didScrollInitial = useRef(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const activeButton = buttonsRef.current.get(value);
      if (!activeButton || activeButton.offsetWidth === 0) return;
      const reducedMotion =
        typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      activeButton.scrollIntoView({
        inline: 'center',
        block: 'nearest',
        behavior: !didScrollInitial.current || reducedMotion ? 'instant' : 'smooth',
      });
      didScrollInitial.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [value]);

  const moveFocus = (nextIndex: number) => {
    const nextItem = items[nextIndex];
    if (!nextItem) return;
    onSelect(nextItem.id);
    buttonsRef.current.get(nextItem.id)?.focus();
  };

  return (
    <div className="settings-section-strip">
      <ScrollStrip
        className="settings-section-strip-list"
        role="tablist"
        aria-label={label}
        onKeyDown={(event) => {
          const index = items.findIndex((item) => item.id === value);
          if (index < 0) return;
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : event.key === 'ArrowRight'
                  ? (index + 1) % items.length
                  : event.key === 'ArrowLeft'
                    ? (index - 1 + items.length) % items.length
                    : -1;
          if (next < 0) return;
          event.preventDefault();
          moveFocus(next);
        }}
      >
        {items.map((item, index) => {
          const Icon = item.icon;
          const selected = item.id === value;
          const showDivider =
            index > 0 && item.group !== undefined && item.group !== items[index - 1]?.group;
          return (
            <Fragment key={item.id}>
              {showDivider && (
                <span className="settings-section-strip-divider" aria-hidden="true" />
              )}
              <button
                ref={(node) => {
                  if (node) buttonsRef.current.set(item.id, node);
                  else buttonsRef.current.delete(item.id);
                }}
                type="button"
                role="tab"
                id={idPrefix ? `${idPrefix}-${item.id}-strip-tab` : undefined}
                className="settings-section-chip"
                aria-selected={selected}
                aria-controls={item.panelId}
                tabIndex={selected ? 0 : -1}
                onClick={() => onSelect(item.id)}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            </Fragment>
          );
        })}
      </ScrollStrip>
    </div>
  );
}
