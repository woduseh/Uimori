import { BookOpen, Compass, GitFork, Sparkles } from 'lucide-react';
import { Dialog } from '../../ui/Dialog.js';
import './onboarding.css';

export function OnboardingGuideDialog({
  open,
  onClose,
  onOpenConnections,
  onOpenModels,
  onCreateNativeWork,
  onInstallStarterWork,
  onShowLibrary,
  onOpenPromptLibrary,
}: {
  open: boolean;
  onClose: () => void;
  onOpenConnections: () => void;
  onOpenModels: () => void;
  onCreateNativeWork?: () => void;
  onInstallStarterWork?: () => Promise<void> | void;
  onShowLibrary: () => void;
  onOpenPromptLibrary: () => void;
}) {
  const jump = (action: () => void) => {
    onClose();
    action();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      wide
      title={'우이모리 시작 안내'}
      className="onboarding-guide-dialog"
    >
      <div className="onboarding-guide" data-testid="onboarding-guide">
        <div className="onboarding-guide-lead">
          <p>
            {
              'Uimori는 CCv3 제약 없는 네이티브 작품과 인물, 관계, 비밀 서사 엔진을 중심으로, 기존 RisuAI 캐릭터 카드와 모듈, 프리셋까지 변환 없이 함께 실행하는 개인 셀프 호스팅 창작 작업실이에요.'
            }
          </p>
          <div className="onboarding-quick-jumps" role="group" aria-label={'관련 화면 바로가기'}>
            <button type="button" onClick={() => jump(onOpenConnections)}>
              {'프로바이더와 모델'}
            </button>
            <button type="button" onClick={() => jump(onOpenModels)}>
              {'역할별 모델'}
            </button>
            {onCreateNativeWork && (
              <button type="button" onClick={() => jump(onCreateNativeWork)}>
                {'새 네이티브 작품'}
              </button>
            )}
            {onInstallStarterWork && (
              <button type="button" onClick={() => jump(() => void onInstallStarterWork())}>
                {'체험 작품 열기'}
              </button>
            )}
            <button type="button" onClick={() => jump(onShowLibrary)}>
              {'서재 (작품, 봇, 페르소나, 모듈)'}
            </button>
            <button type="button" onClick={() => jump(onOpenPromptLibrary)}>
              {'프롬프트 프리셋'}
            </button>
          </div>
        </div>

        <section className="onboarding-guide-section">
          <h3>{'우이모리만의 집필과 서사 워크플로'}</h3>
          <div className="onboarding-workflow-grid">
            <article className="onboarding-workflow-item">
              <strong>
                <BookOpen size={16} aria-hidden="true" />
                {'네이티브 작품과 서사 엔진'}
              </strong>
              <p>
                {
                  '인물, 관계, 비밀 그래프, 분기 안전한 서사 상태 원장, 오프닝 갤러리, 네이티브 비주얼 무대와 QuickJS 커스텀 뷰를 카드 제약 없이 설계해요. Phēmē RP와 소설, Hermēneía 번역 프리셋이 기본으로 함께 제공돼요.'
                }
              </p>
            </article>
            <article className="onboarding-workflow-item">
              <strong>
                <Compass size={16} aria-hidden="true" />
                {'원고지 리더와 번역 가이드'}
              </strong>
              <p>
                {
                  '기본 전송 키는 Ctrl/Cmd+Enter(Enter는 줄바꿈, 설정 → 일반에서 변경 가능)예요. 장면별 원문↔번역 대조, 자료별 번역 지침 병합, 드래그 구절 수정, 책갈피, HTML 책자와 EPUB 3.0 내보내기를 지원해요.'
                }
              </p>
            </article>
            <article className="onboarding-workflow-item">
              <strong>
                <GitFork size={16} aria-hidden="true" />
                {'장면 갈림길, 회상 시점, 독립 사본'}
              </strong>
              <p>
                {
                  '채팅 안에서 비파괴 장면 갈림길과 되감기, 과거 시점 회상 집필을 오가고, 원할 때는 어느 장면에서든 독립 사본 채팅으로 복사해 별도의 전개로 이어갈 수 있어요.'
                }
              </p>
            </article>
            <article className="onboarding-workflow-item">
              <strong>
                <Sparkles size={16} aria-hidden="true" />
                {'인앱 도우미 & 장면 삽화'}
              </strong>
              <p>
                {
                  '우측 도우미(Ctrl+\\ 또는 헤더 ✨)에게 자료와 서사 그래프 편집, 프롬프트 점검, 오류 진단을 바로 맡길 수 있어요. 장면 삽화(Codex, ComfyUI, NovelAI)는 인물 외형과 의상 시트와 자동 연동돼요.'
                }
              </p>
            </article>
          </div>
        </section>

        <section className="onboarding-guide-section">
          <h3>{'RisuAI ↔ 우이모리 대응 안내'}</h3>
          <dl className="onboarding-mapping-list">
            <div className="onboarding-mapping-row">
              <dt>
                {'캐릭터 카드'}
                <small>{'.charx, CHARX-JPEG, .png, .json (CCv3, CCv2)'}</small>
              </dt>
              <dd>
                <strong>{'서재 → 봇 / 페르소나 → 자료 가져오기'}</strong>
                {
                  '에서 등록해요. 원본을 유지하며 CBS, 격리 Lua, 정규식, 대체 첫 메시지, 내장 에셋을 변환 없이 실행해요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'모듈'}
                <small>{'.risum, module.json, ZIP'}</small>
              </dt>
              <dd>
                <strong>{'서재 → 모듈 → 자료 가져오기'}</strong>
                {'로 등록한 뒤, 작품이나 봇의 연결 모듈이나 '}
                <strong>{'채팅 설정 → 사용 자료'}</strong>
                {'에서 장착해요.'}
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'프롬프트 프리셋'}
                <small>{'.risup, .risupreset, JSON'}</small>
              </dt>
              <dd>
                <strong>{'프롬프트 → 프롬프트 가져오기'}</strong>
                {'를 써요. '}
                <strong>{'핵심 차이: '}</strong>
                {
                  '프리셋(메시지 템플릿, 토글, 정규식)과 모델, API 키, 생성 파라미터가 분리되어 있어, 프리셋을 바꿔도 연결과 모델 설정이 덮어써지지 않아요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'로어북 활성화'}
                <small>{'character_book, 키워드, @@activate'}</small>
              </dt>
              <dd>
                {'상시 로어(alwaysActive / @@activate)는 고정 투입되고, 선택형 로어는 '}
                <strong>
                  {
                    '키워드와 데코레이터 자동 활성, 판단 모델(기본 JEV) 관련성 선별, 본문 모델의 knowledge.read 조회'
                  }
                </strong>
                {
                  '를 함께 지원해요. 판단 모델이 필요한 로어 선별과 거절 판정에는 설정 → 프로바이더와 모델에서 판단 프로바이더를 연결해 두면 돼요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'역할별 보조 모델'}
                <small>{'번역, 문맥 보조, 스크립트(axLLM), 삽화'}</small>
              </dt>
              <dd>
                <strong>{'설정 → 역할별 모델'}</strong>
                {
                  '에서 본문, 번역, 문맥 보조, 스크립트(axLLM), 구절 수정, 제목, 삽화 프롬프트 모델을 각각 지정해요. Lua axLLM의 otherAx, memory, translate, submodel, emotion 모드와 streaming=false 호출을 모두 지원해요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'상태창, 배경 HTML, 변수'}
                <small>{'risu-btn, risu-form, chatVars'}</small>
              </dt>
              <dd>
                {
                  '카드 HTML/CSS는 Shadow DOM으로 격리 표시되며 버튼, 트리거, 폼 제출이 그대로 동작해요. 고정 현황판, 작품 옵션, 서사 상태, 작가 노트는 '
                }
                <strong>{'디렉팅 보드'}</strong>
                {'에서 한눈에 관리해요.'}
              </dd>
            </div>
          </dl>
        </section>

        <section className="onboarding-guide-section">
          <h3>{'가져오기 전 알아둘 호환 경계'}</h3>
          <div className="onboarding-compat-box">
            <ul>
              <li>
                <strong>{'외부 스크립트와 네트워크 차단: '}</strong>
                {
                  '보안과 셀프 호스팅 원칙상 임의 <script>와 <iframe>, 외부 HTTP 요청(request), 외부 URL 이미지 자동 로드, 독립 .js 플러그인은 실행하지 않아요.'
                }
              </li>
              <li>
                <strong>{'CHARX 내장 모듈 우선 규칙: '}</strong>
                {
                  '.charx 안에 내장 모듈(module.risum)이 들어 있으면 정규식, 트리거, 로어북은 카드 본체 대신 내장 모듈 것을 우선 적용해요.'
                }
              </li>
              <li>
                <strong>{'미지원 Risu 지시문 검토 안내: '}</strong>
                {
                  '일부 미지원 Risu 지시문이나 알 수 없는 블록이 포함된 자료는 가져오기 검토 화면에서 항목을 미리 안내하고 동의를 받은 뒤 등록해요.'
                }
              </li>
            </ul>
          </div>
        </section>
      </div>
    </Dialog>
  );
}
