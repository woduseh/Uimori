# 버전 호환성 정책

Uimori는 개인 창작자가 한 번 만든 원고, 서사 그래프, 네이티브 작품과 채팅을 몇 년 뒤에도 안심하고 열어 이어 쓸 수 있도록 다음 호환성 원칙을 따라요.

## 1.x 보장 범위

`v1.0.0` 이후의 모든 `1.x` 릴리스에서는 아래 세 가지 계약을 지키는 것을 원칙으로 해요.

1. **사용자 데이터 보존과 경유 없는 자동 업그레이드**
   - `v1.0.0` 이후 버전이 만든 SQLite 작업실 DB는 중간 버전을 거치지 않고 최신 `1.x` 앱에서 바로 열 수 있어요.
   - 스키마 업그레이드가 필요할 때는 변경 전에 `VACUUM INTO` 자동 사전 백업을 먼저 만들고 무손실로 마이그레이션해요.
   - 스키마 다운그레이드는 지원하지 않으며, 롤백이 필요할 때는 이전 앱과 업데이트 직전 백업을 함께 복원해요([업데이트 안내](UPDATES.md)).

2. **작품·채팅 백업의 가져오기 및 실행 가능성**
   - `v1.0.0` 이후 내보낸 `.uimori`(독립 자료 묶음)와 `.chat.uimori`(독립 채팅 백업)는 `1.x` 전 기간 동안 계속 가져와 사용할 수 있어요([독립 자료 교환](NATIVE-TRANSFER.md), [독립 채팅 백업](CHAT-BACKUP.md)).
   - `v1.0.0` 이후 `native-work-v1`, `native-persona-v1`, `native-module-v1`, 네이티브 창작·번역 프리셋에서 일부 선택 기능이 은퇴하더라도, 기존 `1.x` 백업을 가져올 때 작품 전체를 거절하지 않고 안전한 변환·정리와 함께 검토 경고로 안내해요.
   - `1.x` 대표 백업은 영구 회귀 테스트 픽스처로 유지해 릴리스마다 호환성을 검증해요.

3. **외부 제작자용 공개 확장 규격**
   - 네이티브 작품 스크립트 5개 표준 훅(`onAction`, `onTurnCommitted`, `renderView`, `projectContext`, `renderOpening`)과 타입 계약([uimori-work-script.d.ts](uimori-work-script.d.ts)), Shadow DOM 뷰의 공개 `data-ui-*` 배선 속성([네이티브 작품 스크립트 엔진](NATIVE-WORK-SCRIPTS.md)), 테마용 공개 `data-uimori-part` 훅([테마 제작](THEME-AUTHORING.md))은 `1.x` 동안 하위 호환을 유지해요.
   - 기능 확장은 기존 작품과 스크립트를 깨뜨리지 않는 추가형(additive) 변경을 우선해요.

## 자유롭게 진화하는 내부 영역

더 강해질 모델과 에이전트에 맞춰 아래 내부 구현은 `1.x` 안에서도 사용자 데이터를 보존하는 선에서 자유롭게 개선할 수 있어요.

- 내부 SQLite 테이블·인덱스 구조(자동 마이그레이션으로 처리)
- 비공개 HTTP·SSE 내부 응답 필드와 진단 로그 형식
- 서사 엔진의 내부 프롬프트 조립·컨텍스트 배치·캐시 최적화 구현
- 외부 모델 프로바이더별 실험적 파라미터나 신규 프로토콜 어댑터

### 내부 HTTP 경로 변경

설정의 **서버 진단** 탭과 검색 항목은 종료했어요. 에이전트와 개발자는 기존 `GET /api/diagnostics/metrics`로 [서버 지연과 SQL 통계](DIAGNOSTICS.md)를 계속 조회할 수 있어요.

체험 작품 목록 조회(`GET /api/starter-works`), 서사 항목·비밀 개별 조회(`GET /api/content/:id/narrative-entities/:entityId`, `GET /api/content/:id/narrative-epistemics/:epistemicId`), 원장 이벤트 수정·삭제(`PATCH`·`DELETE /api/chats/:chatId/narrative-ledger/events/:eventId`)의 내부 HTTP 경로를 제거했어요. 체험 작품 설치와 서사 그래프 조회, MCP의 `entity_manage` 개별 조회와 `context_notes` 원장 편집은 계속 사용할 수 있어요.

## v2.0 제거 예정 기능 (Deprecated)

아래 기능과 1.x 호환 어댑터는 `1.x` 동안 기존 데이터·API·백업 호환을 유지하지만 신규 확장을 중단하고 `v2.0`에서 일괄 정리할 예정이에요.

### 1. 신규 UI 종료 및 기능 단종

