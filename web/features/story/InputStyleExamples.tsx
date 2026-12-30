import { INPUT_STYLE_EXAMPLES_MAX_CHARS, type InputSuggestionSettings } from '#contracts';
import { Plus, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { toUiMessage } from '../../lib/api-errors.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { formatNumber } from '../../lib/format.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import {
  useInputSuggestionSettings,
  useSaveInputSuggestionSettings,
} from './input-suggestion-settings.js';
import './input-style-examples.css';

type Props = { request?: string; onClose: () => void };

export function InputStyleExamples({ request, onClose }: Props) {
  const settings = useInputSuggestionSettings();
  if (!settings.data)
    return (
      <Dialog open title="내 말투 예시" onClose={onClose}>
        <LoadingState
          presentation="region"
          label="말투 예시를 불러오고 있어요…"
          loading={settings.isPending}
          error={settings.error ? toUiMessage(settings.error) : null}
          onRetry={() => void settings.refetch()}
        />
      </Dialog>
    );
  return <Editor settings={settings.data} request={request} onClose={onClose} />;
}

const row = (text: string) => ({ id: crypto.randomUUID(), text });

function Editor({ settings, request, onClose }: Props & { settings: InputSuggestionSettings }) {
  const adding = request !== undefined;
  const [initial] = useState(settings);
  const [rows, setRows] = useState(() =>
    (adding ? [request] : initial.examples.length ? initial.examples : ['']).map(row)
  );
  const [discard, setDiscard] = useState(false);
  const { save, busy, error } = useSaveInputSuggestionSettings();
  const id = useId();
  const filled = rows.map((item) => item.text.trim()).filter(Boolean);
  const examples = adding ? [...settings.examples, ...filled] : filled;
  const length = examples.join('').length;
  const exceeds = length > INPUT_STYLE_EXAMPLES_MAX_CHARS;
  const conflict =
    !adding && JSON.stringify(initial.examples) !== JSON.stringify(settings.examples);
  const changed =
    JSON.stringify(filled) !== JSON.stringify(adding ? [request.trim()] : initial.examples);
  useDirtyGuard(id, changed);
  const close = () => {
    if (busy) return;
    if (changed) setDiscard(true);
    else onClose();
  };
  async function submit() {
    if (busy || exceeds || conflict || (adding ? !filled.length : !changed)) return;
    if (await save({ ...settings, examples })) onClose();
  }
  return (
    <Dialog
      open
      title={adding ? '내 말투 예시로 추가' : '내 말투 예시'}
      onClose={close}
      className="input-style-examples"
    >
      <div className="input-style-scroll">
        <p>
          {adding
            ? '작품 이름이나 민감한 내용은 지우고 저장하세요. 원래 요청은 그대로 남아요.'
            : '자주 쓰는 짧은 반응, 대사, 장면 지시를 고정 예시로 등록해 보세요. 자동 갱신 모드에서도 여기서 저장한 예시는 항상 함께 참고해요.'}
        </p>
        <p className="muted">
          저장한 예시는 모든 채팅에서 다음 입력을 제안할 때 선택한 모델에 함께 보내요.
        </p>
        <div className="input-style-list">
          {rows.map((item, index) => (
            <div key={item.id} className="input-style-row">
              <textarea
                id={item.id}
                aria-label={`말투 예시 ${index + 1}`}
                rows={adding ? 6 : 3}
                placeholder="평소에 쓰는 말투 그대로 적어 주세요."
                value={item.text}
                readOnly={busy}
                onChange={(event) => {
                  const text = event.target.value;
                  setRows((prev) =>
                    prev.map((entry) => (entry.id === item.id ? { ...entry, text } : entry))
                  );
                }}
              />
              {!adding && (
                <IconButton
                  icon={Trash2}
                  label={`말투 예시 ${index + 1} 삭제`}
                  className="ghost"
                  disabled={busy}
                  onClick={() => setRows((prev) => prev.filter((entry) => entry.id !== item.id))}
                />
              )}
            </div>
          ))}
        </div>
        <div className="input-style-summary">
          {!adding && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                const item = row('');
                setRows((prev) => [...prev, item]);
                requestAnimationFrame(() => document.getElementById(item.id)?.focus());
              }}
            >
              <Plus size={16} aria-hidden="true" />
              예시 추가
            </button>
          )}
          <small className={exceeds ? 'error' : 'muted'}>
            {formatNumber(examples.length)}개, {formatNumber(length)} /{' '}
            {formatNumber(INPUT_STYLE_EXAMPLES_MAX_CHARS)}자
          </small>
        </div>
        {exceeds && (
          <p className="error" role="alert">
            전체 예시의 글자 수를 줄여 주세요.
          </p>
        )}
        {conflict && (
          <p className="error" role="alert">
            다른 창에서 말투 예시가 변경됐어요. 작성한 내용을 복사한 뒤 다시 열어 주세요.
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={close}>
          취소
        </button>
        <button
          type="button"
          disabled={busy || exceeds || conflict || (adding ? !filled.length : !changed)}
          onClick={() => void submit()}
        >
          {busy ? '저장 중…' : '예시 저장'}
        </button>
      </div>
      {discard && (
        <ConfirmDialog
          open
          title="변경한 예시를 버릴까요?"
          body="저장하지 않은 수정 내용이 사라져요."
          action="변경 버리기"
          onCancel={() => setDiscard(false)}
          onConfirm={onClose}
        />
      )}
    </Dialog>
  );
}
