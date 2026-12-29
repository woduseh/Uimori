import { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { isApplePlatform } from '../../lib/shortcut-bindings.js';

import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  defaultShortcutBindings,
  isModifierCode,
  sameShortcutKey,
  shortcutActionIds,
  shortcutActions,
  shortcutKeyFromEvent,
  shortcutKeyLabel,
  type ShortcutAction,
} from '../../lib/shortcut-bindings.js';
import {
  resetAllShortcutBindings,
  resetShortcutBinding,
  setShortcutBinding,
  setShortcutCapturing,
  useShortcutBindings,
  useShortcutsEnabled,
} from '../../lib/shortcuts.js';
import './shortcut-settings.css';

const ACTION_LABELS: Record<ShortcutAction, string> = {
  'palette.open': '명령 팔레트 열기',
  'navigation.toggle': '왼쪽 사이드바 접기와 펼치기',
  'rightPanel.toggle': '우측 패널 열기와 닫기',
  'settings.open': '설정 열기',
  'editor.save': '열린 편집기 저장',
  'editor.askHelper': '편집 중인 항목 도우미에게 묻기',
  'search.open': '원고 검색 열기',
  'run.stop': '실행 중인 작업 취소',
  'theme.safeMode': '테마 안전 모드',
};

export function ShortcutSettings() {
  const bindings = useShortcutBindings();
  const enabled = useShortcutsEnabled();
  const defaults = defaultShortcutBindings();
  const apple = isApplePlatform();
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [feedback, setFeedback] = useState<{ action: ShortcutAction; error: string } | null>(null);
  const captureButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!recording) return;
    setShortcutCapturing(true);
    return () => setShortcutCapturing(false);
  }, [recording]);

  useEffect(() => {
    if (!recording) return;
    captureButton.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (
        event.code === 'Escape' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        setRecording(null);
        setFeedback(null);
        return;
      }
      if (isModifierCode(event.code)) return;
      const key = shortcutKeyFromEvent(event);
      if (!key) return;
      const result = setShortcutBinding(recording, key);
      if (result.ok) {
        setRecording(null);
        setFeedback(null);
        return;
      }
      if (result.reason === 'submit-reserved') {
        setFeedback({
          action: recording,
          error: `${apple ? 'Cmd' : 'Ctrl'}+Enter는 입력창에서 보내기나 저장에 사용해요. 다른 조합을 눌러 주세요.`,
        });
      } else if (result.reason === 'browser-reserved') {
        setFeedback({
          action: recording,
          error: `브라우저가 먼저 쓰는 조합(${shortcutKeyLabel(key, apple)})은 지정할 수 없어요.`,
        });
      } else if (result.reason === 'modifier-required') {
        setFeedback({
          action: recording,
          error: 'Ctrl, Cmd, Alt 중 하나와 함께 누르거나 기능 키를 사용해 주세요.',
        });
      } else if (result.reason === 'conflict') {
        setFeedback({
          action: recording,
          error: `“${ACTION_LABELS[result.conflictWith]}” 단축키와 겹쳐요.`,
        });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, apple]);

  const anyCustom = shortcutActionIds.some(
    (action) =>
      shortcutActions[action].when.rebindable &&
      !sameShortcutKey(bindings[action], defaults[action])
  );

  return (
    <div className="shortcut-settings">
      {!enabled && (
        <NoticeBanner>
          {'지금은 키보드 단축키가 꺼져 있어요. 여기서 바꾼 키는 단축키를 다시 켤 때 적용돼요.'}
        </NoticeBanner>
      )}
      <p className="shortcut-settings-note">{'바꾼 단축키는 이 브라우저에만 저장돼요.'}</p>
      <div className="settings-group-body shortcut-settings-list" role="list">
        {shortcutActionIds.map((action) => {
          const rebindable = shortcutActions[action].when.rebindable;
          const customized = rebindable && !sameShortcutKey(bindings[action], defaults[action]);
          const active = recording === action;
          const actionLabel = ACTION_LABELS[action];
          const keyLabel = shortcutKeyLabel(bindings[action], apple);
          const rowError = feedback?.action === action ? feedback.error : null;
          return (
            <div key={action} className="settings-row shortcut-settings-row" role="listitem">
              <div className="settings-row-copy">
                <strong>{actionLabel}</strong>
                {action === 'run.stop' && <small>{'두 번 눌러 취소해요.'}</small>}
                {!rebindable && <small>{'안전 복구용이라 바꿀 수 없어요.'}</small>}
                {rowError && (
                  <small className="shortcut-settings-error" role="alert">
                    {rowError}
                  </small>
                )}
              </div>
              <div className="settings-row-control shortcut-settings-controls">
                <kbd className="shortcut-key-pill" data-recording={active || undefined}>
                  {active ? '키를 눌러 주세요…' : keyLabel}
                </kbd>
                {rebindable &&
                  (active ? (
                    <button
                      ref={captureButton}
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setRecording(null);
                        setFeedback(null);
                      }}
                    >
                      {'취소'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`${actionLabel} 단축키 변경`}
                      onClick={() => {
                        setFeedback(null);
                        setRecording(action);
                      }}
                    >
                      {'변경'}
                    </button>
                  ))}
                {customized && !active && (
                  <button
                    type="button"
                    className="secondary shortcut-reset-button"
                    aria-label={`${actionLabel} 단축키 기본값으로 복원`}
                    onClick={() => {
                      resetShortcutBinding(action);
                      setFeedback(null);
                    }}
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    {'기본값'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="shortcut-settings-footer">
        <button
          type="button"
          className="secondary"
          disabled={!anyCustom}
          onClick={() => {
            setRecording(null);
            setFeedback(null);
            resetAllShortcutBindings();
          }}
        >
          <RotateCcw size={16} aria-hidden="true" />
          {'모두 기본값으로 복원'}
        </button>
      </div>
    </div>
  );
}
