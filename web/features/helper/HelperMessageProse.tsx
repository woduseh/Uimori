import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy } from 'lucide-react';
import { splitCompletedParagraphBlocks } from '../../../core/reading-markdown.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { PlainProse, Prose } from '../reader/Prose.js';

import { hasStoryUiMarkup, scanStoryUi, type StoryUiBlockSegment } from '#story-ui/scan';
import { LegacyStoryUi, LazyStoryUi } from '../reader/LazyStoryUi.js';

function CodeCopy({ text, index }: { text: string; index: number }) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <>
      <IconButton
        icon={state === 'copied' ? Check : Copy}
        label={state === 'copied' ? '도우미 응답 복사됨' : `코드 블록 ${index} 복사`}
        disabled={state === 'copying'}
        size={16}
        onClick={async () => {
          setState('copying');
          try {
            if (!navigator.clipboard) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(text);
            setState('copied');
          } catch {
            setState('failed');
          }
        }}
      />
      <span className="sr-only" role="status">
        {state === 'copied' ? '도우미 응답을 복사했어요.' : ''}
      </span>
      {state === 'failed' && (
        <span className="error" role="alert">
          {'응답을 복사하지 못했어요.'}
        </span>
      )}
    </>
  );
}

export const HelperMessageProse = memo(function HelperMessageProse({
  text,
  children,
}: {
  text: string;
  children?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const storyBlocks = useMemo(
    () =>
      hasStoryUiMarkup(text)
        ? scanStoryUi(text).filter((part) => part.kind !== 'prose')
        : undefined,
    [text]
  );
  const [slots, setSlots] = useState<{ host: HTMLElement; text: string; language: string }[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new answer replaces Prose's compiled DOM.
  useLayoutEffect(() => {
    const blocks = [...(root.current?.querySelectorAll<HTMLElement>('pre > code') ?? [])];
    const next = blocks.map((code) => {
      const host = document.createElement('div');
      host.className = 'helper-code-toolbar';
      code.parentElement!.before(host);
      return {
        host,
        text: code.textContent ?? '',
        language: [...code.classList].find((name) => name.startsWith('language-'))?.slice(9) ?? '',
      };
    });
    setSlots((previous) => (previous.length === 0 && next.length === 0 ? previous : next));
    return () => {
      for (const slot of next) slot.host.remove();
    };
  }, [text]);
  return (
    <div ref={root} className="helper-prose">
      <Prose
        text={text}
        storySlots={storyBlocks}
        renderStorySlot={(id) => {
          const block = storyBlocks?.find((part) => part.id === id);
          if (!block || block.kind === 'prose') return null;
          if (block.kind !== 'ui') return <LegacyStoryUi text={block.text} />;
          return (
            <LazyStoryUi
              segment={block as StoryUiBlockSegment}
              latest={false}
              actionNote={'미리보기 화면이라 선택을 보낼 수 없어요.'}
            />
          );
        }}
      />
      {children}
      {slots.map((slot, index) =>
        createPortal(
          <>
            <span className="helper-code-language">{slot.language}</span>
            <CodeCopy text={slot.text} index={index + 1} />
          </>,
          slot.host,
          String(index)
        )
      )}
    </div>
  );
});

export const StreamingHelperMessageProse = memo(function StreamingHelperMessageProse({
  text,
}: {
  text: string;
}) {
  const { blocks, pending } = splitCompletedParagraphBlocks(text);
  const last = hasStoryUiMarkup(pending)
    ? scanStoryUi(pending, { streaming: true }).at(-1)
    : undefined;
  const composing = (last?.kind === 'ui' && Boolean(last.streaming)) || last?.kind === 'legacy';
  const pendingText = composing && last ? pending.slice(0, last.start) : pending;
  return (
    <div className="helper-prose-stream">
      {blocks.map((block, index) => (
        <HelperMessageProse key={index} text={block} />
      ))}
      {pendingText && (
        <div className="helper-prose">
          <p className="streaming-pending">
            <PlainProse text={pendingText} />
          </p>
        </div>
      )}
      {composing && (
        <LoadingState presentation="placeholder" label={'이야기 화면을 구성하는 중이에요…'} />
      )}
    </div>
  );
});
