import { BookOpen, Compass, GitFork, Sparkles } from 'lucide-react';
import { Dialog } from '../../ui/Dialog.js';
import './onboarding.css';

export function OnboardingGuideDialog({
  open,
  onClose,
  onOpenConnections,
  onOpenModels,
  onShowLibrary,
  onOpenPromptLibrary,
}: {
  open: boolean;
  onClose: () => void;
  onOpenConnections: () => void;
  onOpenModels: () => void;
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
      title={'사용 안내 · RisuAI 빠른 시작'}
      className="onboarding-guide-dialog"
    >
      <div className="onboarding-guide" data-testid="onboarding-guide">
        <div className="onboarding-guide-lead">
          <p>
            {
              'Uimori는 RisuAI의 캐릭터 카드·모듈·프리셋을 변환 없이 원본 그대로 실행하면서, 장편 원고 읽기와 번역·기억 관리에 집중한 개인 셀프 호스팅 작업실이에요.'
            }
          </p>
          <div className="onboarding-quick-jumps" role="group" aria-label={'관련 화면 바로가기'}>
            <button type="button" onClick={() => jump(onOpenConnections)}>
              {'프로바이더와 모델'}
            </button>
            <button type="button" onClick={() => jump(onOpenModels)}>
              {'역할별 모델'}
            </button>
            <button type="button" onClick={() => jump(onShowLibrary)}>
              {'서재 (봇 · 페르소나 · 모듈)'}
            </button>
            <button type="button" onClick={() => jump(onOpenPromptLibrary)}>
              {'프롬프트 프리셋'}
            </button>
          </div>
        </div>

        <section className="onboarding-guide-section">
          <h3>{'RisuAI ↔ 우이모리 1:1 대응'}</h3>
          <dl className="onboarding-mapping-list">
            <div className="onboarding-mapping-row">
              <dt>
                {'캐릭터 카드'}
                <small>{'.charx · .png · .json (CCv3)'}</small>
              </dt>
              <dd>
                <strong>{'서재 → 봇 / 페르소나 → 자료 가져오기'}</strong>
                {
                  '에서 등록해요. 원본 JSON을 그대로 유지하며 CBS·격리 Lua·정규식·대체 첫 메시지(첫 메시지 바꾸기)·내장 에셋을 변환 없이 실행해요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'모듈'}
                <small>{'.risum · module.json · ZIP'}</small>
              </dt>
              <dd>
                <strong>{'서재 → 모듈 → 자료 가져오기'}</strong>
                {'로 등록한 뒤, 각 채팅의 '}
                <strong>{'채팅 설정 → 사용 자료'}</strong>
                {'에서 원하는 채팅에 장착해요.'}
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'프롬프트 프리셋'}
                <small>{'.risup · .risupreset · JSON'}</small>
              </dt>
              <dd>
                <strong>{'프롬프트 → 프롬프트 가져오기'}</strong>
                {'를 써요. '}
                <strong>{'핵심 차이: '}</strong>
                {
                  '프리셋(메시지 템플릿·토글·정규식)과 모델·API 키·생성 파라미터가 분리되어 있어, 프리셋을 바꿔도 내 연결과 모델 설정은 덮어써지지 않아요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'로어북 활성화'}
                <small>{'character_book · @@activate'}</small>
              </dt>
              <dd>
                {'상시 로어(alwaysActive / @@activate)는 매 턴 고정 투입(기본 64,000토큰)되고, '}
                <strong>
                  {
                    '선택형 로어는 단순 키워드 매칭 대신 판단 모델(기본 JEV) 의미 선별 + 본문 모델의 knowledge.read 조회'
                  }
                </strong>
                {
                  '로 작동해요. 선택형 로어가 많은 카드는 설정 → 프로바이더와 모델에서 판단 프로바이더(TypeSafe AI 등)를 연결해 두면 가장 정확해요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'보조 모델 · axLLM · 요약'}
                <small>{'submodel · memory · translate'}</small>
              </dt>
              <dd>
                <strong>{'설정 → 역할별 모델'}</strong>
                {
                  '에서 본문·번역·컨텍스트 요약·스크립트(axLLM)·도우미·제목 모델을 각각 지정해요. Lua axLLM의 otherAx·memory·translate·submodel·emotion 모드와 streaming=false 호출을 모두 지원해요.'
                }
              </dd>
            </div>
            <div className="onboarding-mapping-row">
              <dt>
                {'상태창 · 배경 HTML · 변수'}
                <small>{'risu-btn · risu-form · chatVars'}</small>
              </dt>
              <dd>
                {
                  '카드 HTML/CSS는 Shadow DOM으로 격리 표시되며 버튼·트리거·폼 제출이 그대로 동작해요. 인물 현황·착장·고정 화면·채팅 변수는 상단 '
                }
                <strong>{'월드 허브'}</strong>
                {' 칩에서 한눈에 관리해요.'}
              </dd>
            </div>
          </dl>
        </section>

        <section className="onboarding-guide-section">
          <h3>{'우이모리만의 집필 · 번역 워크플로'}</h3>
          <div className="onboarding-workflow-grid">
            <article className="onboarding-workflow-item">
              <strong>
                <BookOpen size={16} aria-hidden="true" />
                {'말풍선이 아닌 원고지'}
              </strong>
              <p>
                {
                  '기본 전송 키는 Ctrl/Cmd+Enter(Enter는 줄바꿈, 설정 → 일반에서 변경 가능)예요. 장면별 원문↔번역 대조, 드래그 구절 직접 고치기, 채팅 전체 찾아 바꾸기, 단일 HTML 책자·EPUB 3.0 내보내기를 지원해요.'
                }
              </p>
            </article>
            <article className="onboarding-workflow-item">
              <strong>
                <Compass size={16} aria-hidden="true" />
                {'번역 가이드 & 원작 참고 캐시'}
              </strong>
              <p>
                {
                  '외국어 카드를 한국어로 읽을 때 봇별 번역 가이드를 원클릭 생성해 말투·호칭을 고정할 수 있고, 원작 인물은 원작 참고 캐해 카드에 캐시해 일반 장면 추가 호출 없이 일관성을 유지해요.'
                }
              </p>
            </article>
            <article className="onboarding-workflow-item">
              <strong>
                <GitFork size={16} aria-hidden="true" />
                {'독립 분기(갈림길) & 기억 박제'}
              </strong>
              <p>
                {
                  '복잡한 트리 대신 어느 장면에서든 독립 사본 채팅으로 갈라져 나가고 상단 칩으로 오가요. 장편 세션이 길어지면 핵심 사건을 로어북으로 박제하고 새 세션·스핀오프를 열 수 있어요.'
                }
              </p>
            </article>
            <article className="onboarding-workflow-item">
              <strong>
                <Sparkles size={16} aria-hidden="true" />
                {'인앱 도우미 & 착장 연동 삽화'}
              </strong>
              <p>
                {
                  '우측 도우미(Ctrl+\\ 또는 헤더 ✨)에게 드래그 구절 로어 등록·프롬프트 점검·오류 진단을 바로 맡길 수 있어요. 장면 삽화(NovelAI·ComfyUI·Codex)는 2계층 외형/착장 시트 및 월드 허브 착장과 자동 연동돼요.'
                }
              </p>
            </article>
          </div>
        </section>

        <section className="onboarding-guide-section">
          <h3>{'가져오기 전 알아둘 호환 경계'}</h3>
          <div className="onboarding-compat-box">
            <ul>
              <li>
                <strong>{'구형 CCv2 카드 미지원: '}</strong>
                {
                  '신규 가져오기는 Character Card v3(.charx · CHARX-JPEG · .png · .json) 기준이에요.'
                }
              </li>
              <li>
                <strong>{'외부 스크립트·네트워크 차단: '}</strong>
                {
                  '보안과 셀프 호스팅 원칙상 임의 <script>·<iframe>, 외부 HTTP 요청(request), 외부 URL 이미지 자동 로드, 독립 .js 플러그인은 실행하지 않아요.'
                }
              </li>
              <li>
                <strong>{'CHARX 내장 모듈 우선 규칙: '}</strong>
                {
                  '.charx 안에 내장 모듈(module.risum)이 들어 있으면 정규식·트리거·로어북은 카드 본체 대신 내장 모듈 것을 우선 적용해요.'
                }
              </li>
            </ul>
          </div>
        </section>
      </div>
    </Dialog>
  );
}
