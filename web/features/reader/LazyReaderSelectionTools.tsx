import { lazy, Suspense, useEffect, useState, type ComponentProps } from 'react';
import { selectedReaderText } from './reader-dom.js';
import type { ReaderSelectionTools as ReaderSelectionToolsComponent } from './ReaderSelectionTools.js';

const LazyTools = lazy(() =>
  import('./ReaderSelectionTools.js').then((module) => ({ default: module.ReaderSelectionTools }))
);

let loaded = false;

export function LazyReaderSelectionTools(
  props: ComponentProps<typeof ReaderSelectionToolsComponent>
) {
  const [activated, setActivated] = useState(loaded);

  useEffect(() => {
    if (activated || !props.enabled) return;
    const check = () => {
      if (!selectedReaderText(props.body.current)) return;
      loaded = true;
      setActivated(true);
    };
    check();
    document.addEventListener('selectionchange', check);
    document.addEventListener('pointerup', check);
    return () => {
      document.removeEventListener('selectionchange', check);
      document.removeEventListener('pointerup', check);
    };
  }, [activated, props.enabled, props.body]);

  if (!activated) return null;
  return (
    <Suspense fallback={null}>
      <LazyTools {...props} />
    </Suspense>
  );
}
