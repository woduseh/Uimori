# Risu CBS·Lua·트리거·정규식의 실행 순서

Risu 카드·모듈·프롬프트 프리셋의 CBS, Lua, 구조화 트리거, 정규식이 Uimori에서 언제 어떤 순서로 실행되고 어떤 상태를 함께 쓰는지 정리했어요. RisuAI 실행 순서 문서를 바탕으로 Uimori의 실제 실행 순서에 맞게 고쳤어요. 둘 이상의 층이 얽힌 코드를 고칠 때 읽어요. 각 함수는 [Risu Lua 트리거 API](RISU-LUA-API.md)와 도우미 가이드 `CBS-REFERENCE`에 있어요.

## CBS 호환성

Uimori는 서버 워커에서 [RapidCBS](https://github.com/panpka/rapidcbs)의 `compat` 모드로 CBS를 평가해요. 기존 채팅에서 변수가 바뀌는 순서를 유지하기 위해 `#when`은 두 갈래를 모두 평가하고 선택한 쪽의 글만 보여 줘요. 예를 들어 `{{#when::1}}A{{setvar::route::A}}{{:else}}B{{setvar::route::B}}{{/when}}`은 A를 표시하고 `route`에는 B를 저장해요. 선택한 갈래만 실행하는 `panpka` 모드에서 만든 카드는 이 차이를 확인해 주세요.

알 수 없는 함수는 원문으로 남아요. 코드 검사는 이름이 고정된 함수의 오타를 `cbs.unknown-function`으로 알려 줘요. 실행 중에 변수 등으로 조립한 이름은 이 검사에서 빠질 수 있어요.

워커의 제한 시간과 엔진의 할당량·중첩 깊이 제한을 적용하고, 결과의 글자 수도 검사해요. 평가에 실패하면 그 평가에서 쓴 변수는 반영하지 않고 같은 코드를 다시 실행하지 않아요.

## 함께 쓰는 상태

채팅 변수는 모든 층이 같은 저장소를 써요.

| 층 | 읽기 | 쓰기 | 참고 |
| --- | --- | --- | --- |
| CBS | `{{getvar::키}}`, `{{? $키}}`, `{{#when::var::키}}` | `{{setvar::키::값}}`, `{{addvar::…}}`, `{{setdefaultvar::…}}` | 값은 문자열이에요. |
| Lua | `getChatVar(id, 키)` | `setChatVar(id, 키, 값)` | `getState`·`setState`는 `__키` 변수에 JSON으로 저장해요. |
| 구조화 트리거 | 조건의 `var` | `setvar`, `v2SetVar` | 같은 채팅 변수예요. |
| 기본 변수 | 카드의 `defaultVariables`, 프리셋의 `templateDefaultVariables` | — | 값이 없는 변수의 기본값이에요. |

토글은 전역 값 `toggle_<키>`로 읽어요. CBS는 `{{getglobalvar::toggle_키}}`나 `{{#when::toggle::키}}`, Lua는 `getGlobalVar(id, 'toggle_키')`로 읽고, 스크립트가 바꿀 수는 없어요. 값은 채팅 설정의 토글 선택에서 와요. `{{tempvar::…}}`·`{{settempvar::…}}`의 임시 변수는 한 번의 평가 안에서만 살아요.

`{{setvar::x}}`처럼 값을 생략하면 채팅에 저장한 값을 지워요. 이후 `{{getvar::x}}`는 카드 기본값, 프리셋 기본값 순으로 찾아보고 둘 다 없으면 문자열 `"null"`을 돌려줘요. `{{setvar::x::}}`처럼 마지막에 `::`를 붙이면 빈 문자열을 저장해요.

## 한 번의 전송

사용자가 메시지를 보내면 Uimori는 다음 순서로 실행해요.

1. `input` 트리거와 Lua `onInput`이 실행돼요. 사용자 메시지는 아직 대화에 없어요. 여기서 `stopChat`이나 `false`를 돌려주면 전송을 멈춰요.
2. Lua `editInput` 콜백이 사용자 글을 고쳐요.
3. 사용자 글에 CBS와 `editinput` 정규식을 적용하고 대화 끝에 넣어요.
4. `start` 트리거와 Lua `onStart`가 실행돼요. 여기서도 전송을 멈출 수 있어요.
5. 봇·모듈의 설명, 로어, 예시 대화의 CBS를 평가해요. 이전 대화, 첫 메시지, 그리고 방금 추가한 현재 사용자 메시지에도 CBS와 `editprocess` 정규식을 적용해요.
6. 프롬프트 프리셋 블록의 CBS를 평가한 뒤, 입력 한도 계산(`planInputContext`)과 로어 선별(`risu-keyword` 원문 전문 스캔 또는 판단 모델 JEV)을 거쳐 최종 프롬프트를 조립해요.
7. 모델 호출 직전 Lua `editRequest` 콜백이 모델에 보낼 `{id, role, content}` 메시지 배열을 고쳐요(네이티브 창작 프리셋에서는 컴파일된 Semantic IR을 인메모리 배열로 안전 평탄화해 넘겨요). 반환 배열을 고친다고 대화에 저장된 메시지가 바뀌지는 않지만, 콜백 안에서 `setChat`·`setChatVar` 등을 호출하면 그 변경은 실행 상태에 반영돼요.
8. 모델을 불러요.
9. 원본 응답을 대화 끝에 넣은 뒤 Lua `editOutput` 콜백, CBS, `editoutput` 정규식을 적용해 그 항목을 갱신해요.
10. `output` 트리거와 Lua `onOutput`이 실행돼요.

화면에 보여 줄 때는 별도로 Lua `editDisplay` 콜백 → 에셋 태그 1차 처리 → (번역문인 경우 `edittrans` CBS·정규식) → `editdisplay` CBS·정규식 → 에셋 태그 2차 처리 순서로 적용하고 배경 HTML과 Markdown을 붙여요(`botAssets: false`이면 표시 HTML/CSS의 에셋·`<img>`·`background-image`·`mask-image`·`image-set()`·이스케이프된 `url()`을 함께 정리해요). 저장된 메시지는 바뀌지 않고, 표시 중의 변수 변경도 그 표시에만 쓰여요. 같은 메시지를 다시 그릴 때마다 다시 실행되므로 표시 단계에서는 오래 남는 변경을 하지 않아요.

카드의 `extensions.risuai.onboarding`이 켜져 있으면 온보딩 HTML·커스텀 플로팅 버튼은 마크다운 변환 없이 에셋 태그 1차 처리 → 읽기 전용 CBS → 에셋 태그 2차 처리 순서로 렌더링돼요. Form 모드에서는 완료를 누를 때 선택한 값을 채팅 변수에 한꺼번에 저장하고, HTML 모드에서는 `risu-change-var-*` 조작 시 즉시 채팅 변수에 저장한 뒤 CBS 결과를 다시 그려요.

번역할 때도 저장된 원문은 그대로 두고, 현재 채팅의 변수와 토글 상태로 `<story-ui>` 이야기 UI 블록을 마스킹한 채 CBS만 먼저 평가한 뒤(변수 변경 CBS는 실행하지 않고 제거, `editdisplay` 정규식 미적용) 번역 모델에 보내요. 번역문을 화면에 보여 줄 때 `edittrans`와 `editdisplay` 정규식·CBS가 적용돼요.

정규식 단계 이름은 Risu 정규식의 `type` 값 그대로예요. Uimori는 `editinput`, `editoutput`, `editprocess`, `edittrans`, `editdisplay`만 실행하고 다른 `type`의 스크립트는 실행하지 않아요. 한 단계 안에서는 `<order N>` 값이 큰 스크립트부터, 같으면 목록 순서대로 실행해요. 치환 결과에는 다시 CBS를 적용하고, 패턴에 `<cbs>` 표시가 있으면 패턴도 먼저 CBS로 평가해요. 치환문 앞의 `@@move_top`·`@@move_bottom`(또는 플래그 `<move_top>`·`<move_bottom>`)은 일치한 부분을 앞이나 뒤로 옮겨요. `@@emo`·`@@inject`는 실행 시 문제로 보고하지 않고 안전하게 무시하며, 그 밖의 `@@` 명령(`@@repeat_back` 등)은 실행하지 않고 문제로 보고해요.

봇에 붙인 모듈의 정규식과 트리거도 함께 실행돼요. 프롬프트 프리셋의 정규식은 봇과 모듈의 정규식보다 앞에 놓여요. Lua `getLoreBooks`/`loadLoreBooks`가 읽는 로어는 봇 로어가 먼저이고 모듈 로어가 뒤에 오며, CBS `chara.globalLore`는 장착 자료 첨부 순서대로 합쳐져요.

## Lua 수명과 멈춤

- 한 채팅의 같은 자료 판본에서는 Lua 실행 환경이 이어져서 전역 값이 다음 호출까지 남아요. 일반 채팅·액션 세션은 재시작, 시간 초과, 실패, 자료 수정, 5분 유휴 만료, 세션 풀 포화(최대 12개 시 유휴 세션 축출) 때 처음부터 다시 만들어요. 오래 남길 값은 채팅 변수나 `setState`에 저장해요.
- 첫 메시지 미리보기와 도우미의 확인 도구는 저장된 상태를 복사한 일회성 환경에서, 읽기 화면의 표시 변환(`editDisplay`)은 채팅·액션 세션과 분리된 읽기 전용 `:display` 세션(초기화 이후 일반 오류로 즉시 폐기되지 않고 5분 유휴 유지)에서 실행하고 아무것도 저장하지 않아요. 이전 실행의 액션 Lua 전역 값에 기대는 표시 코드는 이 경우 다르게 보일 수 있어요.
- `stopChat`이나 콜백의 `false`는 1~4단계에서 전송을 멈춰요.
- 구조화 트리거는 조건 4종(`var`, `value`, `chatindex`, `exists`)과 효과 23종(`setvar`/`v2SetVar`, `v2Calculate`, `v2Random`, `v2ExtractRegex`, `v2ReplaceString`, `v2ShowAlert`, `v2GetLastMessage`, `v2StopTrigger`, `v2DeclareLocalVar`, `v2If`/`v2IfAdvanced`/`v2Else`/`v2EndIndent`, `v2Impersonate`/`impersonate`, `v2ModifyChat`, `v2StopPromptSending`/`v2StopPrompt`/`stop` 등)을 지원해요. 한 트리거 안에 `triggerlua` 효과와 다른 실행 효과를 섞으면(`v2Header`·`v2Comment` 제외) Uimori는 그 트리거를 실행하지 않고 실패해요. Lua를 쓰는 트리거는 Lua 효과만 담아요.
- 표시 단계, 편집 콜백(`editInput`, `editOutput`, `editRequest`, `editDisplay`), 버튼과 폼 실행에서는 트리거의 조건을 확인하지 않아요. 조건은 `input`, `start`, `output`과 수동 트리거에서만 확인해요.

## 다시 실행되는 코드

- 다시 생성하거나 다시 쓰면 같은 대화에서 전송 단계가 다시 실행돼요. 트리거와 콜백은 같은 대화에서 여러 번 실행될 수 있다고 보고 작성해요.
- 수동 트리거는 버튼을 누를 때마다 실행돼요.
- 표시 단계는 화면을 다시 그릴 때마다 실행되므로 같은 입력에 같은 결과를 내도록 써요. 프롬프트 컴파일은 고정된 `executionClock`을 쓰지만 표시·액션·미리보기는 현재 시각(`Date.now()`)을 사용해요. 현재 시각 CBS(`{{time}}`·`{{date}}`·`{{unixtime}}`·`{{isotime}}`·`{{isodate}}`·`{{idleduration}}`·시각 생략 `{{datetimeformat}}`), 난수 CBS(`{{random}}`·`{{randint}}`·`{{dice}}`·`{{roll}}`), Lua `math.random()`·무인자 `os.time()`·2번째 인자(`epoch`)를 생략한 `os.date(fmt?)`처럼 실행할 때마다 달라지는 표시 코드는 자동으로 변동 표시(`volatile: true`, `Cache-Control: no-store`)로 처리해 캐시하지 않아요.

## 모듈과 권한

- 봇에 붙인 모듈의 로어, 정규식, 트리거, 에셋, 배경은 실행 때 합쳐지고, 봇의 정체성은 바뀌지 않아요.
- 모델을 부르는 Lua 함수는 그 코드가 들어 있는 카드나 모듈의 `lowLevelAccess`를 따르고, 함께 붙인 자료의 권한을 빌려 쓰지 않아요.
- CHARX 카드 안의 내장 모듈은 카드에 직접 적힌 정규식·트리거·로어를 대신해요. 자세한 규칙은 [Risu 자료 가져오기](RISU-IMPORT.md#자주-겪는-문제와-대처-방법)에 있어요.
- **네이티브 창작 프리셋 및 네이티브 자료와의 상호운용**: 레거시 Risu 카드·모듈을 네이티브 창작 프리셋(`NativeCreativeProgramV1`)과 함께 쓰면 순수 `triggerlua`는 Semantic IR에서 직접 실행되고 `editRequest`는 인메모리 안전 평탄화를 거치며, 이름 충돌 Risu 토글은 `risu-toggle:...` ID로 격리돼요. 네이티브 작품(`native-work-v1`)에 네이티브 페르소나(`native-persona-v1`)·네이티브 모듈(`native-module-v1`)만 연결하면 Risu CBS·Lua·채팅 변수 동기화가 실행되지 않으며, 레거시 Risu 모듈(`.risum`)이나 Risu 훅 포함 페르소나가 직접 또는 간접 모듈로 연결된 경우에만 해당 Risu 런타임이 켜지고 모듈 에셋이 `assets.search`에 통합돼요.
