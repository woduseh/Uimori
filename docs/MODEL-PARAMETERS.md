# 모델 생성 설정과 응답 테스트

고급 탭의 모델 목록/직접 입력 단가와 호출 후 추정 비용은 [모델 요금](MODEL-PRICING.md)을 봐요. 가격은 모델 실행 지원 여부를 결정하지 않아요.

## 모델 계열과 생성 옵션

프로바이더에는 접속 주소와 앱에서 등록한 API 키를, 모델 프리셋에는 모델 ID와 생성 옵션을 저장해요. **모델 ID는 Uimori의 지원 목록에 있을 필요가 없어요.** 목록과 검토 표는 입력을 돕는 힌트이며 실제 모델 지원 여부는 프로바이더가 판정해요.

직접 연결은 해당 API의 생성 옵션을 사용해요. Vercel AI Gateway에서는 **모델 계열**을 자동 또는 OpenAI GPT·Anthropic Claude·Google Gemini·DeepSeek·xAI Grok으로 선택해요. 자동은 `provider/model`의 prefix를 참고하며 모르는 제조사에는 공통 옵션을 보여 줘요. 계열을 반드시 선택해야 저장할 수 있는 제약은 없어요. 수동 선택은 모델 ID를 바꿔도 유지되며, 자동으로 되돌릴 수도 있어요.

계열은 **화면에서 고를 옵션의 묶음**이지 추가 API 허용 목록이 아니에요. 직접 계열이나 프로바이더를 바꾸면 새 경로에서 사용할 수 없는 초안 옵션만 초기화하고 공통 설정은 유지해요. 모델 ID만 바꿀 때는 기존 값을 유지해 사용자가 검토할 수 있어요. 직접 연결의 프로토콜을 다른 제조사 형식으로 바꾸는 기능은 아니에요.

`모델 기본값`은 API 필드를 생략해요. `none`, `disabled`, 숫자 0은 명시값이에요. 저장 시 JSON·숫자 범위와 해당 encoder가 표현할 수 있는 필드를 확인하되, 모델 이름이나 계열을 이유로 보내기 가능한 값을 추가로 차단하지 않아요. 프로바이더의 실패 응답을 보고 effort를 낮추거나 Flex를 Standard로 자동 변경하지 않아요.

기본 탭에는 **최대 출력 토큰**(Codex는 **출력 토큰 예산**), **추론 강도**, **응답 상세도**(OpenAI Responses·Vercel OpenAI·Codex), 그리고 해당 프로토콜이 지원하는 **실행 방식**과 **서비스 등급**을, 고급 탭에는 컨텍스트·생성·캐시 옵션을 표시해요. Temperature와 Top P는 고급 탭의 접힌 **호환 옵션**에 있어요. 최신 주력 모델은 이 값을 무시하거나 거절하므로, 연결이 보낼 수 있고 검토 표가 미지원으로 표시하지 않은 모델에만 보여 줘요. 값이 저장돼 있으면 모델과 관계없이 펼친 상태로 보여 주고, 저장한 값은 그대로 보내요. **직접 지정한 설정**에서 값이 들어 있는 선택 설정을 모아 보고 한 항목씩 지정 해제할 수 있어요. 지정 해제는 해당 초안 필드만 비우며, **번역 구조화 출력**은 프로바이더 기본값으로 되돌려요. 저장 전까지 서버 설정은 바뀌지 않아요. 프로바이더의 기본값을 추정해 직접 지정 여부를 판정하지 않으며, 보낼 수 없는 값도 수정할 때까지 표시해요. 캐시 방식과 유지 시간처럼 함께 확인해야 하는 조합은 기존 검증을 유지해요.

입력 오류나 지원 미확인 값에 대한 힌트는 해당 선택 항목 옆에 표시해요.

계열의 옵션 목록을 보여주는 것과 특정 모델이 모든 옵션을 지원한다고 확인하는 것은 달라요. 프로바이더 목록이나 검토 표에서 확인한 값만 확인된 힌트로 표시해요.

