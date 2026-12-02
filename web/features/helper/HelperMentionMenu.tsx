import type { HelperContextReference } from '../../../core/helper.js';
import { formatNumber } from '../../lib/format.js';
import { referenceKey } from './helper-mentions.js';

export function helperReferenceKindLabel(ref: HelperContextReference): string {
  if (ref.kind === 'scene') return '장면';
  if (ref.kind === 'outline') return '플롯';
  if (ref.kind === 'prompt-preset') return '프롬프트';
  if (ref.role === 'bot') return '봇';
  if (ref.role === 'persona') return '페르소나';
  if (ref.role === 'module') return '모듈';
  return '자료';
}

export function helperReferenceLabel(ref: HelperContextReference): string {
  if (ref.kind === 'scene') {
    if (ref.sceneNumber !== undefined)
      return ref.title
        ? `장면 ${formatNumber(Number(ref.sceneNumber))}: ${ref.title}`
        : `장면 ${formatNumber(Number(ref.sceneNumber))}`;
    return ref.title || '장면';
  }
  return ref.title || helperReferenceKindLabel(ref);
}

export function HelperMentionMenu({
  items,
  selectedIndex,
  loading,
  onSelect,
  onHover,
}: {
  items: HelperContextReference[];
  selectedIndex: number;
  loading: boolean;
  onSelect: (item: HelperContextReference) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div
      className="helper-mention-menu"
      role="listbox"
      aria-label={'참고할 대상 선택'}
      data-testid="helper-mention-menu"
      data-keyboard-overlay=""
    >
      {items.length ? (
        items.map((item, index) => (
          <button
            key={referenceKey(item)}
            type="button"
            role="option"
            aria-selected={index === selectedIndex}
            className="helper-mention-option"
            data-selected={index === selectedIndex || undefined}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(item);
            }}
            onMouseEnter={() => onHover(index)}
          >
            <span className="helper-mention-kind">{helperReferenceKindLabel(item)}</span>
            <span className="helper-mention-title">{helperReferenceLabel(item)}</span>
          </button>
        ))
      ) : (
        <p className="helper-mention-empty" role="status">
          {loading ? '대상을 찾는 중이에요…' : '일치하는 장면이나 자료가 없어요.'}
        </p>
      )}
    </div>
  );
}
