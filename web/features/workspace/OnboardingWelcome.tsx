import { CheckIcon, ForwardIcon, InfoIcon } from '../../ui/ui-icons.js';
import './onboarding.css';

export function OnboardingWelcome({
  hasModels,
  mainReady,
  botCount,
  chatCount,
  onOpenConnections,
  onOpenModels,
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
  onShowLibrary: () => void;
  onImportRisu?: () => void;
  onOpenPromptLibrary: () => void;
  onNewStory: () => void;
  onOpenGuide: () => void;
}) {
  return (
    <div className="onboarding-board" data-testid="onboarding-board">
      <div className="onboarding-hero">
        <span className="onboarding-eyebrow">
          <InfoIcon size={14} aria-hidden="true" />
          {'RisuAI 사용자 빠른 시작'}
        </span>
        <h2>{'처음이신가요? RisuAI 자료로 바로 시작해 보세요'}</h2>
        <p>
          {
            '기존 .charx 카드, .risum 모듈, .risup 프리셋을 변환 없이 그대로 읽고, 긴 원고와 번역으로 이어 쓰는 개인 작업실이에요.'
          }
        </p>
      </div>

      <ol className="onboarding-steps">
        <li className="onboarding-step">
          <span className="onboarding-step-badge" data-done={mainReady} aria-hidden="true">
            {mainReady ? <CheckIcon size={16} /> : '1'}
          </span>
          <div className="onboarding-step-body">
            <div className="onboarding-step-head">
              <strong>{'프로바이더와 역할별 모델 연결'}</strong>
              {mainReady && (
                <span className="onboarding-step-status">
                  <CheckIcon size={14} aria-hidden="true" />
                  {'준비 완료'}
                </span>
              )}
            </div>
            <p>
              {hasModels && !mainReady
                ? '등록된 모델이 있어요. 역할별 모델에서 본문 모델을 고르면 바로 집필을 시작할 수 있어요.'
                : 'API 키와 주소를 등록하고 본문, 번역, 보조 모델을 지정해요.'}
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
              <strong>{'Risu 카드, 모듈, 프리셋 가져오기'}</strong>
              {botCount > 0 && (
                <span className="onboarding-step-status">
                  <CheckIcon size={14} aria-hidden="true" />
                  {`봇 ${botCount}개 등록됨`}
                </span>
              )}
            </div>
            <p>
              {
                'CCv3 .charx/.png 카드와 .risum 모듈은 서재에서, .risup 프리셋은 프롬프트에서 원본 CBS, Lua, 정규식 그대로 가져와요.'
              }
            </p>
            <div className="onboarding-step-actions">
              {onImportRisu ? (
                <button
                  type="button"
                  className={mainReady && botCount === 0 ? 'primary' : 'secondary'}
                  onClick={onImportRisu}
                >
                  {'Risu 파일 가져오기'}
                </button>
              ) : (
                <button
                  type="button"
                  className={mainReady && botCount === 0 ? 'primary' : 'secondary'}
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
              <strong>{'첫 원고 열고 장면 이어 쓰기'}</strong>
              {chatCount > 0 && (
                <span className="onboarding-step-status">
                  <CheckIcon size={14} aria-hidden="true" />
                  {`채팅 ${chatCount}개`}
                </span>
              )}
            </div>
            <p>
              {
                '봇을 골라 새 채팅을 만들고 원문↔번역 대조, 드래그 직접 고치기, 디렉팅 보드로 장편을 이어 써요.'
              }
            </p>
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
        <p>{'RisuAI와 다른 로어북 선별 방식, 단축키, 호환 범위를 1분 만에 훑어볼 수 있어요.'}</p>
        <button
          type="button"
          className="onboarding-guide-trigger"
          data-testid="open-onboarding-guide"
          onClick={onOpenGuide}
        >
          {'RisuAI 이주 안내서 보기'}
          <ForwardIcon size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
