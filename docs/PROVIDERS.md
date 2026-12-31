# 프로바이더와 모델

Uimori에서 사용하는 AI 프로바이더 연결, 모델 프리셋 등록, 역할별 배정 및 관련 세부 옵션을 설정하는 안내예요.

검사용 로컬 fixture 등록과 기존 fixture 연결의 복제는 `UIMORI_TEST_MODE=1` 환경변수가 설정된 검사 환경에서만 표시돼요. 일반 화면에서는 실제 프로바이더를 등록하며, 기존에 저장된 검사용 연결의 조회·편집·관리 기능은 그대로 유지해요. 연결 안내에는 인증 및 목록 조회 방식, 지원 제약 사항을 함께 표시해요.

---

## 프로바이더와 모델 등록

### 연결 추가 및 키 관리

1. **설정 → 프로바이더와 모델 → 프로바이더**로 이동해요(기본으로 열리는 탭은 **모델 프리셋**이에요).
2. **프로바이더 추가**를 눌러 원하는 프로바이더 유형을 선택해요.
3. API 기본 주소와 인증 정보를 입력하고 저장해요.
   - **일반 API 연결**: 발급받은 API 키를 앱에 직접 저장해요.
   - **Google Agent Platform** (Vertex AI): 서비스 계정 JSON 파일을 업로드해요.
   - **Codex, ChatGPT 구독**: [Codex 안내](CODEX.md)에 따라 전용 실행기 로그인 상태를 연동해요.
4. 연결을 수정한 때 키 입력란을 비워 두면 기존 키를 유지하고, 명시적인 키 삭제 동작을 수행해야 저장된 연결에서 키가 해제돼요.

프로바이더 추가, 프로바이더 편집, 모델 프리셋 편집은 설정 창 위에 새 창을 띄우지 않고 목록 자리에 열려요. 위쪽 줄에 **프로바이더와 모델 / 항목 이름**처럼 현재 위치가 보이고, **목록으로** 버튼이나 `Esc`로 목록에 돌아와요. 돌아오면 열었던 항목과 목록의 스크롤 위치가 그대로이고, 저장하지 않은 입력은 **편집 이어 하기**로 다시 열 수 있어요. 설정 검색에서 **프로바이더 추가**를 고르면 프로바이더 유형 선택 화면으로 바로 가요.

#### 지원 프로토콜 및 접속 주소 안내
- **프로토콜 구분**: OpenAI Responses, OpenAI Chat 호환, Anthropic Messages, Google AI Studio Gemini, Google Agent Platform (Vertex AI), Vercel AI Gateway, DeepSeek, Codex, TypeSafe AI 등 프로토콜과 주소를 명확히 구분해요.
- **사용자 지정 주소 및 LAN 연결**: 일반 연결은 사용자 지정 호환 주소나 사내망 LAN HTTP 주소도 지정할 수 있어요.
- **Docker 컨테이너 주의사항**: 컨테이너 안에서 `localhost`는 컨테이너 자신을 가리켜요. 호스트 PC나 다른 PC의 서비스를 바라보려면 실제 LAN IP나 호스트 네트워크 주소를 입력해야 해요.
- **Google AI Studio**: 기본 주소는 `https://generativelanguage.googleapis.com/v1beta`이며 일반 모델 연결은 호환 HTTP/HTTPS 주소로 변경할 수 있어요. 다만 **판단 프로바이더 → Gemini Decisions**는 공식 주소(`https://generativelanguage.googleapis.com/v1beta`) 연결만 허용해요.

### 모델 프리셋 등록

1. 프로바이더 등록 후, 해당 프로바이더 하위에 **모델 프리셋**을 추가해요.
2. 프로바이더가 제공하는 모델 ID와 출력 한도, 추론 강도, 생성 옵션을 설정해요. HTTP 프로바이더 전반에서 필요한 추가 요청 필드는 **고급 → 추가 프로바이더 옵션 (JSON)**으로 지정할 수 있어요([모델 생성 설정](MODEL-PARAMETERS.md)).
3. **모델 ID 수동 입력**: 목록에 없는 최신 모델이나 파인튜닝 모델도 모델 ID를 직접 입력해 등록할 수 있어요.
4. 모델 프리셋을 저장하는 것만으로는 외부 API에 요청을 보내지 않아요.

### 프로바이더 및 모델 순서 정렬

