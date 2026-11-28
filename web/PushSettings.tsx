import { UiError } from './ui-error.js';

import { toUiMessage } from './api-errors.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { LoadingState } from './LoadingState.js';
import { SelectionCheckbox, Switch } from './BooleanControls.js';
import { RunningIcon } from './ui-icons.js';
import './push-settings.css';
import { useId, useState } from 'react';
import { RefreshCw, Send } from 'lucide-react';
import {
  DEFAULT_PUSH_PREFERENCES,
  type PushDeviceError,
  type PushInfo,
  type PushPreferences,
} from '../core/push.js';
import { personalWorkspaceEndpoints as endpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { pwaRegistration } from './pwa.js';
import { browserClientId } from './browser-client.js';
import { useRetryableEffect } from './useRetryableEffect.js';

function applicationKey(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const decoded = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}
const labels: [keyof PushPreferences, string][] = [
  ['main', '요청 완료 (자동 번역 시 번역 후)'],
  ['failures', '확인이 필요한 작업 실패'],
  ['translation', '개별 번역 결과'],
  ['illustration', '삽화 생성 결과'],
  ['showTitle', '채팅 제목 표시 (잠금 화면에도 표시될 수 있어요)'],
];
const deviceErrors: Record<PushDeviceError, string> = {
  PUSH_RETRYING: '알림 중계 연결을 다시 시도하고 있어요.',
  PUSH_DELIVERY_FAILED:
    '알림을 전달하지 못했어요. 앱에서 작업 상태를 확인하거나 알림 연결을 다시 준비해 주세요.',
};
export function PushSettings() {
  const id = useId();
  const [clientId] = useState(browserClientId);
  const [info, setInfo] = useState<PushInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const supported =
    isSecureContext &&
    'Notification' in window &&
    'PushManager' in window &&
    'serviceWorker' in navigator;
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    supported ? Notification.permission : 'default'
  );
  const recheck = useRetryableEffect(() => {
    const controller = new AbortController();
    setError(null);
    void callEndpoint(endpoints.readPush, { clientId }, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setInfo(value);
          setError(null);
        }
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setError(toUiMessage(caught));
      });
    if (supported) setPermission(Notification.permission);
    return () => controller.abort();
  }, [clientId, supported]);
  async function enable() {
    if (!supported || busy || !info?.available) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setWarning(null);
    try {
      const granted =
        Notification.permission === 'default'
          ? await Notification.requestPermission()
          : Notification.permission;
      setPermission(granted);
      if (granted !== 'granted') {
        setWarning('알림을 허용하지 않았어요. 브라우저의 사이트 알림 설정에서 변경할 수 있어요.');
        return;
      }
      const prepared = await callEndpoint(endpoints.preparePush, { clientId });
      if (!prepared.publicKey) throw new UiError('서버의 알림 키를 준비하지 못했어요.');
      await pwaRegistration();
      const registration = await navigator.serviceWorker.ready;
      const key = applicationKey(prepared.publicKey);
      let subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        const existing = subscription.options.applicationServerKey;
        const bytes = existing ? new Uint8Array(existing) : null;
        if (
          !bytes ||
          bytes.length !== key.length ||
          bytes.some((value, index) => value !== key[index])
        ) {
          await subscription.unsubscribe();
          subscription = null;
        }
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      const { endpoint = '', keys, expirationTime } = subscription.toJSON();
      const saved = await callEndpoint(endpoints.subscribePush, {
        clientId,
        expectedRevision: prepared.device?.revision ?? 0,
        subscription: {
          endpoint,
          keys: { p256dh: keys?.p256dh ?? '', auth: keys?.auth ?? '' },
          expirationTime,
        },
        preferences: prepared.device?.preferences ?? DEFAULT_PUSH_PREFERENCES,
      });
      setInfo(saved);
      setNotice('알림을 켰어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '알림을 켜지 못했어요. 연결과 브라우저 권한을 확인해 주세요.'));
    } finally {
      setBusy(false);
    }
  }
  async function disable() {
    if (!info?.device || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setWarning(null);
    try {
      const saved = await callEndpoint(endpoints.unsubscribePush, {
        clientId,
        expectedRevision: info.device.revision,
      });
      setInfo(saved);
      setNotice('알림을 껐어요.');
      try {
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscription = await registration?.pushManager.getSubscription();
        await subscription?.unsubscribe();
      } catch {
        setNotice(null);
        setWarning('서버 알림은 껐어요. 브라우저 연결 해제는 다음 접속 때 다시 확인해 주세요.');
      }
    } catch (caught) {
      setError(toUiMessage(caught));
    } finally {
      setBusy(false);
    }
  }
  async function change(key: keyof PushPreferences, value: boolean) {
    if (!info?.device || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setWarning(null);
    try {
      setInfo(
        await callEndpoint(endpoints.updatePush, {
          clientId,
          expectedRevision: info.device.revision,
          preferences: { ...info.device.preferences, [key]: value },
        })
      );
    } catch (caught) {
      setError(toUiMessage(caught));
    } finally {
      setBusy(false);
    }
  }
  async function test() {
    if (!info?.device || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setWarning(null);
    try {
      await callEndpoint(endpoints.testPush, { clientId });
      setNotice('테스트 알림을 발송 대기열에 넣었어요. 기기에서 수신되는지 확인해 주세요.');
    } catch (caught) {
      setError(toUiMessage(caught));
    } finally {
      setBusy(false);
    }
  }
  const enabled = !!info?.device;
  const available = supported && info?.available;
  return (
    <section className="settings-service push-settings" aria-label={'작업 완료 알림'}>
      <div className="settings-service-row">
        <div className="settings-service-copy">
          <h4>
            <label htmlFor={`${id}-enabled`}>{'작업 완료 알림'}</label>
          </h4>
        </div>
        {available && (
          <div className="push-toggle-controls">
            {busy && <RunningIcon size={18} className="activity-spinner" aria-hidden="true" />}
            <Switch
              id={`${id}-enabled`}
              aria-label={'작업 완료 알림'}
              aria-busy={busy}
              checked={enabled}
              disabled={busy || (!enabled && permission === 'denied')}
              onChange={(event) => void (event.target.checked ? enable() : disable())}
            />
            {permission !== 'granted' && (enabled || permission === 'denied') && (
              <button
                type="button"
                disabled={busy}
                onClick={permission === 'denied' ? recheck : () => void enable()}
              >
                <RefreshCw size={16} aria-hidden="true" />
                {permission === 'denied' ? '권한 다시 확인' : '알림 다시 연결'}
              </button>
            )}
          </div>
        )}
      </div>
      {supported && !info && !error && (
        <LoadingState presentation="placeholder" label={'알림 설정을 불러오는 중이에요…'} />
      )}
      {!supported && (
        <p className="muted">
          {'이 환경에서는 알림을 지원하지 않아요. HTTPS 또는 설치된 앱에서 확인해 주세요.'}
        </p>
      )}
      {info && !info.available && (
        <p className="muted">
          {'완료 알림은 접속 토큰으로 로그인한 HTTPS 개인 서버에서 사용할 수 있어요.'}
        </p>
      )}
      {available && permission === 'denied' && (
        <p className="muted">{'브라우저의 사이트 설정에서 알림을 허용해 주세요.'}</p>
      )}
      {available && info.device && (
        <details className="push-options">
          <summary>{'알림 옵션'}</summary>
          <div className="push-preferences">
            {labels.map(([key, label]) => (
              <label key={key}>
                <SelectionCheckbox
                  checked={info.device!.preferences[key]}
                  disabled={busy}
                  onChange={(event) => void change(key, event.target.checked)}
                />
                {label}
              </label>
            ))}
          </div>
          <div className="settings-service-actions">
            <button
              type="button"
              disabled={busy || permission !== 'granted'}
              onClick={() => void test()}
            >
              <Send size={16} aria-hidden="true" /> {'테스트 알림 보내기'}
            </button>
          </div>
        </details>
      )}
      {info?.device?.lastError && (
        <NoticeBanner tone="error">
          {Object.hasOwn(deviceErrors, info.device.lastError)
            ? (deviceErrors as Record<string, string>)[info.device.lastError]
            : info.device.lastError}
        </NoticeBanner>
      )}
      <TransientNotice content={notice} />
      {warning && <NoticeBanner>{warning}</NoticeBanner>}
      {error && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" disabled={busy} onClick={recheck}>
              <RefreshCw size={16} aria-hidden="true" /> {'알림 연결 다시 확인'}
            </button>
          }
        >
          {error}
        </NoticeBanner>
      )}
    </section>
  );
}
