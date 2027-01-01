# 프롬프트 실행과 Semantic Prompt IR

Uimori는 두 가지 프롬프트 프로그램과 실행 파이프라인을 함께 지원해요.

- **레거시 Risu 프롬프트 (`risu-native-prompt-2`)**: 필수 `nativeRisuPreset` 안에 서드파티 `.risup`의 `promptTemplate`, CBS 본문, 토글 선언, 기본 변수, 프리셋 정규식을 원본 그대로 보관하고 실행해요.
- **의미론적 창작 엔진 (`uimori-semantic-ir-1`, v0.58+) 및 네이티브 번역 프롬프트 (`native-translation-v1`)**: 메인 창작에서는 안정 영역과 휘발 영역의 권한·캐시 경계를 분리한 **6구역 Semantic Prompt IR**로 조립한 뒤 각 프로바이더의 네이티브 프로토콜 규격으로 직접 내려요(`lowerSemanticPrompt`). 내장 Phēmē를 포함한 **네이티브 창작 프리셋(`NativeCreativeProgramV1`)**을 사용할 때 이 파이프라인이 선택되며(네이티브 작품 `native-work-v1`과 기존 Risu 봇 모두 지원; 반대로 레거시 Risu 프리셋을 쓰면 네이티브 작품이 연결되어 있어도 `legacy-risu` 경로로 실행돼요), 번역에서는 내장 Hermēneía를 포함한 **네이티브 번역 프리셋(`NativeTranslationProgramV1`)**이 CBS worker 없이 시스템 캐시 경계와 번역 입력을 직접 조립해요.

저장·가져오기·복원은 각 형식의 계약을 엄격히 검사하며, 기존 Risu 봇·프리셋의 `risu-native-prompt-2` 와이어 출력은 바이트 단위로 그대로 유지돼요.

## 의미론적 창작 엔진 (`Semantic Prompt IR`)과 네이티브 프리셋

