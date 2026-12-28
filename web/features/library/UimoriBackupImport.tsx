import { transferEndpoints } from '#contracts';
import type { NativeArchivePrepare } from '../../../core/native-archive.js';
import type { NativeTransferFile, NativeTransferPrepare } from '../../../core/native-transfer.js';
import { apiBinary, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CheckIcon } from '../../ui/ui-icons.js';
import { inspectBackupFile } from '../settings/backup-file.js';

export type UimoriResourceSelection = {
  name: string;
  preview: NativeTransferPrepare;
  file?: NativeTransferFile;
  preparedId?: string;
  idempotencyKey: string;
};

export type UimoriBackupGuidance = {
  name: string;
  kind: 'chat' | 'database';
};

export type UimoriBackupPreparation =
  | { kind: 'redirect'; guidance: UimoriBackupGuidance }
  | { kind: 'resources'; selection: UimoriResourceSelection };

export function isUimoriBackupFileName(name: string): boolean {
  return /\.uimori$/i.test(name);
}

export async function prepareUimoriBackupFile(
  file: File,
  signal?: AbortSignal
): Promise<UimoriBackupPreparation> {
  if (/\.chat\.uimori$/i.test(file.name)) {
    return { kind: 'redirect', guidance: { name: file.name, kind: 'chat' } };
  }
  const contents = await inspectBackupFile(file);
  if (contents.kind === 'chat' || contents.kind === 'database') {
    return { kind: 'redirect', guidance: { name: file.name, kind: contents.kind } };
  }
  if (contents.archive) {
    const upload = await apiBinary<{ uploadId: string }>('/uploads', file, signal);
    const preview = (await callEndpoint(
      transferEndpoints.prepareArchive,
      { uploadId: upload.uploadId },
      signal
    )) as NativeArchivePrepare;
    return {
      kind: 'resources',
      selection: {
        name: file.name,
        preview,
        preparedId: preview.preparedId,
        idempotencyKey: crypto.randomUUID(),
      },
    };
  }
  return {
    kind: 'resources',
    selection: await prepareUimoriJsonFile(file.name, contents.file, signal),
  };
}

export async function prepareUimoriJsonFile(
  name: string,
  file: NativeTransferFile,
  signal?: AbortSignal
): Promise<UimoriResourceSelection> {
  const preview = (await callEndpoint(
    transferEndpoints.prepareFile,
    { file },
    signal
  )) as NativeTransferPrepare;
  return {
    name,
    preview,
    file,
    idempotencyKey: crypto.randomUUID(),
  };
}

export async function applyUimoriResourceSelection(
  selection: UimoriResourceSelection
): Promise<{ count: number }> {
  const command = {
    digest: selection.preview.digest,
    idempotencyKey: selection.idempotencyKey,
  };
  const result = selection.preparedId
    ? await callEndpoint(transferEndpoints.applyArchive, {
        ...command,
        preparedId: selection.preparedId,
      })
    : await callEndpoint(transferEndpoints.applyFile, { ...command, file: selection.file });
  return { count: result.items.length };
}

export function UimoriBackupGuidanceBanner({
  guidance,
  busy,
  onOpenBackups,
}: {
  guidance: UimoriBackupGuidance;
  busy: boolean;
  onOpenBackups?: () => void;
}) {
  return (
    <NoticeBanner
      actions={
        onOpenBackups && (
          <button type="button" className="primary" disabled={busy} onClick={onOpenBackups}>
            {'백업과 복원으로 이동'}
          </button>
        )
      }
    >
      {guidance.kind === 'chat'
        ? `‘${guidance.name}’ 파일은 봇과 대화, 연결 자료가 함께 담긴 채팅 백업(.chat.uimori)이에요. ‘설정 > 백업과 복원’에서 독립 채팅으로 복원해 주세요.`
        : `‘${guidance.name}’ 파일은 전체 작업실 백업이에요. ‘설정 > 백업과 복원’의 전체 복원 안내를 따라 복원해 주세요.`}
    </NoticeBanner>
  );
}

export function UimoriResourceReview({
  selection,
  result,
  busy,
  uncertain,
  onApply,
  onDiscard,
}: {
  selection: UimoriResourceSelection;
  result: { count: number } | null;
  busy: boolean;
  uncertain: boolean;
  onApply: () => void;
  onDiscard: () => void;
}) {
  const warnings = [...new Set(selection.preview.warnings.map((warning) => warning.message))];
  return (
    <>
      <div className="risu-import-summary risu-import-hero">
        <h3>{'Uimori 자료 백업'}</h3>
        <p className="muted">{selection.name}</p>
        <dl className="risu-import-counts">
          <div>
            <dt>{'자료'}</dt>
            <dd>{formatNumber(Number(selection.preview.summary.contents))}</dd>
          </div>
          <div>
            <dt>{'프리셋'}</dt>
            <dd>{formatNumber(Number(selection.preview.summary.prompts))}</dd>
          </div>
          <div>
            <dt>{'이미지'}</dt>
            <dd>{formatNumber(Number(selection.preview.summary.images))}</dd>
          </div>
        </dl>
      </div>
      {warnings.length > 0 && (
        <section className="risu-import-findings" aria-label={'가져오기 전 확인'}>
          <h3>{'가져오기 안내'}</h3>
          <ul>
            {warnings.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </section>
      )}
      {uncertain && (
        <NoticeBanner>
          {'응답이 중간에 끊겼어요. 같은 요청으로 다시 확인을 누르면 중복 없이 이어서 처리해요.'}
        </NoticeBanner>
      )}
      {result ? (
        <div className="risu-import-result">
          <CheckIcon size={28} aria-hidden="true" />
          <h3>{'자료를 가져왔어요'}</h3>
          <p className="muted">{selection.name}</p>
          <p role="status">{`자료 ${formatNumber(result.count)}개를 서재에 추가했어요.`}</p>
        </div>
      ) : (
        <>
          <button type="button" disabled={busy} onClick={onApply}>
            {uncertain ? '같은 요청으로 다시 확인' : '새 자료로 가져오기'}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy || uncertain}
            title={uncertain ? '가져오기 완료 여부를 먼저 확인해 주세요.' : undefined}
            onClick={onDiscard}
          >
            {'가져오지 않고 닫기'}
          </button>
        </>
      )}
    </>
  );
}
