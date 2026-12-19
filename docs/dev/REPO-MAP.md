# Uimori 저장소 지도 및 빠른 검증 가이드

작업할 화면에서 본 문구나 코드의 심볼을 `npm run focus -- "읽기 설정"`, `npm run focus -- CustomViewSurface`, `npm run focus -- readScope forkChat`처럼 넘긴다. 현재 체크아웃의 코드·가이드·테스트와 최근 관련 커밋을 한 번에 읽는다. 여러 검색어는 하나라도 일치하면 나오고, 같은 파일에 많이 겹칠수록 우선한다.

- `npm run focus`만 실행하면 작업 중인 변경을 본다. 깨끗한 기능 브랜치에서는 로컬 `origin/main...HEAD`를 쓴다. 원격 조회나 빌드, 테스트 실행은 하지 않는다.
- 대소문자까지 일치하는 심볼과 선언을 우선한다. `npm run focus -- math.random --in server/risu`로 검색 범위를 지정하고, 여러 폴더는 `--in`을 반복한다. 저장소 기준 경로를 쓴다.
- `npm run focus -- readScope forkChat --impact`는 기본 목록 밖의 일치 항목과 상위 코드 파일 7개의 import·재수출 관계를 펼친다. 검색어와 가까운 참조, 화면 문구와 파일명의 관련성을 우선한다. 직접 연결 중 여러 곳에서 널리 쓰는 모듈과 테스트를 제외하고 일부 경로를 한 번 더 따라간다. `A → B`는 A가 B를 가져온다는 뜻이다. 타입 참조는 따로 표시한다.
- `후속 검색어`에는 검색한 코드와 다른 파일에 함께 나오는 심볼과 추가 일치 파일 일부가 나온다. 관심 있는 심볼을 다시 검색해 범위를 좁힌다. 예를 들어 `npm run focus -- defaultOpeningId --in server`로 서버의 기본 오프닝 선택 경로를 살핀다. 심볼과 CSS 클래스 일치는 단서이므로 실제 호출·스타일 적용은 원문과 브라우저에서 확인한다.
- `npm run focus -- --gaps`로 반복 수정 후 남은 후보를 찾는다. 두 파일 이상에서 사라진 함수 호출이나 JSX 컴포넌트, 새 문구 목록(키별 문자열 배열의 첫 항목) 중 변경 코드에서 키 사용처를 확인하지 못한 문구를 다른 화면의 라벨과 대조한다. `core`, `packages`, `server`, `web`의 TS·TSX가 대상이다. `--in`은 변경과 후보 양쪽을 제한한다. 검색어나 `--impact`와는 별도로 사용한다.
- 누락 검사는 읽기 전용이다. 동명 심볼, 같은 키를 쓰는 여러 화면, 동적 접근, 파싱 제외 파일 때문에 후보가 실제 누락과 다를 수 있다. 변경 파일이 있는 상태에서는 HEAD와 비교하므로 부분 커밋 전이나 깨끗한 기능 브랜치에서 한 번 더 확인한다.
- `함께 변경`은 최근 커밋에서 추정한 후보다. 검색어가 직접 일치한 결과와 구분하고, 제목이나 줄이 바뀐 테스트 명령은 다시 조회한다.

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
- **SQLite 스키마·마이그레이션·백업**: `server/db/schema-ddl.ts`(정본 DDL), `server/db/database-schema.ts`(`DATABASE_SCHEMA_VERSION`·마이그레이션), `server/store.ts`, `server/db/backup-service.ts`, `server/db/restore-backup.ts`, `server/db/blob-store.ts` (호환 검증: `tests/schema-migration-equivalence.test.ts`)
- **서재·리소스·보조 작업**: `server/library/product-store.ts`, `server/library/product-auxiliary.ts`, `web/features/library/PromptLibrary.tsx`
- **설정·검색**은 `web/features/settings/settings-categories.ts`에서 앱·채팅 항목을 찾고 `web/features/settings/settings-search.ts`, `web/features/workspace/CommandPalette.tsx`에서 검색과 이동을 확인한다. `tests/settings-search.test.ts`와 `npm run verify -- chat --grep "settings item search|app settings separate" --visual`로 초성·IME·초안 보존·모바일 이동을 확인한다.
- **작품 작성과 실행**은 아래 표에서 증상별로 따라간다. 테스트에 쓰는 데이터는 합성 예시다.

