import { UiError } from '../../lib/ui-error.js';
import { formatNumber } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';

import { TransientNotice } from '../../ui/TransientNotice.js';
import { AssetMetadataEditor } from './AssetMetadataEditor.js';
import { PACKAGE_IMAGE_MIMES } from '../../../core/package-images.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { useEffect, useRef, useState } from 'react';
import { ImageAddIcon } from '../../ui/ui-icons.js';
import { SaveButton } from '../../ui/SaveButton.js';
import '../../ui/settings-actions.css';
import type { Asset } from '../../../core/product.js';
import { chatEndpoints, IMAGE_INPUT_MAX_BYTES } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { useAction } from '../../lib/useAction.js';

const emptyFields = {
  title: '',
  description: '',
  actor: '',
  outfit: '',
  location: '',
  allowedUse: 'both' as Asset['allowedUse'],
};
const imageUseLabelKeys: Record<Asset['allowedUse'], string> = {
  both: '대표 이미지와 본문',
  profile: '대표 이미지 전용',
  inline: '본문 전용',
};

export function AssetEditor({
  chatId,
  assets,
  refresh,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  expanded = false,
}: {
  chatId: string;
  assets: Asset[];
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  expanded?: boolean;
}) {
  const [value, setValue] = useState({ ...emptyFields });
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadAction = useAction({ onError });
  const busy = uploadAction.busy;
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const hasUnsavedChanges =
    busy ||
    file !== null ||
    value.title.length > 0 ||
    value.description.length > 0 ||
    value.actor.length > 0 ||
    value.outfit.length > 0 ||
    value.location.length > 0 ||
    value.allowedUse !== 'both';
  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [hasUnsavedChanges, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, save);
  async function save() {
    if (uploadAction.isRunning()) return false;
    if (!file || !value.title.trim()) {
      onError('이미지 파일과 이름을 확인해 주세요.');
      return false;
    }
    const ok = await uploadAction.run(async () => {
      setNotice(null);
      onError(null);
      if (
        !PACKAGE_IMAGE_MIMES.includes(file.type as (typeof PACKAGE_IMAGE_MIMES)[number]) ||
        file.size > IMAGE_INPUT_MAX_BYTES
      )
        throw new UiError(
          `${formatNumber(IMAGE_INPUT_MAX_BYTES / (1024 * 1024))}MiB 이하 이미지 파일을 선택해 주세요. 저장할 때 WebP로 변환해요.`
        );
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new UiError('이미지 파일을 읽지 못했어요.'));
        reader.readAsDataURL(file);
      });
      await callEndpoint(chatEndpoints.uploadAsset, { chatId, ...value, base64 });
      setFile(null);
      setValue({ ...emptyFields });
      if (fileInput.current) fileInput.current.value = '';
      setNotice('이미지를 등록했어요.');
      try {
        await refresh();
      } catch (error) {
        onError(`이미지는 등록했지만 목록을 새로 불러오지 못했어요. ${toUiMessage(error)}`);
      }
      return true;
    });
    return ok === true;
  }
  const visible = expanded || open;
  const pageSize = 48;
  const start = Math.min(
    page * pageSize,
    Math.max(0, Math.ceil(assets.length / pageSize) - 1) * pageSize
  );
  const content = (
    <>
      <div className="asset-grid">
        {visible &&
          assets.slice(start, start + pageSize).map((asset) => (
            <figure key={asset.id}>
              <img src={asset.url} alt={asset.description || asset.title} loading="lazy" />
              <figcaption>
                {!asset.packageOwner && <AssetMetadataEditor asset={asset} onSaved={refresh} />}
                {asset.title}
                <small className="ui-meta-row">
                  {[asset.actor, asset.outfit, asset.location, imageUseLabelKeys[asset.allowedUse]]
                    .filter(Boolean)
                    .map((value, index) => (
                      <span key={index}>{value}</span>
                    ))}
                </small>
                {!asset.packageOwner && asset.url === `/api/assets/${asset.id}` && (
                  <DeleteButton
                    endpoint={chatEndpoints.deleteAsset}
                    params={{ chatId, assetId: asset.id }}
                    title={asset.title}
                    label={'이미지 삭제'}
                    description={
                      '업로드 이미지 목록에서 삭제해요. 과거 채팅과 실행에 필요한 이미지 파일은 유지돼요.'
                    }
                    disabled={busy}
                    onDeleted={async () => {
                      setNotice(`${asset.title} 이미지를 삭제했어요.`);
                      await refresh();
                    }}
                    onError={onError}
                  />
                )}
              </figcaption>
            </figure>
          ))}
      </div>
      {visible && assets.length > pageSize && (
        <nav aria-label={'이미지 목록 구간'} className="reader-pages">
          <button
            type="button"
            className="secondary"
            disabled={start === 0}
            onClick={() => setPage(Math.max(0, page - 1))}
          >
            {'이전 이미지'}
          </button>
          <span>
            {start + 1}–{Math.min(start + pageSize, assets.length)} / {assets.length}
          </span>
          <button
            type="button"
            className="secondary"
            disabled={start + pageSize >= assets.length}
            onClick={() => setPage(page + 1)}
          >
            {'다음 이미지'}
          </button>
        </nav>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset className="editor-fields editor-grid" disabled={busy}>
          <label className="full">
            {'이미지 파일'}
            <input
              ref={fileInput}
              aria-label={'이미지 파일'}
              type="file"
              accept={PACKAGE_IMAGE_MIMES.join(',')}
              required
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
          </label>
          <label>
            {'이름'}
            <input
              aria-label={'이미지 이름'}
              required
              maxLength={200}
              value={value.title}
              onChange={(event) => setValue({ ...value, title: event.target.value })}
            />
          </label>
          <label>
            {'설명 (선택)'}
            <input
              aria-label={'이미지 설명'}
              maxLength={2000}
              value={value.description}
              onChange={(event) => setValue({ ...value, description: event.target.value })}
            />
          </label>
          <label>
            {'인물'}
            <input
              aria-label={'이미지 인물'}
              value={value.actor}
              onChange={(event) => setValue({ ...value, actor: event.target.value })}
            />
          </label>
          <label>
            {'의상'}
            <input
              aria-label={'이미지 의상'}
              value={value.outfit}
              onChange={(event) => setValue({ ...value, outfit: event.target.value })}
            />
          </label>
          <label>
            {'장소'}
            <input
              aria-label={'이미지 장소'}
              value={value.location}
              onChange={(event) => setValue({ ...value, location: event.target.value })}
            />
          </label>
          <label>
            {'용도'}
            <select
              aria-label={'이미지 용도'}
              value={value.allowedUse}
              onChange={(event) =>
                setValue({ ...value, allowedUse: event.target.value as Asset['allowedUse'] })
              }
            >
              <option value="both">{imageUseLabelKeys.both}</option>
              <option value="profile">{imageUseLabelKeys.profile}</option>
              <option value="inline">{imageUseLabelKeys.inline}</option>
            </select>
          </label>
          <div className="form-actions full settings-save-actions">
            <TransientNotice content={notice} />
            <SaveButton
              icon={ImageAddIcon}
              label={'이미지 등록'}
              text={'등록'}
              disabled={busy || !file}
              aria-busy={busy}
            />
          </div>
        </fieldset>
      </form>
    </>
  );
  return expanded ? (
    <section className="workspace-tools" aria-label={'이 이야기의 이미지'}>
      {content}
    </section>
  ) : (
    <details className="workspace-tools" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {'이 이야기의 이미지'}
        <small>{`${formatNumber(Number(assets.length))}개`}</small>
      </summary>
      {content}
    </details>
  );
}
