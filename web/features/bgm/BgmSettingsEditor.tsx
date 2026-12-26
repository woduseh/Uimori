import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { bgmEndpoints } from '#contracts';
import type {
  BgmProvider,
  BgmProviderMode,
  BgmSettingsView,
  BgmVocalMode,
} from '../../../core/bgm.js';
import type { Library } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';
import { Switch } from '../../ui/BooleanControls.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { SettingLabel } from '../settings/setting-fields.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import '../../ui/settings-actions.css';
import './scene-bgm-player.css';

type BgmDraft = {
  revision: number;
  enabled: boolean;
  providerMode: BgmProviderMode;
  preferWorkBgm: boolean;
  vocalMode: BgmVocalMode;
  minTurnsBetweenAutoChanges: number;
};

const PROVIDER_MODE_LABELS: Record<BgmProviderMode, string> = {
  'youtube-then-jamendo': 'YouTube 우선 → 실패 시 Jamendo',
  'jamendo-then-youtube': 'Jamendo 우선 → 실패 시 YouTube',
  jamendo: 'Jamendo만 사용 (무광고 HTML5 오디오)',
  youtube: 'YouTube만 사용 (광범위한 OST 탐색)',
};

const VOCAL_MODE_LABELS: Record<BgmVocalMode, string> = {
  instrumental: '연주곡(인스트루멘탈) 위주',
  any: '보컬 곡도 장면에 따라 허용',
};

function toDraft(view: BgmSettingsView): BgmDraft {
  return {
    revision: view.revision,
    enabled: view.enabled,
    providerMode: view.providerMode,
    preferWorkBgm: view.preferWorkBgm,
    vocalMode: view.vocalMode,
    minTurnsBetweenAutoChanges: view.minTurnsBetweenAutoChanges,
  };
}

