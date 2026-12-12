import type { Source } from '../../../core/types.js';
import { UiError } from '../../lib/ui-error.js';
import { SaveConflictDialog } from '../../ui/SaveConflictDialog.js';
import { readReaderPage } from './reader-blocks.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';
import { useState, type ComponentProps } from 'react';
import { diffText, TEXT_DIFF_LIMITS } from '../../../core/text-diff.js';
import { TextDiffDocument, TextDiffStats, textDiffOmission } from '../../ui/TextDiffView.js';

function SceneConflictActions({
  draftText,
  canOverwrite,
  onKeep,
  onAcceptSaved,
  onOverwrite,
}: {
  draftText: string;
  canOverwrite: boolean;
  onKeep: () => void;
  onAcceptSaved: () => Promise<void>;
  onOverwrite: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<'idle' | 'saved' | 'overwrite'>('idle');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const working = busy !== 'idle';
  return (
    <>
      {copyStatus === 'error' && (
        <span className="error" role="alert">
          {'클립보드 복사에 실패했어요.'}
        </span>
      )}
      <button type="button" className="ghost" disabled={working} onClick={onKeep}>
        {'현재 입력 유지'}
      </button>
      <button
        type="button"
        className="secondary"
        disabled={working}
        onClick={() => {
          if (!navigator.clipboard?.writeText) {
            setCopyStatus('error');
            return;
          }
          void navigator.clipboard
            .writeText(draftText)
            .then(() => setCopyStatus('copied'))
            .catch(() => setCopyStatus('error'));
        }}
      >
        {copyStatus === 'copied' ? '초안 복사됨' : '내 초안 복사'}
      </button>
      <button
        type="button"
        className="secondary"
        disabled={working}
        onClick={() => {
          setBusy('saved');
          void onAcceptSaved().finally(() => setBusy('idle'));
        }}
      >
        {busy === 'saved' ? '불러오는 중…' : '저장본 불러오기'}
      </button>
      <button
        type="button"
        className="primary"
        disabled={working || !canOverwrite}
        onClick={() => {
          setBusy('overwrite');
          void onOverwrite().finally(() => setBusy('idle'));
        }}
      >
        {busy === 'overwrite' ? '덮어쓰는 중…' : '내 초안으로 덮어쓰기'}
      </button>
    </>
  );
}

export function sceneConflictReview(
  latestSavedText: string,
  actions: ComponentProps<typeof SceneConflictActions>,
  emptyText: string
) {
  const diff = diffText(latestSavedText, actions.draftText, 'prose', TEXT_DIFF_LIMITS);
  const shownDiff = 'omitted' in diff ? null : diff;
  const omitted = textDiffOmission(diff);
  const identical = shownDiff !== null && shownDiff.hunks.length === 0;

  return {
    content: (
      <>
        <div className="saved-conflict-diff-head">
          <p className="muted">
            {identical
              ? '저장본과 내 초안의 내용이 같아요.'
              : '저장본과 내 초안의 차이예요. 삭제 표시는 저장본, 추가 표시는 내 초안이에요.'}
          </p>
          {shownDiff && <TextDiffStats diff={shownDiff} />}
        </div>
        {omitted ? (
          <>
            <p className="muted">{omitted}</p>
            <p className="source-saved-review-text">{latestSavedText || emptyText}</p>
          </>
        ) : shownDiff && !identical ? (
          <TextDiffDocument
            diff={shownDiff}
            before={latestSavedText}
            after={actions.draftText}
            layout="unified"
          />
        ) : null}
      </>
    ),

    actions: <SceneConflictActions {...actions} />,
  };
}

export function RequestConflictDialog({
  source,
  original,
  draft,
  canOverwrite,
  onKeep,
  onAcceptSaved,
  onOverwrite,
}: {
  source: Source;
  original: string;
  draft: string;
  canOverwrite: boolean;
  onKeep: () => void;
  onAcceptSaved: () => void;
  onOverwrite: (revision: number) => Promise<void>;
}) {
  const { onSceneContextSaved } = useSourceReaderEnv();
  return (
    <SaveConflictDialog
      open
      title={'요청 수정 충돌'}
      onClose={onKeep}
      readSaved={async () => {
        const detail = await readReaderPage({ chatId: source.chatId, source: source.id });
        const saved = detail.sources.find((item) => item.id === source.id)?.sceneContext;
        if (!saved) throw new UiError('현재 갈래에서 이 장면을 찾지 못했어요.');
        const current = onSceneContextSaved(source, saved);
        const text = current.requestText ?? original;
        return sceneConflictReview(
          text,
          {
            draftText: draft,
            canOverwrite: canOverwrite && draft !== text,
            onKeep,
            onAcceptSaved: async () => onAcceptSaved(),
            onOverwrite: () => onOverwrite(current.revision),
          },
          '저장된 입력 없음'
        );
      }}
    />
  );
}