### 6구역 Semantic Prompt IR과 프로토콜별 네이티브 로워링
- **권한·안정성 경계 분리와 프리픽스 캐시 불변성**: 6구역 IR은 변하지 않는 안정 구역(호스트 계약·불변 도구 스키마 `stable.tools`·창작 헌법·작품 정본 `<entity_index>`·커스텀 뷰/오디오 가이드·`mode: "canon"` 참고 문서·캐논; `mode: "on-demand"` 문서는 도구 온디맨드 조회)과 매 턴 바뀌는 휘발 구역(대화 이력·`Turn Frame`·`workControls`/`workState`·현재 입력)을 분리해요. 첫 컨텍스트 압축 시점에 `story.search`/`story.read`가 뒤늦게 추가되어 프리픽스 캐시가 깨지는 일이 없도록 첫 턴부터 세션 내 도구 스키마와 호스트 계약을 불변으로 유지해요. `promptCacheOptimizePrompt`와 `promptCacheIsolateDynamicLore` 토글은 창작 의도 컴파일 엔진 선택과 분리되어 있어, 토글을 꺼도 `uimori-semantic-ir-1`이 `legacy-risu`로 강등되지 않고 동적 로어 배치(Zone 2 vs Zone 5)와 최대 3개 `cacheAnchors` 방출 여부만 제어해요.
- **프로바이더 네이티브 로워링(`lowerSemanticPrompt`)**:
  - **Gemini 4**: Turn 1..N 동안 바이트 동일한 `system_instruction`을 유지하고, Turn 2+ 및 작성 시작문에서 네이티브 시스템/유저 경계를 모델 기능에 맞춰 배치해요(Gemini 3.x 등 구형 배치 조건은 자동 폴딩).
  - **Claude (Anthropic)**: 검증된 모델(`claude-fable-5-2`, `claude-opus-5-5`)은 사용자 입력 뒤 터미널 `system` 배치(`after-user-system`)를 사용하고, 그 밖의 Anthropic 모델은 `<turn_directives>`를 `user` 메시지에 병합(`fold-into-user`)해요. `promptCacheOptimizePrompt`가 켜져 있으면 최대 3개 명시적 캐시 앵커를 유지해 자동 캐시와 충돌 없이 동작해요.
  - **OpenAI Responses**의 `gpt-6.2`·`gpt-6.3` 계열은 공통 지침을 `input[0]`의 `developer` 메시지로 보내고, 매 턴 바뀌는 지침(`turnDirectives`)이 있으면 최상위 `instructions`로 분리해요(`responses-turn-instructions`). 그 밖의 Responses 모델은 중간 `system` 메시지를 지원하면 `ordered-system`, 지원하지 않으면 `fold-into-user`로 배치해요. [모델별 캐시 설정](MODEL-PARAMETERS.md#캐시-위치자동-배치유지-시간)에서 적용 범위를 확인하세요. **Codex**는 이스케이프 없는 순수 산문 입력으로 직렬화해요.
- **요청 미리보기 진단과 창작 의도 전달 영수증**: **다음 요청 미리보기**의 **Turn Frame과 캐시 경계** 카드에서 **창작 의도 전달 영수증(`deliveryReceipt`)**(시점·주체/단위·형식·`CreativePolicy.frame`·인식 규칙 `epistemicMode`·활성 캐스트의 전달 상태 `applied`/`unused`/`withheld`/`discoverable`/`fallback`과 전달 진실 목록), 6구역(7행) 추정 토큰 분포, 캐시 앵커, 프로토콜 배치 정상 여부를 호출 전에 확인할 수 있어요.

### 네이티브 창작 프리셋 (`NativeCreativeProgramV1`)과 네이티브 번역 프리셋 (`NativeTranslationProgramV1`)
- **네이티브 창작 프리셋 (`role="main"`, `program.kind = "native-semantic"`)**: **집필 철학**(특수 작업용 `modeContractMd` 선택 포함), **인물과 세계**, **문체와 연출**, **독자 취향**, **창작 옵션**(`controls`, 최대 80개·선택지 최대 60개; 내장 Phēmē는 14개 옵션·30개 장르 포함), **집필 방식**(`defaultPolicy`: `frame` `'character' | 'ensemble'`, `context.epistemicMode` 기본값 `'dramatic_irony'`) 6개 구역으로 구성되며, 문구나 옵션을 자유롭게 편집해도 의미론적 창작 엔진과 인계 기조, Zone 1~4 캐시 안정성이 그대로 유지돼요. Risu 봇·모듈 토글과 옵션 ID가 겹칠 때는 봇·모듈 토글을 충돌 없는 네임스페이스 ID(`risu-toggle:...`)로 격리해 양쪽 값을 독립적으로 유지하고 CBS `toggle_<원래 키>`에 정상 전달해요.
- **네이티브 번역 프리셋**(`role="translation"`, `program.kind = "native-translation-v1"`)은 **번역 원칙**(`welcomeMd`, `principlesMd`), **문체와 출력 규칙**(`proseCraftMd`, `contractMd`, `direction.handoffMd`), **번역 옵션**(`controls`, `defaultControlValues`)으로 구성돼요. CBS 평가 없이 다음 순서로 요청을 조립해요.
  1. **시스템 지침** 끝에 첫 캐시 기준점(`native.translation.cache`)을 둬요.
  2. **작품 참고 자료**가 있으면 별도 메시지로 묶고 두 번째 기준점(`native.translation.work-cache`)을 둬요. 번역 지침·작품 정보·참고 자료 목록·이야기 메모가 여기에 들어갈 수 있어요. [번역 참고 범위](TRANSLATION-GUIDES.md#참고-범위-선택)를 **본문과 번역 지침만**(`source-only`)으로 설정해도 번역 지침이 있으면 이 기준점을 사용해요.
  3. **장면별 요청**에는 참고 범위에 따라 이전 장면을 넣고, 독자 취향 옵션·이번 요청의 지침·번역할 원문을 담아요. Hermēneía의 **한국어 문체 결**과 **번역 취향 메모**는 이 단계에 들어가므로 두 옵션을 바꿔도 앞부분은 그대로예요.
- **Risu 훅 안전 호환**:
  - 순수 `triggerlua`(`onStart`, `onInput`, `onOutput`, `onButtonClick`, `editDisplay`, `editInput`, `editOutput`)가 포함된 Risu 카드·모듈은 네이티브 창작 프리셋과 함께 **Semantic Prompt IR (`uimori-semantic-ir-1`)** 경로로 바로 실행돼요.
  - 요청 메시지를 직접 변형하는 `editRequest`/`request` 훅이 포함된 Risu 카드·모듈이 감지되면 실행 직전(`prepareNativeRisuRequest`)에 Semantic IR을 인메모리 논리 메시지 배열로 안전하게 평탄화해 훅을 통과시켜요. 이때 `turnDirectives`를 `immutableTranscript` 직후(`turnContext`와 `currentInput` 모두 앞)에 정렬하고, 원본 semantic 메타·파트 정보와 프로바이더별 안전 로워링(Anthropic `<story_opening/>` 가드 및 mid-system 폴딩, Gemini 4 `system_input` 유지)을 함께 보존해요(미리보기에서는 실제 실행 시 적용됨을 `NATIVE_EDIT_REQUEST_DEFERRED`로 안내해요).
- **교환 규격**은 [독립 자료 교환](NATIVE-TRANSFER.md)을 따라요. 네이티브 창작·번역 프리셋은 `.uimori` v3 이상으로 옮기며 `.risup` 내보내기를 지원하지 않아요. 함께 묶은 자료가 요구하는 버전 중 가장 높은 버전을 적용해요. 네이티브 페르소나·모듈은 v8, 연결 모듈이 있는 네이티브 작품은 v9, 구분 메모(`persona.note`)가 있는 네이티브 페르소나는 v10이 필요해요. 자세한 서사·연출 동작은 [네이티브 작품과 서사 엔진](NARRATIVE.md)과 [기본 제공 프롬프트](BUILTIN-PROMPTS.md)를 참고해요.

## 레거시 Risu 프롬프트 저장과 편집

기본 프롬프트는 선택한 프리셋의 최신 저장본을 참조해요. 별도의 현재 본문 복사본을 저장하지 않으며, 기본 사용자 옵션만 따로 보존해요. 프리셋 본문·기본값 저장은 다음 요청부터 반영되고, 이미 접수한 실행과 과거 원문의 스냅샷은 바꾸지 않아요. 옵션 초기화는 선택한 프리셋의 최신 저장값으로 돌아가요. 이전 독립·무명 현재 본문은 처음 전환할 때 별도 프리셋으로 보존해요. 기본 프롬프트로 선택한 프리셋은 다른 프리셋으로 바꾼 뒤 삭제할 수 있어요.

입력창의 빠른 **옵션 프리셋** 메뉴는 이 채팅의 고정 옵션을 바꿔요. 창작 옵션 패널은 하나의 목록에서 편집한 변경을 상단의 **이 채팅 고정 / 다음 1회만** 선택에 따라 고정 옵션으로 저장하거나 다음 생성에 한 번 사용하도록 예약해요. 범위 전환은 입력과 기존 예약을 유지하며 실제 저장·예약은 별도로 눌러요. 지정하지 않은 고정 옵션은 프롬프트 기본값을, 지정하지 않은 1회 옵션은 기존 고정 옵션과 프롬프트 기본값을 따라요. 모든 채팅의 기본 옵션은 설정의 기본 프롬프트에서 바꿔요. 옵션 그룹은 처음에 닫혀 있고 이후 열고 닫은 상태를 현재 기기에 기억해요. **옵션 프리셋** 적용 목록은 소속과 옵션 정의가 정확히 같은 항목만 보여 줘요. **옵션 프리셋 관리**에는 같은 소속의 이전 정의도 ‘적용 불가’로 표시하며, 옵션 수정에서 호환되는 값을 유지하고 현재 정의로 다시 저장할 수 있어요. 수리는 옵션 프리셋과 원본 프롬프트의 수정 번호를 함께 확인하며 적용 검사를 느슨하게 하지 않아요.

`.risup`을 직접 가져오면 파일 이름이나 내용과 관계없이 새 **창작 프롬프트**(`role="main"`)로 등록해요. 번역 역할과 저장된 옵션 값을 함께 옮기려면 해당 프리셋의 `.uimori` 자료 백업을 사용하세요. **가져온 프롬프트 편집**에서 원본 블록의 메시지 역할과 순서, CBS, 토글, 기본 변수, 정규식을 편집할 수 있어요. 검증하지 않은 JSON 초안은 편집기에 유지해요. API 키·연결 주소·모델 선택·샘플링 설정은 가져오지 않아요.

폐기된 인스트럭트 템플릿 필드(`useInstructPrompt`, `instructChatTemplate`, `JinjaTemplate`)는 가져오기·저장·내보내기 시 별도 안내 없이 제외해요. `jailbreak`·`cot` 블록과 `jailbreakToggle`·`chainOfThought`는 원본 데이터에 보존하고 런타임에서 일반 블록(`plain`)과 같은 방식으로 평가·컴파일해요(편집기 블록 추가 메뉴에서는 새로 추가하지 않아요). `promptSettings`의 레거시 키(`sendName`, `sendChatAsSystem`, `postEndInnerFormat`, `assistantPrefill`, `utilOverride`, `customChainOfThought`)도 원본 JSON에 보존하지만 실행이나 응답 시작 문구(prefill) 주입에는 적용하지 않아요.

Risu 프리셋을 처음 가져올 때는 `customPromptTemplateToggle`의 [토글 선언](RISU-PRESET-FIELDS.md#토글-선언)에 따라 선택형은 첫 항목(`"0"`), 스위치는 끔(`"0"`), 텍스트는 빈 문자열로 시작해요. `templateDefaultVariables`는 CBS 변수의 기본값이에요. 여기에 같은 키로 `1`을 적어도 스위치가 자동으로 켜지지 않아요.

`promptControls()`는 Risu의 토글 선언과 네이티브 창작·번역 프리셋의 `controls`·`defaultControlValues`에서 각각 입력 UI를 계산해요. 네이티브 옵션은 `boolean`, `select`(`allowCustomText`로 직접 입력 허용), `multi`, `text`를 지원해요. 옵션 프리셋(`SavedPromptCombination`)은 양쪽 모두 지원해요. 화면에서 저장할 때는 작업실 수정 번호로 충돌을 검사해요. 도우미·MCP에서는 `expectedRevision`을 전달할 때만 검사해요. 옵션 정의가 다른 조합은 적용하지 않아요.

채팅 옵션은 프리셋에 더해 연결 모듈의 `customModuleToggle`과 카드의 `extensions.risuai.toggles`를 합쳐 계산해요. 프리셋 자체에 옵션이 없어도 카드와 모듈에서 제공하는 옵션은 입력창과 채팅 설정 양쪽에서 조절할 수 있어요. 이 합산은 원본 프리셋을 수정하지 않아요. 같은 키의 호환되는 정의는 한 값을 공유하고, 타입이나 선택값 구성이 다르면 충돌을 알려요. 한글·점 등 원래 키를 CBS의 `toggle_<원래 키>`로 전달하며 객체 예약키는 충돌 없는 호스트 ID로 표시해요. 카드·모듈 값도 채팅 고정·다음 요청의 정의 해시와 예약 트랜잭션으로 보호해요. 모델·연결·샘플링 선택은 토글 원본으로 덮어쓰지 않아요.

작가 노트는 해당 채팅의 집필 지침이에요. **디렉팅 보드 → 작가 노트**에서 편집해요. **채팅 설정 → 생성 설정 → 모델과 프롬프트**에서는 내용을 미리 보고 **디렉팅 보드에서 편집**을 눌러 이동할 수 있어요. 한 장면에만 쓸 지시라면 다음 요청 전에 지워 주세요.

- 네이티브 창작 프롬프트에서는 비어 있지 않은 노트를 `<authors_note>`로 감싸 장면 문맥(`turnFrame`)에 넣어요.
- Risu 프롬프트에서는 `authornote` 슬롯과 `{{authornote}}` CBS에 제공해요. 비워 두면 프리셋의 기본값을 사용해요.
- 채팅의 작가 노트는 번역 프롬프트에 넣지 않아요. 독립 채팅 사본과 채팅 백업에는 보존해요. 특정 장면부터 적용할 사실·비밀·떡밥은 [서사 상태](NARRATIVE.md)에 적어요(기존 갈림길별 사용자 메모와 정정은 `v2.0` 제거 예정으로 `1.x` 호환만 유지해요).

기본 제공 Phēmē·Hermēneía는 네이티브 정본 형식으로 제공돼요. [기본 제공 프롬프트](BUILTIN-PROMPTS.md)를 참고해요.

## 레거시 Risu 프롬프트 실행과 보존

1. 서버가 해당 Run의 대화·요청·변수·시각(`executionClock`)을 고정해요(반면 인터랙티브 Risu 액션과 화면 표시 변환·미리보기는 라이브 시계 `Date.now()`를 사용해요).
2. 네이티브 CBS worker가 활성 블록(`plain`·`jailbreak`·`cot` 등)에서 사용하는 필드를 순서대로 평가하고 `nativeRisuPresetProgram`에 원본·평가 입력 해시, 평가문, 변수, 진단을 기록해요. 호스트가 실행하지 않는 `memory` 블록이나 비어 있는 슬롯의 사용하지 않는 형식은 변수 부작용도 실행하지 않아요. `{{jbtoggled}}`는 프리셋의 `jailbreakToggle` 또는 `jailbreak` 내용 유무를 반영해요.
3. `compileRisuPrompt()`은 이 평가문이 적용된 Risu 블록과 호스트의 슬롯·대화·예시·토글 선택값으로 모델 메시지를 구성해요. 인물·시각·변수의 CBS 실행 컨텍스트는 앞 단계의 네이티브 worker가 사용하며 컴파일러에 별도 사본으로 전달하지 않아요. `{{slot}}`은 이 단계의 원문 삽입 표시예요.
4. 프로바이더 인코더가 논리 메시지의 역할·완료 상태·캐시 지원을 검사하고 해당 프로토콜에 맞춰 직렬화해요.

레거시 Risu 경로의 컴파일러 표시는 `risu-native-prompt-2`이고, 네이티브 창작 프리셋(내장 Phēmē 포함) 경로의 컴파일러 표시는 `uimori-semantic-ir-1`이에요. 히스토리 식별자와 원문 해시를 유지하며, 레거시 경로에서 프롬프트 프리픽스 캐시 안정화가 켜져 있고 활성 `chat` 블록 두 개가 `0..-2`와 `-2..end`로 나뉜 경우 `-1` 경계로 정규화해요. Risu의 `memory` 블록은 별도 기억을 주입하지 않으며 Uimori가 준비한 기억·컨텍스트를 사용해요. 모델 요청 전 준비가 필요한 네이티브 프롬프트는 CBS 평가가 끝나기 전 전송하지 않아요.

카드의 `post_history_instructions`는 `type2: globalNote` 블록의 원문을 교체하고 `{{original}}`을 그 블록 본문으로 치환한 뒤 CBS를 평가해요. 별도의 전역 지침으로 중복 삽입하지 않아요. `mes_example`은 원문의 화자와 `<START>` 경계를 먼저 읽고 각 메시지 본문을 CBS로 평가하며, `chat` 범위의 앞부분에 역할을 유지해 배치해요. 실제 채팅 원문 기록에는 예시를 저장하지 않아요. `chatML`과 대화 기록은 원래 역할과 본문을 유지해요. `innerFormat`과 `role2`는 persona·description·authornote에만 적용해요. 컴파일러는 모든 메시지를 완료 상태로 만들고 `assistantPrefill` 설정으로 메시지를 추가하지 않아요. 현재 프로바이더 전송 경로도 prefill을 거절해요. 폐기 제외 항목은 가져오기 경고를 만들지 않으며 다른 미지원 블록·호스트 설정의 검토는 유지해요.

재컴파일은 고정 CBS 결과를 투영하며 평가를 반복하지 않아요. 해시나 필드 목록이 원본과 다르면 영수증을 거절해요. 번역은 번역 작업 예약 시 고정한 현재 프롬프트를 별도로 평가하되 카드 상태나 저장된 프리셋을 바꾸지 않아요. 호스트는 번역할 원문과 새 번역을 예약할 때의 참고 자료·사용자 메모를 현재 user 메시지에 담고, 네이티브 `chat` 블록이 이를 배치해요. 네이티브 Risu 원문은 저장 원문을 바꾸지 않고 현재 채팅의 변수·고정 토글로 CBS만 읽기 전용 사전 평가(`rmVar=true`, `displaying=true`, 이야기 UI 마스킹, `editdisplay` 미적용; 결과가 공백만 남으면 원문 유지)한 뒤 번역 모델에 보내며, 프리셋이 현재 메시지를 제외한 경우에만 모델 입력의 고정 자료로 별도 전달해요.

`execution.storySubmission`을 켜면 작문 모델은 완성한 본문을 `story.submit` 한 번으로 제출하거나 일반 텍스트로 마칠 수 있어요. 의미론적 엔진은 [작품의 자동 기록 범위](NARRATIVE.md)에 맞춰 제출 도구의 `writeback` 필드와 일반 응답 말미의 `<narrative_writeback>` 안내를 함께 조절해요. 기록할 기능이 없는 작품의 제출 도구에는 본문만 남아요. 제출과 조회를 한꺼번에 요청하면 어느 쪽도 실행하지 않아요. 마지막 호출에도 같은 규칙이 적용돼요.

## 채팅 변수와 기억

카드·모듈·프리셋은 Risu CBS와 Lua로 변수를 읽고 써요. 사용자 변수 편집기는 현재 채팅의 문자열 override를 revision과 원문 해시로 보호해요. 기본 변수는 원본 Risu 선언에서 읽고 빈 문자열과 미설정을 구분해요. 편집기는 변수를 선언한 사용 자료(봇·페르소나·모듈)나 프롬프트 프리셋별로 묶어 보여 주고, 어디에도 선언되지 않은 변수는 **이 채팅에만 있는 변수**로 따로 모아요. 같은 이름을 여러 곳에서 선언하면 사용 자료가 프리셋보다 먼저예요. 장기 문맥 유지는 Uimori 컨텍스트 기능(슬라이딩 원문 이력·`story.search`/`story.read`·분기 안전 서사 원장·사용자 메모)이 맡으며 카드의 변수 규칙을 별도 AI 상태 체계로 복제하지 않아요.

다음 요청에만 적용할 옵션은 원문 수정 번호와 무관한 현재 설정값이에요. 원문을 수정해도 예약은 유지하고, 실제 생성 예약 트랜잭션에서 한 번 적용한 뒤 삭제해요. 옵션 정의 변경은 잘못된 값 적용을 막기 위해 확인하며, 취소·대체 기록이나 전체 프롬프트 사본을 누적 보관하지 않아요.
