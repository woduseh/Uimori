# Risu 프롬프트 프리셋 필드

`.risup` 기반 레거시 프롬프트 프리셋(`program.nativeRisuPreset`)을 가져오면 Uimori가 무엇을 보관하고 어떻게 쓰는지 정리했어요(네이티브 창작·번역 프리셋 `program.kind = "native-semantic" | "native-translation-v1"` 구조는 [프롬프트 실행](PROMPT-RUNTIME.md#네이티브-창작-프리셋-nativecreativeprogramv1과-네이티브-번역-프리셋-nativetranslationprogramv1)을 참고해요). RisuAI 프리셋 필드 문서를 바탕으로 Uimori가 실제로 보관하는 필드만 남기고 고쳤어요. 가져오는 방법은 [Risu 자료 가져오기](RISU-IMPORT.md#프롬프트-프리셋), 실행 방식은 [프롬프트 실행](PROMPT-RUNTIME.md)에 있어요. 도우미는 저장된 프리셋을 `/program/nativeRisuPreset/preset` 아래 경로로 `resource_read`에서 읽고 `resource_patch`(또는 `resource_save`)로 고쳐요.

## 보관하는 필드

| 필드 | 형식 | 쓰임 |
| --- | --- | --- |
| `name` | 문자열 | 프리셋 원래 이름. Uimori의 표시 제목과는 따로 보관하며, `.risup` 내보내기 시 Uimori 표시 제목으로 맞춰요. |
| `promptTemplate` | 블록 배열 | 요청을 만드는 메시지 블록. 아래 [블록 종류](#블록-종류)를 봐요. |
| `customPromptTemplateToggle` | 문자열 | 토글 선언. 아래 [토글 선언](#토글-선언)을 봐요. |
| `templateDefaultVariables` | 문자열 | 변수 기본값. 한 줄에 `키=값` 하나이고, 같은 키는 처음 것이 쓰여요. 키나 값이 비면 건너뛰어요. |
| `regex` (또는 예전 이름 `presetRegex`) | 정규식 배열 | 카드 정규식과 같은 형식(`comment`, `in`, `out`, `type`, `flag`, `ableFlag`, 최대 2,000개)이에요. 실행 때 봇과 모듈의 정규식보다 앞에 놓여요. |
| `mainPrompt`, `jailbreak`, `globalNote`, `jailbreakToggle`, `chainOfThought` | 문자열 / 불리언 | 원문 필드를 보존해요. `jailbreak`와 `jailbreakToggle`은 `{{jbtoggled}}` 평가에 반영해요. |
| `promptSettings` | 객체 | `assistantPrefill`, `postEndInnerFormat`, `sendChatAsSystem`, `sendName`, `utilOverride`, `customChainOfThought` 6개 키를 보존하지만 실행에는 적용하지 않아요(`utilOverride`·`customChainOfThought`가 켜져 있으면 가져오기 시 미지원 항목 `RISU_PRESET_HOST_SETTING`으로 분류해 부분 허용 동의를 받고, `code_check`(`diagnose`)에서는 `info`로 보고해요). |

모델, API 주소와 키, 생성 파라미터(`temperature`, `maxContext`, `maxResponse` 등), 모델별 설정(Ooba, NovelAI, AIN 등), `formatingOrder`, `bias`, JSON 스키마, 그룹 채팅, 축별 모델과 파라미터, 대체 모델, 추론 설정, 네트워크 설정, `moduleIntergration`, `modelTools`, `dynamicOutput`, `messagePresetInfo` 같은 나머지 필드는 가져오지 않아요. 모델과 생성 설정은 Uimori의 모델 설정이 맡아요. `useInstructPrompt`, `instructChatTemplate`, `JinjaTemplate` 3종은 폐기 필드라서 가져오기·저장·내보내기 시 지워요.

## 블록 종류

블록의 `text`, `innerFormat`, `defaultText`는 요청을 만들 때 CBS로 평가해요. `{{jbtoggled}}`는 `jailbreakToggle`이 `true`이거나 `preset.jailbreak` 또는 `jailbreak` 블록에 내용이 있으면 `"1"`, 아니면 `"0"`이에요.

| `type` | 필드 | 동작 |
| --- | --- | --- |
| `plain`, `jailbreak`, `cot` | `text`, `role`, `type2` | `text`를 `role`(`system`, `user`, `assistant`; `bot`은 `assistant`, 기본 `system`) 메시지로 넣어요. `type2: "globalNote"`가 지정된 블록(`plain`·`jailbreak`·`cot`)은 카드의 `post_history_instructions`가 있으면 그 글로 바꾸고(채팅의 `excludedAssetGuidanceIds`로 제외된 경우 건너뜀), 그 안의 `{{original}}`을 블록 원래 글로 채워요. |
| `chatML` | `text` | `<|im_start|>역할` 구간마다 메시지 하나를 만들어요. 역할은 `system`, `user`, `assistant`(`bot`·`char`는 `assistant`로 변환)를 지원하며, 역할 뒤 `<|im_sep|>`·공백·개행을 허용하고 끝의 `<|im_end|>`와 중첩 균형을 맞춘 `<Thoughts>...</Thoughts>` 블록을 제거해요. |
| `chat` | `rangeStart`, `rangeEnd` | 예시 대화와 대화 기록의 일부를 넣어요. 음수는 끝에서부터 세고, `rangeEnd`가 `"end"`이거나 없으면 끝까지예요. `rangeStart: -1000`은 전체예요. `from > to`이거나 `rangeEnd`가 유효하지 않으면 `PROMPT_REVERSED_HISTORY` 오류로 실패해요. 프롬프트 프리픽스 캐시 안정화가 켜져 있고 활성 `chat` 블록 두 개가 `0..-2`와 `-2..end`로 나뉜 경우 `-1` 경계(`0..-1`·`-1..end`)로 정규화해요. |
| `cache` | `depth`, `role` | 앞서 만든 메시지 중 마지막 `depth`개(1~4)에 캐시 지점을 둬요. `role`이 `system`·`user`·`assistant`면 그 역할의 메시지만 세요. |
| `persona`, `description`, `authornote` | `innerFormat`, `role2`, `defaultText` | 페르소나, 캐릭터 설명, 작가 노트를 넣어요. `innerFormat`의 `{{slot}}`을 내용으로 바꾸고 `role2` 역할로 보내요. 작가 노트가 비어 있으면 `authornote`의 `defaultText`를 써요. |
| `lorebook`, `postEverything` | — | 로어와 마지막 지시를 system 메시지로 넣어요. |
| `memory` | — | 건너뛰어요. Uimori는 슬라이딩 문맥·`story.read`·서사 원장과 메모를 자체 방식으로 보내요. |

위 목록 밖의 알 수 없는 `type`이 남아 있으면 요청을 만들 때 `RISU_NATIVE_PRESET_BLOCK` 오류로 실패해요. 도우미의 `code_check`(`diagnose`)가 이런 블록을 찾아 줘요.

## 토글 선언

`customPromptTemplateToggle`은 한 줄에 토글 하나를 `=`로 나눠 적어요.

| 줄 형식 | 뜻 |
| --- | --- |
| `키=이름` | 켬/끔 스위치. 기본값 `"0"`, 켜면 `"1"`. |
| `키=이름=select=가,나,다` | 선택지. 값은 순서대로 `"0"`, `"1"`, `"2"`이고 기본값은 `"0"`. |
| `키=이름=text`, `키=이름=textarea` | 글 입력. 기본값은 빈 글. |
| `=이름=group` … `=이름=groupEnd` | 그 사이의 토글을 한 묶음으로 보여 줘요. |
| `=이름=caption`, `=이름=divider` | 설명 글과 구분선. |

키는 120자 이하이고 제어 문자를 쓸 수 없으며 한 선언 안에서 겹치면 안 돼요. CBS와 Lua는 토글 값을 `toggle_<키>` 전역 값으로 읽어요(객체 예약 키 `__proto__`·`prototype`·`constructor`나 네이티브 프리셋 `controls`와 충돌하는 키는 내부 제어 ID가 `risu-toggle:<encoded>`로 격리되지만 `toggle_<원래 키>`는 그대로 보존해요). 선택지 순서를 바꾸면 저장된 값(인덱스 번호)의 뜻이 달라질 수 있으니 주의해요.

## 알아 둘 점

- `PresensePenalty`, `formatingOrder`, `moduleIntergration`, `seperateParameters`처럼 철자가 이상한 Risu 키 이름은 원래 철자 그대로예요. Uimori는 이 필드들을 가져오지 않아요.
- 알 수 없는 블록 필드는 그대로 보관하지만 실행에는 쓰지 않아요.
- 가져오지 않은 모델 설정이 필요하면 원본 `.risup` 파일을 따로 보관해요.
- 기본 제공 Phēmē RP·소설과 Hermēneía는 네이티브 정본 프리셋(`NativeCreativeProgramV1`·`NativeTranslationProgramV1`)으로 제공되며, 이미 서재에 저장된 `.risup` 프리셋은 원본 그대로 `legacy-risu` 경로에서 실행돼요(스키마 29 이하 구형 작업실의 구형 Phēmē·Hermēneía `.risup` 프리셋을 네이티브 정본으로 자동 전환하려면 `v0.67.0`을 경유해 업그레이드하세요; [기본 제공 프롬프트](BUILTIN-PROMPTS.md)).
