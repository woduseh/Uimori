import { useEffect, useRef, useState } from 'react';
import type { Asset } from '../../../core/product.js';
import { chatEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useAction } from '../../lib/useAction.js';

/** @deprecated Manual chat-scoped image metadata editor is scheduled for removal in v2.0. */
export function AssetMetadataEditor({
  asset,
  onSaved,
}: {
  asset: Asset;
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(asset);
  const accepted = useRef(asset);
  const saveAction = useAction();
  const { busy, error, reset: resetSave } = saveAction;
  useEffect(() => {
    if (
      busy ||
      asset.revision <= accepted.current.revision ||
      draft.title !== accepted.current.title ||
      draft.description !== accepted.current.description ||
      draft.allowedUse !== accepted.current.allowedUse
    )
      return;
    accepted.current = asset;
    setDraft(asset);
    resetSave();
  }, [asset, busy, draft.title, draft.description, draft.allowedUse, resetSave]);
  return (
    <details aria-busy={busy}>
      <summary>{'정보 편집'}</summary>
      <label>
        {'이미지 이름'}
        <input
          aria-label={'업로드한 이미지 이름'}
          disabled={busy}
          value={draft.title}
          maxLength={200}
          onChange={(event) => setDraft({ ...draft, title: event.target.value })}
        />
      </label>
      <label>
        {'설명 (선택)'}
        <textarea
          aria-label={'업로드한 이미지 설명'}
          disabled={busy}
          value={draft.description}
          maxLength={2000}
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
        />
      </label>
      <label>
        {'용도'}
        <select
          aria-label={'업로드한 이미지 용도'}
          disabled={busy}
          value={draft.allowedUse}
          onChange={(event) =>
            setDraft({ ...draft, allowedUse: event.target.value as Asset['allowedUse'] })
          }
        >
          <option value="both">{'대표 이미지와 본문'}</option>
          <option value="profile">{'대표 이미지 전용'}</option>
          <option value="inline">{'본문 전용'}</option>
        </select>
      </label>
      <SaveButton
        type="button"
        className="primary"
        label={'이미지 정보 저장'}
        text={'저장'}
        aria-busy={busy}
        disabled={busy || !draft.title.trim()}
        onClick={() => {
          void saveAction.run(async () => {
            const saved = (await callEndpoint(chatEndpoints.updateAsset, {
              chatId: asset.chatId,
              assetId: asset.id,
              title: draft.title,
              description: draft.description,
              allowedUse: draft.allowedUse,
            })) as Asset;
            accepted.current = saved;
            setDraft(saved);
            await onSaved();
          });
        }}
      />
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </details>
  );
}