모델 선택 목록은 **마지막으로 조회한 프로바이더 목록과 Uimori가 검토한 로컬 힌트**를 합쳐 보여줘요. 동적 목록에 없는 새 모델도 ID를 직접 입력할 수 있어요. 검토 표에서 빠진 모델을 쓰는 저장 프리셋도 저장한 옵션 그대로 불러오고 요청을 보내며, 확인되지 않은 모델과 같이 다뤄요. 예를 들어 캐시 설정이 미지정이면 작성한 캐시 기준점을 보내지 않으므로, 기준점을 계속 쓰려면 캐시 방식을 직접 지정해요.

### Gemini 직접 연결 안전 필터

**모델 프리셋 → 고급 → Gemini 안전 필터**에서 Google AI Studio와 Vertex 직접 연결의 다섯 가지 조정 가능한 범주(괴롭힘·증오 표현·성적 콘텐츠·위험 콘텐츠·Jailbreak)를 각각 선택해요. `모델 기본값`은 해당 범주를 요청에서 생략하며, 모든 범주가 기본값이면 `safety_settings` 자체를 보내지 않아요. 기존 프리셋은 그대로 유지해요. **필터 끄기**(`off`)는 필터 비활성화이며, 구버전 호환용으로 저장된 `BLOCK_NONE`도 Gemini Interactions API 규격에 맞춰 `off`로 전달해요. 그 밖에 높음만·중간 이상·낮음 이상 차단을 선택할 수 있어요. 두 직접 연결 모두 Gemini Interactions API를 사용하지만, 대화 중간의 `system` 블록은 `gemini-4-carbon`·`gemini-4-neon`·`gemini-4-hydrogen`에서 `assistant`와 `user` 사이에 놓인 텍스트 전용 블록일 때만 `system_input`으로 전달하고, 그 밖의 모델·위치·비텍스트 블록은 `user_input`으로 변환해요.

설정은 모델 프리셋에 보관해 본문·번역과 보조·도구 후속 요청에 동일하게 적용해요. 구버전 호환용 `BLOCK_NONE` → `off` 변환 외에는 프로바이더 오류를 그대로 전달하며 임의로 값을 바꾸지 않아요. 모든 모델이 모든 설정을 지원한다고 가정하지 않고, 플랫폼의 변경할 수 없는 보호 장치까지 해제하지는 않아요. Vercel 경유 Gemini 등 직접 연결이 아닌 프로바이더에는 이 옵션을 보내지 않아요.

### Vercel 모델 계열과 추가 프로바이더 옵션 (JSON)

Vercel AI Gateway에서는 표준 옵션을 Chat 요청 필드나 `providerOptions`로 변환해요. Claude effort/thinking은 `anthropic`, GPT verbosity는 `openai`, Gemini thinking level은 `google`·`vertex` 양쪽에 같은 형태로 전달해요. 실제 적용은 라우팅된 프로바이더의 지원을 따라요. 계열이 자동이거나 없는 저장 모델도 명시한 생성 옵션은 누락하지 않아요. 제조사와 실제 라우팅 프로바이더는 다를 수 있으므로 Claude를 Bedrock 등으로 라우팅할 때는 필요에 따라 해당 프로바이더의 추가 옵션을 지정해요. 계열 선택이 프로바이더 라우팅을 강제로 고정하지는 않아요.

**고급 → 추가 프로바이더 옵션 (JSON)**은 Codex와 fixture를 제외한 모든 HTTP 프로바이더에서 라우팅이나 새 API 옵션을 직접 지정하는 선택 기능이에요(최대 100,000자, `authorization`·`api_key`·`secret` 등 민감 인증 키는 차단).
- **Vercel AI Gateway**: 최상위 `providerOptions` 객체에 네임스페이스별로 병합해요. 같은 네임스페이스의 옵션을 직접 적으면 UI에서 만든 값보다 우선해요(예: `anthropic.thinking`을 직접 쓰면 그 객체 전체를 대체하며 임의의 깊은 병합은 하지 않아요).
- **그 외 HTTP 프로바이더**(OpenAI Responses/Chat, Anthropic, Vertex, AI Studio, DeepSeek): 요청 JSON 본문 최상위에 얕은 병합으로 반영하며 프로토콜별 예약 키(`input`, `messages`, `model`, `stream`, `store`, `stream_options`, Vertex `background` 등; `Semantic IR` 요청에서는 OpenAI Responses의 `instructions`, Anthropic의 `system`, Vertex/AI Studio의 `system_instruction`도 추가 예약)는 덮어쓰지 않아요. API 키는 프로바이더의 키 입력란에 등록해요.

