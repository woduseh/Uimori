# Uimori 저장소 지도 및 빠른 검증 가이드

작업 시작 시 탐색·검증·DB 조사 턴을 줄이기 위한 진입점 안내서다. 타입·스키마·API 본문은 복제하지 않고 진실 공급원 파일과 강제 테스트만 가리킨다.

## 1. 디렉토리 경계 (`src/`, `shared/`, `public/` 최상위 폴더 없음)

| 경로 | 책임 | 경계 강제 |
| --- | --- | --- |
| `core/` | 도메인·프로토콜·가격·Risu·삽화·컨텍스트 로직. UI·서버 계층·SQLite에 의존하지 않는다. 브라우저에서는 Node 전용 모듈을 런타임에 가져올 수 없다. | `biome.json`, `tests/web-runtime-boundary.test.ts` |
| `packages/contracts/src/` | HTTP 엔드포인트(`#contracts`)와 Zod 스키마(`#contracts/operations`, 브라우저 값 import 금지) | `biome.json`, `tests/web-runtime-boundary.test.ts` |
| `packages/story-ui/src/` | Story UI HTML/CSS 스캔·표현 엔진(`#story-ui`) | `tests/module-cycles.test.ts` |
| `server/` | Fastify 서버·SQLite 저장소·실행기·프로바이더·Risu 런타임·삽화·도우미·MCP | `biome.json`, `tests/architecture-invariants.test.ts` |
| `web/` | React SPA (`web/lib/` -> `web/ui/` -> `web/features/<domain>/` 단방향 의존; 정적 자산은 `web/public/`, CSS는 `web/styles/`) | `biome.json`, `tests/web-runtime-boundary.test.ts` |
| `tests/` | Vitest 단위/통합(`*.test.ts`) 및 Playwright 브라우저 스펙(`*browser.spec.ts`) | `vitest.config.ts`, `playwright.config.ts` |
| `scripts/` | 빌드·검증·시각 스냅샷·릴리스 스크립트 | `scripts/verify.mjs` |
| `docs/` | `docs/*.md`·`docs/skills/`는 `dist/docs`에 패키징되는 제품·도우미 가이드, `docs/dev/`는 개발자 운영 가이드 | `tests/docs-code-map.test.ts` |

## 2. 도메인별 핵심 진입 파일