export function BgmSettingsEditor({
  library,
  onDirtyChange,
  onSaveHandlerChange,
  onOpenModels,
}: {
  library?: Library;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onOpenModels?: () => void;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const { workspace } = usePromptWorkspace();
  const settingsQuery = useQuery({
    queryKey: queryKeys.bgmSettings,
    queryFn: ({ signal }) => callEndpoint(bgmEndpoints.readSettings, {}, signal),
  });

  const [draft, setDraft] = useState<BgmDraft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [jamendoKeyInput, setJamendoKeyInput] = useState('');
  const [youtubeKeyInput, setYoutubeKeyInput] = useState('');
  const [credentialNotice, setCredentialNotice] = useState<string | null>(null);

  const saveAction = useAction();
  const keyAction = useAction();
  const blockAction = useAction();

  useEffect(() => {
    if (settingsQuery.data && !dirty && !saveAction.busy) {
      setDraft(toDraft(settingsQuery.data));
    }
  }, [settingsQuery.data, dirty, saveAction.busy]);

  useEffect(() => {
    onDirtyChange(dirty || saveAction.busy);
  }, [dirty, saveAction.busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  async function save(): Promise<boolean> {
    if (!draft || saveAction.isRunning()) return false;
    if (!dirty) return true;
    const ok = await saveAction.run(async () => {
      setMessage(null);
      const updated = await callEndpoint(bgmEndpoints.updateSettings, {
        expectedRevision: draft.revision,
        enabled: draft.enabled,
        providerMode: draft.providerMode,
        preferWorkBgm: draft.preferWorkBgm,
        vocalMode: draft.vocalMode,
        minTurnsBetweenAutoChanges: draft.minTurnsBetweenAutoChanges,
      });
      queryClient.setQueryData(queryKeys.bgmSettings, updated);
      setDraft(toDraft(updated));
      setDirty(false);
      setMessage('자동 BGM 설정을 저장했어요.');
      return true;
    });
    return ok === true;
  }

  useSettingsSaveHandler(onSaveHandlerChange, async () => (!draft ? false : save()));

  async function saveCredential(provider: BgmProvider, value: string | null) {
    if (keyAction.isRunning()) return;
    const label = provider === 'jamendo' ? 'Jamendo Client ID' : 'YouTube Data API 키';
    await keyAction.run(async () => {
      setCredentialNotice(null);
      const currentRev = settingsQuery.data?.credentials[provider].revision;
      await callEndpoint(bgmEndpoints.saveCredential, {
        provider,
        expectedRevision: currentRev,
        apiKey: value,
      });
      if (provider === 'jamendo') setJamendoKeyInput('');
      else setYoutubeKeyInput('');
      await queryClient.invalidateQueries({ queryKey: queryKeys.bgmSettings });
      setCredentialNotice(value ? `${label}를 안전하게 저장했어요.` : `${label}를 삭제했어요.`);
    });
  }

  async function unblock(provider: BgmProvider, trackId: string) {
    if (blockAction.isRunning()) return;
    await blockAction.run(async () => {
      const updated = await callEndpoint(bgmEndpoints.unblockTrack, { provider, trackId });
      queryClient.setQueryData(queryKeys.bgmSettings, updated);
    });
  }

  if (!draft || !settingsQuery.data) {
    return (
      <LoadingState
        presentation="region"
        loading={settingsQuery.isLoading}
        error={settingsQuery.error ? '자동 BGM 설정을 불러오지 못했어요.' : null}
        label={'자동 BGM 설정을 불러오는 중이에요…'}
        onRetry={() => void settingsQuery.refetch()}
      />
    );
  }

  const view = settingsQuery.data;
  const bgmModelRef = workspace?.bgmModel ?? null;
  const bgmModelPreset = bgmModelRef
    ? library?.models.find((item) => item.id === bgmModelRef.id)
    : undefined;
  const anyProviderConfigured =
    view.credentials.jamendo.configured || view.credentials.youtube.configured;

  const updateDraft = (patch: Partial<BgmDraft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setDirty(true);
    setMessage(null);
  };

  return (
    <section
      className="settings-section bgm-settings-section"
      aria-label="자동 BGM 설정"
      data-testid="bgm-settings"
    >
      {(!bgmModelRef || !anyProviderConfigured) && (
        <NoticeBanner tone="info" compact>
          <div>
            <strong>{'자동 BGM 준비 상태'}</strong>
            <p className="muted">
              {!bgmModelRef ? '역할별 모델에서 BGM 선별 모델(경량 모델 추천)을 지정하고, ' : ''}
              {!anyProviderConfigured
                ? '아래에서 Jamendo Client ID 또는 YouTube Data API 키 중 하나 이상을 등록하면 채팅 장면에 맞춰 BGM을 자동으로 찾아 재생해요.'
                : '음원 제공자 키가 준비됐어요. 역할별 모델에서 BGM 선별 모델을 지정하면 바로 사용할 수 있어요.'}
            </p>
          </div>
          {!bgmModelRef && onOpenModels && (
            <button type="button" className="secondary" onClick={onOpenModels}>
              {'역할별 모델로 이동'}
            </button>
          )}
        </NoticeBanner>
      )}

      {bgmModelRef && (
        <fieldset className="settings-group full">
          <legend>{'선별 모델'}</legend>
          <div className="settings-group-body">
            <div className="settings-row settings-row-toggle">
              <div className="settings-row-copy">
                <span>{'현재 BGM 선별 모델'}</span>
                <small>
                  {bgmModelPreset
                    ? `${bgmModelPreset.title} (${bgmModelPreset.modelId})`
                    : '선택한 모델을 찾을 수 없어요. 역할별 모델에서 다시 지정해 주세요.'}
                </small>
              </div>
              {onOpenModels && (
                <div className="settings-row-control">
                  <button type="button" className="secondary bgm-nowrap-btn" onClick={onOpenModels}>
                    {'모델 변경'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </fieldset>
      )}

      <fieldset className="settings-group full">
        <legend>{'재생과 선곡'}</legend>
        <div className="settings-group-body">
          <div className="settings-row settings-row-toggle" data-setting="bgmAuto">
            <div className="settings-row-copy">
              <SettingLabel name="bgmAuto" as="span" />
              <small>
                {'새 장면이 완료될 때 백그라운드에서 분위기를 읽고 어울리는 BGM을 자동으로 찾아요.'}
              </small>
            </div>
            <div className="settings-row-control">
              <Switch
                checked={draft.enabled}
                onChange={(e) => updateDraft({ enabled: e.target.checked })}
                aria-label="장면 자동 BGM 사용"
              />
            </div>
          </div>

          <div className="settings-row" data-setting="bgmProvider">
            <div className="settings-row-copy">
              <label htmlFor={`${id}-provider-mode`}>
                <SettingLabel name="bgmProvider" as="span" />
              </label>
              <small>
                {
                  'Jamendo는 광고 없는 HTML5 오디오 크로스페이드에 강하고, YouTube는 OST와 감성 트랙 스펙트럼이 넓어요.'
                }
              </small>
            </div>
            <div className="settings-row-control">
              <select
                id={`${id}-provider-mode`}
                value={draft.providerMode}
                onChange={(e) => updateDraft({ providerMode: e.target.value as BgmProviderMode })}
              >
                {(Object.keys(PROVIDER_MODE_LABELS) as BgmProviderMode[]).map((mode) => (
                  <option key={mode} value={mode}>
                    {PROVIDER_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="settings-row" data-setting="bgmVocal">
            <div className="settings-row-copy">
              <label htmlFor={`${id}-vocal-mode`}>
                <SettingLabel name="bgmVocal" as="span" />
              </label>
              <small>{'읽기 몰입을 위해 기본은 보컬이 없는 연주곡 위주로 선별해요.'}</small>
            </div>
            <div className="settings-row-control">
              <select
                id={`${id}-vocal-mode`}
                value={draft.vocalMode}
                onChange={(e) => updateDraft({ vocalMode: e.target.value as BgmVocalMode })}
              >
                {(Object.keys(VOCAL_MODE_LABELS) as BgmVocalMode[]).map((mode) => (
                  <option key={mode} value={mode}>
                    {VOCAL_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="settings-row" data-setting="bgmMinTurns">
            <div className="settings-row-copy">
              <label htmlFor={`${id}-min-turns`}>
                <SettingLabel name="bgmMinTurns" as="span" />
              </label>
              <small>
                {'분위기가 크게 바뀌지 않는 한 최소 이 턴 수만큼 현재 곡을 유지하도록 권장해요.'}
              </small>
            </div>
            <div className="settings-row-control">
              <input
                id={`${id}-min-turns`}
                type="number"
                min={0}
                max={10}
                step={1}
                value={draft.minTurnsBetweenAutoChanges}
                onChange={(e) => {
                  const n = Math.max(0, Math.min(10, Math.round(Number(e.target.value) || 0)));
                  updateDraft({ minTurnsBetweenAutoChanges: n });
                }}
              />
            </div>
          </div>

          <div className="settings-row settings-row-toggle" data-setting="bgmPreferWork">
            <div className="settings-row-copy">
              <SettingLabel name="bgmPreferWork" as="span" />
              <small>
                {'네이티브 작품에 자체 오디오 트랙이 들어있으면 작품 내장 BGM을 우선 사용해요.'}
              </small>
            </div>
            <div className="settings-row-control">
              <Switch
                checked={draft.preferWorkBgm}
                onChange={(e) => updateDraft({ preferWorkBgm: e.target.checked })}
                aria-label="작품 내장 BGM 우선"
              />
            </div>
          </div>
        </div>
      </fieldset>

      <div className="bgm-settings-actions">
        <TransientNotice content={message} />
        {saveAction.error && (
          <span className="error" role="alert">
            {saveAction.error}
          </span>
        )}
        <SaveButton
          type="button"
          disabled={!dirty || saveAction.busy}
          aria-busy={saveAction.busy}
          label="자동 BGM 설정 저장"
          text="설정 저장"
          onClick={() => void save()}
        />
      </div>

      <fieldset className="settings-group full">
        <legend>{'음원 제공자 키 (서버 전용 저장)'}</legend>
        <div className="settings-group-body">
          <div className="settings-row" data-setting="bgmJamendoKey">
            <div className="settings-row-copy">
              <label htmlFor={`${id}-jamendo-key`}>
                <SettingLabel name="bgmJamendoKey" as="span" />
              </label>
              <small>
                {view.credentials.jamendo.configured
                  ? '등록됨, 개인 비상업 월 35,000회 무료이며 서버 프록시로 안전하게 스트리밍해요.'
                  : '미등록, developer.jamendo.com에서 무료 Client ID를 발급해 입력할 수 있어요.'}
              </small>
            </div>
            <div className="settings-row-control bgm-credential-control">
              <input
                id={`${id}-jamendo-key`}
                type="password"
                autoComplete="off"
                placeholder={
                  view.credentials.jamendo.configured ? '새 Client ID로 교체' : 'Client ID 입력'
                }
                value={jamendoKeyInput}
                onChange={(e) => setJamendoKeyInput(e.target.value)}
              />
              <button
                type="button"
                disabled={keyAction.busy || !jamendoKeyInput.trim()}
                onClick={() => void saveCredential('jamendo', jamendoKeyInput.trim())}
              >
                {'저장'}
              </button>
              {view.credentials.jamendo.configured && (
                <button
                  type="button"
                  className="secondary"
                  disabled={keyAction.busy}
                  onClick={() => void saveCredential('jamendo', null)}
                >
                  {'삭제'}
                </button>
              )}
            </div>
          </div>

          <div className="settings-row" data-setting="bgmYoutubeKey">
            <div className="settings-row-copy">
              <label htmlFor={`${id}-youtube-key`}>
                <SettingLabel name="bgmYoutubeKey" as="span" />
              </label>
              <small>
                {view.credentials.youtube.configured
                  ? '등록됨, 임베드 허용 음악만 필터링하고 검색 결과를 로컬 캐시해 무료 한도를 아껴요.'
                  : '미등록, Google Cloud 콘솔에서 YouTube Data API v3 무료 키를 발급해 입력하세요.'}
              </small>
            </div>
            <div className="settings-row-control bgm-credential-control">
              <input
                id={`${id}-youtube-key`}
                type="password"
                autoComplete="off"
                placeholder={
                  view.credentials.youtube.configured ? '새 API 키로 교체' : 'YouTube API 키 입력'
                }
                value={youtubeKeyInput}
                onChange={(e) => setYoutubeKeyInput(e.target.value)}
              />
              <button
                type="button"
                disabled={keyAction.busy || !youtubeKeyInput.trim()}
                onClick={() => void saveCredential('youtube', youtubeKeyInput.trim())}
              >
                {'저장'}
              </button>
              {view.credentials.youtube.configured && (
                <button
                  type="button"
                  className="secondary"
                  disabled={keyAction.busy}
                  onClick={() => void saveCredential('youtube', null)}
                >
                  {'삭제'}
                </button>
              )}
            </div>
          </div>

          {keyAction.error && (
            <p className="error" role="alert">
              {keyAction.error}
            </p>
          )}
          <TransientNotice content={credentialNotice} />
        </div>
      </fieldset>

      <fieldset className="settings-group full" data-setting="bgmBlocked">
        <legend>{`제외한 BGM 목록 (${view.blockedTracks.length}곡)`}</legend>
        <div className="settings-group-body">
          {view.blockedTracks.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-copy">
                <small>
                  {
                    '플레이어에서 제외한 곡이 없어요. 분위기에 안 맞는 곡을 제외하면 다시 선곡하지 않아요.'
                  }
                </small>
              </div>
            </div>
          ) : (
            <ul className="bgm-blocked-list">
              {view.blockedTracks.map((track) => (
                <li key={track.key} className="bgm-blocked-item">
                  <div className="bgm-blocked-copy">
                    <strong>{track.title}</strong>
                    <small className="muted">
                      {`${track.provider === 'youtube' ? 'YouTube' : 'Jamendo'}${track.artist ? `, ${track.artist}` : ''}`}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    disabled={blockAction.busy}
                    onClick={() => void unblock(track.provider, track.trackId)}
                  >
                    {'제외 해제'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </fieldset>
    </section>
  );
}