모델 프리셋 목록은 프로바이더별로 묶여 표시되며 각 묶음을 접고 펼칠 수 있어요.

- **마우스 드래그**: 프로바이더 행이나 묶음 제목을 끌어 프로바이더 간 순서를 바꾸고, 모델 행을 끌어 같은 프로바이더 내 모델 순서를 변경해요. 항목 위쪽에 놓으면 앞, 아래쪽에 놓으면 뒤에 배치돼요.
- **키보드 단축키**: 항목에 포커스한 후 **Alt + ↑ / ↓**를 눌러 이동해요.
- **터치 기기**: 항목 보조 메뉴의 **위로 이동**, **아래로 이동**을 사용해요.
- **적용 범위**: 설정한 순서는 역할별 모델, 거절 시 대체 모델, 채팅, 삽화의 모델 선택 드롭다운에 즉시 반영돼요. 일반 프로바이더와 모델 순서는 서버 DB에 저장되며, 별도 판단용 연결인 TypeSafe AI의 목록 위치는 브라우저 로컬에 저장돼요.
- **검색 중 정렬**: 검색어를 입력 중일 때는 일치하는 항목을 보여주기 위해 모든 묶음이 자동으로 펼쳐지며 순서 변경은 잠시 비활성화돼요.
- **자동 갱신**: 프로바이더와 모델 목록은 저장하거나 다른 창에서 돌아오면 자동으로 갱신돼요. TypeSafe AI 등록 상태를 읽지 못하면 오류 옆에서 바로 다시 조회할 수 있어요.

---

## 역할별 모델 배정과 생성 설정

### 역할별 모델 선택

**설정 → 역할별 모델**에서 각 작업에 사용할 모델 프리셋을 지정해요.

| 역할 | 설명 |
| --- | --- |
| **본문 모델** | 본문 생성 및 스토리 이어쓰기를 담당하는 메인 모델이에요. |
| **번역 모델** | 원문 자동/수동 번역을 담당하는 모델이에요. |
| **선택 문장 수정 모델** (보조 작업) | 본문에서 선택한 문장을 다듬는 데 사용하는 보조 모델이에요. (인앱 도우미 대화 모델은 도우미 입력창의 모델 선택기에서 Antigravity 대화별로 골라요.) |
| **삽화 프롬프트 모델** (보조 작업) | Codex·ComfyUI·NovelAI 공통으로 삽화 장면 기획과 프롬프트 작성에 사용하는 모델이에요. |
| **도구 결과 정리 모델** (보조 작업, `contextModel`) | 본문 실행 중 읽기 도구 조회 결과가 입력 한도의 85%를 넘길 때의 실행 중 정리(`compactToolReads`), 네이티브 작품 스크립트 보조 호출(`askAux` 폴백), 레거시 카드 Lua `axLLM(mode='memory')` 호출에 사용해요. |
| **채팅 제목 모델** (보조 작업) | 지정하면 새 채팅의 첫 성공 응답 뒤 제목을 생성해요. |
| **확장 호출 모델** (보조 작업) | 카드 Lua의 `axLLM`(`otherAx`·`emotion`·`submodel`)과 네이티브 작품 스크립트 보조 호출(`work.scripts`의 `ctx.askAux`)에 사용해요. |