| 작업 | 확인 경로 | 회귀 확인 |
| --- | --- | --- |
| 첫 장면과 작품 설정 | `core/native-work.ts`, `core/opening-gallery.ts`, `server/chat/chat-creation.ts` | `tests/native-opening-gallery.test.ts`, `tests/native-work-controls.test.ts` |
| 사이드 패널·폼·무대 | `core/custom-views.ts`, `web/features/reader/CustomViewSurface.tsx`, `web/features/reader/WorkCustomViewDock.tsx`, `web/features/reader/WorkStageLayer.tsx` | `npm run verify -- tests/native-work-scripts-browser.spec.ts --visual`로 런처·메모 제출·모바일 드래그를 확인한다. |
| QuickJS·상태·보조 호출 | `core/work-script-types.ts`, `web/features/reader/work-script-worker.ts`, `server/work-scripts/work-script-runtime.ts`, `server/work-scripts/work-script-turn-runner.ts` | `tests/native-work-scripts.test.ts`, [제작 가이드](../NATIVE-WORK-SCRIPTS.md) |
| 그래프·원장·공개 범위 | `server/library/narrative-graph-store.ts`, `server/story/narrative-ledger-store.ts`, `core/narrative-visibility.ts`, `server/story/narrative-context.ts` | 비공개 사실만 바꾼 경우와 공개 사실을 바꾼 경우를 `tests/narrative-visibility-noninterference.test.ts`에서 비교한다. |
| 분기·회상·복원 | `server/execution/flashback-scope.ts`, `server/chat/chat-fork.ts`, `server/risu/risu-native-translation.ts` | `tests/v0582-flashback-and-location-regressions.test.ts`로 복사·백업 복원·기준 장면 삭제 후에도 번역과 재시도에서 미래 장면이 섞이지 않는지 확인한다. |
| 모델이 받는 요청과 캐시 | `server/library/prompt-snapshot.ts` → `server/execution/main-request.ts` → 프로토콜별 인코더 | `tests/semantic-provider-lowering.test.ts`에서 최종 요청을 비교한다. 실제 과금과 문장 품질은 별도 평가가 필요하다. |
| 미디어·장면 연출 | `core/native-visuals.ts`, `server/library/package-media.ts`, `web/features/reader/visuals/SceneStage.tsx` | `tests/native-visuals-pr3-browser.spec.ts`, `tests/native-transfer-archive.test.ts` |
| 도우미로 작품 편집 | `server/helper/unified-work-document.ts`, `server/helper/helper-asset-tools.ts`, `server/library/work-undo.ts` | `tests/v2-unified-work-and-undo.test.ts`, `tests/agent-tool-contract.test.ts` |

- **채팅·실행·스트림·재시도**: `server/execution/run-executor.ts`, `server/execution/main-request.ts`, `server/chat/`, `web/features/story/useStory.ts`
- 원고 문단과 검색 위치는 `core/source-blocks.ts`에서 정한다. `server/chat/manuscript-search-worker.ts`는 소스에서도 직접 실행하므로 상대 경로로 가져오는 런타임 모듈은 `.ts`로 적는다. 배포 빌드에서 `tsconfig.server.json`이 `.js`로 바꾼다. 색인 전후 위치는 `tests/reader-batching.test.ts`에서 검사한다.
- **프로바이더·배치·Deferred·Codex**: `core/vertex-protocol.ts`, `core/vertex-decoder.ts`, `core/anthropic-protocol.ts`, `server/providers/provider-runtime.ts`, `server/providers/provider-batch.ts`, `server/providers/codex-runtime.ts`, `web/features/providers/ProviderManagement.tsx`
- **Risu 네이티브·내보내기/가져오기**: `server/risu/risu-native-runtime.ts`, `server/risu/risu-native-lua-session.ts`, `server/risu/risu-export.ts`, `server/risu/risu-import.ts`, `web/features/reader/story-ui-catalog.tsx`
- **삽화·도우미(ACP)·MCP·CLI**: `core/illustration.ts`, `core/acp.ts`, `server/illustration/illustrations.ts`, `server/illustration/illustration-runner.ts`, `server/acp/acp-runtime.ts`, `server/acp/codex-harness.ts`, `server/acp/claude-harness.ts`, `server/acp/internal-mcp.ts`, `server/agent-cli-updater.ts`, `server/helper/helper-resource-editing.ts`, `server/helper/mcp-tools.ts`
- **스타일·테마·토큰**: `web/style.css`, `web/styles/`, `tests/web-style-tokens.test.ts`