- **사용자 메모와 정정 (`chat_author_notes`, `scene_checkpoints.authorNotes`, `.chat.uimori` `transcript.notes`, `context_notes`의 `read`/`notes_write`)**:
  - `1.x`에서는 기존 DB와 백업에 저장된 메모를 계속 보존·전달하며, 메모가 1개 이상 있는 채팅에서만 디렉팅 보드와 채팅 설정에서 열람·수정·사용 중단할 수 있어요(새 메모 작성 UI는 종료했어요).
  - 새 집필 지침은 **작가 노트**(`ChatProfile.authorNote`), 분기별 사실·비밀·떡밥은 **서사 상태**(서사 원장), 번역 말투·용어는 **번역 지침**을 사용해 주세요.
- **구형 `<a2ui>` / `LegacyStoryUi` 읽기 폴백 (`packages/story-ui`, `web/features/reader/LazyStoryUi.tsx`)**:
  - `1.x`에서는 과거 원고와 대화 기록에 남아 있는 구형 `<a2ui>` 블록을 읽기 전용 폴백으로 계속 표시해요. 신규 생성과 편집은 `<story-ui>` 형식을 사용해 주세요. `v2.0`에서는 저장 원고를 별도로 일괄 마이그레이션하지 않고 구형 블록의 표시 지원을 종료할 예정이에요.
- **창작 옵션 1회 예약 (`chat_option_pending`, `POST /api/chats/:chatId/options/oneoff`, MCP `settings_manage(options_update)`)**:
  - 창작 옵션 패널의 `다음 1회만` 신규 예약 UI를 종료했어요. `1.x`에서는 기존에 예약된 항목 확인·취소 UI와 HTTP·MCP 호환만 유지하며, 지속 옵션은 **채팅 고정 옵션**(`options_fix`)을 사용해 주세요.
- **채팅 단위 수동 이미지 업로드 UI (`AssetEditor`, `POST/PATCH/DELETE /api/chats/:chatId/assets`, `Asset.actor`/`outfit`/`location`)**:
  - 새 수동 이미지 업로드 폼을 종료하고, 수동 등록 이미지가 1개 이상 있는 채팅에서만 기존 항목 확인·수정·삭제를 제공해요. 삽화 컷의 참고 이미지 승격(`reuseIllustration`)은 내부 저장소로 계속 동작해요.
- **선택 문장 AI 수정 (`selectionRevisionModel`, `POST /api/sources/:sourceId/selection-revision`, MCP `global.selectionRevisionModel`)**:
  - 읽기 화면의 AI 다듬기 UI와 신규 역할 선택 UI를 종료했어요(기존에 지정된 작업실에서는 역할별 모델 화면에서 해제 가능). 부분 편집은 읽기 화면의 **직접 고치기**나 인앱 도우미를 사용해 주세요.
  - `v2.0`에서 `selectionRevisionModel`을 제거할 때 `core/web-search.ts`의 `resolveMainWebSearchTarget` 폴백 순서도 `models.main → auxiliaryModel`로 단순화할 예정이에요.
- **판단 모델의 후보 이미지 전송 (`prompt_workspace.judgment.images`)**
  - 판단 요청은 텍스트만 보내므로 스위치를 제거했어요. `1.x`에서는 기존 저장값과 API의 `images` 입력을 보존해요. 일반 요청의 이미지 첨부와 삽화 참고 이미지는 그대로 사용할 수 있어요.
- **유료 AI 장면 제목 추천 (`suggestSceneTitle`, `POST /api/sources/:sourceId/title-suggestion`)**
  - 장면 목록의 추천 버튼을 제거하고 `1.x` HTTP 호출만 유지해요. 직접 지정한 장면 이름(`scene_titles`), 도우미의 이름 수정, 원고 검색, 백업·복원과 채팅 제목 자동 생성은 계속 지원해요.
- **자동 삽화의 고정 상한 모드 (`automaticCountMode: 'fixed'`)**
  - 자동 삽화에서 최소·최대 컷 수를 바로 정해요. `1.x`에서 저장본과 API의 `fixed`는 기존처럼 최소 컷 수 없이 예약하고 같은 프롬프트를 사용해요. 범위를 편집하면 `auto`로 전환하고 장면 전체 상한(`maxPerSource`)은 별도로 적용해요.
- **채팅별 중간 거절 정책 (`Settings.partialRefusalPolicy`)과 거절 재생성 세부 입력**
  - 중간 거절 정책은 전역에서 지정해요. `1.x`에서는 기존 채팅별 값과 API 입력을 계속 적용하고 해당 채팅에서만 확인·해제할 수 있어요. 거절 시 자동 재생성은 기본값·끄기·1~5회 중 하나를 고르며 기존 `autoRefusalRetryEnabled`와 `autoRefusalMaxRetries`에 저장해요. 전역 설정은 그대로예요.
