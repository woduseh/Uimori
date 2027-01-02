# 도우미 도구

네이티브 작품의 집필 방식과 서술권은 창작 프리셋의 `/program/defaultPolicy`에서 정해요. 작품에서 유지할 구도·시점·형식·인식 경계 등만 `/work/policy`에 지정하세요. 예를 들어 `resource_patch`로 `/work/policy/context/epistemicMode`를 `strict`로 설정하면 다른 값은 그대로 프롬프트를 따라요. 예전 `/work/defaultPolicy`와 `/work/policyInheritance`도 저장·수정 시 변환하며, 옛 모드·서술권 지정은 적용하지 않아요.

도우미는 Antigravity(ACP)에서 15개 도구(공통 도구 13개 + Antigravity 전용 `image_studio`·`script_run`)로 채팅과 서재 자료를 조회·수정해요. 삭제는 항상 확인하고, 유료 생성은 **설정 → 에이전트와 구독 → 유료 생성 전에 확인**을 켰을 때 승인 카드를 보여줘요. [도우미 작업과 대화](USAGE.md#도우미-작업과-대화)

## 도우미가 할 수 있는 일

- **원고와 서재 자료 부분 조회·검색**: 봇·페르소나·모듈·프롬프트 프리셋의 전체 본문을 무리하게 불러오지 않고 `db_query`(`agent_resources`)로 대상을 찾고 `resource_read`로 필요한 필드와 구간만 읽어요.
- **읽기 전용 SQL 집계**: `db_query`(18개 작가용 읽기 전용 뷰: 비활성 장면 갈림길 `active_branch`·`parent_revision`을 포함하는 `agent_messages`, 비밀·인식·원장·턴 프레임·장면 체크포인트를 아우르는 `agent_narrative_*` / `agent_turn_frames` / `agent_scene_checkpoints` 등)로 작품·대화 트리·서사 그래프·원장·체크포인트·모델 사용량 통계를 직접 조회·집계할 수 있어요.
- **저장된 장면 편집·장면 트리(DAG) 분기 제어·다장면 집필**: 현재 채팅의 저장된 장면(활성 갈래 또는 `includeBranches: true` 전체 분기 트리)에서 문구를 검색(`story_edit` `search`)하고, 단일·복수 장면을 수정(`patch`, `patch_many`, 비활성 분기 장면 포함)하거나 유료 모델 호출 없이 새 장면을 직접 추가해요(`append`, 다장면 일괄 추가 `append_many` 최대 128개, 중간 장면 끼워넣기 `insert_between`, 장면 분할 `split`, 대안 판본 비교·채택 `takes`·`take_adopt`, 장면 트리 조회 `branch_tree`, 갈래 전환 `branch_switch`, 되감기 `rewind`, 확인 게이트 기반 장면 병합 `merge`·장면 삭제 `delete`). 원문과 번역문을 동시에 갱신하거나 이전 원문 버전으로 복원(`restore`)할 수 있으며, 일괄 치환 `bulk_replace_preview`·`bulk_replace_apply`(`protectMarkup` 지원)도 제공해요.
- **컨텍스트 노트·서사 원장·작품 상태·$0 시야 점검**: `context_notes`의 `ledger_read`/`ledger_write`/`writeback_undo`(집필 모델 자동 Writeback 1클릭 되돌리기)/`frame_update`로 서사 원장과 연출을 다뤄요.
  - `ledger_read`에서 한 장면의 사건만 보려면 `sourceId`를, 해당 장면까지 갈림길을 누적 재생하려면 `atSourceId`를 사용해요.
  - `frame_update`에서는 `direction.timeAnchor`와 `direction.revealAuthorizations`로 다음 집필 한 번의 회상 기준과 비밀 공개 허용을 지정해요(장면별 컨텍스트 제외·포함은 `story_edit` `context_toggle`의 `sceneEnabled`로 일원화되며, 구 `defaults.sceneOverrides` 전달 시에도 호환을 위해 `scene_context.scene_enabled = 0`으로 반영해요).
  - 작품 설정 조회(`work_controls_read`), 작품 상태 조회·무과금 변경(`work_state_read`·`work_state_apply`), 인물 시야 점검(`narrative_eyes`)에서는 `sourceId`로 비활성 갈림길까지 지정할 수 있어요. 생략하면 현재 장면, `null`이면 첫 장면 전의 루트를 가리켜요. 기존 별칭 `atSourceId`도 쓸 수 있지만 두 값이 다르면 `INVALID_ARGUMENTS` 오류가 나요. `narrative_eyes`는 엔티티 ID·슬러그·이름·별칭으로 인물을 찾고, `work_controls_update`는 작품 설정의 부분 병합을 지원해요.
  - 기존 채팅의 갈림길별 사용자 메모 조회·수정·사용 중단용 `read`(`atSourceId` 지원)/`notes_write`는 `v2.0` 제거 예정(`@deprecated`)으로 `1.x` 호환만 유지해요.
- **작품과 서사 그래프 저장**은 `resource_save`(`action: "save"`, `kind: "content"`)로 처리해요. 작품 본문(`model.work`)과 커스텀 뷰(`work.views`), 인물·관계·말투·비밀을 한 번에 저장할 수 있어요. 그래프는 `narrativeGraph` 또는 `model` 안의 `entities`·`relations`·`voiceSeeds`·`epistemics`로 보내요. 슬러그로 연결할 수 있고 `kind`와 `channel`에는 직접 정한 소문자 슬러그도 쓸 수 있어요.
  - 그래프 전체나 일부 섹션을 생략하면 기존 값이 그대로 유지되고, **보낸 섹션만 교체**돼요. 특정 섹션을 비우려면 해당 섹션에 빈 배열(`[]`)을 명시하세요. 세부 항목 단위 편집은 `resource_patch`를 쓸 수 있어요.
  - 인물이나 비밀을 지워 채팅에서 취소된 다음 집필의 비밀 공개 허용은 작품을 되돌려도 복원되지 않아요.
- **부분 편집**에는 `resource_read`와 `resource_patch`를 써요. 예를 들어 `/entities/<slug>`·`/relations/<id>`·`/voiceSeeds/<id>`·`/epistemics/<slug>`는 그래프, `/openings/<id>`·`/documents/<id>`·`/views/<tag>`·`/scripts/modules/<id>`·`/presentation/css`는 작품 경로예요. 페르소나와 모듈에서도 `/documents/<id>`·`/images/<id>`·`/appearanceProfiles/<id>` 같은 단축 경로를 지원해요. `dryRun: true`로 변경을 미리 검증할 수 있어요.
  - 여러 자료를 한 번에 다룰 때는 `items`에 1~64개를 담아요. `resource_read`는 항목별로 결과나 오류를 돌려줘요. 응답 크기 때문에 `nextIndex`에 숫자가 오면 그 위치부터 남은 항목을 다시 요청하세요. `resource_patch`는 같은 자료의 변경을 한 항목에 모아야 하고, 하나라도 실패하면 전체를 저장하지 않아요.
- **에셋**은 [파일 등록과 교체](#에셋-등록과-교체)에서 파일을 보낼 방법을 고르세요. 기존 항목의 순서나 설명은 `resource_patch`로 바꿀 수 있어요.
- **되돌리기**는 `resource_save`의 `undo`로 본문과 그래프를 함께 최대 25단계까지 복원해요. 여러 수정을 하나의 `resource_patch` 호출로 묶으면 한 번에 되돌릴 수 있어요.
- **설정·진단과 작업 제어**: 역할별 모델(`global.auxiliaryModel` 포함; 기존 `global.titleModel`·`global.contextModel`·`global.scriptModel`은 `v2.0` 제거 예정 호환 별칭)과 프롬프트, 자동 번역과 번역 결과 언어, 새 채팅 기본값(거절 뒤 자동 다시 생성, 채팅 제목 자동 생성 `newChat.autoTitle`, 자동 제목 언어 `newChat.titleLanguage`, `newChat.botAssets`, 로어 컨텍스트 포함), 채팅별 모델·프롬프트 고정, 호출 한도·`chat.botAssets`·이야기 UI 설정을 확인·변경하고(`settings_manage` `read`/`update`, 여러 설정을 한 번에 저장하거나 하나도 저장하지 않음), 서재 자료·프롬프트·테마·삽화 프리셋·이미지 목록을 확인해요(`resource_read` `action: "list"`, `kind: "content" | "prompt-preset" | "theme" | "illustration-preset" | "image"`). 실행 중이거나 완료된 작업의 상태를 진단하고(`task_control` `inspect`), 취소(`cancel`)하거나 재시도(`retry`)하며, 날짜별 사용량을 집계해요(`settings_manage` `usage_read`, 기본 최근 30일 KST·`groupBy` 지원).
  - 선택 문장 AI 수정은 읽기 화면에서 종료됐어요. 이전 모델 지정은 `settings_manage`의 `read`에서 `global.models.selectionRevision`과 채팅별 `chat.effective.models.selectionRevision`으로 확인하고, `update`에서 `global.selectionRevisionModel`을 `null`로 설정해 해제할 수 있어요. 인앱 도우미의 ACP 대화 모델은 별도로 선택해요.
  - `settings_manage`에서 `chatId`와 `action: "read"`를 보내면 `chat.botAssets`는 이 채팅에 지정한 값이고 `chat.effective.botAssets`는 실제 적용값이에요. `chat.botAssets`가 `null`이면 `newChat.botAssets`를 따라요. `action: "update"`에서 `setting: "chat.botAssets"`와 함께 `value: true` 또는 `false`를 보내 고정하고, `value: null`로 고정을 해제해요.
- **다음 요청 미리보기와 장면별 로어 확인**: 실제로 보내지 않고 다음 집필 요청을 조립해서, 쓰일 모델·프롬프트·페르소나, 예상 입력 토큰과 한도, 들어갈 로어, 빠진 프롬프트 블록과 이유, 조립된 메시지 본문을 보여줘요(`chat_manage` `preview`). 같은 다음 요청의 Semantic IR 구간별 토큰·캐시 앵커·프로토콜 배치 진단·설정 반영 영수증(`deliveryReceipt`)·이전 턴 대비 변경점과 프리픽스 분기(`prefixDiff`)는 `task_control` `preview`로 바로 조회할 수 있어요. 이미 저장된 장면을 쓸 때 작가 모델이 실제로 받은 로어 항목도 확인해요(`story_edit` `lore`). "왜 이 설정을 무시했지?" 같은 질문에 추측 대신 근거로 답할 수 있어요.
- **다음 장면 요청과 번역 요청**: 사용자가 장면을 써 달라고 하면 입력창에서 보낸 것과 같은 방식으로 다음 장면을 요청하고(`task_control` `scene_request`: 선택적 인라인 1회성 `turnDirection`·회상 `readScope` 전달 및 `expectedHeadRevision`/`expectedSettingsRevision` 자동 채움 지원), 번역이나 재번역을 요청해요(`task_control` `scene_translate`). 둘 다 유료 모델 호출이라 명시적으로 요청했을 때만 실행해요. 작업을 예약만 하고 끝날 때까지 기다리지 않으며, 결과는 채팅과 읽기 화면에 나타나요. 이미 진행 중인 요청이 있으면 새로 보내지 않아요.
- **채팅 변수 확인·수정**: `{{getvar::이름}}`이나 스크립트가 쓰는 Risu 변수의 현재 값, 봇·페르소나·모듈·프롬프트 프리셋의 기본값, 이 채팅에서 바꾼 값인지를 보여주고(`context_notes` `variables_read`), 요청한 변수만 바꾸거나 기본값으로 되돌려요(`variables_update`). 채팅의 요청이 대기 중이거나 실행 중일 때는 바꾸지 않아요.
- **채팅 설정 정리**: 창작 옵션을 이 채팅의 고정값으로 저장하거나 일부 옵션만 고정·해제하고(`settings_manage` `options_fix`), 장면에 이름을 붙이고(`story_edit` `title`), 저장된 모델의 온도·최대 출력·추론 수준·프롬프트 캐시(`cacheMode`/`cacheTtl`, `cacheMode`를 끄거나 비우면 미지정 `cacheTtl` 자동 해제) 같은 생성 설정을 바꿔요(`settings_manage` `model_parameters_read`/`model_parameters_update`). 모델 생성 설정은 그 모델을 쓰는 모든 채팅에 적용되고, 연결 정보·자격 증명·단가는 그대로 둬요.
- **모델 등록과 삭제**: 이미 있는 연결에 새 모델을 등록하고(`settings_manage` `model_register`), 쓰지 않는 모델을 지워요(`model_delete`). 전역 역할, 채팅 고정 `mainModel`, 또는 삽화 설정 모델(`codex.model`, `illustrationPromptModel`, `storyboardFallbackModel`)로 지정된 모델은 지우지 않고 어디서 쓰는지 알려 줘요(반면 본문·번역·삽화 거절 시 대체 모델 `refusalFallbackModel` 지정은 모델 삭제 시 자동으로 해제돼요). 연결, 자격 증명, 엔드포인트는 설정 화면에서만 바꿀 수 있어요.
- **채팅 구성과 정리**: 채팅에 첨부한 페르소나와 모듈, 로어 컨텍스트, 작가 노트를 확인하고 바꿔요(`chat_manage` `profile_read`/`profile_update`). 장면을 작가 모델에게서 숨기거나 그 장면의 요청문을 끄고 고치고(`story_edit` `context_toggle`), 책갈피를 추가·수정·삭제하고(`chat_manage` `bookmark`), 봇별 채팅 순서·고정과 새 채팅의 기본 페르소나를 정리해요(`chat_manage` `organize`). 서재 폴더와 삽화 프리셋 폴더(`illustration-preset`)를 만들고 이름·순서를 바꾸거나 없애고 항목을 옮겨요(`resource_save` `organize`). 폴더를 없애면 안의 항목은 미분류로 옮겨지고 지워지지 않아요.
- **새 채팅 만들기와 채팅 삭제**: 새 채팅 화면처럼 봇을 골라 새 채팅을 만들어요(`chat_manage` `create`). 페르소나를 정하지 않으면 봇의 기본 페르소나로, 첫 메시지를 정하지 않으면 봇의 첫 메시지로 시작하고, 첫 메시지 없이 빈 채팅으로 만들 수도 있어요. 이름을 정하지 않으면 봇 이름으로 만들고 이야기가 시작되면 제목 모델이 이름을 다시 붙여요. 만든 채팅으로 화면을 자동으로 옮기지는 않아요. 채팅 목록에서 새로 만든 채팅을 열어 이어갈 수 있어요. 채팅 삭제(`chat_manage` `delete`)는 채팅 목록의 삭제와 같아서 되돌릴 수 없으므로 확인 카드로 물어요. 이 대화가 속한 채팅은 대화와 진행 중인 작업까지 지워지므로 도우미가 지우지 않아요.
- **옵션 프리셋**: 창작·번역 프롬프트의 옵션 프리셋을 보고(`settings_manage` `combinations_list`), 지금 값이나 정한 값을 새 프리셋으로 저장하고(`combination_save`), 이름과 값을 고치고(`combination_update`), 프롬프트 설정의 기본값으로 적용하고(`combination_apply`), 지워요(`combination_delete`, 확인 카드). 한 채팅에만 적용할 때는 입력창 메뉴처럼 그 값을 채팅 고정값으로 저장해요(`options_fix`).
- **Risu 및 네이티브 자료 코드 확인**: 레거시 Risu 봇·페르소나·모듈·프롬프트 프리셋의 CBS, Lua 트리거, 구조화 트리거, 정규식, 로어 키를 실행하지 않고 검사하며, 네이티브 페르소나(`native-persona-v1`), 네이티브 모듈(`native-module-v1`), 네이티브 창작·번역 프리셋도 오류 없이 점검할 수 있어요(`code_check` `diagnose`). 네이티브 작품에서는 QuickJS-NG 스크립트(Erasable TypeScript 제거·구문·표준 훅 export·`views`와 `renderView` 정합성, 하위 디렉터리 모듈 `lib/main.js` 등도 `resource_read`·`resource_patch` 호환 RFC 6901 JSON Pointer `lib~1main.js`로 정규화)를 진단하고(`diagnose`), 오프닝(`openingId`/`greeting`)이나 커스텀 뷰(`viewTag`)의 실제 렌더링 결과를 미리 볼 수 있어요(`preview`). 문법 오류, 없는 이미지 이름, 컴파일되지 않는 정규식, Uimori가 지원하지 않거나 무시하는 로어 지시문·Lua 함수·트리거 효과·프리셋 블록을 필드 경로와 줄·칸 위치로 알려 주고, 첫 메시지를 저장 전 수정안이나 다른 토글 값으로 렌더링해 볼 수 있어요(`preview`). 이 확인은 아무것도 저장하지 않고 모델도 부르지 않아요. 도우미는 [Risu Lua 트리거 API](RISU-LUA-API.md), [실행 순서](RISU-RUNTIME-INTEROP.md), [프리셋 필드](RISU-PRESET-FIELDS.md), [네이티브 작품 스크립트 엔진](NATIVE-WORK-SCRIPTS.md)과 CBS 함수 목록(`CBS-REFERENCE`)을 읽고 Uimori가 지원하는 범위 안에서 코드를 고쳐요.
- **앱 사용 설명서와 스킬 읽기**: 도우미는 Uimori의 사용 설명서(`docs/*.md`와 합성 가이드 `STORY-UI-REFERENCE`·`CBS-REFERENCE`)를 찾아 읽을 수 있어요(`guide_read`, 전체 검색·문서 읽기뿐 아니라 `name`과 `query`를 함께 넘겨 특정 문서 안의 섹션만 검색 가능). 또한 MCP 서버는 현재 앱·DB 스키마 버전과 지원 포맷 버전 범위, Work Script `hostApi`(`"host-v1"`) 메타데이터를 담은 읽기 전용 `uimori://capabilities` JSON 리소스와 `docs/skills/`의 5개 도메인 스킬(`uimori-character-cards`, `uimori-lorebooks`, `uimori-native-works`, `uimori-prompt-presets`, `uimori-risu-scripting`)을 `skill://<name>/SKILL.md` 리소스로 함께 제공해요. 기능이 있는지, 어디에 있는지, 앱이 스스로 하는 동작이 무엇인지 물으면 설명서를 확인하고 답해요.
- **이야기 UI 블록**: `<story-ui>` 블록은 관대하게 파싱되어 저장되며, `{{img::이름}}`이 들어 있는 블록은 장면 이미지 해시로 고정돼요(`guide_read` `name: "STORY-UI-REFERENCE"`로 본문 모델용 참고문을 읽을 수 있어요). 도우미 답변 안에서도 `<story-ui>` 블록을 렌더링할 수 있으며, 답변 속 화면은 읽기 전용이라 버튼 선택을 보내지 않고 카드 그림(`{{img::이름}}`)은 나오지 않아요. 답변을 복사하면 원문 편집에 붙여 넣을 수 있는 `<story-ui>` 원형이 복사돼요.
- **실시간 웹 검색과 모델 단가 갱신**: 실행기의 웹 검색 기능으로 최신 정보를 찾고 출처 링크를 제공해요. 모델과 판단 프로바이더의 토큰 단가도 조회(`model_pricing_read`, 미가격·부분합 요약 `unpricedSummary` 포함)하고 갱신해요(`settings_manage` `model_pricing_update`). 단가는 사용자가 알려 주거나 도우미가 직접 읽은 공식 출처에서만 가져오고, 바뀐 단가는 앞으로의 호출에만 적용돼요. 가격이 없을 때 실행돼 비용이 미확인으로 남은 지난 호출에는 요청하면 지금 가격을 적용해 추정 비용을 채울 수 있어요. `from`·`to` 날짜 범위와 `executionMode`를 지정하거나 빠진 단가 목록(`missingRateFields`)을 확인할 수 있어요. 부분합 재추정은 `includePartial: true`, 오입력 단가 정정용 완전 추정 재계산은 `reestimate: true`를 사용해요. 판단 호출도 같은 판단 프로바이더·모델의 단가로 채우며(`executionMode`·`reestimate` 제외), 프로바이더가 비용을 보고한 호출은 항상 그대로 두고 이미 완전 추정된 호출도 `reestimate: true`를 명시하지 않으면 바꾸지 않아요.
  - 단가와 과거 기록을 모두 그대로 두고 미리 보려면 `model_pricing_backfill`에 `dryRun: true`를 보내요. `model_pricing_update`에 `backfill: true`와 `dryRun: true`를 함께 보내면 **새 단가는 저장**하고, 지난 호출의 추정 비용만 미리 보여 줘요.
- **콘텐츠 이미지와 삽화 도구**: 서재에 저장된 콘텐츠 이미지와 CHARX 에셋, 삽화 프리셋 대표 썸네일을 조회하고(`resource_read` `kind: "image"` `action: "list"|"read"`, 프리셋 썸네일은 `presetId`), 외형 프로필(`illustration_manage` `profiles_read`/`profiles_save`)과 삽화 컷 생성·재렌더링·배치(`cuts_list`/`cut_read`/`cuts_place`/`cut_redraw`/`cut_revise`/`cut_delete`, `generate`)를 제어해요. 전역, 봇, 채팅별로 쓸 삽화 프리셋을 고르고(`settings_manage` `illustration_preset_select`), 프리셋의 대표 스타일 썸네일을 콘텐츠 이미지/초상화·장면 삽화 컷·레퍼런스·기존 해시·`base64` 업로드로 지정하거나 해제할 수 있어요(`settings_manage` `illustration_preset_preview`).
- **나노바나나(Nano Banana) 이미지 스튜디오 (`image_studio`, Antigravity 전용)**: Antigravity 도우미는 `invoke_subagent(TypeName="image-generator")`로 새 이미지를 생성·편집하고, Antigravity 전용 `image_studio` 도구로 Uimori 이미지 슬롯과 연결해요.
  - `stage`: 기존 봇·패키지 이미지(`package-image`), 장면 삽화 컷(`illustration-cut`), 삽화 레퍼런스(`illustration-reference`), 서재 폴더 표지(`folder-cover`), 삽화 프리셋 대표 이미지(`illustration-preset-preview`)를 현재 세션의 에어락 파일 경로로 내보내 편집 참고 이미지로 전달해요.
  - `preview`: 생성·편집한 이미지를 별도 슬롯에 저장하지 않고 도우미 대화에 인라인으로 미리 보여줘요.
  - `save`: 완성된 이미지를 봇·패키지 이미지(초상화 지정 및 의미 있는 새 슬러그 `imageId` 생성 가능), 채팅 삽화 레퍼런스, 장면 삽화 컷(신규 등록 또는 같은 장면 비활성 `render` 잡 `replaceJobId` 교체, `expectedSourceHash` 필수), 서재 폴더 표지, 삽화 프리셋 대표 이미지(`illustration-preset-preview`), 사용자 테마 에셋(`theme-asset`, `themeId`·`assetName` 지정 가능)에 등록하거나 교체해요(`expectedRevision`은 모두 선택 인수). 외부 `/api/mcp`에는 노출되지 않아요.
- **세션 격리 스크립트 실행 (`script_run`, Antigravity 전용)**: 대용량 도구 출력(`.system_generated/steps/*/output.txt`) 파싱·문단/번역 대조·정규식 검사·통계 계산·세션 `scratch/` 정리를 호스트 셸 없이 안전하게 수행하는 Node.js 권한 샌드박스(`--permission`) 도구예요. 현재 세션의 `brain/<sessionId>`·`staged-images/<sessionId>`·Uimori MCP 스키마는 읽기 전용으로, `brain/<sessionId>/scratch`는 읽기·쓰기로 열리며, 네트워크·자식 프로세스·워커·호스트 파일·시크릿 환경변수는 런타임 수준에서 차단돼요. 외부 `/api/mcp`에는 노출되지 않아요.

## 에셋 등록과 교체

`resource_save`의 `action: "asset_upload_batch"`에 `items` 1~64개를 보내요(단건도 1개 항목으로 전달). 일괄 등록은 한 트랜잭션으로 처리하며, 같은 자료에 첨부하는 파일은 한 번의 저장으로 묶어요.

**파일마다 아래 입력을 하나만 보내세요.**

| 입력 | 사용 조건 |
| --- | --- |
| `filePath` | **우이모리 서버**에서 읽을 수 있는 일반 파일 경로예요. Docker에서는 컨테이너 안의 경로를 써요. [파일 조건](HELPER-ATTACHMENTS.md#서재-이미지-조회와-보안) |
| `uploadId` | 우이모리에 로그인한 클라이언트가 `POST /api/uploads`에 `application/octet-stream`으로 파일을 먼저 전송하고, 응답의 `uploadId`를 사용해요. 등록이 성공하면 임시 파일을 정리해요. |
| `base64` | 파일 바이트를 Base64 문자열이나 `data:…;base64,…` 형태로 직접 전달해요. |

[우이베니](https://github.com/woduseh/Uibeni/blob/main/README.ko.md)로 내보낸 `items[].abs_path`는 그 경로에서 서버도 파일을 읽을 수 있을 때만 `filePath`로 써요. PC에만 있는 이미지를 원격 서버로 보낼 때는 `uploadId`나 `base64`를 사용하세요.

- 콘텐츠 이미지에는 `assetKind: "work-image"`와 `contentId`를 보내요. 기존 이미지를 교체하려면 같은 `assetId`를 사용해요. 네이티브 작품의 오디오(`work-audio`)는 `themeId`로 BGM 테마에 연결할 수 있고, 내장 글꼴은 `work-font`로 지정해요.
- 테마 자료에는 `assetKind: "theme-asset"`, `themeId`, `assetName`을 써요. 작업실 공통 글꼴은 `settings_manage`(`action: "presentation_save"`, `kind: "font"`, `base64` 또는 `uploadId`)로 등록해요.
- 파일 삭제에는 `asset_delete`, 이미지 이름과 용도 변경에는 `image_metadata`를 사용해요. 네이티브 작품·페르소나·모듈의 `newImageId`는 연결된 참조도 함께 바꿔요. `resource_patch`에서는 파일 ID를 보존하며 순서를 바꾸거나 `/images/<id>/description`, `/fonts/<id>/family`, `/audio/tracks/<id>/volume`, `/audio/themes` 등의 메타데이터를 편집해요.

## 안전장치와 확인

- `asset_delete`의 `pruneUnused: true`는 스크립트에 직접 적힌 오디오 ID와 효과음 속성을 보존해요. 동적으로 구성한 호출을 감지하면 오디오 정리를 건너뛰고 `audioPruneSkipped: "dynamic-script-references"`를 반환해요. 복잡한 별칭이나 간접 호출은 판별하기 어려우므로 이런 작품은 정리 전에 참조를 확인해 주세요.

- **확인이 필요한 작업**: 되돌릴 수 없는 삭제(서재 자료, 작품·테마 에셋 삭제 `resource_save(asset_delete)`, 장면 삭제 `story_edit(delete)`, 장면 병합 `story_edit(merge)`, 채팅, 옵션 프리셋, 서사 그래프 `entity_manage` 5종 삭제, 원장 삭제 `ledger_write(ledgerOp: "delete")`, 삽화 컷, 글꼴, 팔레트, 모델)는 ACP `session/request_permission` 실시간 승인 카드로 물어보고 **허용**했을 때만 실행해요. 여러 자료를 한꺼번에 고치는 비파괴 쓰기 작업은 확인 없이 바로 실행해요. **설정 → 에이전트와 구독**의 **유료 생성 전에 확인**을 켜면 다음 장면 요청, 번역 요청, 삽화 생성·다시 그리기·수정, 작업 다시 시도(총 6종) 같은 유료 호출도 실시간 승인 카드로 묻고, 끄면 바로 실행해요. **거절**하면 해당 도구 호출이 즉시 취소되고 거절 카드가 남아요.
- **검토와 저장 구분**: 검토·추천·초안 제안 요청에는 대화로 안내하고, 편집·저장 요청에 맞춰 저장 도구를 실행해요.
- **일반 편집의 수정 번호는 선택 사항이에요.** `resource_save`, `resource_patch`, `entity_manage`, `settings_manage`, `chat_manage`, `illustration_manage`, `context_notes`, `image_studio`에서 `expectedRevision`을 생략하면 별도 조회 없이 최신 저장본에 적용해요. 특정 버전을 기준으로 편집할 때만 수정 번호를 보내세요. 값이 다르면 저장하지 않고 409를 반환해요. 서사 그래프는 소유 작품의 `contentRevision`, 폴더 정리는 해당 목록의 `revision`, 테마와 팔레트 선택은 `preferences.revision`을 사용해요. `settings_manage`의 `updates[]`에서 같은 설정 그룹은 일괄 저장 전의 수정 번호를 공유해요. 채팅 프로필은 `expectedProfileRevision`으로도 검사할 수 있어요.
- **원고와 분기 보호**는 기존 규칙을 따라요. 장면 제목의 `expectedTitle`은 선택 사항이에요. 본문·번역 편집은 해당 작업의 수정 번호와 `expectedSourceHash`·`expectedTextHash` 검사를 따르고, `frame_update`에는 `expectedHeadRevision`과 `expectedFrameRevision`을 지정할 수 있어요. 단, 삽화 컷 삭제(`illustration_manage` `cut_delete`)와 컷 수정(`cut_revise`)은 `expectedLatestJobId`·`expectedSourceHash`·`expectedPresentationRevision`을, 다시 그리기(`cut_redraw`)는 `expectedSourceHash`·`expectedPresentationRevision`을, 생성(`generate`)은 `moments[].expectedSourceHash`를 필수로 검사해요.
- **미저장 편집기 초안 보호**: 기기 편집기에 아직 저장되지 않은 초안이 열려 있는 자료도 도우미가 고칠 수 있어요. 도우미가 고치는 것은 저장본이고 초안은 편집기에 그대로 남아요. 편집기는 저장본이 바뀌었다고 알리고, 그 상태로 저장하면 덮어쓰지 않고 바뀐 저장본을 먼저 보여 줘요. 초안을 먼저 저장한 뒤 도우미가 이전 `expectedRevision`을 명시해 저장하면 충돌(`409 REVISION_CONFLICT`)로 거절돼 새 저장본을 다시 읽어요. [저장하지 않은 입력이 있을 때](EDITING.md#편집기에서-도우미에게-묻기)
- **편집 중인 위치**: 편집기에서 도우미를 부르면 지금 보는 영역·항목·칸(`section`/`item`/`field` 및 `editorPath`) 메타데이터가 요청 문맥에 함께 전달돼 도우미가 위치를 찾는 단계를 건너뛰고, 선택한 글은 화면의 추천 질문 칩 생성에 활용돼요. 이 위치는 참고 정보일 뿐 도우미가 고칠 수 있는 범위를 넓히거나 좁히지 않아요. [편집기에서 도우미에게 묻기](EDITING.md#편집기에서-도우미에게-묻기)
- **읽기 전용 조회 격리**: SQL 조회(`db_query`)는 18개 임시 읽기 전용 뷰(`agent_*`)만 허용하는 별도 read-only SQLite 연결(결과 400,000자·셀 기본 16,000자/최대 200,000자·SQL 12,000자·최대 500행 상한)에서 실행되며, 숨김 자료(`library_hidden`), 쓰기, 자격 증명·세션 등 비밀 기본 테이블 접근을 차단해요.
- **실행기 격리 게이트**:
  - **Antigravity**: 격리된 작업 디렉터리·시크릿 제거 환경변수와 네이티브 HTTP MCP(`/api/acp/mcp`)로 연결하며, 실행기가 `--process-per-session`을 지원하면 자동으로 세션별 워커 격리를 켜 재시작·다중 세션에서도 `mcp_uimori_*` 도구 이름을 일관되게 유지하고 초과 유휴 워커는 자동 정리해요. `PreToolUse` 정책 훅이 JSON 결정 계약(`exit 0` + `allow`/`auto_approve`/`deny`)으로 동작하며, 해시 접두사가 붙은 `mcp_uimori_<hex>_*`·`call_mcp_tool`·`list_resources`/`read_resource`, 웹 검색·공개 웹 페이지 읽기, `update_steps`(진행 단계 체크리스트 표시)·`update_focus`·`ask_question`(대화 폴백), `research`·`self`·`image-generator`·커스텀 서브에이전트(`browser` 제외), 현재 세션 및 하위 서브에이전트의 `brain/<sessionId>`·`staged-images/<sessionId>`·Uimori MCP 스키마 범위의 `read_file`·검색, 세션 브레인(`.system_generated` 제외) 내 `write_file`/`edit_file`, 세션 이미지 범위 `generate_image`를 허용해요. 호스트 셸(`run_command`)이나 세션 경계 밖 접근은 턴을 중단하지 않고 `script_run` 등 안전한 대안 안내와 함께 차단하며, 세션을 삭제하면 해당 세션의 `staged-images`와 `brain/<sessionId>` 작업 파일도 함께 정리해요.
  - 외부 `/api/mcp` 엔드포인트는 기본적으로 유료 생성과 삭제를 잠가 두며, **설정 → 에이전트와 구독**의 `MCP에서 유료 생성도 허용`(`mcpAllowPaidGeneration`)과 `MCP에서 삭제도 확인 없이 허용`(`mcpAllowDelete`) 스위치로 각각 제어해요.
- **실행 중단과 되돌리기**: 응답 생성 중 정지 버튼으로 즉시 중단(`session/cancel`)할 수 있어요. 도우미가 저장한 변경은 자료의 직전 저장본으로 되돌리거나 백업에서 복구할 수 있어요.

## 관련 문서

- [전체 기능과 사용 안내](USAGE.md)
- [네이티브 작품과 서사 엔진](NARRATIVE.md)
- [네이티브 작품 스크립트 엔진과 인터랙티브 확장](NATIVE-WORK-SCRIPTS.md)
- [프롬프트 실행과 Semantic Prompt IR](PROMPT-RUNTIME.md)
- [자료 편집과 저장 동작](EDITING.md)
- [서재 안내](LIBRARY.md)
- [작업 진단과 실행 내역](DIAGNOSTICS.md)
- [사용량 보고와 단가 안내](USAGE-REPORT.md)
- [도우미 첨부 파일](HELPER-ATTACHMENTS.md)
- [삽화와 외형 프로필](ILLUSTRATIONS.md)
- [Risu Lua 트리거 API](RISU-LUA-API.md), [Risu 실행 순서](RISU-RUNTIME-INTEROP.md), [Risu 프리셋 필드](RISU-PRESET-FIELDS.md)

---

## 도구 동작 세부 안내 (English)

아래는 도우미가 도구를 부르거나 사용자 질문에 답할 때 참고하는 동작 세부 사항과 적용 범위예요.

### Tool behavior and scope

- The in-app helper and external MCP share one unified per-domain Action Registry (`AGENT_TOOL_REGISTRY`, Zod v4 schemas): 13 common tools are exposed over external `/api/mcp`, and Antigravity connects via native HTTP MCP to `/api/acp/mcp` (per-boot bearer token + `X-Uimori-Acp-Bridge`) with 15 tools (adding `image_studio` for Nano Banana `stage`/`preview`/`save`, and `script_run` for Node.js `--permission`-isolated JS/TS scripts over the session workspace). Over external `/api/mcp`, non-paid writes are allowed by default, irreversible deletes require `mcpAllowDelete`, and the 6 paid story/illustration actions (`task_control`: `scene_request`, `scene_translate`, `retry`; `illustration_manage`: `generate`, `cut_redraw`, `cut_revise`) require `mcpAllowPaidGeneration` (**설정 → 에이전트와 구독**), while legacy Risu paid `startId` on `chat_manage`(`create`), external HTTPS font `url` downloads, browser unsaved editor drafts (`source="editor"`), and live reader selections (`source="selection"`) stay blocked. In-app helper sessions additionally reserve each turn before asynchronous resume to prevent concurrent overlapping turns, and can invoke all 6 paid generation actions, delete actions behind real-time confirmation cards, unsaved editor reads, same-turn selection reads, `image_studio`, and `script_run`.
- A library-scoped helper can still reach chat operations by passing `chatId`.
- Use `story_edit` (`read` or `search`) for live scenes. Use the source ID when editing. See [Search and partial reads](#search-and-partial-reads) for the difference between the reader’s numbering and the count of enabled scenes.
- Each ACP turn prepends a `[UIMORI_CONTEXT]` header with the current scope (`chat` or `library`), chat metadata/revisions/latest scene guards (when in a chat), any reader selection guards, and open editor metadata (`editorKind`, `editorContentKind`, `editorSource`, `editorTargetId`, `editorRevision`, focus location). Unsaved editor drafts are read via `resource_read(source="editor")`.

### Stored content images

- There is no separate cap on how many images a task or a call may read. The context and transport budgets are the limit.
- `resource_read` (`kind: "image"`, `action: "read"`) converts images to WebP (`mode: "thumbnail"` default max 512px, or `mode: "full"` max 2048px, ≤2 MiB) and returns MCP `image` content blocks to Antigravity and external MCP clients.
- Uimori does not pre-refuse models as text-only before reading an image; whether an image block is accepted depends on the connected runner or MCP client.

- `resource_read` (`kind: "image"`) reads current saved library images. Unsaved editor images, versions pinned by older chats and [helper attachments](HELPER-ATTACHMENTS.md) have separate scopes.

### Illustration appearance profiles

- `illustration_manage` (`profiles_save`) edits the chat override. For shared library defaults, use `source.appearanceProfilesPath` on Risu content, `/appearanceProfiles` on a native persona or module, and `/entities/<slug>/projection/illustration` on a Native Work. See [인물 외형과 참고 이미지](ILLUSTRATIONS.md#인물-외형과-참고-이미지).

### Work with generated illustrations

- Use `illustration_manage` to inspect a saved cut (`cut_read`) or its image (`image_read`). Generating a cut (`generate`), redrawing it (`cut_redraw`) or revising a failed cut (`cut_revise`) can make paid requests. See [장면 삽화 생성](ILLUSTRATIONS.md).

### Conversation history and task results

- A successful edit reports what was saved at that time. For `task_control` (`scene_request`, `scene_translate`), a successful response confirms queueing. Use `inspect` to check completion.
- Antigravity replays messages through `session/load`. Deleting an in-app conversation removes its session association in Uimori; CLI files have separate retention policies.
- Context usage reported in the ACP composer (`used / size`) comes from the ACP runner when available.

### Confirmation before deletion or paid generation

- Antigravity sends `session/request_permission`. Destructive Uimori actions always pause and display an inline confirmation card (`허용` / `거절`); the 6 paid generation actions pause when `helperConfirmPaidGeneration` is enabled (**설정 → 에이전트와 구독**, checked live on every tool call) and run immediately when disabled. Host-escaping tools (such as `run_command` or reads/writes outside the session workspace) are intercepted at the `PreToolUse` hook layer with an explicit JSON deny and guidance (e.g. pointing to `script_run`) without aborting the turn, and remain defense-in-depth guarded at the permission-gate layer.
- Allowing a card resumes the paused tool call immediately in the same turn; denying it cancels the tool call with zero side effects and records a visible rejected card in the conversation thread.
- Over external `/api/mcp`, paid generation actions require `mcpAllowPaidGeneration` (default off) and destructive actions require `mcpAllowDelete` (default off).

### Search and partial reads

- Lookup reads raw authored fields. It does not execute native CBS or Lua and does not infer facts from scripts.
- Library and lore lookup uses `db_query` over `agent_resources` (`json_extract`/`json_each` on `document`: `card`/`module` for legacy Risu content, `{ format: "native-work-v1", work }` for Native Works, `{ format: "native-persona-v1", persona }` for Native Personas, `{ format: "native-module-v1", module }` for Native Modules, `program`/`values` for prompt presets); `resource_read` reads exact JSON Pointer paths (`path`, `paths`, or batch `items[]`) with `offset`/`limit` and `textOffset`/`textLimit` paging.
- In `agent_resources`, `category` holds the kind for a bot, persona, or module, and `main` or `translation` for a prompt preset (whose `kind` is `prompt`).
- In `agent_messages`, every scene in the chat DAG (including inactive branches) is exposed with `active_branch` (`1` on the current `head_revision` ancestry, `0` on inactive branches), `parent_revision`, `scene_enabled`, `is_opening`, and `scene_number` (1-based on enabled active-branch scenes, `NULL` on inactive or disabled scenes). A separate forked chat still owns its own copied rows up to its fork point, so filter by `chat_id` (and `active_branch = 1` when querying only the active linear manuscript).
- `chat_manage(read)` and `story_edit(branch_tree)` keep this enabled-scene count in `sceneNumber`. Use `readerNumber` for the reader's table of contents. It starts at 0 for an opening, counts excluded scenes, and is null outside the inspected branch. Use the source ID to edit a scene.
- When splitting a scene, `parts[0].requestText` edits the request used for context while keeping the original input. Set it to null to restore the original. A scene with a saved run retains its original opening status. Standalone scenes and newly added parts accept `isOpening`.

- The editor target. [자료 편집과 저장 흐름](EDITING.md#자료-편집과-저장-흐름) describes how a saved reference or an unsaved draft is captured at admission, and the target is context, not a permission boundary ([도우미 작업과 대화](USAGE.md#도우미-작업과-대화)). The prompt library card action **도우미에게 묻기** sets a saved reference for the next request without changing the scope of the library conversation; opening a prompt editor, leaving the prompt library or clearing the target removes it.
- Reader selections. **도우미에게 물어보기** embeds up to 32,000 UTF-16 units inline in `[UIMORI_CONTEXT]`. Longer selections report `selectionTruncated` and expose the remainder via `resource_read(source="selection", textOffset=...)` **only during that originating turn** (not persisted across later turns; blocked over external `/api/mcp`).

### Editing saved scenes

- Saving an original normalizes any `<story-ui>` Story UI blocks (and pins `{{img::...}}` assets into a `uimori-ui` v2 fence when present) before storage, so the stored text may differ from the submitted text when a `<story-ui>` block resolves images. The receipt's `expectedTextHash` is the hash of the stored text. `story_edit` (`restore`) passes stored text through unchanged.
- `story_edit` (`read`) returns stored text before any CBS display transformation as well as before HTML rendering.
- A regex `story_edit` (`search`) ignores zero-width matches.
- `story_edit` (`search`) searches the current branch by default. Pass `includeBranches: true` to search all branches of this chat and see `activeBranch` on results. Disabled scenes are skipped unless `includeDisabled: true`. A forked chat owns its own copies. When paging, use `nextSearch` to keep the search hash and filters together.
- Translation reads use the same completed-result projection as the Reader, so an earlier completed translation stays readable while a new attempt is pending. The identity of that displayed result is distinct from the latest revision, which is what a save conflict checks.

- Saving a `translation` together with an original edit keeps that reviewed translation current. It does not make arbitrary original edits semantically safe for translation reuse.
- Older text that a task still pins is not exposed as an editing archive.
- `story_edit` (`patch`, `patch_many`, `restore`) can rerun the Native Work’s `onTurnCommitted` hook when the original changes. Auxiliary calls are disabled for those edits. Use `title` for scene titles, `task_control` for retranslation and `settings_manage` for persistent writing options.
- Unsaved Reader drafts. Scene tools neither read them nor track them across tabs, and when a helper edit changes the saved base of a draft, the existing conflict UI keeps the draft and asks for reconciliation. See [도우미 본문 편집](EDITING.md#도우미-본문-편집).

### Read-only SQL

- A query that names `sqlite_master`, `sqlite_schema` or a `PRAGMA` returns the view schema instead of an authorization error; the underlying tables stay unreadable.
- `agent_messages.request` is the edited request text (`scene_context.request_text`), the scene's run request (`runs.request`), or the standalone scene request (`sources.request_text`), and is NULL when the request is disabled for that scene. It does not reproduce what native scripts later projected from that request.
- `agent_usage` exposes per-attempt usage and cost metadata including `started_at`, `usage_kind`, `connection_id`, `execution_mode`, `service_tier`, `cache_read_tokens`, `cache_write_tokens`, `estimate_status`, `estimated_usd`, `estimated_subtotal_usd`, `effective_usd`, and `estimate_notes`.
- For writer analysis, filter `usage_kind='writing' AND is_synthetic=0`. Group by `run_id` to distinguish multiple calls in one run. Inspect `writer_phase`, `work_id`, `work_revision`, `entity_index_mode`, `entity_index_tokens`, `turn_frame_tokens`, `entity_reads`, `entity_only` and `entity_result_tokens`. The latter measures the full pre-compaction JSON of reads returning entities, including other items in a mixed read. Use `first_text_ms`, `elapsed_ms`, `reasoning_tokens` and input budget fields for latency and context analysis. Missing measurements stay NULL.
- A row set also stops at about 400,000 serialized characters (`MAX_RESULT_CHARS`, up to 200,000 per cell, default 16,000), so `truncated` can be true below the 500-row limit. Child-process execution enforces a 4,000 ms timeout and 256 MiB heap limit.
- An integer outside JavaScript's safe range is returned as a decimal string, and a binary value as its byte count without the bytes.

### Discovering and executing app operations

- An explicit `chatId` runs that one call against the named chat and leaves the conversation's default scope unchanged. Actions that read or mutate story scenes, ancestry, or reference context read live chat state directly in transactions. A call without `chatId` resolves against the calling ACP session's `activeChatId`.
- Use `resource_read(action="list")` for `content`, `prompt-preset`, `theme`, `illustration-preset` and `image`. The `agent_resources` view uses `prompt` for `prompt-preset`.
- For Risu content, follow `source` and `readyPaths` and use full JSON Pointers such as `/package/nativeRisu/module/lorebook/0/key`. Omitting `/package/nativeRisu` can produce a 404.
- Native Works accept shorthand such as `/premiseMd`, `/policy`, `/modules` and `/scripts` under `/work`. Use `/work/policy` for explicit work settings. Mode and authorship come from `/program/defaultPolicy` on the active writing preset. For graph items use `/entities/<slug>`, `/relations/<id>`, `/voiceSeeds/<id>`, `/epistemics/<slug>/holders/<entity>` or `/entities/<slug>/projection/illustration/outfits/<id>`. When updating an existing entity with `entity_manage` (`entity_upsert`), set `projection.illustration.referenceImageId` or `activeOutfitId` to `null` to clear that selection. Omitted IDs retain their values.
- Keyed paths include `/work/openings/<id>`, `/work/views/<tag>`, `/work/scripts/modules/<id>`, `/work/audio/tracks/<id>`, `/assets/<name>` on a theme and `/program/controls/<id>` on a native preset. Native personas and modules resolve `/documents`, `/loreActivationMode`, `/portraitImageId`, `/images`, `/appearanceProfiles`, `/translationGuide` and `/modules` under `/persona` or `/module`. Only personas accept `/profileMd`.
- `resource_save(action="save", kind="content")` can commit a Native Work, its views and its graph together. Pass `narrativeGraph` or put `entities`, `relations`, `voiceSeeds` and `epistemics` on `model`. Use `resource_patch` for metadata, `image_metadata` for image ID changes and `asset_upload_batch` or `asset_delete` for files.
  - Omitted graph fields and omitted sections keep their existing values; only supplied section arrays are replaced. To clear a section, pass an empty array (`[]`) for it. Use `resource_patch` for item-level edits. Undo does not restore next-turn reveal permissions revoked in chats.
- Uploads take exactly one source per item. `filePath` resolves on the Uimori host, inside the container for Docker. If a file is only on the client, use `uploadId` from `POST /api/uploads` or supply `base64`. Batch uploads take 1–64 items. [에셋 등록과 교체](#에셋-등록과-교체)
- In array paths, `0`, `1`, `2` and other canonical non-negative integers always select zero-based positions. For stable addressing, use the returned `idPath` when available. A numeric ID or an ambiguous key can leave only the indexed `path` available. Refresh that path after reordering. Entities and secrets accept a unique slug or ID, and appearance profiles use their IDs. Display names do not identify those records.
- A prompt-preset overview carries the native Risu name as `nativeName`. A name longer than 200 UTF-16 units appears as `nativeNamePreview` with its length and exact read path instead.
- For legacy Risu editing lists, a `target` is the item's indexed path at the revision that was read; it is not a persistent ID, and array positions do not identify entries across revisions (unlike the stable ID/slug paths of unified Native Work documents).
- Toggle reconciliation keeps a stored choice index that is still valid, even when reordering the choices changed what it means.
- `code_check` (`diagnose`) does not lint CBS by running the pinned RisuAI evaluator, because that evaluator tolerates some incomplete tags, reparses dynamic expressions and can write variables.
- `resource_save` (`image_metadata`) targets the content that owns the image. `prompt-workspace` always targets `current`, whatever `id` the call passes.
- The `nextRead` of a `HELPER_READ_TOO_LARGE` result names the direct domain tool (`resource_read`, `story_edit`, `db_query`, etc.) with reduced `limit`/`textLimit` arguments within that action's own maximum, so the model can invoke it unchanged in the next round. A read with no paging argument (for example `context_notes` `read` or a `settings_manage` read) gets no `nextRead`; narrow it with `sections` or a more specific call instead.

- Read limits apply to helper results. Backups and exports retain the complete model.
- `resource_patch` accepts structured values and `replaceAll` text replacements on editable paths. Protected root and prototype keys are excluded.
- Each resource retains up to 25 previous saves. A cloned preset changes independently from the original. See [자료 편집과 저장](EDITING.md#도우미를-통한-본문과-자료-편집).
- To explore another direction, branch inside the chat or create an independent copy with `chat_manage` (`fork`). Forking does not start generation. Send a new request separately with `task_control` (`scene_request`).
- Reloading restores pending input for review without sending it automatically.

### Activity and task limits

- `chat.maxCalls` limits writing-model calls in one run. It includes the requests made after tool results. [Web search](GENERATION.md#집필-중-웹-검색) and auxiliary model calls are accounted for separately. The limit does not cap the cost of the scene or apply to in-app helper turns.
- Activity records explain execution, not model reasoning or the quality of an answer.

### User notes and the chat author note

- **사용자 메모와 정정** (`context_notes` `read` / `notes_write`) are **deprecated and scheduled for removal in v2.0**; keep them only for inspecting, editing, or retiring existing branch notes during `1.x`. Do not add new user notes unless explicitly asked—prefer **작가 노트** (`chat_manage` `profile_update` `authorNote`) for writing guidance and **서사 상태** (`context_notes` `ledger_write`) for branch-scoped facts, epistemics, and open threads.
- **작가 노트** guides writing across the whole chat in native and Risu prompts until changed or cleared. Use `chat_manage` with `profile_read` or `profile_update` for the `authorNote` field. See [이야기 기억과 컨텍스트·메모](USAGE.md#이야기-기억과-컨텍스트메모).

### Risu code checks

- The checks read the saved revision. Unsaved editor input is not checked; save it first.
- Each check covers the one resource it names. A bot's attached modules, the chat's prompt preset and chat variables can add regex scripts, triggers, toggles or values that the check does not see.
- `code_check` (`preview`) runs the same CBS, regex and Lua evaluation that chats use, on a copy, so functions such as `{{random}}` can give a different result on each call.
- The `lua` section of `code_check` (`diagnose`) only compiles each chunk. A chunk that compiles can still fail when it runs, for example when it calls a function that does not exist.
- The compatibility section lists what Uimori refuses or ignores. Something it does not list can still behave differently from RisuAI.
- Deprecated card and preset fields are not reported: saving already removes them.

### App guides

- `CBS-REFERENCE` is built from the CBS function list of the running evaluator when the guides are first read after the app starts, so it matches the version that evaluates the code.
- Most guides use Korean UI labels. Search (`guide_read` with `query`, optionally scoped to a single document with `name`) matches by section, falls back to partial-term matches, and notes when an empty or partial result may simply need Korean wording or browsing the guide list.

### Web search and model pricing

- The in-app helper uses the selected runner’s built-in web search when available. Lack of a performed search or verified source must not be presented as grounded evidence.
- `settings_manage` (`usage_read`) aggregates recorded attempts by date (defaulting to the last 30 days inclusive in KST when `from`/`to` are omitted, with `groupBy: days | models | kinds | all`). Request `groupBy: writing` separately for writer cache, latency, sheet coverage and tool follow-ups. See [USAGE-REPORT](USAGE-REPORT.md) for sample counts and limitations. Pass explicit date ranges (`from`/`to`) or verify the target timezone when summarizing a specific day or "today's cost".

- Search-tool fees can be absent from token-rate estimates. See [추가 집계 규칙과 단가 소급 적용](USAGE-REPORT.md#추가-집계-규칙과-단가-소급-적용).

### Requesting the next scene or a translation

- A chat whose run is already queued or running returns `SCENE_REQUEST_BUSY` before the conflict checks, so the helper reports it instead of sending the request again.
- With `helperConfirmPaidGeneration` on, both operations first wait for the owner's [confirmation](#confirmation-before-deletion-or-paid-generation).

- Reference images and lore-selection reset are composer-only.

### Next request preview, scene lore and chat variables

- In a `chat_manage` (`preview`) list, lore, excluded prompt blocks and compiler warnings appear on the first page only.
- Image parts of a previewed message appear as `[image]` placeholders.
- Without a main model, or when preparation fails, `chat_manage` (`preview`) returns only the preview metadata and its error.
- `context_notes` (`variables_update`) skips unchanged values. Omit `expectedRevision` and `expectedSourceHash` to edit the current state. A mismatch on either supplied value returns `409 REVISION_CONFLICT`.

### Fixed options, scene names and model parameters

- Connections, credentials, execution mode and service tier stay outside `settings_manage` (`model_parameters_update`).

### Settings, diagnostics and task control

- After `settings_manage` (`update`) commits, the helper invalidates the shared `settings` stream so open browser tabs refresh immediately.
- `task_control` (`list`, `inspect`, `cancel`, `retry`) operates on `run`, `job`, and `illustration` tasks. Passing `includeDiagnostics: true` on `inspect` returns per-attempt streaming timings (`elapsedMs`, `firstByteMs`, `firstTextMs`, `firstThoughtMs`, `streamMs`), cached/reasoning tokens, tool logs, and `prefixXray` diffs (for `run` tasks); full per-block prefix fingerprints remain queryable via `db_query` on `attempts`.
- Unsaved settings and editor drafts keep their existing conflict behavior.
- What the recorded attempt and tool diagnostics cover, how long they are kept and what stays unknown for older tasks is documented in [문제 확인과 실행 상세](DIAGNOSTICS.md#진단-기록과-해석).

### Illustration presets

- Use `resource_read` with `kind: "illustration-preset"` and `action: "list"` to inspect presets, `folders`, `folderId`, `previewImageHash`, `preferences.presetPreviews` and `preferences.revision` (for authoring details, use `guide_read` on `ILLUSTRATIONS`).
- Read, patch, save, clone, undo or delete a preset through `resource_read`, `resource_patch` and `resource_save` with the same `kind`. Supply `expectedRevision` to check for conflicts. Saving a preset leaves the selection unchanged and does not generate an image.
- Organize folders with `resource_save`, `action: "organize"` and `body.category: "illustration-preset"`. For `move`, set `items[].kind` to `"illustration-preset"`. Deleting a folder returns its presets to the root.
- Inspect a thumbnail with `resource_read` (`kind: "image"`, `presetId`). To replace it, use `settings_manage` (`action: "illustration_preset_preview"`) with `presetId` and one source. Choose a content image (`contentId` and `imageId` or `portrait: true`), a chat image (`chatId` and `imageId` or `ref`), a standalone cut (`imageId`), a 64-hex `imageHash` or a `base64` upload or data URI.
- Set `imageHash: null` to clear the thumbnail. For thumbnail changes, `expectedRevision` checks `preferences.revision`. Replacing or clearing a thumbnail schedules cleanup of unreferenced blobs.
- Inside the app, `image_studio` can stage or save Nano Banana images as preset thumbnails. Use `"illustration-preset-preview"` for `sourceKind` or `targetKind` with `presetId` and optional `expectedRevision`.

See [Illustrations](ILLUSTRATIONS.md#삽화-프리셋) for preset contents, selection priority, when edits take effect and how to transfer presets.

### Token budgets and read limits

- Paged text reads default to 200,000 UTF-16 characters (`DEFAULT_TEXT_PAGE_CHARS`) and both external `/api/mcp` and in-app helper reads enforce the shared `MCP_READ_TOKEN_BUDGET` (120,000 tokens per call) via `readFit`. Batch reads (`paths[]` / `items[]`) pack items sequentially up to that budget and return `nextIndex` for any remainder instead of failing with `HELPER_READ_TOO_LARGE`. The continuation of a page read without a limit carries no limit, so one page's measured length does not become a fixed character default.
- `db_query` enforces its own character caps (400,000 serialized characters, default 16,000 and up to 200,000 per cell, 12,000-character SQL cap), row limits (up to 500), and read-only SQLite limits (`busy_timeout = 500 ms`, `query_only = ON`) without tokenizing.
- Completed mutation receipts stay separate from these token budgets.
