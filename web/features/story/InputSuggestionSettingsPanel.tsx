import { personalWorkspaceEndpoints as endpoints, type InputSuggestionSettings } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Library, ModelPreset } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { InputStyleExamples } from './InputStyleExamples.js';
import { modelOptionLabel } from './storyLabels.js';
import {
  useInputSuggestionSettings,
  useSaveInputSuggestionSettings,
} from './input-suggestion-settings.js';

export function InputSuggestionSettingsPanel({
  library,
  models,
  modelsFailed,
}: {
  library?: Library;
  models: ModelPreset[] | undefined;
  modelsFailed: boolean;
}) {
  const query = useInputSuggestionSettings();
  const { save, busy, error } = useSaveInputSuggestionSettings();
  const [editing, setEditing] = useState(false);
  const { data: stats } = useQuery({
    queryKey: queryKeys.inputSuggestionStats,
    queryFn: ({ signal }) => callEndpoint(endpoints.readInputSuggestionStats, {}, signal),
    staleTime: 0,
  });
  const settings = query.data;
  if (!settings)
    return (
      <LoadingState
        presentation="region"
        loading={query.isPending}
        label="제안 설정을 불러오고 있어요…"
        error={query.error ? toUiMessage(query.error) : null}
        onRetry={() => void query.refetch()}
      />
    );
  const selected = settings.model?.id ?? '';
  const unavailable = !!selected && !models?.some((model) => model.id === selected);
  const unavailableModel = unavailable
    ? library?.models.find((model) => model.id === selected)
    : undefined;
  return (
    <>
      <label className="settings-row">
        <span className="settings-row-copy">
          <strong>제안 모델</strong>
          <small>
            최근 장면과 내 입력, 말투 예시를 보내요. 제안마다 별도 모델 사용량이 발생해요.
          </small>
        </span>
        <select
          aria-label="제안 모델"
          disabled={busy || !models}
          value={selected}
          onChange={(event) => {
            const id = event.target.value;
            void save({ ...settings, mode: id ? settings.mode : 'off', model: id ? { id } : null });
          }}
        >
          {!models ? (
            <option value={selected}>
              {modelsFailed ? '목록 불러오기 실패' : '모델 불러오는 중…'}
            </option>
          ) : (
            <option value="">모델 선택 안 함</option>
          )}
          {models && unavailable && (
            <option value={selected} disabled>
              {unavailableModel ? `${unavailableModel.title} (사용 불가)` : '사용할 수 없는 모델'}
            </option>
          )}
          {models?.map((model) => (
            <option key={model.id} value={model.id}>
              {modelOptionLabel(model, library, {
                includeAsync: false,
                candidates: models,
              })}
            </option>
          ))}
        </select>
      </label>
      <label className="settings-row">
        <span className="settings-row-copy">
          <strong>제안 시점</strong>
          <small>
            {!selected
              ? '먼저 제안 모델을 선택해 주세요.'
              : '빈 입력창에 한 가지를 미리 보여 줘요. Tab이나 채택 버튼으로 초안에 넣고 직접 보내세요.'}
          </small>
        </span>
        <select
          aria-label="제안 시점"
          disabled={busy || !selected}
          value={settings.mode}
          onChange={(event) =>
            void save({ ...settings, mode: event.target.value as InputSuggestionSettings['mode'] })
          }
        >
          <option value="off">사용 안 함</option>
          <option value="manual" disabled={unavailable}>
            요청할 때만
          </option>
          <option value="auto" disabled={unavailable}>
            응답 완료 후 자동
          </option>
        </select>
      </label>
      <div className="settings-row">
        <div className="settings-row-copy">
          <strong>내 말투 예시</strong>
          <small>지난 요청의 메뉴에서도 추가할 수 있어요. 모든 채팅에서 함께 써요.</small>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => setEditing(true)}
        >
          {formatNumber(settings.examples.length)}개 관리
        </button>
      </div>
      {stats && (
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>제안 사용 기록</strong>
            <small>{`표시 ${formatNumber(stats.shown)}회, 그대로 전송 ${formatNumber(stats.sent)}회, 수정 후 전송 ${formatNumber(stats.edited)}회, 닫거나 지움 ${formatNumber(stats.dismissed)}회, 표시 전 폐기 ${formatNumber(stats.discarded)}회`}</small>
            <small>횟수만 저장해요. 토큰과 비용은 작업실 사용량에서 확인하세요.</small>
          </div>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {editing && <InputStyleExamples onClose={() => setEditing(false)} />}
    </>
  );
}
