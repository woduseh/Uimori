import { SettingLabel } from './setting-fields.js';
import { useSyncExternalStore } from 'react';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { Check, Download } from 'lucide-react';
import {
  installSnapshot,
  installServerSnapshot,
  promptInstall,
  subscribeInstall,
} from '../../lib/pwa.js';
import { useAction } from '../../lib/useAction.js';

export function InstallApp() {
  const state = useSyncExternalStore(subscribeInstall, installSnapshot, installServerSnapshot);
  const installAction = useAction();
  const busy = installAction.busy;
  return (
    <section className="settings-service" aria-label={'앱 설치'}>
      <div className="settings-service-row">
        <div className="settings-service-copy">
          <SettingLabel name="install" as="h4" />
        </div>
        {state.installed ? (
          <span className="settings-inline-status" role="status">
            <Check size={16} aria-hidden="true" /> {'설치됨'}
          </span>
        ) : state.available ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void installAction.run(promptInstall);
            }}
          >
            <Download size={16} aria-hidden="true" /> {busy ? '설치 중…' : 'Uimori 설치'}
          </button>
        ) : null}
      </div>
      {!state.installed && !state.available && (
        <p className="muted">
          {isSecureContext
            ? '브라우저 메뉴에서 앱 설치 또는 홈 화면에 추가를 선택해 주세요.'
            : 'HTTPS 또는 localhost에서 설치할 수 있어요.'}
        </p>
      )}
      {state.error && <NoticeBanner tone="error">{state.error}</NoticeBanner>}
    </section>
  );
}
