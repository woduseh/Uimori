import { CheckIcon, ForwardIcon } from '../../ui/ui-icons.js';
import './onboarding.css';

export function OnboardingWelcome({
  hasModels,
  mainReady,
  botCount,
  chatCount,
  onOpenConnections,
  onOpenModels,
  onCreateNativeWork,
  onShowLibrary,
  onImportRisu,
  onOpenPromptLibrary,
  onNewStory,
  onOpenGuide,
}: {
  hasModels: boolean;
  mainReady: boolean;
  botCount: number;
  chatCount: number;
  onOpenConnections: () => void;
  onOpenModels: () => void;
  onCreateNativeWork?: () => void;
  onShowLibrary: () => void;
  onImportRisu?: () => void;
  onOpenPromptLibrary: () => void;
  onNewStory: () => void;
  onOpenGuide: () => void;
}) {
  return (
    <div className="onboarding-board" data-testid="onboarding-board">
      <div className="onboarding-hero">
        <h2>{'첫 이야기 시작하기'}</h2>
      </div>

      <ol className="onboarding-steps">
        <li className="onboarding-step">
          <span className="onboarding-step-badge" data-done={mainReady} aria-hidden="true">
            {mainReady ? <CheckIcon size={16} /> : '1'}
          </span>
          <div className="onboarding-step-body">
            <div className="onboarding-step-head">
              <strong>{'모델 연결'}</strong>
              {mainReady && (
                <span className="onboarding-step-status">
                  <CheckIcon size={14} aria-hidden="true" />
                  {'준비 완료'}
                </span>
              )}
            </div>
            <p>
              {hasModels && !mainReady
                ? '등록한 모델 중 본문을 쓸 모델을 고르세요.'
                : '프로바이더를 등록하고 본문과 번역에 쓸 모델을 골라요.'}
            </p>
            <div className="onboarding-step-actions">
              {!hasModels ? (
                <button
                  type="button"
                  className={mainReady ? 'secondary' : 'primary'}
                  onClick={onOpenConnections}
                >
                  {'프로바이더 등록'}
                </button>
              ) : (
                <button
                  type="button"
                  className={mainReady ? 'secondary' : 'primary'}
                  onClick={onOpenModels}
                >
                  {'역할별 모델 설정'}
                </button>
              )}
              {!hasModels && (
                <button type="button" className="secondary" onClick={onOpenModels}>
                  {'역할별 모델 보기'}
                </button>
              )}
            </div>
          </div>
        </li>

        <li className="onboarding-step">
          <span className="onboarding-step-badge" data-done={botCount > 0} aria-hidden="true">
            {botCount > 0 ? <CheckIcon size={16} /> : '2'}
          </span>
          <div className="onboarding-step-body">
            <div className="onboarding-step-head">
              <strong>{'작품 만들기 또는 자료 가져오기'}</strong>
              {botCount > 0 && (
                <span className="onboarding-step-status">
                  <CheckIcon size={14} aria-hidden="true" />
                  {`작품 및 봇 ${botCount}개 등록됨`}
                </span>
              )}
            </div>
            <p>
              {
                '새 네이티브 작품을 직접 만들거나, RisuAI 카드(.charx, .png)와 모듈(.risum), 우이모리 백업(.uimori)을 가져와요. Phēmē와 Hermēneía 프롬프트는 기본으로 준비돼 있어요.'
              }
            </p>
            <div className="onboarding-step-actions">
              {onCreateNativeWork && (
                <button
                  type="button"
                  className={mainReady && botCount === 0 ? 'primary' : 'secondary'}
                  data-testid="onboarding-create-work"
                  onClick={onCreateNativeWork}
                >
                  {'새 작품 만들기'}
                </button>
              )}
              {onImportRisu ? (
                <button
                  type="button"
                  className={
                    !onCreateNativeWork && mainReady && botCount === 0 ? 'primary' : 'secondary'
                  }
                  onClick={onImportRisu}
                >
                  {'Risu 파일 가져오기'}
                </button>
              ) : (
                <button
                  type="button"
                  className={
                    !onCreateNativeWork && mainReady && botCount === 0 ? 'primary' : 'secondary'
                  }
                  onClick={onShowLibrary}
                >
                  {'서재 열기'}
                </button>
              )}
              <button type="button" className="secondary" onClick={onOpenPromptLibrary}>
                {'프롬프트 열기'}
              </button>
            </div>
          </div>
        </li>

        <li className="onboarding-step">
          <span className="onboarding-step-badge" data-done={chatCount > 0} aria-hidden="true">
            {chatCount > 0 ? <CheckIcon size={16} /> : '3'}
          </span>
          <div className="onboarding-step-body">
            <div className="onboarding-step-head">
              <strong>{'첫 장면 쓰기'}</strong>
              {chatCount > 0 && (
                <span className="onboarding-step-status">
                  <CheckIcon size={14} aria-hidden="true" />
                  {`채팅 ${chatCount}개`}
                </span>
              )}
            </div>
            <p>{'작품이나 봇을 고르고 원하는 장면을 적어 보세요.'}</p>
            <div className="onboarding-step-actions">
              <button
                type="button"
                className={botCount > 0 ? 'primary' : 'secondary'}
                onClick={onNewStory}
              >
                {'새 채팅'}
              </button>
            </div>
          </div>
        </li>
      </ol>

      <div className="onboarding-board-footer">
        <button
          type="button"
          className="onboarding-guide-trigger"
          data-testid="open-onboarding-guide"
          onClick={onOpenGuide}
        >
          {'우이모리 시작 안내서 보기'}
          <ForwardIcon size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