## 3. 빠른 검증 & UI 시각 점검

- **개발 중 빠른 반복 검증**:
  - `npm run check:fast` (`biome` + 증분 `tsc` + 변경 파일 `vitest related` 병렬 실행; `dist/`가 오래되었으면 `tests/server-process.test.ts`는 자동 건너뜀)
  - `npm run check:fast -- --fix` (포맷 자동 정리 후 즉시 타입·관련 테스트 실행)
  - 문서·CSS·브라우저 스펙은 파일을 직접 읽는 해당 검사도 선택한다. Vitest 실행 수를 확인한다. 출력된 브라우저 명령은 아직 실행되지 않았다.
- **PR 전 전체 검증**:
  - `npm run quality:full` (`biome` + 증분 `tsc` + `build` 병렬 후 전체 `vitest run`; `--fix` 지원, `--no-cache`로 비증분 `tsc`)
  - CI와 동일한 직렬 게이트: `npm run quality`, `npm run build`, `npm test`
  - Windows 샌드박스에서 `tests/blob-store-and-v18.test.ts`가 `EPERM … link`로 실패하면 임시 폴더의 하드 링크 권한을 확인한다. 긴 임시 경로에서 SQLite 열기 오류도 같이 날 수 있다. 하드 링크가 허용되는 검증 환경에서 같은 전체 명령으로 대조한다.
- **경량 UI 시각 검증·스크린샷 (`npm run ui:snap`)**:
  - 일회용 `scratch/verify-ui.mjs`를 새로 짜지 말고 먼저 `npm run ui:snap`을 사용한다 (`browserPath()` 자동 탐색, stale `dist` 자동 빌드, 임시 DB/서버 자동 기동·정리, 콘솔·페이지 오류·가로 오버플로·깨진 이미지 자동 진단).
  - 기본 캡처: `npm run ui:snap -- --seed chat` (`--seed empty|basic|chat|providers|risu`, `--settings <탭명>`, `--prod-ui`, `--viewports desktop,mobile`, `--out <dir>`, `--click-text <text>`, `--wait-for <selector>`, `--fixture`)
  - 예(운영 UI 프로바이더 설정 1줄 캡처): `npm run ui:snap -- --seed providers --prod-ui --settings "프로바이더와 모델"`
  - 커스텀 인터랙션 시나리오: `npm run ui:snap -- --seed providers --scenario <file.mjs>` — 시나리오 파일은 외부 import 없이 `export default async function ({ openPage, openSettings, capture, api, seeded, viewports }) { ... }`만 작성하면 된다.
