import { BookOpen } from 'lucide-react';
import { useState } from 'react';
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
  onInstallStarterWork,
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
  onInstallStarterWork?: () => Promise<void> | void;
  onShowLibrary: () => void;
  onImportRisu?: () => void;
  onOpenPromptLibrary: () => void;
  onNewStory: () => void;
  onOpenGuide: () => void;
}) {
  const [installingStarter, setInstallingStarter] = useState(false);

  async function handleInstallStarter() {
    if (!onInstallStarterWork || installingStarter) return;
    setInstallingStarter(true);
    try {
      await onInstallStarterWork();
    } finally {
      setInstallingStarter(false);
    }
  }

  return (
    <div className="onboarding-board" data-testid="onboarding-board">
      <div className="onboarding-hero">
        <h2>{'첫 이야기 시작하기'}</h2>
      </div>

      {onInstallStarterWork && (
        <section
          className="onboarding-starter-card"
          data-testid="onboarding-starter-card"
          aria-label={'체험 작품 바로 열기'}
        >
          <div className="onboarding-starter-copy">
            <span className="onboarding-starter-eyebrow">
              <BookOpen size={14} aria-hidden="true" />
              {'API 키 없이 먼저 둘러보기'}
            </span>
            <strong>{'셜록 홈즈: 베이커가의 기록'}</strong>
            <p>
              {
                '퍼블릭 도메인 원작으로 만든 공식 체험 작품이에요. 모델을 연결하기 전에도 원고지 리더, 서사 상태, 책갈피, 오프닝 갤러리를 바로 열어 볼 수 있어요.'
              }
            </p>
          </div>
          <div className="onboarding-starter-actions">
            <button
              type="button"
              className="secondary"
              data-testid="onboarding-install-starter-work"
              disabled={installingStarter}
              onClick={() => void handleInstallStarter()}
            >
              {installingStarter ? '체험 작품 여는 중…' : '체험 작품 열기'}
            </button>
          </div>
        </section>
      )}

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
                '새 작품을 직접 만들거나 RisuAI 카드와 모듈을 가져오세요. 우이모리 백업(.uimori)은 설정 → 백업과 복원에서 복원해요.'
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
          {'우이모리 시작 안내'}
          <ForwardIcon size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