- **서버 진입·라우트·오류**: `server/index.ts`, `server/app.ts`, `server/app-errors.ts`
- HTTP 계약은 `packages/contracts/src/domains/`에서 찾는다. 에이전트 권한과 MCP 상태는 `acp/`, 사용자 메모 조회·저장은 `story/`, Risu 프리셋 가져오기는 `risu-preset/`에 있다. `tests/architecture-invariants.test.ts`가 계약과 실제 라우트의 일치를 검사한다.
- **자료 되돌리기**는 `server/library/work-undo.ts`와 `server/db/undo-history.ts`에서 `resource_undo_entries`에 최대 25단계를 보관한다. 작품 본문과 서사 그래프를 함께 복원한다. 압축과 참조 정리는 `tests/undo-history.test.ts`와 `tests/undo-cleanup.test.ts`로 확인한다.
- **SQLite 스키마·마이그레이션·백업**: `server/db/schema-ddl.ts`(정본 DDL), `server/db/database-schema.ts`(`DATABASE_SCHEMA_VERSION`·마이그레이션), `server/store.ts`, `server/db/backup-service.ts`, `server/db/restore-backup.ts`, `server/db/blob-store.ts` (호환 검증: `tests/schema-migration-equivalence.test.ts`)
- **인증·세션·MCP 접근 검사**: `server/auth-routes.ts`
- **사용자 메모와 정정**(`@deprecated`, **v2.0 제거 예정**)은 `core/user-notes.ts`에 정의한다. 저장과 조회는 `server/story/user-notes-routes.ts`, `server/story/user-notes-store.ts`에서, 기존 메모가 있는 채팅의 열람·수정·사용 중단은 `web/features/story/UserNotesPanel.tsx`, `web/features/story/UserNotesEditor.tsx`에서 처리한다(`1.x` 호환 유지 전용이며 새 기능이나 연동을 추가하지 않는다). 채팅의 **작가 노트**(`ChatProfile.authorNote`)는 `web/features/story/DirectingPanel.tsx`에서 따로 편집한다. 그 밖의 `v2.0` 제거 예정 기능과 `1.x` 호환 어댑터 전체 명단은 [버전 호환성 정책](../COMPATIBILITY.md#v20-제거-예정-기능-deprecated)에서 관리한다.
- **본문 컨텍스트와 읽기 도구**는 `core/writer-input.ts`에서 모델 입력과 자료 목록을 구성하고 `core/writer-tools.ts`에서 도구를 실행하고 읽기 결과를 해석한다.
- **번역 작업**: `server/execution/translation-job-bridge.ts`, `server/execution/translation-executor.ts`, `server/execution/translation-job-helpers.ts`, `core/translation-execution.ts`
- **서재·리소스**: `server/library/workspace-routes.ts`, `server/library/product-store.ts`, `server/library/content-input.ts`(작품·페르소나·모듈의 입력 검사와 미디어 참조 변환), `web/features/library/PromptLibrary.tsx`
- **Risu 카드·모듈 편집**은 `web/features/library/risu-content-draft.ts`(초안), `web/features/library/risu-lore-document.ts`(로어북), `web/features/library/risu-source-edit.ts`(원문)를 본다. 공용 목록 편집기와 삭제 창은 `web/features/library/CollectionMasterDetailEditor.tsx`, `web/features/library/ItemDeleteDialog.tsx`다.
- **채팅 이미지와 실행 기록**: `server/chat/chat-asset-store.ts`는 채팅에 올린 이미지와 삽화 재사용을 맡는다. `server/execution/attempt-store.ts`는 모델 호출 기록, 배치 재개, 사용량만 보존하는 경우의 정산을 맡는다.
- **채팅 프로필과 요청 시점의 설정**: `server/chat/chat-profile-store.ts`에서 작품·페르소나·모듈·모델을 연결하고 요청에 쓸 설정을 고정한다. 첨부 자료의 의존 관계는 `server/library/package-features.ts`, 저장된 번역 작업에 적용할 설정은 `server/execution/run-projections.ts`에서 확인한다.
- **설정·검색**은 `web/features/settings/settings-categories.ts`에서 앱·채팅 항목을 찾고 `web/features/settings/settings-search.ts`, `web/features/workspace/CommandPalette.tsx`에서 검색과 이동을 확인한다. `tests/settings-search.test.ts`와 `npm run verify -- chat --grep "settings item search|app settings separate" --visual`로 초성·IME·초안 보존·모바일 이동을 확인한다.
- **작품 작성과 실행**은 아래 표에서 증상별로 따라간다.

| 작업 | 확인 경로 | 회귀 확인 |
| --- | --- | --- |
| 작품 형식, 검증과 공개 범위 | `core/native-work.ts`가 공개 진입점이다. 자료형은 `core/native-work-model.ts`, 입력 검증은 `core/native-work-validation.ts`, ID 변환은 `core/native-work-references.ts`, 독자에게 보이는 내용은 `core/native-work-presentation.ts`에서 확인한다. | `tests/native-work-definition.test.ts`, `tests/native-work-presentation.test.ts` |
| 첫 장면과 작품 설정 | `core/native-work-openings.ts`, `core/opening-gallery.ts`, `server/chat/chat-creation.ts` | `tests/native-opening-gallery.test.ts`, `tests/native-work-controls.test.ts` |
| 사이드 패널·폼·무대 | `core/custom-views.ts`, `web/features/reader/CustomViewSurface.tsx`, `web/features/reader/WorkStageLayer.tsx`, `web/features/reader/stage-draggable.ts` | `npm run verify -- tests/native-work-scripts-browser.spec.ts --visual`로 런처·메모 제출·모바일 드래그를 확인한다. |
| 커스텀 화면이 바뀔 때의 입력과 포커스 | `web/features/reader/`에서 워커 결과는 `useCustomViewRender.ts`, 필터는 `shadow-sanitizer.ts`, 화면 갱신은 `custom-view-dom.ts`, 이벤트와 실행은 `custom-view-events.ts`, `custom-view-actions.ts`를 따라간다. | `tests/native-work-scripts-browser.spec.ts`에서 배지 갱신과 폼 기본값 변경을 각각 검사한다. |
| QuickJS·상태·보조 호출 | `core/work-script-types.ts`, `web/features/reader/work-script-worker.ts`, `server/work-scripts/work-script-runtime.ts`(컴파일·훅 실행), `server/work-scripts/work-script-snapshots.ts`(실행 컨텍스트), `server/work-scripts/work-script-aux-bridge.ts`(보조 모델 호출), `server/work-scripts/work-script-effects.ts`(상태 변경 병합·UI 효과 검증), `server/work-scripts/work-script-turn-runner.ts` | `tests/native-work-scripts.test.ts`, [제작 가이드](../NATIVE-WORK-SCRIPTS.md) |
| 그래프·원장·공개 범위 | `server/library/narrative-graph-store.ts`(인물·관계·예문), `narrative-graph-data.ts`(조회·이식·되돌리기), `narrative-graph-epistemics.ts`(비밀·인식), `server/story/narrative-ledger-store.ts`, `core/narrative-visibility.ts`(`scene_context.scene_enabled` 단일 문맥 제외 기준), `server/chat/scene-context.ts`, `server/story/narrative-context.ts`(집필 진입·re-export), `narrative-context-shared.ts`(캐시·재생·시각), `narrative-reader-context.ts`(독자·인물의 눈) | 비공개 사실만 바꾼 경우와 공개 사실을 바꾼 경우를 `tests/narrative-visibility-noninterference.test.ts`에서 비교한다. |
| 분기·회상·복원 | `server/chat/scene-tree.ts`(장면 트리·분기 전환), `server/chat/scene-checkpoints.ts`(장면 상태 저장·복원과 사용자 메모 위치 조정), `server/execution/flashback-scope.ts`, `server/chat/chat-fork.ts`, `server/risu/risu-native-translation.ts` | `tests/v0582-flashback-and-location-regressions.test.ts`로 복사·백업 복원·기준 장면 삭제 후에도 번역과 재시도에서 미래 장면이 섞이지 않는지 확인한다. |
| 모델이 받는 요청과 캐시 | `server/library/prompt-snapshot.ts` → `server/execution/main-request.ts` → 프로토콜별 인코더 | `tests/semantic-provider-lowering.test.ts`에서 최종 요청을 비교한다. 실제 과금과 문장 품질은 별도 평가가 필요하다. |
| 미디어·장면 연출 | `core/native-visuals.ts`, `server/library/package-media.ts`, `web/features/reader/visuals/SceneStage.tsx` | `tests/native-visuals-pr3-browser.spec.ts`, `tests/native-transfer-archive.test.ts` |
| 도우미로 작품 편집 | `server/helper/unified-work-document.ts`, `server/helper/helper-content-save.ts` | `tests/v2-unified-work-and-undo.test.ts`, `tests/agent-tool-contract.test.ts` |
| 일괄 업로드와 이미지 참조 | `server/helper/helper-asset-tools.ts`, `server/helper/helper-image-metadata.ts`, `server/helper/helper-asset-removal.ts` | `tests/helper-asset-uploads.test.ts` |
| 편집 이력과 이미지 정리 | `server/library/work-undo.ts`, `server/db/undo-history.ts`, `server/db/undo-codec.ts`, `server/db/unused-data-scan.ts` | `tests/undo-history.test.ts`, `tests/undo-cleanup.test.ts` |

- **채팅·실행·스트림·재시도**: `server/execution/run-executor.ts`, `server/execution/main-request.ts`, `server/execution/tool-diagnostics-format.ts`, `server/chat/`
- `web/features/story/`의 `useStory.ts`에서 채팅 전환을 조율한다. 요청과 복구는 `useStoryRequests.ts`, 갈림길은 `useStoryBranches.ts`, 빠른 설정은 `useStorySettings.ts`에 있다. 중복 조회는 `useReaderLoader.ts`의 진행 중인 요청과 `web/lib/query-client.ts`의 무효화 큐를 구분해 확인한다.
- 리더 본문 조회(`readReader`)는 `server/execution/execution-routes.ts`에 등록한다. 본문과 표시 정보는 `server/chat/reader.ts`, 활동 목록과 요약은 `server/chat/reader-activity.ts`, 실행 내역과 재시도 관계는 `server/chat/reader-runs.ts`에서 구성한다. 모델 호출별 장면 사용량과 로어, 작업 추적은 `server/chat/reader-diagnostics-routes.ts`를 본다.
- **리더**: `web/features/workspace/StoryReaderStage.tsx`에서 화면을 조립한다. 인접 장면 갱신과 재시도 표시는 `StoryReaderConversation.tsx`와 `useReaderSceneIndex.ts`, 작품 상태와 스크립트는 `useStoryReaderRuntime.tsx`, 페이지 응답 병합은 `web/features/story/reader-page-cache.ts`에서 확인한다.
- 번역 전환과 편집은 `web/features/reader/useSceneReading.ts`, `web/features/reader/useSceneTextEditing.ts`를 본다. 삽화가 도착할 때 원고가 밀리면 `tests/illustration-browser.spec.ts`에서 진행 중인 작업과 완료 상태를 둘 다 확인한다. 기존 요소가 `position: absolute`로 바뀌면 Chromium의 스크롤 보정이 풀릴 수 있다.
- 원고 문단과 검색 위치는 `core/source-blocks.ts`에서 정한다. `server/chat/manuscript-search-worker.ts`는 소스에서도 직접 실행하므로 상대 경로로 가져오는 런타임 모듈은 `.ts`로 적는다. 배포 빌드에서 `tsconfig.server.json`이 `.js`로 바꾼다. 색인 전후 위치는 `tests/reader-batching.test.ts`에서 검사한다.
- **프로바이더·배치·Deferred·Codex·판단**: `core/web-search.ts`, `core/provider-sse.ts`, `core/vertex-protocol.ts`, `core/vertex-decoder.ts`, `core/anthropic-protocol.ts`(요청 인코딩·진단), `core/anthropic-decoder.ts`(턴 검증·응답 디코딩), `core/openai-batch-protocol.ts`, `server/providers/openai-batch-adapter.ts`, `server/providers/provider-runtime.ts`, `server/providers/provider-batch.ts`, `server/providers/codex-runtime.ts`, `server/providers/agent-runtime-routes.ts`, `server/execution/judgment-runtime.ts`, `server/execution/jev-migration.ts`(구 TypeSafe AI / JEV 설정 자동 이관), `web/features/providers/ProviderManagement.tsx`, `web/features/providers/CodexSubscriptionSettings.tsx`(구독 연결)
- 연결·모델·스냅샷 검증은 `server/providers/provider-validation.ts`, 모델 테스트는 `server/providers/provider-model-test.ts`에서 `POST /api/provider-management/models/:id/test` 한 번으로 처리한다. 요청 종료 신호를 모델에 전달하며 사용량은 `attempts.usage_kind`가 `connection-test`인 행에 기록한다.
- **Risu 네이티브·내보내기/가져오기**: `server/risu/risu-native-runtime.ts`, `server/risu/risu-native-lua-session.ts`, `server/risu/risu-export.ts`, `server/risu/risu-import.ts`, `web/features/reader/StoryUiSurface.tsx`
- 가져오는 카드의 입력 타입과 값 변환 함수(`asString`, `asRecord`)는 `server/risu/risu-import-types.ts`에 있다.
- **삽화·도우미(ACP)·MCP·CLI**: `core/illustration.ts`, `core/illustration-prompts.ts`(프롬프트 계약·요청·파싱), `core/illustration-partial-json.ts`(중단된 응답 복구·이어 쓰기), `core/acp.ts`, `web/features/helper/acp-status.ts`, `web/features/helper/AcpModelPicker.tsx`, `server/illustration/illustrations.ts`(예약·재생성·진입), `illustration-queries.ts`(조회·배치), `illustration-lifecycle.ts`(실행·재시도·삭제), `server/illustration/illustration-runner.ts`, `server/acp/acp-runtime.ts`(프로세스·턴), `acp-session-lifecycle.ts`(세션·이력), `acp-turn-handler.ts`(스트림·권한), `acp-probes.ts`(프로브), `acp-runtime-helpers.ts`(공통·컨텍스트), `server/acp/internal-mcp.ts`, `server/agent-cli-updater.ts`, `server/helper/helper-resource-editing.ts`(수정), `helper-resource-reading.ts`(조회), `helper-resource-paths.ts`(경로 검증), `server/helper/mcp-tools.ts`
- **스타일·테마·토큰**: `web/style.css`, `web/styles/`, `tests/web-style-tokens.test.ts`

### 웹 패널과 설정 편집기

- **작업 현황·알림**은 `web/features/story/TasksPanel.tsx`에서 목록·필터·미확인 확인·전송 불확실 요청 복구와 삽화 상세를, `web/features/story/RunTaskDetails.tsx`에서 본문·번역 상세와 복구를 처리하며, 하단 진행 막대는 `web/features/workspace/ActivityStatus.tsx`, 확인 기록 동기화는 `web/features/workspace/useChatAcknowledgements.ts`가 맡는다.
- **삽화 환경**은 `web/features/illustration/IllustrationSettingsEditor.tsx`에서 초안과 저장을 관리한다. 엔진별 입력 항목은 `web/features/illustration/ComfyUiEnvironmentSection.tsx`와 `web/features/illustration/NovelAIEnvironmentSection.tsx`에 있다.
- **모델 설정**은 `web/features/providers/ProviderModelFields.tsx`에서 기본 항목과 유효성 검사를, `web/features/providers/ProviderModelAdvancedSection.tsx`에서 고급 옵션과 요금을 다룬다. 공용 입력 요소와 표시 문구는 `web/features/providers/ProviderModelFieldControls.tsx`에 있다.
- **도우미**는 `web/features/helper/HelperPanel.tsx`에서 세션과 메시지 전송을 조율한다. 초안과 첨부는 `web/features/helper/HelperComposer.tsx`, 모델 선택과 확인 창은 `web/features/helper/HelperSessionDialogs.tsx`, 이미지 읽기와 편집기 스냅샷 구성은 `web/features/helper/helper-panel-utils.ts`에서 확인한다.

### 도우미 도구 구현 (`server/helper/`)

| 작업 | 진입 파일 |
| --- | --- |
| 채팅 목록과 장면 색인 조회, 사용자 메모 조회 | `helper-chat-read-tools.ts`, `helper-user-notes-tools.ts` |
| 저장된 장면 편집, 유료 집필·번역 요청 | `helper-scene-tools.ts`, `helper-scene-generation-tools.ts` |
| 서재 폴더와 항목 정리 | `helper-library-organization-tools.ts` |
| 자료 일괄 조회, 일괄 수정 | `helper-resource-batch-read.ts`, `helper-resource-batch-patch.ts` |
| 설정 변경, 모델 삭제 전 참조 확인 | `helper-settings-tools.ts`, `helper-model-in-use.ts` |
| 글꼴·팔레트·테마 관리, 삽화 프리셋 선택과 미리보기 | `helper-appearance-tools.ts`, `helper-illustration-preset-tools.ts` |

## 3. 빠른 검증 & UI 시각 점검

- **개발 중 빠른 반복 검증**:
  - `npm run check:fast` (`biome` + 증분 `tsc` + 변경 파일 `vitest related` 병렬 실행; `dist/`가 오래되었으면 `tests/server-process.test.ts`는 자동 건너뜀)
  - `npm run check:fast -- --fix` (포맷 자동 정리 후 즉시 타입·관련 테스트 실행)
  - 문서·CSS·브라우저 스펙 변경(삭제 포함) 시 파일을 직접 읽는 정적 가드 테스트도 자동 포함된다. Vitest 실행 수를 확인하고, 브라우저 스펙 자체는 별도로 `npm run verify`로 실행한다.
- **PR 전 전체 검증**:
  - `npm run quality:full` (`biome` + 증분 `tsc` + `build` 병렬 후 전체 `vitest run`; `--fix` 지원, `--no-cache`로 비증분 `tsc`)
  - CI와 동일한 직렬 게이트: `npm run quality`, `npm run build`, `npm test`
  - Windows 샌드박스에서 `tests/blob-store-and-v18.test.ts`가 `EPERM … link`로 실패하면 임시 폴더의 하드 링크 권한을 확인한다. 긴 임시 경로에서 SQLite 열기 오류도 같이 날 수 있다. 하드 링크가 허용되는 검증 환경에서 같은 전체 명령으로 대조한다.
- **다중 PR 일괄 처리 (`npm run pr:wave`)**:
  - `npm run pr:wave -- audit [--dump <dir>] [--json]`: 열린 PR 목록·diff 수집, hunk 단위 교차 충돌 매트릭스, `HEAD` 대상 `git apply --check`, CI가 건너뛴 Playwright 영향 도메인을 병렬로 점검한다.
  - `npm run pr:wave -- merge <pr...> [--wait]`: `main` 보호의 `strict: false` + `quality` 필수 정책 위에서 통과된 PR을 직렬 `update-branch` 없이 연속 스쿼시 머지하고, 진행 중인 CI는 병렬 대기한 뒤 로컬 `main`을 동기화한다.
  - `npm run pr:wave -- close <pr...> [--comment "..." | --comments-file <json>]`: 여러 PR을 병렬로 닫고 원격 브랜치를 삭제한다.
  - `npm run pr:wave -- train <branch> <pr...> [--push]`: 여러 PR을 통합 브랜치 1개에 묶어 단 1회 CI로 반영할 때 사용한다.
- **경량 UI 시각 검증·스크린샷 (`npm run ui:snap`)**:
  - `browserPath()` 자동 탐색, stale `dist` 자동 빌드, 임시 DB/서버 자동 기동·정리, 콘솔·페이지 오류·가로 오버플로·깨진 이미지 자동 진단을 포함해 바로 실행할 수 있다.
  - 기본 캡처: `npm run ui:snap -- --seed chat` (`--seed empty|basic|chat|providers|risu`, `--settings <탭명>`, `--prod-ui`, `--viewports desktop,mobile`, `--out <dir>`, `--click-text <text>`, `--wait-for <selector>`)
  - 예(운영 UI 프로바이더 설정 1줄 캡처): `npm run ui:snap -- --seed providers --prod-ui --settings "프로바이더와 모델"`
  - 커스텀 인터랙션 시나리오: `npm run ui:snap -- --seed providers --scenario <file.mjs>` — 시나리오 파일은 외부 import 없이 `export default async function ({ openPage, openSettings, capture, api, seeded, viewports }) { ... }`만 작성하면 된다.
- **공식 Playwright 회귀 (`npm run verify`)**:
  - 등록된 스펙 파일(`tests/<file>.spec.ts` 또는 `tests/<file>.spec.ts:<line>`)이나 도메인·프리셋을 그대로 지정해 실행할 수 있다. 예를 들어 `npm run verify -- tests/browser.spec.ts --grep "settings item search" --visual`로 관련 장면을 한 번에 캡처한다.
  - 경로로 지정한 일반 브라우저 검증은 필요할 때 자동으로 빌드한다. 도메인·프리셋·별도 HTTPS 검증은 기존대로 최신 빌드가 필요하다. `self-host`는 `--grep`으로 좁힌다. 비공개 샘플은 명시적 환경 설정이 필요하다.
  - `npm run verify -- all`은 로컬 합성 데이터로 일반 브라우저 스펙을 한 워커에서 실행한다. 별도 HTTPS 경로는 `npm run verify -- self-host`로 확인한다.
  - 도메인 이름(`tests/feature-map.json`): `chat`, `library`, `narrative`, `risu`, `providers`, `illustration`, `story-ui`, `push`, `self-host`, 프리셋 `browser-smoke`, 전체 `all`
  - 예: `npm run verify -- providers --grep PMUI11 --visual` (최신 스크린샷은 `output/visual-latest/<name>/`에 수집됨)

## 4. 운영 DB 조사 및 셸 주의사항

- **비자명한 DB 테이블 경계**: 봇·네이티브 작품·페르소나·모듈·테마·프롬프트 프리셋·삽화 프리셋·팔레트는 `contents`나 `resources` 테이블이 아니라 **`versions`**(`kind`, `subkind`, `body`, `title`, `summary_json`)에 저장된다. 서사 그래프·원장·턴 프레임은 `narrative_entities`, `narrative_relations`, `narrative_voice_seeds`, `narrative_epistemics`, `narrative_epistemic_holders`, `narrative_ledger_events`, `chat_turn_frame` 7개 테이블이며, 실행·원문·미디어·진단 핵심 테이블은 `chats`, `sources`, `runs`, `jobs`, `attempts`, `events`, `tool_events`, `execution_tool_diagnostics`, `provider_batches`, `illustration_jobs`, `acp_sessions`, `image_blobs`, `image_metadata`, `media_blobs`, `scene_checkpoints`다. 정본 DDL은 `server/db/schema-ddl.ts`, 스키마 버전과 자동 마이그레이션 범위는 `server/db/database-schema.ts`를 따른다.
- 스키마 32부터 `resource_undo_entries.model`에는 짧은 JSON, 기존 gzip 문자열, Zstandard BLOB이 함께 있다. 작품 이력은 `kind`, `id`별로 `seq DESC` 순서로 읽어 `readUndoRows`에 전달한다. 각 저장본을 풀 때 바로 다음에 저장한 원본 바이트가 필요할 수 있다. 용량만 확인할 때는 `SELECT kind, count(*), sum(octet_length(model)) FROM resource_undo_entries GROUP BY kind`를 쓴다.
- **Oracle 운영 DB 읽기 전용 조사**: `uimori-oracle-sql --overview` 또는 `--schema`(특정 테이블은 `--schema chats,runs,versions`)로 스키마를 확인하고, 여러 조회는 세미콜론으로 묶어 `--stdin`으로 한 번에 실행할 수 있다.
- **릴리스·배포 비상 판단**: [ORACLE-RELEASE.md](ORACLE-RELEASE.md), `scripts/release-cut.mjs`, `scripts/release-oracle.mjs`.
- **Windows 셸 팁**: 여러 줄 스크립트는 bash heredoc(`<<'PY'`)이나 PowerShell 이중따옴표 안 `\"` 이스케이프 대신 `@' ... '@ | python3 -` 또는 `@' ... '@ | ps-run --stdin`으로 넘긴다.