- **장면 인스펙터의 원본 기록 탭 (`SceneInspector`)**
  - 중복 탭을 없애고 **작업 현황에서 보기**로 해당 실행을 바로 열어요. 작업 상세에서 본문 원본 JSON, 완료된 번역 기록과 삽화 단계별 누적 사용량을 확인·복사할 수 있어요. 인스펙터 요약과 저장된 기록·조회 API는 유지해요.
- **서재 전체 본문 일괄 조회 (`GET /api/library`에서 `?view=summary` 생략)**
  - `1.x`에서는 쿼리를 생략하면 기존처럼 본문을 포함해요. `v2.0`에서는 일괄 본문 응답을 제거하고 요약을 기본으로 제공할 예정이에요. 목록은 `GET /api/library?view=summary`, 개별 본문은 `GET /api/content/:id`로 조회해 주세요.
- **전송 전 입력 번역 (`POST /api/chats/:chatId/input-translation`, `useInputTranslation`)**:
  - 입력창의 입력 번역 UI를 종료했어요(`1.x` HTTP API 호환만 유지). 저장된 사용자 요청 복사는 계속 유지해요.
- **레거시 Risu 빈 자료 직접 생성 UI 및 에셋 지침 세부 제외 (`새 Risu 봇`, `excludedAssetGuidanceIds`, `GET /api/chats/:chatId/asset-guidance-targets`)**:
  - 서재의 빈 `새 Risu 봇` 생성 메뉴와 `excludedAssetGuidanceIds` 신규 선택 UI를 종료했어요(기존 제외 설정이 있는 채팅에서는 확인·해제 가능). Risu `.charx`/PNG/JSON/프리셋 가져오기·실행·편집·내보내기와 작업실 시작 안내는 그대로 유지해요.
- **요청별 조회 로어 비우기 토글 (`loreContextReset`) 및 고급 로어 수치 입력 3종 (`maxRetainedEntries`, `maxPinnedTokens`, `judgment.maxInputTokens`)**:
  - 입력창의 `다음 생성에서 조회 로어 제외` 토글과 로어 정책 편집기의 세부 수치 3종 UI를 정리했어요. `1.x`에서는 기존 저장값·HTTP API·MCP `loreContextReset` 입력·과거 실행 상세 표시 호환을 유지하며, 로어 유지(`enabled`·`maxRetainedTokens`)·관련성 기준(`threshold`)·선택 한도(`maxSelectedTokens`)와 Risu `.risup` 프리픽스 캐시 고정은 그대로 동작해요.
