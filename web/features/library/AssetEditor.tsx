import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { AssetMetadataEditor } from './AssetMetadataEditor.js';
import type { SettingsSaveRegistration } from '../settings/useSettingsSaveHandler.js';
import { useEffect, useState } from 'react';
import '../../ui/settings-actions.css';
import type { Asset } from '../../../core/product.js';
import { chatEndpoints } from '#contracts';
import { DeleteButton } from '../../ui/DeleteButton.js';

const imageUseLabelKeys: Record<Asset['allowedUse'], string> = {
  both: '대표 이미지와 본문',
  profile: '대표 이미지 전용',
  inline: '본문 전용',
};

/**
 * @deprecated Scheduled for removal in v2.0.
 * New manual chat-scoped image uploads are retired; existing assets remain inspectable, editable, and removable.
 */
export function AssetEditor({
  chatId,
  assets,
  refresh,
  onError,
  onDirtyChange,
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
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  useEffect(() => {
    onDirtyChange?.(false);
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  const visible = expanded || open;
  const pageSize = 48;
  const start = Math.min(
    page * pageSize,
    Math.max(0, Math.ceil(assets.length / pageSize) - 1) * pageSize
  );
  const content = (
    <>
      <NoticeBanner>
        <span className="ui-meta-row">
          <Badge tone="warning">{'v2.0 제거 예정'}</Badge>
          <span>
            {
              '채팅 단위 수동 이미지 등록은 종료되었어요. 이미 등록된 이미지만 확인하거나 수정, 삭제할 수 있어요.'
            }
          </span>
        </span>
      </NoticeBanner>
      <div className="asset-grid">
        {visible &&
          assets.slice(start, start + pageSize).map((asset) => (
            <figure key={asset.id}>
              <img src={asset.url} alt={asset.description || asset.title} loading="lazy" />
              <figcaption>
                {!asset.packageOwner && <AssetMetadataEditor asset={asset} onSaved={refresh} />}
                {asset.title}
                <small className="ui-meta-row">
                  <span>{imageUseLabelKeys[asset.allowedUse]}</span>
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
      <TransientNotice content={notice} />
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