모델 계열 선택만으로 아직 구현하지 않은 API 필드·캐시 방식·도구 기능이 추가되지는 않아요. 실제 요청의 성공·모델별 조합·청구 결과는 프로바이더에서 확인해야 해요. 이 경로의 로컬 테스트는 합성 요청 변환과 저장 동작을 검증해요.

### 저장과 실행

모델·프로바이더 편집은 최신 설정 한 벌을 갱신해요. 새 호출은 현재 설정을 읽고 진행 중인 작업과 과거 Run은 자기 snapshot을 유지해요. 내부 revision은 동시 편집 충돌을 확인하기 위한 값이에요. 프로토콜을 바꾸면 모델 설정을 다시 검토·저장해야 해요.

모델 목록은 프로바이더별로 묶고 그룹 안에서 위·아래로 정렬해요. 정렬은 한 요청·한 트랜잭션에서 표시 순서만 변경해요. 모델의 생성 옵션·revision·응답 테스트 결과나 진행 중인 요청은 변경하지 않아요. 검색 중에는 그룹을 펼치고 순서 변경을 잠시 비활성화해요.

입력 컨텍스트 한도와 조회 정리는 [컨텍스트 문서](CONTEXT-LIMITS.md)를 확인해요. 기본 입력 한도 450,000은 로컬 추정 기준이며 출력 토큰 한도와 별개예요.

### 로컬 토크나이저

**고급 → 토크나이저**에서 자동 선택 또는 특정 토크나이저를 지정해요. 자동은 모델 ID에서 계산 방식을 고르고, 모르는 모델은 일반 추정을 사용해요. 수동 선택은 모델 ID·프로바이더·생성 옵션 계열을 바꿔도 유지돼요. 다시 자동을 고르면 다음 실행부터 자동 선택해요.

계산은 서버에서 로컬로만 수행하며 토큰 계산 API를 호출하지 않아요. 앱에 내장된 로컬 토크나이저(OpenAI tiktoken, Gemma 3/4, DeepSeek, GLM, Kimi, Claude 구형 BPE 근사, Grok `o200k_base` 근사)를 처음 사용할 때만 불러와 재사용해요. 선택한 토크나이저가 텍스트를 정확히 세더라도 프로바이더의 메시지 포장·도구·이미지 계산과는 차이가 있으므로, 요청 전 컨텍스트 사용량은 추정치예요. `claude*`는 구형 BPE 근사로, `grok*`는 `o200k_base` 근사로 자동 매핑되며, `gpt-6*`·`gemini-4*`처럼 자동 매핑 패턴에 포함되지 않은 신규 모델 ID는 수동 선택하지 않으면 일반 로컬 근사값을 사용해요. 생성 후에는 프로바이더가 응답으로 보고한 토큰 사용량을 우선해요.

새 실행은 자동으로 선택한 결과까지 snapshot에 고정해요. 프리셋을 바꾸어도 진행 중인 호출은 바뀌지 않으며, 토크나이저 정보가 없는 과거 실행 기록은 기존 계산 방식을 유지해요. 토크나이저는 로컬 계산 설정이므로 프로바이더의 생성 옵션으로 보내지 않아요.

## 캐시 위치·자동 배치·유지 시간