- **채팅별 레이아웃·팔레트·본문 바깥 배경 지정**을 종료했어요. [전체 기본값과 봇별 설정](THEME-AUTHORING.md#적용-범위와-상속-순서)만 적용해요. `1.x`의 `theme-preferences`에 남은 `chatThemes`·`chatPalettes`·`chatBackgrounds`는 설정을 다시 저장해도 보존하지만 화면에는 적용하지 않아요. 새 선택은 `global` 또는 `bot` 범위로 저장해요. 봇별 이야기 UI 테마, 배경 이미지 업로드와 테마 자산은 그대로 사용할 수 있어요.
- **리더의 개별 실행 숨기기**를 종료했어요. 실패와 알림은 **작업 현황**에서 확인해요. `1.x`에서는 기존에 숨긴 취소 요청의 표시 상태와 `dismissed_reader_runs` 테이블, `POST /api/runs/:runId/dismiss-reader`를 유지해요.
- **Risu 카드 온보딩** 배너와 플로팅 버튼, 설정 마법사를 리더에서 제거했어요. 시작 값은 **채팅 설정 → 채팅 변수**에서 편집해요. 카드의 `extensions.risuai.onboarding` 원문과 `chats.settings.risuOnboardingDone` 완료 기록을 보존하고, `1.x` 클라이언트용 파서와 `POST /api/chats/:chatId/risu-onboarding/render`와 `POST /api/chats/:chatId/risu-onboarding/apply`를 유지해요.

### 2. 1.x 호환 별칭 · 스키마 · 마이그레이션 어댑터

- **수동 자료 체크포인트**의 신규 생성과 MCP 도구 제공을 종료했어요. 기존 저장본(`app_metadata`의 `resource-checkpoint:*`)과 참조 자산은 `1.x` 동안 보존하고 `v2.0`에서 일괄 정리해요.
- **모델 연결 테스트의 구 작업 테이블** `provider_connection_tests`는 1.x DB 호환을 위해 빈 테이블로 남기고 v2.0에서 제거해요. 서버는 기동 시 구 작업 행과 실행 중 중복 방지 인덱스를 한 트랜잭션에서 정리해요. 사용량은 계속 `attempts`에 기록해요.
- **분리된 경량 보조 모델 슬롯 별칭 (`titleModel` · `contextModel` · `scriptModel`, MCP `global.titleModel` · `global.contextModel` · `global.scriptModel`, 스냅샷 `profile.contextModel` · `profile.scriptModel`)**:
  - 기존 세 역할은 단일 **보조 모델**(`auxiliaryModel`, `global.auxiliaryModel`)으로 통합되었고, 채팅 제목 자동 생성 여부는 `newChat.autoTitle` 토글로 분리됐어요.
  - `1.x`에서는 시작 시 자동 이관(`scriptModel ?? contextModel ?? titleModel → auxiliaryModel`; 기존에 `titleModel`만 비어 있던 작업실은 `autoTitle: false`로 보존)과 구 API·MCP 쓰기 별칭 및 기존 실행 스냅샷 읽기 호환을 유지하며, `v2.0`에서 구 별칭을 제거할 예정이에요.
- **`jobs.kind = 'status' | 'image'` 과거 작업 행 읽기 분기 및 은퇴 사용량 종류 (`server/db/schema-ddl.ts`, `packages/contracts/src/domains/personal-workspace/usage-kinds.ts`)**:
  - `1.x`에서는 이전 버전 DB에 남아 있는 `status`·`image` 작업 행의 스키마 제약과 1세대 은퇴 사용량 종류(`'story-guide'`, `'advisor'`, `'helper'`, `'helper-artifact'`, `'status'` / `'legacy-status'`)를 무손실로 유지·집계해요.
- **`provider_batches` 과거 배치 프로토콜 제약 (`google-gemini-v1`, `openai-chat-v1`)**:
  - `server/db/schema-ddl.ts`에 남아 있는 과거 Google AI Studio / OpenAI Chat Batch 행 호환 제약은 `1.x` 동안 기존 기록 보존을 위해 유지하고 `v2.0`에서 정리할 예정이에요.
- **프롬프트 캐시 토글 1.x 호환 필드 (`promptCacheOptimizePrompt`, `promptCacheIsolateDynamicLore`)**:
  - `core/types.ts`·`core/chat-settings.ts`에서 항상 `true`로 고정된 채 API·저장본 호환만 유지해요.
- **`chat_turn_frame.defaults_json` 구 `sceneOverrides` 자동 이관 (`server/db/narrative-frame-compat.ts`)**:
  - 구 `sceneOverrides`(구 `restricted` 포함)를 `scene_context.scene_enabled = 0`으로 이관하는 `1.x` 시작 시 호환 어댑터예요.
- **전용 TypeSafe AI / JEV 설정 자동 이관 (`core/judgment-settings.ts`의 `provider: 'typesafe'`, `server/execution/jev-migration.ts`)**:
  - 구 `credentials.id = 'jev'`·`app_metadata['jev-settings']`를 일반 프로바이더 연결로 이관하는 `1.x` 호환 경로예요.
- **네이티브 작품 구 정책 필드 어댑터 (`core/native-work-policy-compat.ts`)**:
  - 구 `/work/defaultPolicy`와 `/work/policyInheritance`를 `/work/policy`로 변환하는 `1.x` 백업·편집 호환 어댑터예요.
- **삽화 1.x 호환 어댑터 (`core/illustration-presets.ts` v1 프리셋, `server/illustration/illustration-settings.ts` 생성기별 `promptModel`·`codex.promptModel` 누락 분기, `server/story/outfit-state.ts` 구 슬러그·이름·별칭 키 폴백)**:
  - `preset.generator`가 없는 v1 삽화 프리셋 파일, 구 `outfits[].parts`·`state.illustrationContinuity`·복장 비ID 키 폴백은 `1.x` 기존 데이터·백업 호환을 위해서만 유지해요.
- **구형 채팅 복사 영수증 오류 분기 (`server/chat/chat-fork.ts`의 `CHAT_COPY_RECEIPT_UNVERIFIED`) 및 내장 번역 프리셋 일회성 업그레이드 (`server/library/builtin-preset-upgrade.ts`)**:
  - `forkCommand`가 없던 구형 복사 영수증 방어 분기와 미수정 Hermēneía v1.3/v2.0 자동 승격 코드는 `1.x` 호환을 위해서만 유지해요.

## 사전 1.0(`0.x`) 호환성 참고

- `v1.0.0`은 `v0.68.0`~`v0.73.x`와 같은 SQLite 스키마 **31**을 사용해요. 스키마 30(`v0.67.0`)부터는 현재 앱에서 바로 열 수 있어요. 그보다 이전 작업실은 [구형 DB 이관 경로](UPDATES.md#구형-db-이관-경로)를 확인하세요.
- `v0.18.0` 이후 앱이 내보낸 `.uimori`·`.chat.uimori` 백업 파일도 `1.x`에서 계속 가져올 수 있어요. 자세한 스키마 이력은 [데이터 형식](DATA-MIGRATIONS.md)을 참고하세요.
