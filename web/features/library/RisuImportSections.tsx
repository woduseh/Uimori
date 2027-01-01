import type { PromptPreset } from '../../../core/product.js';
import type { RisuImportKind, RisuImportPreview } from '../../../core/risu-import.js';
import type { RisuPresetImportPreview, RisuPresetImportResult } from '../../../core/risu-preset.js';
import { formatNumber } from '../../lib/format.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CheckIcon } from '../../ui/ui-icons.js';
import {
  type BatchImportItem,
  type BatchImportResult,
  batchChatSelection,
} from './risu-batch-import.js';
import { importFindingMessage, presetFindingMessage } from './risu-finding-messages.js';

function batchKindLabel(item: BatchImportItem): string {
  if (item.entryKind === 'preset') return '창작 프롬프트';
  if (item.entryKind === 'uimori') return '우이모리 자료';
  if (item.preview.personaPng) return '페르소나 PNG';
  if (item.preview.kind === 'module') return '모듈';
  if (item.preview.kind === 'persona') return '페르소나';
  return '봇';
}

export function personaImportHint(preview: RisuImportPreview) {
  if (preview.personaPng) {
    return 'RisuAI 페르소나 PNG를 가져와요. 구분 메모는 집필 모델에 보내지 않아요.';
  }
  if (preview.nativePersona) {
    return '우이모리 페르소나로 변환하면 .charx로 다시 내보낼 수 없어요. 원본 카드를 보관하세요.';
  }
  return null;
}

