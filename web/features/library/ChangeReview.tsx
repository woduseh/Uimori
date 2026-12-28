import {
  Fragment,
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Dialog } from '../../ui/Dialog.js';
import { formatNumber } from '../../lib/format.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import {
  readPresentationChoice,
  writePresentationSetting,
} from '../../lib/presentation-settings.js';
import { storageKeys } from '../../lib/storage-keys.js';
import {
  ProseHunk,
  TextDiffDocument,
  TextDiffStats,
  textDiffOmission,
  type TextDiffLayout,
} from '../../ui/TextDiffView.js';
import { reviewTotals, type ReviewCard, type ReviewSection } from './change-review.js';
import { DropdownIcon, ForwardIcon, UndoIcon } from '../../ui/ui-icons.js';
import './change-review.css';
import { SegmentedControl } from '../../ui/SegmentedControl.js';

const LAYOUTS = ['split', 'unified'] as const;
const WIDE_MEDIA = '(min-width: 960px)';
const LAZY_MARGIN = '800px 0px';
const LINE_HEIGHT = 20;
const CURRENT_OFFSET = 24;

function useWideLayout() {
  const [wide, setWide] = useState(() => matchMedia(WIDE_MEDIA).matches);
  useEffect(() => {
    const media = matchMedia(WIDE_MEDIA);
    const update = () => setWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}

const cardDomId = (prefix: string, card: ReviewCard<string>) =>
  `${prefix}-${encodeURIComponent(card.id).replaceAll('%', '_')}`;

function shownValue(value: unknown) {
  if (value === undefined || value === null || value === '') return '비어 있음';
  if (typeof value === 'boolean') return value ? '켬' : '끔';
  return String(value);
}

function estimatedHeight(card: ReviewCard<string>) {
  const { view } = card;
  if (view.type !== 'text' || 'omitted' in view.diff) return 40;
  let lines = 0;
  for (const hunk of view.diff.hunks)
    for (const segment of hunk.segments) {
      const breaks = segment.text.split('\n').length;
      lines +=
        view.diff.mode === 'code' ? breaks : Math.ceil(segment.text.length / 70) + breaks - 1;
    }
  return Math.min(4000, 24 + lines * LINE_HEIGHT);
}

const CardBody = memo(function CardBody({
  card,
  layout,
}: {
  card: ReviewCard<string>;
  layout: TextDiffLayout;
}) {
  const { view, change } = card;
  if (view.type === 'text') {
    if ('omitted' in view.diff)
      return <p className="muted change-review-note">{textDiffOmission(view.diff)}</p>;
    if (!view.diff.hunks.length) return null;
    return (
      <div
        className="text-diff-box change-review-diff"
        role="region"
        aria-label={`${card.name} 변경 내용`}
        data-mode={view.diff.mode}
      >
        <TextDiffDocument
          diff={view.diff}
          before={view.before}
          after={view.after}
          layout={layout}
        />
      </div>
    );
  }
  if (view.type === 'value')
    return (
      <div
        className="text-diff-box change-review-diff"
        role="region"
        aria-label={`${card.name} 변경 내용`}
      >
        <ProseHunk
          hunk={{
            beforeOffset: 0,
            afterOffset: 0,
            segments: [
              ...(change.kind !== 'added'
                ? [{ op: 'delete' as const, text: shownValue(view.before) }]
                : []),
              ...(change.kind === 'changed' ? [{ op: 'equal' as const, text: ' → ' }] : []),
              ...(change.kind !== 'removed'
                ? [{ op: 'insert' as const, text: shownValue(view.after) }]
                : []),
            ],
          }}
        />
      </div>
    );
  if (view.type === 'summary')
    return (
      <p className="muted change-review-note">
        {view.before !== null && view.after !== null
          ? `항목 ${formatNumber(Number(view.before))}개 → ${formatNumber(Number(view.after))}개`
          : '이미지와 파일은 내용을 비교하지 않아요.'}
      </p>
    );
  return null;
});

function CardStats({ card }: { card: ReviewCard<string> }) {
  const { view } = card;
  return (
    <>
      {view.type === 'text' && !('omitted' in view.diff) && <TextDiffStats diff={view.diff} />}
      {card.badge && <span className="change-review-badge">{card.badge}</span>}
    </>
  );
}

function ReviewCardView({
  card,
  domId,
  layout,
  root,
  onJump,
  onRevert,
}: {
  card: ReviewCard<string>;
  domId: string;
  layout: TextDiffLayout;
  root: HTMLElement | null;
  onJump?: () => void;
  onRevert?: () => void;
}) {
  const element = useRef<HTMLElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const node = element.current;
    if (shown || !node || !root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setShown(true);
      },
      { root, rootMargin: LAZY_MARGIN }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [shown, root]);
  return (
    <article
      ref={element}
      id={domId}
      className="change-review-card"
      data-kind={card.change.kind}
      tabIndex={-1}
      aria-labelledby={`${domId}-title`}
    >
      <header className="change-review-card-head">
        <h4 id={`${domId}-title`} className="change-review-card-title">
          {card.label.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && <span className="change-review-card-separator"> / </span>}
              {part.identifier ? <code>{part.text}</code> : <span>{part.text}</span>}
            </Fragment>
          ))}
        </h4>
        <span className="change-review-card-meta">
          <CardStats card={card} />
        </span>
        {(onRevert || onJump) && (
          <span className="change-review-card-actions">
            {onRevert && (
              <button
                type="button"
                className="ghost"
                aria-label={`${card.name} 되돌리기`}
                onClick={onRevert}
              >
                <UndoIcon size={16} aria-hidden="true" />
                {'이 항목만 되돌리기'}
              </button>
            )}
            {onJump && (
              <button
                type="button"
                className="ghost"
                aria-label={`${card.name} 위치로 이동`}
                onClick={onJump}
              >
                <ForwardIcon size={16} aria-hidden="true" />
                {'이동'}
              </button>
            )}
          </span>
        )}
      </header>
      {shown ? (
        <CardBody card={card} layout={layout} />
      ) : (
        <div
          className="change-review-placeholder"
          style={{ height: estimatedHeight(card) }}
          aria-hidden="true"
        />
      )}
    </article>
  );
}

