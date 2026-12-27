import type { DirectingSection } from '../story/DirectingPanel.js';
import type { WorkScriptUiEffect } from '../../../core/work-script-types.js';
import type { WorkClientUiAction } from '../../../core/work-state-actions.js';
import { applyModals, applyTabs, setCustomViewHtml } from './custom-view-dom.js';
import { dispatchWorkAudioCommand } from './work-audio-events.js';
import { dispatchWorkDockCommand, type WorkDockCommand } from './work-dock-events.js';

export type WorkScriptActionCall = {
  action: string;
  payload?: unknown;
  form?: Record<string, unknown>;
  viewTag?: string;
  dataset?: Record<string, string>;
};

export type WorkScriptActionCallResult = {
  uiEffects: WorkScriptUiEffect[];
  notice?: string;
  error?: string;
};

export type CustomViewCallbacks = {
  onRunScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
  onOpenDirectingPanel?: (panel: DirectingSection, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
};

export type CustomViewInteraction = CustomViewCallbacks & {
  interactive: boolean;
  disableBotAssets: boolean;
  onRequestPrefillConfirm: (text: string) => void;
  onActionNotice: (notice: string | null) => void;
};

const PANELS = {
  directing: 'notes',
  controls: 'work',
  narrative: 'narrative',
} as const;

type ActionContext = Pick<WorkScriptActionCall, 'form' | 'dataset'>;

export function createCustomViewActions(
  root: HTMLElement,
  tag: string,
  chatId: string | undefined,
  current: () => CustomViewInteraction
) {
  const activeTabs = new Map<string, string>();
  const openModals = new Set<string>();
  let busy = false;

  function changeModal(type: 'openModal' | 'closeModal', id?: string): boolean {
    if (id) {
      const colon = id.indexOf(':');
      if (colon > 0) {
        const dock = id.slice(0, colon).trim();
        const target = id.slice(colon + 1).trim();
        if (dock && (target || type === 'closeModal')) {
          dispatchWorkDockCommand({
            type: type === 'openModal' ? 'openDock' : 'closeDock',
            chatId,
            tag: dock,
            ...(target ? { modalId: target } : {}),
          });
          return false;
        }
      }
      if (type === 'openModal') openModals.add(id);
      else openModals.delete(id);
    } else if (type === 'closeModal') openModals.clear();
    return true;
  }

  function handleDock(cmd: WorkDockCommand) {
    if (cmd.chatId && cmd.chatId !== chatId) return;
    if (cmd.type === 'closeDock') {
      if (cmd.tag && cmd.tag !== tag) return;
      if (cmd.modalId) openModals.delete(cmd.modalId);
      else openModals.clear();
    } else {
      if (cmd.tag !== tag) return;
      const id =
        cmd.modalId || root.querySelector('[data-ui-modal]')?.getAttribute('data-ui-modal');
      if (!id) return;
      if (cmd.type === 'toggleDock' && openModals.has(id)) openModals.delete(id);
      else openModals.add(id);
    }
    applyModals(root, openModals);
  }

  function dismissTransientModals() {
    if (!openModals.size) return;
    const pinned = new Set(
      Array.from(root.querySelectorAll('[data-ui-modal][data-ui-keep-open]'), (el) =>
        el.getAttribute('data-ui-modal')
      )
    );
    for (const id of openModals) if (!pinned.has(id)) openModals.delete(id);
    applyModals(root, openModals);
  }

  function apply(
    batch: readonly (WorkClientUiAction | WorkScriptUiEffect)[],
    callbacks: CustomViewInteraction,
    context?: ActionContext
  ) {
    const calls: WorkScriptActionCall[] = [];
    const { onActionNotice } = callbacks;
    let tabsChanged = false;
    let modalsChanged = false;
    let notice: string | undefined;
    function visit(action: WorkClientUiAction | WorkScriptUiEffect) {
      switch (action.type) {
        case 'batch':
          action.actions.forEach(visit);
          break;
        case 'switchTab':
          activeTabs.set(action.group || 'default', action.tabId);
          tabsChanged = true;
          break;
        case 'openModal':
        case 'closeModal':
          if (changeModal(action.type, action.modalId)) modalsChanged = true;
          break;
        case 'openDock':
        case 'closeDock':
        case 'toggleDock':
          dispatchWorkDockCommand({ ...action, chatId });
          break;
        case 'playSfx':
        case 'playBgm':
          if (!callbacks.disableBotAssets) {
            dispatchWorkAudioCommand({ ...action, chatId });
          }
          break;
        case 'openPanel':
          callbacks.onOpenDirectingPanel?.(PANELS[action.panel]);
          break;
        case 'prefillComposer': {
          const mode = action.mode ?? 'replace';
          if (mode === 'replace' && callbacks.readComposerDraft?.().trim()) {
            callbacks.onRequestPrefillConfirm(action.text);
          } else {
            callbacks.onApplyComposerPrefill?.(mode, action.text);
            onActionNotice('입력창에 초안을 채웠어요. 확인한 뒤 보내세요.');
          }
          break;
        }
        case 'notify':
          if (action.message.trim()) notice = action.message.trim();
          break;
        case 'scriptAction':
          calls.push({
            action: action.action,
            ...(action.payload !== undefined ? { payload: action.payload } : {}),
            viewTag: tag,
            ...context,
          });
          break;
      }
    }
    batch.forEach(visit);
    if (tabsChanged) applyTabs(root, activeTabs);
    if (modalsChanged) applyModals(root, openModals);
    if (notice) onActionNotice(notice);
    return calls;
  }

  async function run(actions: readonly WorkClientUiAction[], context?: ActionContext) {
    if (!actions.length) return;
    const callbacks = current();
    const { onActionNotice, onRunScriptAction } = callbacks;
    onActionNotice(null);

    // Local feedback is immediate, even when a previous script is still running.
    const calls = apply(actions, callbacks, context);
    if (!calls.length) return;
    if (!callbacks.interactive || !onRunScriptAction) {
      onActionNotice('응답 생성 중에는 스크립트 액션을 실행할 수 없어요.');
      return;
    }
    if (busy) return;
    busy = true;
    try {
      for (const call of calls) {
        const res = await onRunScriptAction(call);
        if (!res) continue;
        if (res.uiEffects.length) apply(res.uiEffects, current());
        const message = res.error || res.notice;
        if (message) onActionNotice(message);
      }
    } catch (err) {
      onActionNotice(err instanceof Error ? err.message : '스크립트 액션을 실행하지 못했어요.');
    } finally {
      busy = false;
    }
  }

  return {
    run,
    handleDock,
    dismissTransientModals,
    dialogClosed(id: string) {
      openModals.delete(id);
      root.toggleAttribute('data-modal-open', openModals.size > 0);
    },
    render(html: string, disableBotAssets: boolean) {
      setCustomViewHtml(root, html, disableBotAssets, activeTabs);
      applyModals(root, openModals);
    },
  };
}
