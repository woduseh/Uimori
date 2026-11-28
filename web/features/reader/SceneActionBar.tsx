import { Check, Eye, EyeOff, GitFork, Info, Languages, ListRestart } from 'lucide-react';
import { useCallback, useId, useState, type RefObject } from 'react';
import { readerEndpoints } from '#contracts';
import type { Illustration } from '../../../core/illustration.js';
import type { RequestImage } from '../../../core/request-images.js';
import type { ImageTarget, Job, Source } from '../../../core/types.js';
import { ActionMenu } from '../../ActionMenu.js';
import { callEndpoint } from '../../api.js';
import { BookmarkButton } from '../../Bookmarks.js';
import { formatNumber } from '../../format.js';
import { IconButton } from '../../IconButton.js';
import { illustrationActive } from '../../illustration-labels.js';
import { PackageStartPicker, type PackageStartSelection } from '../../PackageStartPicker.js';
import { selectedReaderText } from '../../reader-dom.js';
import {
  CopyIcon,
  DeleteIcon,
  DropdownIcon,
  EditIcon,
  ExpandIcon,
  HelperIcon,
  IllustrationIcon,
  ImagesIcon,
  RefreshIcon,
} from '../../ui-icons.js';
import { captureReaderLocation } from '../../useReadingSync.js';
import { activeJob } from './SceneJobWidgets.js';
import type { ReaderMode } from './SceneTextEditor.js';