function RailStats({ card }: { card: ReviewCard<string> }) {
  return (
    <span className="change-review-rail-meta" aria-hidden="true">
      {card.badge ? (
        <span className="change-review-badge">{card.badge}</span>
      ) : (
        <>
          {card.added > 0 && (
            <span className="helper-change-added">+{formatNumber(card.added)}</span>
          )}
          {card.removed > 0 && (
            <span className="helper-change-removed">−{formatNumber(card.removed)}</span>
          )}
        </>
      )}
    </span>
  );
}

function ChangeRail({
  sections,
  current,
  prefix,
  onPick,
}: {
  sections: readonly ReviewSection<string>[];
  current: string | null;
  prefix: string;
  onPick: (target: string) => void;
}) {
  const [roving, setRoving] = useState<string | null>(null);
  const keys = sections.flatMap((section) => [
    `section:${section.id}`,
    ...section.cards.map((card) => card.id),
  ]);
  const active = [roving, current].find((key) => key && keys.includes(key)) ?? keys[0] ?? null;
  const move = (event: KeyboardEvent<HTMLElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (!buttons.length) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    buttons[next]?.focus();
  };
  const rovingProps = (key: string) => ({
    tabIndex: active === key ? 0 : -1,
    onFocus: () => setRoving(key),
  });
  return (
    <nav className="change-review-rail" aria-label={'변경 목록'} onKeyDown={move}>
      <ul>
        {sections.map((section) => (
          <li key={section.id}>
            <button
              type="button"
              className="change-review-rail-section"
              {...rovingProps(`section:${section.id}`)}
              onClick={() => onPick(`section:${section.id}`)}
            >
              <span className="change-review-rail-label">{section.title}</span>
              {section.pending && <span className="change-review-badge">{'적용 전 입력'}</span>}
            </button>
            {section.cards.length > 0 && (
              <ul>
                {section.cards.map((card) => (
                  <li key={card.id}>
                    <button
                      type="button"
                      className="change-review-rail-item"
                      data-card={cardDomId(prefix, card)}
                      aria-current={current === card.id ? 'true' : undefined}
                      {...rovingProps(card.id)}
                      onClick={() => onPick(card.id)}
                    >
                      <span className="change-review-rail-label">{card.name}</span>
                      <RailStats card={card} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function ChangeReview<K extends string>({
  open,
  onClose,
  onAfterClose,
  title = '변경 검토',
  subject,
  sections,
  status,
  help,
  notice,
  actions,
  error,
  onJump,
  onJumpSection,
  onRevert,
  revertable,
}: {
  open: boolean;
  onClose: () => void;
  onAfterClose?: () => void;
  title?: string;
  subject: string;
  sections: readonly ReviewSection<K>[];
  status?: ReactNode;
  help?: string;
  notice?: ReactNode;
  actions: ReactNode;
  error?: ReactNode;
  onJump?: (card: ReviewCard<K>) => void;
  onJumpSection?: (id: K) => void;
  onRevert?: (card: ReviewCard<K>) => void;
  revertable?: (card: ReviewCard<K>, section: ReviewSection<K>) => boolean;
}) {
  const prefix = useId().replaceAll(':', '');
  const compact = useCompactLayout();
  const wide = useWideLayout();
  const [preferred, setPreferred] = useState<TextDiffLayout>(() =>
    readPresentationChoice(storageKeys.changeReviewLayout, LAYOUTS, 'split')
  );
  const layout: TextDiffLayout = wide ? preferred : 'unified';
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const picker = useRef<HTMLDetailsElement>(null);
  const cards = sections.flatMap((section) => section.cards);
  const choose = (next: TextDiffLayout) => {
    setPreferred(next);
    writePresentationSetting(storageKeys.changeReviewLayout, next);
  };
  const pinned = useRef<{ id: string; top: number } | null>(null);
  const track = (ids: string[]) => {
    if (!canvas) return;
    const hold = pinned.current;
    if (hold && Math.abs(canvas.scrollTop - hold.top) < 2) {
      setCurrent(hold.id);
      return;
    }
    pinned.current = null;
    const nodes = [...canvas.querySelectorAll<HTMLElement>('.change-review-card')];
    const top = canvas.scrollTop + CURRENT_OFFSET;
    let low = 0;
    let high = nodes.length - 1;
    let found = nodes.length ? 0 : -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const node = nodes[middle]!;
      if (node.offsetTop + node.offsetHeight <= top) low = middle + 1;
      else {
        found = middle;
        high = middle - 1;
      }
    }
    setCurrent(found >= 0 ? (ids[found] ?? null) : null);
  };
  const trackScroll = useEffectEvent(() => track(cards.map((card) => card.id)));
  useEffect(() => {
    if (!canvas) return;
    let frame = 0;
    const scheduled = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => trackScroll());
    };
    canvas.addEventListener('scroll', scheduled, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      canvas.removeEventListener('scroll', scheduled);
    };
  }, [canvas]);
  useEffect(() => {
    trackScroll();
  });
  useLayoutEffect(() => {
    if (!current || !canvas) return;
    const rail = canvas.parentElement?.querySelector<HTMLElement>('.change-review-rail');
    const item = rail?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!rail || !item) return;
    const top = item.offsetTop;
    if (top < rail.scrollTop) rail.scrollTop = top - 8;
    else if (top + item.offsetHeight > rail.scrollTop + rail.clientHeight)
      rail.scrollTop = top + item.offsetHeight - rail.clientHeight + 8;
  }, [current, canvas]);
  const pick = (target: string) => {
    if (!canvas) return;
    const section = target.startsWith('section:') ? target.slice(8) : null;
    const card = section
      ? sections.find((item) => item.id === section)?.cards[0]
      : cards.find((item) => item.id === target);
    const node = section
      ? canvas.querySelector<HTMLElement>(`[data-review-section="${CSS.escape(section)}"]`)
      : card && document.getElementById(cardDomId(prefix, card));
    if (!node) return;
    canvas.scrollTo({ top: node.offsetTop - CURRENT_OFFSET + 8, behavior: 'instant' });
    node.focus({ preventScroll: true });
    if (picker.current) picker.current.open = false;
    pinned.current = card ? { id: card.id, top: canvas.scrollTop } : null;
    track(cards.map((item) => item.id));
  };
  const totals = reviewTotals(sections);
  const empty = !status && !sections.length;
  const body = status ? (
    <div className="change-review-status">{status}</div>
  ) : empty ? (
    <div className="change-review-status">
      <p>{'저장하지 않은 변경이 없어요.'}</p>
    </div>
  ) : (
    <div className="change-review-main">
      {compact ? (
        <details ref={picker} className="change-review-picker">
          <summary>
            <span>{`변경 목록 ${formatNumber(Number(totals.items))}개`}</span>
            <DropdownIcon size={18} aria-hidden="true" />
          </summary>
          <ChangeRail sections={sections} current={current} prefix={prefix} onPick={pick} />
        </details>
      ) : (
        <ChangeRail sections={sections} current={current} prefix={prefix} onPick={pick} />
      )}
      <div ref={setCanvas} className="change-review-canvas">
        {help && <p className="muted change-review-help">{help}</p>}
        {sections.map((section) => (
          <section
            key={section.id}
            className="change-review-section"
            data-review-section={section.id}
            tabIndex={-1}
            aria-labelledby={`${prefix}-${section.id}-heading`}
          >
            <h3 id={`${prefix}-${section.id}-heading`} className="change-review-section-title">
              {section.title}
              {section.pending && <span className="change-review-badge">{'적용 전 입력'}</span>}
            </h3>
            {section.pending && (
              <p className="muted change-review-note">
                {
                  '적용하지 않은 입력은 아직 비교에 들어가지 않아요. 그 영역에서 입력을 적용하거나 고쳐 주세요.'
                }
              </p>
            )}
            {section.summary && (
              <p className="muted change-review-note">
                {section.summary}
                {onJumpSection && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onJumpSection(section.id)}
                    >
                      {`${section.title}에서 확인`}
                    </button>
                  </>
                )}
              </p>
            )}
            {!section.cards.length && !section.pending && !section.summary && (
              <p className="muted change-review-note">
                {'이 변경은 자세한 내용을 보여줄 수 없어요.'}
              </p>
            )}
            {section.cards.map((card) => (
              <ReviewCardView
                key={card.id}
                card={card}
                domId={cardDomId(prefix, card)}
                layout={layout}
                root={canvas}
                onJump={onJump && (() => onJump(card))}
                onRevert={
                  onRevert && (revertable?.(card, section) ?? true)
                    ? () => onRevert(card)
                    : undefined
                }
              />
            ))}
          </section>
        ))}
      </div>
    </div>
  );
  return (
    <Dialog
      open={open}
      title={title}
      page
      className="change-review-dialog"
      onClose={onClose}
      onAfterClose={onAfterClose}
      headerActions={
        <>
          <span className="change-review-subject">{subject}</span>
          {wide && !status && cards.length > 0 && (
            <SegmentedControl
              label={'비교 보기 방식'}
              className="change-review-layout"
              size="compact"
              value={layout}
              options={[
                { value: 'split', label: '나란히 보기' },
                { value: 'unified', label: '통합 보기' },
              ]}
              onChange={choose}
            />
          )}
        </>
      }
    >
      {body}
      <footer className="change-review-footer">
        {notice}
        {error}
        <div className="change-review-footer-row">
          {!status && !empty && (
            <p className="change-review-totals ui-meta-row">
              <span>{`영역 ${formatNumber(Number(totals.sections))}곳`}</span>
              <span>{`항목 ${formatNumber(Number(totals.items))}개`}</span>
              {(totals.added > 0 || totals.removed > 0) && (
                <span>
                  <span aria-hidden="true">
                    {totals.added > 0 && (
                      <span className="helper-change-added">+{formatNumber(totals.added)}</span>
                    )}
                    {totals.removed > 0 && (
                      <span className="helper-change-removed">−{formatNumber(totals.removed)}</span>
                    )}
                  </span>
                  <span className="sr-only">
                    {`추가 ${formatNumber(Number(totals.added))}, 삭제 ${formatNumber(Number(totals.removed))}`}
                  </span>
                </span>
              )}
            </p>
          )}
          <div className="change-review-actions">{actions}</div>
        </div>
      </footer>
    </Dialog>
  );
}