[집필 중 웹 검색](GENERATION.md#집필-중-웹-검색)은 검색을 지원하는 연결을 본문 모델, 선택 문장 수정 모델, 도구 결과 정리 모델 순으로 찾아 사용해요.

**설정 → 생성 기본값**에서 본문은 **거절 처리**, 번역은 **번역 정책**을 열어 거절 감지와 대체 모델을 각각 지정해요. 거절 감지를 켜면 생성 후 판단 프로바이더로 응답을 확인해요. [거절 판정과 재시도](GENERATION.md#거절-판정)

같은 프로바이더 연결과 모델 ID에서 HTTP 429(요청 한도 초과) 응답이 발생하면 연결·모델 ID 단위 공유 쿨다운(최대 10초, `Retry-After` 반영)이 적용돼 동시 실행 중인 본문·번역·선택 문장 수정 등 같은 모델의 HTTP 호출이 연쇄 실패하지 않도록 보호해요.

- **빠른 프리셋 편집**: 선택 항목 옆의 **선택 모델 편집** 버튼을 누르면 해당 모델 프리셋 화면으로 바로 이동해 수정할 수 있어요.
- **초안 보존**: 화면을 전환하더라도 저장하지 않은 역할 선택 상태는 유지돼요. 다른 모델 초안으로 교체할 때는 저장·계속 편집·버리기 확인 과정을 거쳐요. 프로바이더와 모델의 미저장 초안은 각각 유지되며, 한쪽을 저장하거나 화면을 옮겨도 다른 쪽 초안이 지워지지 않아요.
- **새 모델 적용**: **설정 → 역할별 모델**에서 새 모델을 선택하고 저장해요.

### 채팅별 생성 설정과 전역 설정 연계
- 채팅 설정의 **생성 설정** 화면에 있는 **역할별 모델** 버튼을 누르면 **설정 → 역할별 모델** 화면으로 바로 이동할 수 있어요.
- 모델이 아직 지정되지 않았거나 사용할 수 없게 된 상태에서도 같은 자리에서 전체 설정을 열 수 있어요.
- 채팅 설정에 저장하지 않은 변경사항이 있다면 저장·계속 편집·버리기 확인 창이 먼저 나타나요.

### Vercel AI Gateway 모델 계열 선택
- 직접 연결은 해당 API 고유의 생성 옵션을 사용하지만, Vercel 연결에서는 **모델 계열**을 통해 제조사별 옵션 세트를 선택해요.
- 자동 추정과 수동 선택 모두 지원하며, 알 수 없는 계열이어도 공통 옵션으로 저장할 수 있어요.
- 계열 선택은 옵션 UI를 결정할 뿐이며, 프로바이더의 실제 지원 여부를 보장하거나 새 전송 프로토콜을 추가하지는 않아요. 자세한 내용은 [모델 생성 설정](MODEL-PARAMETERS.md)을 참고해요.

---

## 지원 프로바이더별 세부 안내

### Google AI Studio (Gemini API)

**프로바이더 추가 → Google AI Studio Gemini**에서 공식 발급받은 API 키를 등록해요.

- **엔드포인트**: 기본 공식 주소 `https://generativelanguage.googleapis.com/v1beta`를 사용하며 Gemini Interactions API(`/interactions`)로 호출해요 (`google-gemini-v1`). 별도의 서비스 계정이나 프로젝트 ID는 필요하지 않으며, API 키는 앱의 프로바이더 연결 화면에서 입력해 SQLite DB에 저장해요.
- **서비스 티어 (Service Tier)**: 모델 프리셋에서 Standard, Flex, Priority 중 선택할 수 있어요 (실제 지원은 모델과 계정 설정을 따름).
  - Standard 및 모델 기본값: API 요청 시 필드를 생략해요.
  - Flex 및 Priority: Interactions API의 `service_tier` 매개변수로 전달해요.
  - 참고 링크: [Gemini API 키 안내](https://ai.google.dev/gemini-api/docs/api-key), [Interactions API](https://ai.google.dev/gemini-api/docs/interactions), [Flex 추론](https://ai.google.dev/gemini-api/docs/generate-content/flex-inference), [Priority 추론](https://ai.google.dev/gemini-api/docs/generate-content/priority-inference).
- **단가 설정**: Gemini API 단가는 자동으로 추정되지 않으므로 모델 프리셋에서 직접 입력해야 해요.

### Google Agent Platform (Vertex AI)

Gemini용 `vertex-gemini-v1` 연결은 Google Cloud의 기업용 엔드포인트에서 **Gemini Interactions API**(`/v1beta1/projects/{projectId}/locations/{location}/interactions`)를 사용해요.

- **서비스 계정 등록**: 앱 화면에서 서비스 계정 JSON 파일을 업로드하면 프로젝트 ID가 요청 주소에 반영돼요. 선택한 위치는 유지돼요.
- **위치**: 기본값은 Google이 처리 위치를 정하는 `global`이에요. Interactions API가 지원하는 `global`, 미국·유럽 다중 리전(`us`, `eu`)만 사용할 수 있어요 (`aiplatform.googleapis.com`, `aiplatform.us.rep.googleapis.com`, `aiplatform.eu.rep.googleapis.com`). 예전에 단일 리전으로 저장한 연결은 편집 화면에서 안내를 보며 `global`, `us`, `eu` 중 하나로 전환할 수 있어요. 위치는 연결 단위라 그 연결의 모든 모델에 적용돼요. 위치만 바꾸면 조회해 둔 모델 목록은 유지돼요. 모델마다 제공 위치가 다르고, global이 아닌 위치는 Google 요금이 다를 수 있어요. 앱의 비용 추정은 위치를 구분하지 않아요.
- **실행 방식**: 실시간(`standard`)과 `global` 위치 전용 비동기 `Deferred`(`service_tier: "deferred"`, 50% 할인)를 지원해요. 실시간 Flex 옵션은 제공하지 않아요.
- **검증 및 저장**: 파일 선택 시 형식만 검사하고, 프로바이더를 저장할 때 서비스 계정도 함께 DB에 저장돼요. 저장하지 않거나 저장이 실패한 초안의 인증 정보는 DB에 남지 않아요.
- **인증 재사용**: 등록된 Vertex 인증은 본문 생성뿐만 아니라 Google Model Garden 모델 목록 조회에도 함께 사용돼요. 교체하거나 삭제한 이전 서비스 계정은 실행 중인 작업이 참조하는 동안 보존돼요.

### 판단 프로바이더

**설정 → 역할별 모델 → 판단 프로바이더**에서 로어 선별, 거절 감지, 삽화의 번역 위치 연결에 공통으로 사용할 모델을 선택해요. 기본값은 TypeSafe AI / JEV예요. OpenAI, Gemini 및 호환 API는 등록된 활성 프로바이더 연결과 저장한 API 키를 사용해요.

| 선택 | 등록할 연결 | 실제 요청 주소와 모델 |
| --- | --- | --- |
| OpenAI Decisions | `https://api.openai.com/v1`의 OpenAI Responses 또는 OpenAI 호환 연결 | `https://api.openai.com/v1/decisions`, `gpt-6-luna`. [OpenAI API 문서](https://developers.openai.com/api/reference/resources/decisions/methods/create) |
| Gemini Decisions | `https://generativelanguage.googleapis.com/v1beta`의 Gemini API 연결 | `https://generativelanguage.googleapis.com/v1beta/decisions`, `gemini-decision-1`. [Gemini API 문서](https://aistudio.google.com/docs/decisions-api) |
| 호환 API · OpenAI Decisions 예시 | `https://ai-gateway.vercel.sh/v1`의 Vercel AI Gateway 연결 | `https://ai-gateway.vercel.sh/v1/decisions`, 예시 `openai/gpt-6-luna-decisions`. [Vercel AI Gateway 안내](https://vercel.com/changelog/openai-decisions-api-now-available-on-ai-gateway) |
| 호환 API · TypeSafe System One 예시 | `https://openrouter.ai/api/v1`의 OpenAI 호환 연결 | `https://openrouter.ai/api/v1/systemone`, 예시 `jev-1.13`. [OpenRouter TypeSafe 호환 가이드](https://openrouter.ai/docs/guides/community/typesafe-sdk) |

호환 API는 연결 기본 주소 뒤에 형식에 따라 `/decisions` 또는 `/systemone`을 붙여 요청하므로 제공사가 받는 모델 ID를 입력해요.

| 판단 API | 요청당 최대 질문 수 | 요청 전체 / 질문별 텍스트 토큰 추정 상한 |
| --- | ---: | ---: |
| TypeSafe AI / JEV | 2,000 | 64,000 / 32,000. 긴 컨텍스트 사용 시 262,000 / 262,000 |
| OpenAI Decisions | 400 | 64,000 / 32,000 |
| Gemini Decisions | 1,000 | 262,144 / 262,144 |
| OpenAI Decisions 호환 | 128 | 64,000 / 32,000 |
| TypeSafe System One 호환 | 2,000 | 64,000 / 32,000 (서버 `longContext` 설정 시 262,000, 화면 스위치는 TypeSafe AI에 제공) |

판단 프로바이더 아래 **요금과 추정 비용**에서 선택한 판단 모델의 단가를 등록할 수 있어요. 단위는 일반 모델과 같은 **USD / 100만 토큰**이고, 판단 호출이 보고하는 입력·출력 토큰(OpenAI Decisions 형식은 캐시된 입력 포함)에만 적용해요. 빈칸은 미확인, 0은 무료예요. 단가를 등록하지 않으면 판단 호출의 비용은 계속 미확인으로 남고, 등록해도 이미 실행한 판단 호출의 비용은 저절로 바뀌지 않아요. 단가는 프로바이더와 모델별로 따로 저장돼서 다른 판단 프로바이더로 바꿨다가 돌아와도 그대로 남아요. 호환 API는 같은 모델 ID라도 연결마다 따로 저장해요. 삭제한 연결의 단가는 다음에 역할별 모델 설정을 저장할 때 함께 지워져요. 예를 들어 TypeSafe는 Jev 1.13·1.14의 입력 토큰을 100만 개당 0.042달러로 안내하고 출력 토큰은 무료라고 밝히고 있어요([TypeSafe 모델 안내](https://docs.typesafe.ai/models), 2026-11-25 확인). 앱은 이 값을 미리 채우지 않으니 확인한 단가를 직접 입력하거나 도우미에게 갱신을 요청해요([모델 요금과 추정 비용](MODEL-PRICING.md)).

OpenAI Decisions 호환의 질문 상한(128개)은 LiteLLM 게이트웨이 호환을 기준으로 Uimori가 검사하는 값이에요. 현재 Uimori의 모든 판단 호출(로어 선별, 본문·번역 거절 판정, 삽화 번역 위치 연결)은 텍스트만 전송하며, 설정에 남아 있는 **후보 이미지 전송**(`images`) 옵션은 향후 이미지 후보 판정과 기존 설정 호환을 위해 보관돼요. 저장된 요청 영수증은 당시 프로바이더와 형식을 유지하며, 전송 실패 시 자동 재시도는 하지 않아요.

#### TypeSafe AI / JEV

**프로바이더 추가 → TypeSafe AI**에서 기본 JEV 판단에 사용할 API 키를 등록해요.

- **거절 감지**: 기본적으로 꺼져 있으며, **설정 → 생성 기본값 → 거절 처리 → 본문 거절 감지**에서 켤 수 있어요. 켜면 본문 생성 후 거절 여부를 판단해요.
- **키 관리와 모델 테스트**: 프로바이더 화면에서 키를 관리하고, **모델 프리셋 → TypeSafe AI → JEV**에서 적용 모델 ID(`jev-latest`) 확인과 **판단 응답 테스트(JEV 연결 테스트)**를 실행해요. 화면 전환 시에도 입력 초안과 진행 중인 테스트가 유지돼요.
- **이미지를 보고 선택 (`images` 옵션)**:
  - 구 패키지 이미지 본문 자동 배치 기능은 스키마 v23에서 종료되었으며, 현재 로어 선별·거절 판정·삽화 번역 위치 연결은 모두 텍스트만으로 판단해요.
  - 이 스위치는 기존 설정 호환 및 향후 이미지 기반 판단 호출을 위한 옵션으로 남아 있으며, 현재 활성 판단 경로에서는 이미지를 전송하지 않아요.
- **긴 컨텍스트**:
  - 기본 컨텍스트 한도는 요청 전체 64,000토큰, 질문별 32,000토큰이에요.
  - 이 설정을 켜면 둘 다 최대 262,000토큰까지 허용해요. 로어의 별도 입력 상한과 본문에 전달할 로어 예산은 유지돼요.
  - 긴 입력은 토큰 사용량과 응답 지연을 증가시킬 수 있어요.
- **참고 문서**: 지원 모델과 형식 제약은 [TypeSafe 모델 문서](https://docs.typesafe.ai/models)와 [TypeSafe 이미지 문서](https://docs.typesafe.ai/images)를 따라요. 환경변수 fallback이나 별도 `.jev-credentials` 파일은 일반 실행에서 사용하지 않아요.

### 실시간 및 비동기 Batch / Deferred 실행 (OpenAI · Anthropic · Vertex AI)

설정 → **프로바이더와 모델**에서 OpenAI, Anthropic Messages 또는 Google Agent Platform (Vertex AI) 모델 프리셋을 열고 **기본 → 실행 방식**을 선택해요.

- **실행 옵션**:
  - `실시간`: 기존과 동일하게 즉시 스트리밍 또는 완성형 응답을 받아요 (기본값).
  - `Batch, 비동기, 50% 할인` (`OpenAI Responses` 또는 `OpenAI 호환`): 모델 요청 한 건씩 [OpenAI Batch](#openai-batch)로 처리해요.
  - `Batch, 비동기, 50% 할인` (`Anthropic Messages`): 50% 할인된 요금으로 Anthropic Message Batches API를 통해 비동기 실행해요.
  - `Deferred, 비동기, 50% 할인` (`Vertex AI`): 50% 할인된 요금으로 Vertex AI Interactions API의 Deferred 티어(`service_tier: "deferred"`, `background: true`, `store: true`, 비압축 요청 본문 9.75 MiB 이하)를 통해 비동기 실행해요. `global` 위치 연결에서만 사용할 수 있으며, 장기 대기 중에도 OAuth2 액세스 토큰을 요청마다 갱신해요.
- **적용 범위**: 본문을 생성하는 **메인 Run**과 **번역(translation) 작업**에 적용돼요. 선택 문장 수정, 요약, 삽화, 제목 생성 등 빠른 인터랙션이 필요한 작업과 연결 테스트는 기존 실시간 실행을 유지해요. 비동기 응답은 스트리밍처럼 꾸미지 않고 완료되면 한 번에 표시해요.
- **취소 동작**: 사용자가 본문 생성이나 번역 작업을 취소하거나 원문을 수정해 번역이 무효화되면 로컬 작업이 즉시 중단되며, 생성된 원격 Batch 또는 Deferred Interaction이 있으면 조회 응답을 읽는 중에도 원격 취소(Vertex는 `POST /interactions/{id}/cancel`)를 best-effort로 요청해요. 서버 종료는 사용자 취소가 아니므로 원격 작업을 취소하지 않고 재시작 시 이어 받아요. 취소 뒤 늦게 도착한 결과는 commit하지 않아요.
- **비용 계산**: Batch/Deferred 추정 비용은 모델 프리셋에 별도로 입력한 Batch/Deferred 단가를 기준으로 계산해요. 해당 단가가 없으면 비용 미확인으로 표시되며 기본 단가에 임의로 자동 할인을 적용하지 않아요. 업데이트 전에 예약된 Anthropic Batch 작업의 가격 snapshot은 당시 계산을 유지해요. 실제 청구 금액은 각 프로바이더 대시보드가 기준이에요.

#### OpenAI Batch

- OpenAI API 키가 있는 연결에서 **실행 방식 → Batch**를 고르고 저장해요. **역할별 모델**에서 본문이나 번역에 이 프리셋을 지정하면 다음 요청부터 적용돼요. 기존 실시간 프리셋을 복제해 배치용으로 따로 저장해도 돼요. Codex 구독 연결은 대상에서 제외돼요.
- OpenAI는 지원 모델의 표준 API 요금에서 50% 할인하고 요청마다 최대 24시간의 처리 기한을 둬요. 도구 결과를 받아 모델이 한 번 더 작업하면 다음 요청도 별도 배치로 접수해요. **서비스 등급**에 지정한 Flex·Priority 등은 실시간 호출에만 적용돼요. [OpenAI Batch 안내](https://developers.openai.com/api/docs/guides/batch)
- `/v1/responses` 또는 `/v1/chat/completions` 요청에 포함된 원고·참고 이미지 등은 연결한 프로바이더의 Files API로 전송돼요. 입력 JSONL 파일의 상한은 200 MB이고, 이미지를 포함하면 우이모리의 기존 이미지 요청 제한(64 MiB)도 적용돼요. 우이모리는 파일 생성 시점부터 [입력 파일](https://developers.openai.com/api/reference/resources/files/methods/create)은 48시간, [출력·오류 파일](https://developers.openai.com/api/reference/resources/batches/methods/create)은 7일 뒤에 만료되도록 요청해요. 서버가 장기간 꺼져 결과 파일이 만료되면 자동으로 다시 생성하지 않아요.
- OpenAI 호환 주소를 쓰면 같은 주소에서 Files와 Batch API, 파일 만료 옵션, 선택한 모델을 모두 지원해야 해요. 할인율과 실제 보관 정책은 해당 서비스에서 확인하세요. 연결 테스트는 실시간 요청만 확인해요.
- 취소 전에 완료한 요청은 과금될 수 있어요. 접수 응답이 유실되면 중복 과금 방지를 위해 자동 재전송을 멈춰요. 이때는 [OpenAI 배치 목록](https://platform.openai.com/batches)과 호출 기록을 먼저 확인해 주세요.

### Codex, ChatGPT 구독 연동

Codex는 일반 API 키가 아니라 서버에 설치된 전용 실행기의 로그인 상태를 사용하며, 로그인과 구독 한도 확인·연결 해제는 **설정 → 에이전트와 구독**의 Codex 카드에서 관리해요.
자세한 설정 방법, Docker 환경 구성 및 CLI 요구사항은 [Codex 안내](CODEX.md)를 참고해 주세요.

---

## 모델 목록 조회와 응답 테스트

### 모델 목록 조회
- **목록에서 선택**: 모델 ID란 아래의 **모델 목록에서 선택**을 펼치면 프로바이더에서 조회한 지원 모델 목록을 검색하고 고를 수 있어요.
- **모델 목록 새로고침**: 사용자가 직접 버튼을 눌렀을 때만 외부 API에 목록 갱신을 요청해요.
  - HTTP 프로바이더: 각 프로바이더의 모델 목록 API를 호출해요.
  - Codex: 로그인된 로컬 실행기의 모델 목록을 조회해요.
  - Vertex AI: 등록된 서비스 계정 인증으로 Google Model Garden을 조회해요.
- 조회가 실패하더라도 마지막으로 저장된 목록을 유지하며, 모델 ID를 직접 텍스트로 입력하는 것은 언제든 가능해요.

### 응답 테스트
- 모델 카드 메뉴의 **응답 테스트**로 실제 API 호출이 정상 작동하는지 확인해요. 결과는 테스트한 뒤에만 카드 아래에 나타나고, 닫거나 다음 테스트를 할 때까지 남아요.
- 새 모델은 등록한 뒤 테스트 호출로 확인할 수 있어요.
- **위치별 응답 비교** (Vertex, 모델 카드 메뉴): 같은 짧은 테스트를 Interactions API가 지원하는 `global`, `us`, `eu` 위치에 한 번씩 동시에 보내 응답 시간과 결과를 나란히 보여줘요. 메뉴 항목에 보낼 요청 수가 표시돼요. 결과는 응답 시간, 이 위치에서 제공하지 않음(404), 혼잡(429), 일시적으로 사용할 수 없음(503), 25초 시간 초과로 구분돼요. 비교 자체는 저장된 연결 주소를 바꾸지 않아요. 같은 프로젝트와 서비스 계정으로만 보내고, 호출과 사용량은 일반 응답 테스트처럼 기록돼요. 위치마다 동시에 실행되며, 같은 모델과 위치의 테스트는 한 번에 하나만 실행돼요. 도우미도 같은 비교와 위치 변경을 할 수 있어요([도우미 도구](HELPER-TOOLS.md)).
  - 응답한 위치의 **이 위치로 변경**은 다른 프로바이더 수정과 같은 저장 경로로 연결의 위치를 바꿔요. 위치는 연결에 속하므로 그 연결의 모든 모델이 다음 요청부터 따라가요. 그사이 연결이 다른 곳에서 바뀌었으면 저장하지 않고 오류를 보여준 뒤 최신 상태를 다시 불러와요.
  - 실행 중에는 결과 아래의 **취소**로 기다리기를 멈춰요. 이미 보낸 요청은 서버에서 끝까지 실행되고 기록돼요. 실패하거나 취소한 위치는 **다시 시도**로 그 위치만 확인해요. 취소한 위치는 새 요청 없이 진행 중이던 테스트 결과를 이어서 받고, 실패한 위치는 새 테스트를 보내요. 이 위치에서 제공하지 않음(404)은 다시 시도하지 않아요.

### 작업 현황과 사용량 표시
- **작업 현황**에서 작업을 펼치면 **실행 흐름**에 그 장면의 호출별 입력·출력 토큰과 걸린 시간을 보여 주고, **이 채팅 전체 누적 사용량**에서 역할별 합계를 확인할 수 있어요.
- 상세 화면에는 프로바이더 보고 캐시 사용량(자동 캐싱 지원이 확인된 Claude·OpenAI Responses 모델은 `cacheMode` 미지정 시에도 메인 작문에서 자동 캐싱 기본 적용 — [캐시 설정](MODEL-PARAMETERS.md#캐시-위치자동-배치유지-시간)), Semantic IR `Turn Frame`·`deliveryReceipt` 진단, 그리고 로어 이름·출처·전달 방식(전체 본문, 읽은 구간, 요약만)을 표시해요.
- 원시 요청·응답 JSON은 별도로 펼칠 때만 화면에 생성되고, 닫으면 메모리에서 해제해요. 토큰이 보고되지 않은 경우는 숫자 0과 구분해 `미확인`으로 표시해요.

---

## Gemini 안전 필터 설정

Google AI Studio 및 Google Cloud Vertex AI 직접 연결 모델은 **고급 → Gemini 안전 필터**에서 안전성 차단 수위를 조정할 수 있어요.

### 설정 범주
- 괴롭힘 (Harassment)
- 증오 표현 (Hate Speech)
- 성적 콘텐츠 (Sexually Explicit)
- 위험 콘텐츠 (Dangerous Content)
- Jailbreak

### 차단 단계 옵션
- **모델 기본값**: API 요청 시 해당 범주 설정을 생략해요 (모든 범주가 기본값이면 `safety_settings` 전체를 전송하지 않음).
- **필터 끄기 (`off`)**: 조정 가능한 안전 필터를 비활성화해요(`off`). 예전 버전에서 저장된 `BLOCK_NONE` 값도 Interactions API 규격에 맞춰 `off`로 전달해요.
- **차단 수위 지정**: 높음만 차단(`block_only_high`), 중간 이상 차단(`block_medium_and_above`), 낮음 이상 차단(`block_low_and_above`) 중에서 선택해요.

> [!NOTE]
> 이 설정은 제공사의 조정 가능한 필터 매개변수를 제어하는 것이며, 모델 자체에 내장된 원천적인 보호 기능까지 해제하는 것은 아니에요. 상세 규격은 [Gemini Interactions API](https://ai.google.dev/gemini-api/docs/interactions) 및 [Interactions 안전 필터 가이드](https://aistudio.google.com/docs/safety-settings)를 따라요.
> 현재 연결은 Interactions API의 `safety_settings`(`type`, `threshold` 소문자 열거값) 형식을 사용해요. 탈옥 시도는 `jailbreak`으로 전달하고 안전·탈옥 차단 응답은 거절로 처리해요. 모델 ID로 설정을 숨기거나 임의 치환하지 않으며(구버전 호환용 `BLOCK_NONE` → `off` 제외) 실제 사용 가능 여부는 제공사의 응답을 따라요. 폐기된 Civic integrity 범주는 추가하지 않아요.

---

## 키 관리와 전체 백업 주의사항

- **DB 내 단일 저장**: 일반 API 키와 JEV 키는 앱 SQLite DB에 저장돼요. 별도의 암호화 키 파일이 필요한 이중 저장소 구조는 아니에요.
- **내보내기 보호**: 일반 설정 조회, 개별 자료 내보내기, 개별 채팅 백업 파일에는 키 원문이 절대 포함되지 않아요.
- **전체 백업 시 주의**: **전체 SQLite 백업 파일(`.sqlite`)에는 API 키와 업로드된 이미지가 원본 그대로 포함**돼요. 따라서 전체 DB 백업 파일은 외부에 공유하거나 공개 저장소에 올리지 마세요.

## 이미지 지원 및 설정 보호

- **이미지 제약과 요청 본문 상한**: DeepSeek 직접 연결에서는 DeepSeek V4.1 Flash(`deepseek-flash`)만 이미지를 보낼 수 있고, V4 Pro를 비롯한 다른 모델 ID와 명시적으로 확인된 텍스트 전용 모델은 이미지 입력을 거절해요. 지원 여부가 확인되지 않은 사용자 지정 모델은 지원 미확인 상태로 전송을 허용해요. 사용자 이미지 첨부 UI는 본문 요청에 표시돼요. 이미지가 포함된 HTTP 요청의 전송 본문 상한은 `Anthropic Messages`(실시간·Batch 공통) **32 MB(`32,000,000`바이트)**, 그 외 일반 HTTP 프로토콜 **64 MiB**, Vertex AI `Deferred`는 비압축 **9.75 MiB**예요.
- 프로바이더와 모델 활성/비활성 상태는 자료를 삭제하지 않고 저장 즉시 다음 호출부터 적용돼요.
- 편집 화면 전환 시 미저장 입력은 보호되며, 다른 곳에서 먼저 저장된 경우 현재 초안을 유지한 채 최신 설정을 불러오도록 안내해요. 설정 조회 API는 편집 가능한 설정만 반환하고 API 키 원문은 일체 반환하지 않아요. 미저장 초안의 키 입력은 브라우저 메모리에만 존재하며 로컬 복구 저장소에 기록되지 않아요.