export function SceneActionBar({
  container,
  bookmark,
  source,
  sceneNumber,
  mode,
  editor,
  pending,
  latest,
  copied,
  opening,
  request,
  requestImages,
  translation,
  validTranslation,
  translationText,
  translationShown,
  translationActionLabel,
  directRepresentation,
  canRetranslate,
  rewritable,
  retryDisabled,
  onCheckRequest,
  illustrations,
  imageOwner,
  imageTarget,
  image,
  latestImageJob,
  sceneEnabled,
  startSelection,
  hasActivityNode,
  deletionDisabled,
  onCopyCurrent,
  onOpenEditor,
  onSwitchMode,
  onViewTranslation,
  onRetranslate,
  onOpenRewrite,
  onAskHelper,
  onOpenIllustrationDialog,
  onFork,
  onSaveSceneContext,
  onAction,
  onRefresh,
  onOpenDetails,
  onDeleteScene,
  onError,
  onStartChanged,
}: {
  container: RefObject<HTMLElement | null>;
  bookmark: RefObject<{ add: () => void } | null>;
  source: Source;
  sceneNumber?: number;
  mode: ReaderMode;
  editor: ReaderMode | null;
  pending: string;
  latest?: boolean;
  copied: boolean;
  opening: boolean;
  request?: string;
  requestImages?: RequestImage[];
  translation?: Job;
  validTranslation: Job['result'] | null;
  translationText: string;
  translationShown: boolean;
  translationActionLabel: string;
  directRepresentation: boolean;
  canRetranslate: boolean;
  rewritable: boolean;
  retryDisabled?: boolean;
  onCheckRequest?: () => Promise<boolean>;
  illustrations: Illustration[];
  imageOwner: boolean;
  imageTarget?: ImageTarget;
  image?: Job;
  latestImageJob?: Job;
  sceneEnabled: boolean;
  startSelection?: PackageStartSelection;
  hasActivityNode: boolean;
  deletionDisabled?: boolean;
  onCopyCurrent: (from: 'button' | 'menu') => void;
  onOpenEditor: (role: ReaderMode, button: HTMLButtonElement) => void;
  onSwitchMode: (mode: ReaderMode) => void;
  onViewTranslation: () => void;
  onRetranslate: () => void;
  onOpenRewrite: () => void;
  onAskHelper?: (sourceId: string, text: string) => void;
  onOpenIllustrationDialog: () => void;
  onFork: (sourceId: string) => Promise<void>;
  onSaveSceneContext: (change: { sceneEnabled: boolean }) => Promise<boolean>;
  onAction: (name: string, operation: () => Promise<unknown>) => Promise<void>;
  onRefresh: () => Promise<void>;
  onOpenDetails: (button: HTMLButtonElement) => void;
  onDeleteScene?: (chatId: string, sourceId: string) => void;
  onError: (error: string | null) => void;
  onStartChanged?: () => void;
}) {
  const [startPickerOpen, setStartPickerOpen] = useState(false);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const moreActionsId = useId();
  const collapseMoreActionsWithMenu = useCallback((button: HTMLButtonElement | null) => {
    const menu = button?.closest('details');
    if (!menu) return;
    const collapse = () => {
      if (!menu.open) setMoreActionsOpen(false);
    };
    menu.addEventListener('toggle', collapse);
    return () => menu.removeEventListener('toggle', collapse);
  }, []);

  const otherEditor: ReaderMode = mode === 'translation' ? 'original' : 'translation';
  const editorLabel = (role: ReaderMode) => (role === 'translation' ? '번역 수정' : '원문 수정');
  const sceneTextActionCount =
    (latest ? 0 : 2) + (directRepresentation ? 0 : 1) + (rewritable ? 1 : 0);

  return (
    <>
      {latest && (
        <>
          <IconButton
            label={copied ? '본문 복사됨' : '본문 복사'}
            icon={copied ? Check : CopyIcon}
            size={18}
            className="scene-action"
            disabled={!!editor || !!pending}
            onClick={() => onCopyCurrent('button')}
          />
          <span className="sr-only" role="status">
            {copied ? '본문을 복사했어요.' : ''}
          </span>
          <IconButton
            label={editorLabel(mode)}
            icon={EditIcon}
            size={18}
            className="scene-action"
            disabled={!!editor || !!pending}
            onClick={(event) => onOpenEditor(mode, event.currentTarget)}
          />
        </>
      )}
      <BookmarkButton
        handle={bookmark}
        title={sceneNumber ? `장면 ${formatNumber(sceneNumber)}` : '첫 메시지'}
        disabled={!!editor || !!pending}
        capture={() => {
          const article = container.current;
          const scrollport = article?.closest<HTMLElement>('[data-reader-scrollport]');
          if (!article || !scrollport) return null;
          const target = captureReaderLocation(scrollport, source.chatId, article);
          return target
            ? {
                target,
                quote: (
                  selectedReaderText(article) ||
                  (mode === 'translation' ? translationText : source.text)
                ).slice(0, 300),
              }
            : null;
        }}
      />
      <ActionMenu label={'장면 작업 메뉴'} placement="top" viewport>
        {sceneTextActionCount > 0 && (
          <div className="action-menu-group" role="group" aria-label={'본문'}>
            {sceneTextActionCount > 1 && <span className="action-menu-heading">{'본문'}</span>}
            {!latest && (
              <>
                <button
                  type="button"
                  className="secondary"
                  disabled={!!editor || !!pending}
                  onClick={() => onCopyCurrent('menu')}
                >
                  <CopyIcon size={18} aria-hidden="true" />
                  {'본문 복사'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!!editor || !!pending}
                  onClick={(event) => onOpenEditor(mode, event.currentTarget)}
                >
                  <EditIcon size={18} aria-hidden="true" />
                  {editorLabel(mode)}
                </button>
              </>
            )}
            {!directRepresentation && (
              <button
                type="button"
                className="secondary"
                data-keep-open=""
                disabled={!!editor || !!pending}
                onClick={(event) => {
                  if (translationShown) {
                    onSwitchMode('original');
                    return;
                  }
                  if (!validTranslation && !(translation && activeJob(translation))) {
                    const menu = event.currentTarget.closest('details');
                    if (menu) {
                      menu.open = false;
                      menu.querySelector('summary')?.focus({ preventScroll: true });
                    }
                  }
                  onViewTranslation();
                }}
              >
                {translationShown ? (
                  <Eye size={18} aria-hidden="true" />
                ) : (
                  <Languages size={18} aria-hidden="true" />
                )}
                {translationShown ? '원문 보기' : translationActionLabel}
              </button>
            )}
            {rewritable && (
              <button
                type="button"
                className="secondary"
                disabled={!!editor || !!pending || (retryDisabled && !onCheckRequest)}
                onClick={onOpenRewrite}
              >
                <RefreshIcon size={18} aria-hidden="true" />
                {'다시 쓰기'}
              </button>
            )}
          </div>
        )}
        <div className="action-menu-group" role="group" aria-label={'창작 도구'}>
          {onAskHelper && <span className="action-menu-heading">{'창작 도구'}</span>}
          {onAskHelper && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                const selected = selectedReaderText(container.current);
                onAskHelper(source.id, selected || source.text);
              }}
            >
              <HelperIcon size={18} aria-hidden="true" />
              {'도우미에게 물어보기'}
            </button>
          )}
          <button
            type="button"
            className="secondary"
            data-testid="illustrate"
            disabled={
              !!editor ||
              !!pending ||
              illustrations.some(
                (item) =>
                  item.sourceHash === source.hash &&
                  item.task === 'plan' &&
                  illustrationActive(item)
              )
            }
            onClick={onOpenIllustrationDialog}
          >
            <IllustrationIcon size={18} aria-hidden="true" />
            {illustrations.some(
              (item) =>
                item.sourceHash === source.hash && item.task === 'plan' && illustrationActive(item)
            )
              ? '삽화 구간을 고르는 중…'
              : illustrations.some((item) => item.images.length > 0)
                ? '새 삽화 생성'
                : '삽화 생성'}
          </button>
        </div>
        <div className="action-menu-group" role="group" aria-label={'복사와 내보내기'}>
          <button
            type="button"
            className="secondary"
            disabled={!!editor || !!pending}
            onClick={() => {
              void onAction('fork', () => onFork(source.id));
            }}
          >
            <GitFork size={18} aria-hidden="true" />
            {pending === 'fork' ? '채팅 복사 중…' : '이 장면까지 새 채팅으로 분기'}
          </button>
        </div>
        <div className="action-menu-group">
          <button
            ref={collapseMoreActionsWithMenu}
            type="button"
            className="secondary"
            data-keep-open=""
            aria-expanded={moreActionsOpen}
            aria-controls={moreActionsId}
            onClick={() => setMoreActionsOpen((open) => !open)}
          >
            {moreActionsOpen ? (
              <DropdownIcon size={18} aria-hidden="true" />
            ) : (
              <ExpandIcon size={18} aria-hidden="true" />
            )}
            {moreActionsOpen ? '접기' : '더 보기'}
          </button>
          {moreActionsOpen && (
            <div
              id={moreActionsId}
              className="action-menu-group scene-more-actions"
              role="group"
              aria-label={'더 보기'}
            >
              <button
                type="button"
                className="secondary"
                disabled={!!editor || !!pending}
                onClick={(event) => onOpenEditor(otherEditor, event.currentTarget)}
              >
                <EditIcon size={18} aria-hidden="true" />
                {editorLabel(otherEditor)}
              </button>
              {canRetranslate && (
                <button
                  type="button"
                  className="secondary"
                  disabled={!!pending || !!editor}
                  onClick={onRetranslate}
                >
                  <Languages size={18} aria-hidden="true" />
                  {'현재 설정으로 새 번역'}
                </button>
              )}
              {startSelection && (
                <button
                  type="button"
                  className="secondary"
                  disabled={!!editor || !!pending || retryDisabled}
                  onClick={(event) => {
                    const menu = event.currentTarget.closest('details');
                    if (menu) {
                      menu.open = false;
                      menu.querySelector('summary')?.focus({ preventScroll: true });
                    }
                    setStartPickerOpen(true);
                  }}
                >
                  <ListRestart size={18} aria-hidden="true" />
                  {'첫 메시지 바꾸기'}
                </button>
              )}
              {(opening || (!request && !requestImages?.length)) && (
                <button
                  type="button"
                  className="secondary"
                  disabled={!!editor || !!pending || retryDisabled}
                  onClick={() =>
                    void onAction('scene-context', async () => {
                      await onSaveSceneContext({ sceneEnabled: !sceneEnabled });
                    })
                  }
                >
                  {sceneEnabled ? (
                    <EyeOff size={18} aria-hidden="true" />
                  ) : (
                    <Eye size={18} aria-hidden="true" />
                  )}
                  {sceneEnabled ? '장면을 컨텍스트에서 제외' : '장면을 컨텍스트에 포함'}
                </button>
              )}
              {imageOwner && (
                <button
                  type="button"
                  className="secondary"
                  disabled={!!editor || !!pending || !imageTarget || (!!image && activeJob(image))}
                  onClick={() =>
                    void onAction('images', async () => {
                      await callEndpoint(readerEndpoints.requestImages, {
                        sourceId: source.id,
                        expectedSourceHash: source.hash,
                        expectedRevision: latestImageJob?.revision ?? 0,
                        ...(imageTarget?.mode === 'translation'
                          ? {
                              target: 'translation' as const,
                              expectedTranslationJobId: imageTarget.translationJobId,
                              expectedTranslationRevision: imageTarget.translationRevision,
                            }
                          : { target: 'original' as const }),
                      });
                      await onRefresh();
                    })
                  }
                >
                  <ImagesIcon size={18} aria-hidden="true" />
                  {pending === 'images' || (image && activeJob(image))
                    ? '이미지를 배치하는 중…'
                    : image?.status === 'completed'
                      ? '이미지 다시 배치'
                      : '이미지 자동 배치'}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                onClick={(event) => onOpenDetails(event.currentTarget)}
              >
                <Info size={18} aria-hidden="true" />
                {hasActivityNode ? '원문 연결 정보' : '작업 상세'}
              </button>
            </div>
          )}
        </div>
        {onDeleteScene && (
          <div className="action-menu-group" role="group" aria-label={'장면 삭제'}>
            <span className="delete-control">
              <button
                type="button"
                className="secondary delete-button"
                disabled={!!editor || !!pending || deletionDisabled}
                aria-haspopup="dialog"
                onClick={(event) => {
                  const menu = event.currentTarget.closest('details');
                  if (menu) {
                    menu.open = false;
                    menu.querySelector<HTMLElement>(':scope > summary')?.focus();
                  }
                  onDeleteScene(source.chatId, source.id);
                }}
              >
                <DeleteIcon size={18} aria-hidden="true" />
                {'장면 삭제'}
              </button>
            </span>
          </div>
        )}
      </ActionMenu>
      {startSelection && (
        <PackageStartPicker
          open={startPickerOpen}
          onClose={() => setStartPickerOpen(false)}
          source={source}
          selection={startSelection}
          disabled={!!editor || !!pending || retryDisabled}
          refresh={onRefresh}
          onError={onError}
          onChanged={onStartChanged}
        />
      )}
    </>
  );
}
