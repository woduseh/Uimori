import { type CSSProperties, useLayoutEffect, useRef } from 'react';
import {
  resolveThemeBackground,
  type ThemeBackground as Background,
} from '../../../core/theme-background.js';
import { useThemes } from './ThemeContext.js';
import './theme-background.css';

export function backgroundStyle(value: Background): CSSProperties {
  return {
    '--theme-background-image': value.imageHash
      ? `url("/api/package-image-blobs/${value.imageHash}")`
      : 'none',
    '--theme-background-blur': `${value.blur}px`,
    '--theme-background-light': String(value.lightOverlay / 100),
    '--theme-background-dark': String(value.darkOverlay / 100),
  } as CSSProperties;
}
export function ThemeBackground() {
  const { catalog, scope, disabled } = useThemes();
  const value = resolveThemeBackground(catalog.preferences, scope);
  const active = !disabled && Boolean(value.imageHash);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!active || !node) return;
    const stage = node.closest<HTMLElement>('.reader-stage');
    const workspace = node.closest<HTMLElement>('.story-workspace');
    stage?.setAttribute('data-has-theme-background', 'true');
    workspace?.setAttribute('data-has-theme-background', 'true');
    return () => {
      stage?.removeAttribute('data-has-theme-background');
      workspace?.removeAttribute('data-has-theme-background');
    };
  }, [active]);
  if (!active) return null;
  return (
    <div ref={ref} className="theme-background" aria-hidden="true" style={backgroundStyle(value)} />
  );
}
