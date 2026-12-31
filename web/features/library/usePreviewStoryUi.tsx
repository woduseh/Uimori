import { useCallback, useMemo } from 'react';
import { LegacyStoryUi, LazyStoryUi } from '../reader/LazyStoryUi.js';
import { hasStoryUi, parseStoryUiSync } from '../reader/story-ui-parser.js';

export function usePreviewStoryUi(storyUiText?: string, _options?: { isNativeWork?: boolean }) {
  const active = Boolean(storyUiText && hasStoryUi(storyUiText));
  const segments = useMemo(
    () =>
      active && storyUiText
        ? parseStoryUiSync(storyUiText).filter((part) => part.kind !== 'prose')
        : [],
    [active, storyUiText]
  );
  const renderStoryUi = useCallback(
    (index: number) => {
      const part = segments[index];
      if (!part || part.kind === 'prose') return null;
      if (part.kind !== 'ui') return <LegacyStoryUi text={part.text} />;
      return (
        <LazyStoryUi
          key={`${part.id}:${part.markup}`}
          segment={part}
          latest={false}
          actionNote={'미리보기에서는 선택을 실행하지 않아요.'}
        />
      );
    },
    [segments]
  );
  return {
    loading: false,
    renderStoryUi: active ? renderStoryUi : undefined,
  };
}
