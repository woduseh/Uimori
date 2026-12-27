import { memo, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CustomViewPlacement } from '../../../core/custom-views.js';
import { sanitizeWorkCss } from '../../../core/package-media.js';
import {
  createCustomViewActions,
  type CustomViewCallbacks,
  type CustomViewInteraction,
} from './custom-view-actions.js';
import { attachCustomViewEvents } from './custom-view-events.js';
import baseCss from './custom-view-reset.css?inline';
import { getConstructableSheet, SUPPORTS_ADOPTED_SHEETS } from './shadow-sanitizer.js';
import { attachStageDraggables, type StageDraggableController } from './stage-draggable.js';
import { useCustomViewRender, type CustomViewRenderProps } from './useCustomViewRender.js';
import { subscribeWorkDockCommands } from './work-dock-events.js';

export type { WorkScriptActionCall, WorkScriptActionCallResult } from './custom-view-actions.js';
export type { CustomViewScriptRuntimeEnv } from './useCustomViewRender.js';

function bindShadowHost(
  host: HTMLElement,
  tag: string,
  placement: CustomViewPlacement,
  chatId: string | undefined,
  current: () => CustomViewInteraction
) {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const root = shadow.querySelector<HTMLElement>('[data-cv-root]') ?? document.createElement('div');
  root.setAttribute('data-cv-root', tag);
  if (!root.parentNode) shadow.appendChild(root);
  const actions = createCustomViewActions(root, tag, chatId, current);
  let drag: StageDraggableController | undefined;
  const detach = attachCustomViewEvents(root, actions, chatId, current, () => drag?.resetAll());
  const unsubscribe =
    placement === 'stage' ? subscribeWorkDockCommands(actions.handleDock) : undefined;

  return {
    render(html: string, disableBotAssets: boolean) {
      actions.render(html, disableBotAssets);
      if (placement !== 'stage') return;
      if (root.querySelector('[data-ui-draggable]')) {
        drag ??= attachStageDraggables(root, host, tag);
        drag.refresh();
      } else {
        drag?.destroy();
        drag = undefined;
      }
    },
    setStyles(css: string[]) {
      if (SUPPORTS_ADOPTED_SHEETS) {
        shadow.adoptedStyleSheets = css
          .map(getConstructableSheet)
          .filter((sheet) => sheet !== null);
      } else {
        let style = shadow.firstElementChild;
        if (!(style instanceof HTMLStyleElement)) {
          style = document.createElement('style');
          shadow.prepend(style);
        }
        style.textContent = css.join('\n\n');
      }
    },
    dismissTransientModals: actions.dismissTransientModals,
    destroy() {
      unsubscribe?.();
      detach();
      drag?.destroy();
    },
  };
}

type ShadowHostProps = CustomViewInteraction & {
  tag: string;
  placement: CustomViewPlacement;
  html: string;
  workViewCss?: string;
  viewCss?: string;
  scriptCss?: string;
  chatId?: string;
};

const ShadowHost = memo(function ShadowHost({
  tag,
  placement,
  html,
  workViewCss,
  viewCss,
  scriptCss,
  chatId,
  ...interaction
}: ShadowHostProps) {
  const host = useRef<HTMLDivElement>(null);
  const binding = useRef<ReturnType<typeof bindShadowHost> | null>(null);
  const current = useEffectEvent(() => interaction);
  const { interactive, disableBotAssets } = interaction;
  const wasInteractive = useRef(interactive);

  const workStyle = useMemo(
    () => sanitizeWorkCss(workViewCss, undefined, { disableAssets: disableBotAssets }),
    [workViewCss, disableBotAssets]
  );
  const viewStyle = useMemo(
    () => sanitizeWorkCss(viewCss, undefined, { disableAssets: disableBotAssets }),
    [viewCss, disableBotAssets]
  );
  const scriptStyle = useMemo(
    () => sanitizeWorkCss(scriptCss, undefined, { disableAssets: disableBotAssets }),
    [scriptCss, disableBotAssets]
  );

  useLayoutEffect(() => {
    if (!host.current) return;
    const instance = bindShadowHost(host.current, tag, placement, chatId, current);
    binding.current = instance;
    return () => {
      binding.current = null;
      instance.destroy();
    };
  }, [chatId, tag, placement]);

  useLayoutEffect(() => {
    binding.current?.setStyles([baseCss, workStyle, viewStyle, scriptStyle].filter(Boolean));
  }, [workStyle, viewStyle, scriptStyle]);

  useLayoutEffect(() => {
    if (placement === 'stage' && wasInteractive.current && !interactive) {
      binding.current?.dismissTransientModals();
    }
    wasInteractive.current = interactive;
  }, [interactive, placement]);

  useLayoutEffect(() => {
    binding.current?.render(html, disableBotAssets);
  }, [html, disableBotAssets]);

  return (
    <div
      ref={host}
      className={`custom-view-host custom-view-${placement}`}
      data-custom-view={tag}
      data-placement={placement}
      data-inline={placement === 'inline' ? 'true' : undefined}
    />
  );
});

type CustomViewSurfaceProps = CustomViewRenderProps &
  CustomViewCallbacks & {
    workViewCss?: string;
    interactive?: boolean;
  };

export const CustomViewSurface = memo(function CustomViewSurface(props: CustomViewSurfaceProps) {
  const { view, chatId, onApplyComposerPrefill } = props;
  const placement = view.placement ?? 'block';
  const render = useCustomViewRender(props);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPrefill, setPendingPrefill] = useState<string | null>(null);
  const effectiveNotice = notice ?? render.error;
  const content = (
    <>
      <ShadowHost
        key={`${chatId ?? ''}:${view.tag}:${placement}`}
        tag={view.tag}
        placement={placement}
        chatId={chatId}
        html={render.html}
        scriptCss={render.css}
        viewCss={view.css}
        workViewCss={props.workViewCss}
        disableBotAssets={props.disableBotAssets ?? false}
        interactive={props.interactive ?? true}
        onRunScriptAction={props.onRunScriptAction}
        onOpenDirectingPanel={props.onOpenDirectingPanel}
        readComposerDraft={props.readComposerDraft}
        onApplyComposerPrefill={onApplyComposerPrefill}
        onRequestPrefillConfirm={setPendingPrefill}
        onActionNotice={setNotice}
      />
      {pendingPrefill && (
        <div className="form-actions" role="status">
          <span className="muted">{'입력창에 작성 중인 초안이 있어요.'}</span>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              const text = pendingPrefill;
              setPendingPrefill(null);
              onApplyComposerPrefill?.('insert', text);
              setNotice('기존 초안 뒤에 내용을 덧붙였어요.');
            }}
          >
            {'이어붙이기'}
          </button>
          <button
            type="button"
            onClick={() => {
              const text = pendingPrefill;
              setPendingPrefill(null);
              onApplyComposerPrefill?.('replace', text);
              setNotice('입력창 초안을 바꿨어요.');
            }}
          >
            {'덮어쓰기'}
          </button>
          <button type="button" className="secondary" onClick={() => setPendingPrefill(null)}>
            {'취소'}
          </button>
        </div>
      )}
      {effectiveNotice &&
        (placement === 'inline' ? (
          <span className="muted custom-view-notice" role="status">
            {` (${effectiveNotice})`}
          </span>
        ) : (
          <p className="muted ui-meta-row custom-view-notice" role="status">
            {effectiveNotice}
          </p>
        ))}
    </>
  );
  if (placement === 'inline') return content;
  return (
    <div
      className="custom-view-surface-wrap"
      data-custom-view-surface={view.tag}
      data-placement={placement}
    >
      {content}
    </div>
  );
});