export function RisuPresetReviewSection({
  preview,
  result,
  unsupported,
  allowPartial,
  locked,
  busy,
  ready,
  uncertain,
  onAllowPartialChange,
  onApply,
  onEditPreset,
  onDiscard,
}: {
  preview: RisuPresetImportPreview;
  result: RisuPresetImportResult | null;
  unsupported: boolean;
  allowPartial: boolean;
  locked: boolean;
  busy: boolean;
  ready: boolean;
  uncertain: boolean;
  onAllowPartialChange: (checked: boolean) => void;
  onApply: () => void;
  onEditPreset?: (preset: PromptPreset) => void;
  onDiscard: () => void;
}) {
  return (
    <>
      <div className="risu-import-summary risu-import-hero">
        <h3>{preview.title}</h3>
        <p className="muted">{'창작 프롬프트 프리셋'}</p>
        <dl className="risu-import-counts">
          <div>
            <dt>{'블록'}</dt>
            <dd>{formatNumber(preview.summary.blocks)}</dd>
          </div>
          <div>
            <dt>{'토글'}</dt>
            <dd>{formatNumber(preview.summary.controls)}</dd>
          </div>
          <div>
            <dt>{'정규식'}</dt>
            <dd>{formatNumber(preview.summary.regex)}</dd>
          </div>
        </dl>
      </div>
      {preview.findings.length > 0 && (
        <section
          className={`risu-import-findings${unsupported ? ' warn' : ''}`}
          aria-label={'가져오기 지원 범위'}
        >
          <h3>{unsupported ? '실행 전에 확인이 필요해요' : '가져오기 안내'}</h3>
          <ul>
            {preview.findings.map((finding, index) => (
              <li key={`${finding.code}:${index}`}>
                <strong>{finding.level === 'unsupported' ? '미지원: ' : '확인 필요: '}</strong>
                {presetFindingMessage(finding)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {unsupported && (
        <label className="risu-import-choice risu-import-partial">
          <SelectionCheckbox
            checked={allowPartial}
            disabled={locked}
            onChange={(event) => onAllowPartialChange(event.target.checked)}
          />
          <span>{'위의 미지원 항목을 적용하지 않고 가져오는 데 동의해요.'}</span>
        </label>
      )}
      {uncertain && (
        <NoticeBanner>
          {'응답이 중간에 끊겼어요. 같은 요청으로 다시 확인을 누르면 중복 없이 이어서 처리해요.'}
        </NoticeBanner>
      )}
      {result ? (
        <div className="risu-import-result">
          <CheckIcon size={28} aria-hidden="true" />
          <h3>{'창작 프롬프트를 가져왔어요'}</h3>
          <p className="muted">{result.preset.title}</p>
          <p role="status">{'서재의 프롬프트 목록과 채팅 설정에서 바로 선택할 수 있어요.'}</p>
          {onEditPreset && (
            <button type="button" disabled={busy} onClick={() => onEditPreset(result.preset)}>
              {'가져온 프롬프트 편집'}
            </button>
          )}
        </div>
      ) : (
        <button type="button" disabled={busy || !ready} onClick={onApply}>
          {uncertain ? '같은 요청으로 다시 확인' : '창작 프롬프트로 저장'}
        </button>
      )}
      {!result && (
        <button
          type="button"
          className="secondary"
          disabled={busy || uncertain}
          onClick={onDiscard}
        >
          {'가져오지 않고 닫기'}
        </button>
      )}
    </>
  );
}

export function RisuBatchReviewSection({
  items,
  result,
  unsupported,
  allowPartial,
  createChat,
  locked,
  busy,
  ready,
  uncertain,
  canOpenChat,
  onChangeKind,
  onRemoveItem,
  onAllowPartialChange,
  onCreateChatChange,
  onApply,
  onOpenChat,
  onDiscard,
}: {
  items: BatchImportItem[];
  result: BatchImportResult | null;
  unsupported: boolean;
  allowPartial: boolean;
  createChat: boolean;
  locked: boolean;
  busy: boolean;
  ready: boolean;
  uncertain: boolean;
  canOpenChat: boolean;
  onChangeKind: (itemId: string, nextKind: RisuImportKind) => void;
  onRemoveItem: (itemId: string) => void;
  onAllowPartialChange: (checked: boolean) => void;
  onCreateChatChange: (checked: boolean) => void;
  onApply: () => void;
  onOpenChat: () => void;
  onDiscard: () => void;
}) {
  const selection = batchChatSelection(items);

  return (
    <>
      <ul className="risu-import-batch-list" aria-label={'가져올 자료 목록'}>
        {items.map((item) => (
          <li key={item.id} className="risu-import-batch-item">
            <div className="risu-import-batch-head">
              <div className="risu-import-batch-title">
                <div className="risu-import-batch-name">
                  <strong>
                    {item.entryKind === 'uimori' ? item.selection.name : item.preview.title}
                  </strong>
                  {selection &&
                    createChat &&
                    (selection.includes(item) ? (
                      <small className="risu-import-batch-linked">{'새 채팅에 연결'}</small>
                    ) : (
                      <small>{'서재에만 등록'}</small>
                    ))}
                </div>
                <small>
                  {item.entryKind === 'risu'
                    ? item.preview.personaPng
                      ? item.fileName
                      : `${item.fileName}, 로어 ${formatNumber(item.preview.summary.lore)}개, 첫 메시지 ${formatNumber(item.preview.summary.starts)}개, 이미지 ${formatNumber(item.preview.summary.images)}개`
                    : item.entryKind === 'preset'
                      ? `${item.fileName}, 블록 ${formatNumber(item.preview.summary.blocks)}개, 토글 ${formatNumber(item.preview.summary.controls)}개, 정규식 ${formatNumber(item.preview.summary.regex)}개`
                      : `자료 ${formatNumber(item.selection.preview.entries.length)}개`}
                </small>
                {item.entryKind === 'risu' &&
                  (item.preview.personaPng || item.preview.nativePersona) && (
                    <small>{personaImportHint(item.preview)}</small>
                  )}
              </div>
              <div className="risu-import-batch-controls">
                {item.entryKind === 'risu' && !item.preview.personaPng ? (
                  <select
                    aria-label={`${item.preview.title} 자료 종류`}
                    value={item.preview.kind}
                    disabled={locked || Boolean(item.applied)}
                    onChange={(event) =>
                      onChangeKind(item.id, event.target.value as RisuImportKind)
                    }
                  >
                    <option value="bot">{'봇'}</option>
                    <option value="persona">{'페르소나'}</option>
                    <option value="module">{'모듈'}</option>
                  </select>
                ) : (
                  <span className="risu-import-batch-badge">{batchKindLabel(item)}</span>
                )}
                {!result && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={locked || Boolean(item.applied)}
                    onClick={() => onRemoveItem(item.id)}
                  >
                    {'제외'}
                  </button>
                )}
              </div>
            </div>
            {item.entryKind === 'risu' && item.preview.findings.length > 0 && (
              <ul className="risu-import-batch-findings">
                {item.preview.findings.map((finding, idx) => (
                  <li key={`${finding.code}:${idx}`}>
                    <strong>
                      {finding.level === 'unsupported'
                        ? '미지원: '
                        : finding.level === 'warning'
                          ? '확인 필요: '
                          : '안내: '}
                    </strong>
                    {importFindingMessage(finding)}
                  </li>
                ))}
              </ul>
            )}
            {item.entryKind === 'preset' && item.preview.findings.length > 0 && (
              <ul className="risu-import-batch-findings">
                {item.preview.findings.map((finding, idx) => (
                  <li key={`${finding.code}:${idx}`}>
                    <strong>{finding.level === 'unsupported' ? '미지원: ' : '확인 필요: '}</strong>
                    {presetFindingMessage(finding)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {unsupported && (
        <label className="risu-import-choice risu-import-partial">
          <SelectionCheckbox
            checked={allowPartial}
            disabled={locked}
            onChange={(event) => onAllowPartialChange(event.target.checked)}
          />
          <span>{'위의 미지원 항목을 적용하지 않고 가져오는 데 동의해요.'}</span>
        </label>
      )}
      {selection && !result && (
        <label className="risu-import-choice">
          <SelectionCheckbox
            checked={createChat}
            disabled={locked}
            onChange={(event) => onCreateChatChange(event.target.checked)}
          />
          <span>
            {'가져온 구성으로 새 채팅도 바로 만들기'}
            {createChat && items.some((item) => !selection.includes(item)) && (
              <small className="risu-import-choice-hint">
                {'Risu 자료 중 첫 봇과 첫 페르소나, 모든 모듈, 마지막 창작 프롬프트를 연결해요.'}
              </small>
            )}
          </span>
        </label>
      )}
      {uncertain && (
        <NoticeBanner>
          {
            '응답이 중간에 끊겼어요. 같은 요청으로 다시 확인을 누르면 완료된 항목은 건너뛰고 중복 없이 이어서 처리해요.'
          }
        </NoticeBanner>
      )}
      {result ? (
        <div className="risu-import-result">
          <CheckIcon size={28} aria-hidden="true" />
          <h3>{`자료 ${formatNumber(result.importedCount)}개를 가져왔어요`}</h3>
          <p role="status">
            {result.profileAttachFailed
              ? '자료를 등록하고 새 채팅을 만들었지만 자료 연결을 확인하지 못했어요. 채팅 설정에서 페르소나와 모듈, 창작 프롬프트를 확인해 주세요.'
              : result.createdChatId
                ? '자료를 서재에 등록하고 선택한 구성으로 새 채팅을 만들었어요.'
                : '선택한 모든 자료를 서재에 등록했어요.'}
          </p>
          {result.createdChatId && canOpenChat && (
            <button type="button" disabled={busy} onClick={onOpenChat}>
              {'새 채팅 열기'}
            </button>
          )}
        </div>
      ) : (
        <button type="button" disabled={busy || !ready} onClick={onApply}>
          {uncertain
            ? '같은 요청으로 다시 확인'
            : selection && createChat
              ? '세트 가져오고 새 채팅 열기'
              : `자료 ${formatNumber(items.length)}개 가져오기`}
        </button>
      )}
      {!result && (
        <button
          type="button"
          className="secondary"
          disabled={busy || uncertain}
          onClick={onDiscard}
        >
          {'가져오지 않고 닫기'}
        </button>
      )}
    </>
  );
}
