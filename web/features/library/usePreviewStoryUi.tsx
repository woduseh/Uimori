import { useCallback, useMemo } from 'react';
import { InvalidStoryUi } from '../reader/InvalidStoryUi.js';
import { StoryUi } from '../reader/LazyStoryUi.js';
import { hasStoryUi, useStoryUiParser } from '../reader/story-ui-parser.js';

export function usePreviewStoryUi(storyUiText?: string, options?: { isNativeWork?: boolean }) {
  const isNativeWork = options?.isNativeWork;
  const active = Boolean(storyUiText && hasStoryUi(storyUiText));
  const parser = useStoryUiParser(active);
  const segments = useMemo(
    () =>
      active && parser && storyUiText
        ? parser(storyUiText).filter((part) => part.kind !== 'prose')
        : [],
    [active, parser, storyUiText]
  );
  const renderStoryUi = useCallback(
    (index: number) => {
      const part = segments[index];
      if (!part || part.kind === 'pending') return null;
      if (part.kind !== 'ui') return <InvalidStoryUi text={part.text} />;
      return (
        <StoryUi
          key={`${part.id}:${JSON.stringify(part.messages)}`}
          segment={part}
          disableVariableSync={isNativeWork}
          allowRegex={isNativeWork ? false : undefined}
          latest={false}
          actionNote={'미리보기에서는 선택을 실행하지 않아요.'}
        />
      );
    },
    [segments, isNativeWork]
  );
  return {
    loading: active && !parser,
    renderStoryUi: active ? renderStoryUi : undefined,
  };
}