- **공식 Playwright 회귀 (`npm run verify`)**:
  - `focus`와 `check:fast`는 함께 실행할 테스트를 한 명령으로 묶는다. 수정 전후의 테스트 본문을 비교하며 공용 설정·도우미 변경, 테스트 삭제·이름 변경, 중복 제목 등으로 범위가 불명확할 때는 파일 전체를 추천한다.
  - 추천 명령의 `파일:행@제목키`는 실행 전 현재 선언과 대조한다. 줄이 같아도 다른 제목이면 중단한다. 반복문에서 만든 테스트는 템플릿을 기준으로 삼아 한 선언에서 여러 건이 실행될 수 있다. 수동 `파일:행`은 제목 변경을 감지할 수 없다.
  - 등록된 스펙 파일이나 도메인도 그대로 쓸 수 있다. 예를 들어 `npm run verify -- tests/browser.spec.ts --grep "settings item search" --visual`로 관련 장면을 한 번에 캡처한다.
  - 경로로 지정한 일반 브라우저 검증은 필요할 때 자동으로 빌드한다. 도메인·프리셋·별도 HTTPS 검증은 기존대로 최신 빌드가 필요하다. `self-host`는 `--grep`으로 좁힌다. 비공개 샘플은 명시적 환경 설정이 필요하다.
  - 도메인 이름(`tests/feature-map.json`): `chat`, `library`, `narrative`, `risu`, `providers`, `illustration`, `story-ui`, `push`, `self-host`, 프리셋 `browser-smoke`, 전체 `all`
  - 예: `npm run verify -- providers --grep PMUI11 --visual` (최신 스크린샷은 `output/visual-latest/<name>/`에 수집됨)

## 4. 운영 DB 조사 및 셸 주의사항

- **비자명한 DB 테이블 경계**: 봇·네이티브 작품·페르소나·모듈·테마·프롬프트 프리셋·삽화 프리셋·팔레트는 `contents`나 `resources` 테이블이 아니라 **`versions`**(`kind`, `subkind`, `body`, `title`, `summary_json`)에 저장된다. 서사 그래프·원장·턴 프레임 테이블은 `narrative_entities`, `narrative_relations`, `narrative_voice_seeds`, `narrative_epistemics`, `narrative_epistemic_holders`, `narrative_ledger_events`, `chat_turn_frame` 7개이며, 스키마 v28에서 `scene_checkpoints`·`image_metadata`가 정식 테이블로 승격되고 `sources`가 `run_id` nullable(`request_text`·`is_opening` 포함)로 확장된 데 이어, 스키마 v29에서 작품 내장 오디오·웹폰트 저장소 `media_blobs`와 `'writer'` 원장 출처가 추가되고 분기별 상태가 `scene_checkpoints` 단일 모델로 통합(`chat_variable_journal`·`chat_variable_outputs` 제거)되었다. 실행·원문·진단 핵심 테이블은 `chats`, `sources`, `runs`, `jobs`, `attempts`, `events`, `tool_events`(완료 후 정리), `execution_tool_diagnostics`(영속 도구 진단), `provider_batches`, `illustration_jobs`, `acp_sessions`, `acp_session_messages`, `image_blobs`, `image_metadata`, `media_blobs`, `scene_checkpoints`이며 정본 DDL은 `server/db/schema-ddl.ts`, 스키마 버전(현재 29, 자동 마이그레이션 28→29 및 27→29)은 `server/db/database-schema.ts`다.
- **Oracle 운영 DB 읽기 전용 조사**: 컬럼을 추측하지 말고 `uimori-oracle-sql --overview` 또는 `uimori-oracle-sql --schema` (특정 테이블은 `--schema chats,runs,versions`)로 먼저 확인한다. 관련 조회 여러 개는 세미콜론으로 묶어 한 번의 `--stdin` 호출로 실행한다.
- **릴리스·배포 비상 판단**: [ORACLE-RELEASE.md](ORACLE-RELEASE.md), `scripts/release-cut.mjs`, `scripts/release-oracle.mjs`.
- **Windows PowerShell 5.1 주의**:
  - `rg`에 `tests/pricing*` 같은 셸 글롭을 넘기지 말고 `rg -g "pricing*" <pattern> tests/`를 사용한다.
  - 여러 줄 스크립트는 bash heredoc(`<<'PY'`)이나 `python3 -c "..."` 대신 PowerShell here-string `@' ... '@ | python3 -` 또는 `@' ... '@ | ps-run --stdin`으로 넘긴다.