Risu 프롬프트 편집기의 **캐시 기준점** 블록은 그 위치 앞의 메시지를 기준으로 해요. 대상 역할과 메시지 수(1–4)를 선택하며 `지원하면 적용` 정책으로 컴파일해요. [네이티브 번역 프리셋](PROMPT-RUNTIME.md#네이티브-창작-프리셋-nativecreativeprogramv1과-네이티브-번역-프리셋-nativetranslationprogramv1)은 시스템 지침 끝에 기준점을 두고, 작품 참고 자료가 있으면 그 뒤에 기준점을 하나 더 둬요. 미리보기의 `캐시 기준과 지원 제한`에는 프로바이더 변환 결과가 나타나요.

모델의 캐시 설정은 다음과 같아요.

| 설정 | 동작 |
| --- | --- |
| 미지정 | 자동 캐싱 지원이 확인된 Claude·OpenAI Responses 모델의 메인 작문·번역·삽화·도우미 보조 요청에서 자동 캐싱 + 기준점을 기본 적용(유지 시간은 프로바이더 기본값). 그 외 모델·역할은 프롬프트 기준점 또는 프로바이더 기본 동작 |
| 캐시 끄기 | 프롬프트의 필수 기준점까지 명시적으로 억제하고 진단에 남김. Claude는 cache_control 생략, GPT Responses는 explicit 모드와 0개 기준점 |
| 프롬프트 캐시 기준점만 | 작성한 위치만 사용. 기준점이 없으면 캐시를 만들지 않음 |
| 자동 캐싱 + 기준점 | 프로바이더가 최근 캐시 가능한 블록에 자동 기준점 1개를 배치하고, 작성한 기준점도 함께 사용 |

인앱 도우미는 Antigravity 구독 실행기를 사용하므로 모델 프리셋의 캐시 설정 대상이 아니에요.

자동 모드에서는 작성한 기준점이 3개 이하면 자동 기준점 1개를 함께 사용해요. 작성한 기준점이 4개면 모두 보존하고 추가 자동 기준점만 생략하며, 미리보기 진단에 남겨요. 그래서 로어 앞뒤와 과거 사용자 메시지 네 곳을 표시한 프롬프트도 계속 사용할 수 있어요. 자동 모드에서 서로 다른 기준점이 5개 이상이면 전송 전에 거절해요. 미지정·명시 모드의 기존 prefer/require 지원 제한은 유지해요. 캐시 OFF는 사용자의 모델 설정이므로 필수 기준점보다 우선해요.

별도의 작성 프롬프트를 사용하지 않는 HTTP 요청(실행 중 조회 정리·선택 문장 수정 등)의 자동 모드에서는 Claude와 명시 캐시 지원이 확인된 GPT Responses 모델에 도구 정의·공통 지침 뒤의 기준점도 하나 배치해요. 작업 내용이 달라질 때도 동일한 앞부분을 재사용할 수 있어요. 다만 Responses 요청 앞에 사전 완료된 도구 이력이 있으면 그 이력도 기준점 앞에 포함되므로, 호출 ID나 결과가 바뀌면 이 기준점의 재사용이 제한돼요. 이력 순서는 바꾸지 않아요. 미확인 Responses 모델은 기존 자동 동작을 유지해요. 작성 프롬프트가 지정된 요청은 작성한 기준점을 따르고, 미지정·캐시 OFF·기준점만 모드에는 공통 지침 기준점을 추가하지 않아요. Codex의 네이티브 루프는 Codex 자체 캐시 정책을 사용해요.

- **Claude**: 5분(`5m`) 또는 60분(`1h`). 유지 시간을 생략하면 프로바이더 기본 5분이에요. 60분은 캐시 쓰기 비용이 더 높아요. 모든 기준점과 자동 캐시에는 같은 시간을 적용해요.
- **Claude Opus 5.5**: 정확한 모델 ID `claude-opus-5-5`의 캐시 지원을 확인했어요. 캐시 설정을 미지정해도 메인 작문·번역에서는 자동 캐싱 + 기준점을 적용하며, 실시간 실행은 프로바이더 기본 5분, Batch 실행은 배치 대기 시간을 고려해 기본 60분(`1h`) 유지를 적용해요. 다른 유지 시간이나 명시적 기준점만 쓰려면 직접 선택해요. Semantic IR에서는 사용자 입력 뒤 터미널 `system` 배치(`after-user-system`)를 지원해요. Adaptive thinking은 항상 켜지고 기본 effort는 `medium`이며 강제 도구 호출은 지원하지 않아요. 저장된 생성 설정을 자동으로 바꾸지는 않아요.
- **Claude Fable 5.2**: 정확한 모델 ID `claude-fable-5-2`의 캐시 지원을 확인했어요. 캐시 설정을 미지정해도 메인 작문·번역에서는 자동 캐싱 + 기준점을 적용하며, 실시간 실행은 프로바이더 기본 5분, Batch 실행은 배치 대기 시간을 고려해 기본 60분(`1h`) 유지를 적용해요. Semantic IR에서 사용자 입력 뒤 터미널 `system` 배치(`after-user-system`)를 지원해요. Adaptive thinking은 항상 켜지고 기본 effort는 `high`이며 강제 도구 호출은 지원하지 않아요. 이 모델은 thinking 블록보다 앞선 `system`·`tools`·이전 메시지가 달라진 요청을 400으로 거절해요. 한 실행의 도구 왕복에서는 처음 보낸 `system`·`tools`·메시지와 응답 블록을 그대로 다시 보내고 뒤에만 덧붙이며, 지침·도구·입력이 달라진 후속 요청은 전송 전에 거절해요.
- **GPT-5.6 이후 Responses**: 현재 확인한 TTL은 30분(`30m`)뿐이에요. 요청에는 `automatic`을 `prompt_cache_options.mode: "implicit"`로, `explicit`·`disabled`를 `"explicit"`로 변환해 전달하며 기준점은 `prompt_cache_breakpoint`로 보내요.
- **GPT-6.2 · GPT-6.3 Responses**: `gpt-6.2-astra`·`gpt-6.2-sol`·`gpt-6.3-astra`는 최상위 `instructions`를 `input` 뒤에 붙이고 프롬프트 캐싱 대상에서 제외해요. 그래서 모델 ID가 `gpt-6.2`·`gpt-6.3` 또는 `gpt-6.2-…`·`gpt-6.3-…` 형태이면(`provider/` 접두사가 붙은 ID 포함) 안정 공통 지침은 `input`의 첫 `developer` 메시지로 보내고, Semantic IR 요청에서는 휘발성 Zone 5b `turnDirectives`만 최상위 `instructions`로 분리해 프리픽스 캐시를 지켜요(비-Semantic 요청이거나 `turnInstructions`가 없을 때는 최상위 `instructions`를 생략해요). 캐시 기준점과 `prompt_cache_options`의 위치는 그대로이고, 이전 모델의 요청 형식도 바뀌지 않아요. `gpt-6.3-astra`·`gpt-6.2-astra`·`gpt-6.2-sol`과 `gpt-6-astra`는 추론 강도 `none`을 거절해요.
- TTL을 명시하려면 명시/자동 모드를 선택해요. 캐시 OFF 또는 모드 미지정에 TTL만 남은 조합은 수정 전 저장하지 않아요.
- **Gemini**: 기존 암묵적 캐시는 프로바이더가 처리해요. Gemini 4 Carbon·Neon·Hydrogen·Argon(`gemini-4-argon`)은 `cachedContents` 명시적 캐시를 지원하지 않아요. 암묵적 캐시는 Carbon과 Hydrogen의 경우 약 4,096토큰 이상의 공통 접두부에서 적용될 수 있어요(적중 보장 아님). Carbon의 사고 강도는 `LOW`/`MEDIUM`/`HIGH`(기본 `MEDIUM`), Neon과 Hydrogen은 `LOW`/`MEDIUM`/`HIGH`/`XHIGH`(기본 `HIGH`)예요. Gemini 4 Carbon·Neon·Hydrogen·Argon 모두 모델이 무시하는 temperature·top_p는 보내지 않고, 거절되는 `MINIMAL` 사고 강도는 전송 전에 막으며, 직접 REST 스트리밍 요청의 출력은 65,536토큰 이내로 제한해요. 긴 출력의 `continuation_token` 자동 재호출은 아직 지원하지 않아요. 이번 앱에는 `cachedContents` 생성·갱신·삭제 기능이나 프로젝트 전체 암묵적 캐시 제어가 없으므로 OFF·TTL 선택을 제공하지 않아요. Chat/Vercel/호환 프로바이더에도 캐시 지원을 추정하지 않아요.

캐시 포인트는 API 요청상의 경계예요. 최소 길이, 같은 prefix, 유지 시간, 프로바이더 가용성 등의 조건에 따라 실제 재사용 여부가 달라져요. 입력 컨텍스트 크기를 줄이는 기능은 아니며, 재사용된 부분의 처리 비용과 지연을 줄일 수 있어요. 재사용되지 않으면 캐시 쓰기 비용 때문에 오히려 더 비쌀 수 있어요. Inspector는 프로바이더가 보고한 읽기/쓰기 토큰과 Claude의 5분/60분 쓰기 항목을 표시해요. 누락된 usage는 `미확인`이고 설정값에서 hit·절감액을 계산하지 않아요.

유미 프로바이더에서는 메시지 경계의 캐시 표시, TTL의 명시 전달, 연속 대화의 reasoning 보존 원리를 참고했어요. 코드 복사나 모델별 이름 추정·임의 body 병합은 하지 않았어요. 자동 배치는 프로바이더의 공식 자동 캐싱 계약을 사용해요.

## 응답 테스트

저장한 모델 카드 메뉴의 **응답 테스트**는 실제 요청을 한 번 보내요.

요청 문구는 **Reply with OK to confirm this connection.**예요. 프리셋에 저장한 생성 옵션을 그대로 보내되 출력 한도 256토큰, 25초 제한, 도구 없음, 재시도 없음으로 실행해요. 캐시 모드를 지원하는 프로토콜에서는 캐시를 끄고, Service Tier와 사고 강도는 프리셋 값을 유지해요. 그래서 테스트 결과는 그 프리셋 옵션에 대한 프로바이더의 판정이에요. 채팅·작품·프롬프트 자료는 보내지 않아요.

서버의 테스트 기록에는 실제 텍스트(최대 2,000자), 상태·오류·지연·토큰 usage가 저장되고, 일반 모델 카드 화면에는 상태와 오류·거절 요약을 간결하게 표시해요. 프로바이더가 요청을 거절하면 거절된 옵션 이름과 프로바이더 코드를 함께 표시해요. 응답이 일부만 왔거나 시간 초과인 경우 완료와 구분해요.

서버는 전송 전에 별도 로컬 진단을 기록해요. 같은 idempotency key는 재전송하지 않고, 같은 모델의 동시 테스트는 하나로 제한해요. 재시작으로 미완료된 테스트는 interrupted로 끝내며 자동 재생하지 않아요. `provider_connection_tests`는 개별 자료·채팅의 휴대용 백업에서 제외하고 전체 SQLite 백업에는 포함해요.

## 저장·실행 경계

모델 revision은 생성 옵션을 보관해요. Run/job snapshot은 이를 고정하며, 본문·번역·컨텍스트 요약·선택 문장 수정·카드 스크립트 보조 등의 모델 호출은 공통 추출기로 같은 필드를 전달해요. 호출 시 현재 프로바이더의 활성 상태와 인증을 확인해요.

## 공식 근거

- [Google 명칭](https://docs.cloud.google.com/gemini-enterprise-agent-platform/vertex-ai-name-changes), [Gemini 4 Neon (Vertex)](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-neon), [Gemini 4 Neon (AI Studio)](https://aistudio.google.com/docs/models/gemini-4-neon), [Gemini 4 Carbon (Vertex)](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-carbon), [Gemini 4 Carbon (AI Studio)](https://aistudio.google.com/docs/whats-new-gemini-4-carbon), [Gemini 4 Hydrogen (Vertex)](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-hydrogen), [Gemini 4 Hydrogen (AI Studio)](https://aistudio.google.com/docs/models/gemini-4-hydrogen)
- [OpenAI GPT-6.2](https://developers.openai.com/api/docs/guides/latest-model), [GPT-5.6](https://developers.openai.com/api/docs/guides/latest-model/gpt-5.6), [Reasoning](https://developers.openai.com/api/docs/guides/reasoning), [Flex](https://developers.openai.com/api/docs/guides/flex-processing), [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Claude Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2), [Prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks), [Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/whats-new-opus-5-5), [Effort](https://platform.claude.com/docs/en/build-with-claude/effort), [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [DeepSeek 모델과 요금](https://api-docs.deepseek.com/quick_start/pricing/), [Chat Completion](https://api-docs.deepseek.com/api/create-chat-completion/)

Vercel 요청 변환 참고: [Chat 확장 옵션](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/advanced), [Claude 사고 옵션](https://vercel.com/docs/ai-gateway/models-and-providers/reasoning/anthropic), [Gemini/Vertex 사고 옵션](https://vercel.com/docs/ai-gateway/models-and-providers/reasoning/google).
