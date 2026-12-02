import { readJsonFile } from '../../lib/json-input.js';
import { UiError } from '../../lib/ui-error.js';

import { useEffect, useRef, useState } from 'react';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CredentialFileIcon, UploadIcon } from '../../ui/ui-icons.js';
import { providerEndpoints } from '#contracts';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import type { VertexAccountDraft } from './provider-editor-state.js';

export function VertexCredentialUpload({
  credentialRef,
  account,
  disabled,
  onRegistered,
  onBusy,
}: {
  credentialRef: string;
  account?: VertexAccountDraft;
  disabled: boolean;
  onRegistered: (credential: VertexAccountDraft) => void;
  onBusy: (value: boolean) => void;
}) {
  const [uploading, setUploading] = useState(false),
    [error, setError] = useState<string | null>(null);
  const epoch = useRef(0);
  useEffect(
    () => () => {
      epoch.current++;
    },
    []
  );
  const selected = Boolean(account) || credentialRef.startsWith('UIMORI_PROVIDER_VERTEX_FILE_');
  return (
    <section className="vertex-credential-upload full" aria-label={'Google 서비스 계정 JSON'}>
      <div className="provider-section-heading">
        <strong>
          <CredentialFileIcon size={18} aria-hidden="true" />
          {'서비스 계정 JSON'}
        </strong>
        {selected && <span className="provider-status">{'JSON 인증 선택됨'}</span>}
      </div>
      <label className="vertex-upload-field">
        <span>
          <UploadIcon size={16} aria-hidden="true" />
          {uploading
            ? '서버에서 확인하는 중…'
            : selected
              ? '다른 JSON 파일로 변경'
              : 'Google 키 JSON 파일 선택'}
        </span>
        <input
          type="file"
          aria-label={'Google 키 JSON 파일'}
          accept=".json,application/json"
          disabled={disabled || uploading}
          onChange={async (event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            setError(null);
            if (file.size > 64 * 1024) {
              setError('64 KB 이하의 서비스 계정 JSON 파일이 필요해요.');
              return;
            }
            const current = ++epoch.current;
            setUploading(true);
            onBusy(true);
            try {
              const serviceAccount = await readJsonFile(
                file,
                '서비스 계정 JSON 파일을 읽을 수 없어요. 파일 형식을 확인해 주세요.'
              );
              if (
                !serviceAccount ||
                typeof serviceAccount !== 'object' ||
                Array.isArray(serviceAccount) ||
                (serviceAccount as Record<string, unknown>).type !== 'service_account'
              )
                throw new UiError(
                  'type이 service_account인 Google Cloud 키 JSON 파일을 선택해 주세요.'
                );
              const value = await callEndpoint(providerEndpoints.validateVertexCredential, {
                serviceAccount,
              });
              if (current !== epoch.current) return;
              onRegistered({ ...value, serviceAccount });
            } catch (caught) {
              if (current === epoch.current)
                setError(
                  caught instanceof ApiError && caught.status === 400
                    ? '유효한 Google Cloud 서비스 계정 키 파일인지 확인해 주세요. 프로젝트, 이메일, 개인 키 정보가 필요해요.'
                    : toUiMessage(caught, '키 파일을 등록하지 못했어요.')
                );
            } finally {
              if (current === epoch.current) {
                setUploading(false);
                onBusy(false);
              }
            }
          }}
        />
      </label>
      {account && (
        <p role="status">
          {`프로젝트: ${account.projectId}`}
          <br />
          <small>{account.clientEmail}</small>
        </p>
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </section>
  );
}
