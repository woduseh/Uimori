import { SettingLabel } from '../settings/setting-fields.js';
import { ChevronRight } from 'lucide-react';
import { illustrationErrorMessage } from './illustration-labels.js';
import type { EnvironmentSectionProps } from './IllustrationSettingsEditor.js';

export type ComfyUiTestResult =
  | {
      ok: true;
      system: { os: string | null; comfyuiVersion: string | null };
      devices: { name: string; vramTotal: number | null }[];
    }
  | { ok: false; code: string };

export function ComfyUiEnvironmentSection({
  draft,
  activeGenerator,
  change,
  numberGridField,
  testing,
  test,
  runTest,
}: EnvironmentSectionProps & {
  testing: boolean;
  test: ComfyUiTestResult | null;
  runTest: () => Promise<void>;
}) {
  const comfyHost = (() => {
    const raw = draft.comfyui.baseUrl.trim();
    if (!raw) return null;
    try {
      return new URL(raw).host;
    } catch {
      return raw;
    }
  })();
  return (
    <details
      className="settings-disclosure-panel illustration-environment-disclosure"
      data-generator="comfyui"
      open={activeGenerator === 'comfyui'}
    >
      <summary>
        <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
        <span className="illustration-generator-dot" data-generator="comfyui" aria-hidden="true" />
        <SettingLabel name="comfy" as="span" />
        <span className="settings-disclosure-summary-meta">
          <span>{comfyHost ?? '주소 미설정'}</span>
          {activeGenerator === 'comfyui' && (
            <span className="is-active-engine">{'선택된 엔진'}</span>
          )}
        </span>
      </summary>
      <fieldset className="settings-group-body illustration-environment-options">
        <div className="settings-subblock">
          <p className="settings-subblock-title">{'서버 연결'}</p>
          <div className="settings-field-grid">
            <label className="settings-field-cell">
              <SettingLabel name="comfyUrl" as="span" className="settings-field-label" />
              <input
                aria-label={'ComfyUI 주소'}
                type="url"
                placeholder="http://192.168.0.10:8188"
                value={draft.comfyui.baseUrl}
                onChange={(event) =>
                  change({
                    ...draft,
                    comfyui: {
                      ...draft.comfyui,
                      baseUrl: event.target.value,
                    },
                  })
                }
              />
            </label>
            <label className="settings-field-cell">
              <span className="settings-field-label">{'인증 헤더 환경변수 (선택)'}</span>
              <input
                aria-label={'ComfyUI 인증 환경변수'}
                type="text"
                placeholder="UIMORI_COMFYUI_AUTHORIZATION"
                value={draft.comfyui.authorizationEnv}
                onChange={(event) =>
                  change({
                    ...draft,
                    comfyui: {
                      ...draft.comfyui,
                      authorizationEnv: event.target.value,
                    },
                  })
                }
              />
            </label>
          </div>
          <div className="illustration-test full">
            <button
              type="button"
              className="secondary"
              disabled={testing || !draft.comfyui.baseUrl.trim()}
              onClick={() => void runTest()}
            >
              {testing ? '연결 확인 중…' : 'ComfyUI 연결 확인'}
            </button>
            {test && (
              <span className="illustration-test-result" role="status">
                {test.ok
                  ? `연결됨, ComfyUI ${test.system.comfyuiVersion ?? '버전 미확인'}, ${test.system.os ?? ''}, ${test.devices.map((device) => device.name).join(', ')}`
                  : illustrationErrorMessage(test.code)}
              </span>
            )}
          </div>
        </div>
        <div className="settings-subblock">
          <p className="settings-subblock-title">{'생성 옵션'}</p>
          <div className="settings-field-grid">
            {numberGridField(
              '시간 제한 (초)',
              draft.comfyui.timeoutMs / 1000,
              10,
              1800,
              (value) =>
                change({
                  ...draft,
                  comfyui: {
                    ...draft.comfyui,
                    timeoutMs: Math.round(value * 1000),
                  },
                }),
              1,
              '10~1,800초'
            )}
          </div>
        </div>
      </fieldset>
    </details>
  );
}
