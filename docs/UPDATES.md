# Linux/Docker 업데이트

소스 설치와 Docker Compose 설치 환경의 수동 업데이트 안내예요. 기존 Oracle 설치 환경은 유지보수, 백업, 후보 검증, 복구를 전담하는 전용 배포 실행기(`npm run release:oracle`, `scripts/release-oracle.mjs`)를 사용해요. 새로 설치하는 방법은 [개인 서버 설치 안내](SELF-HOST.md)를 참고하세요.

## 수동 릴리스 업데이트

Compose의 구체적인 수동 운영 명령은 [저장과 운영](SELF-HOST.md#저장과-운영)을 참고하세요.

재현 가능한 소스 설치를 위해 공개된 릴리스 태그(예: `vX.Y.Z`)를 사용해요. 소스 코드를 업데이트하거나 GitHub 릴리스를 발행하는 것만으로는 이미 실행 중인 서버가 자동으로 업데이트되지 않아요.

현재 릴리스는 스키마 **32**를 사용해요. 스키마 32 작업실은 스키마 변경 없이 바로 열리며, 기존 스키마 30~31 작업실은 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v32-from-v31-*.sqlite`, `UIMORI_BACKUP_DIR` 설정 시 해당 백업 디렉터리에 저장)을 먼저 남긴 뒤 스키마 32로 자동 업그레이드해요. 스키마 29 이하 데이터베이스에서 직접 변환하는 경로는 없으므로, 구버전 작업실은 먼저 `v0.67.0`(스키마 30)으로 한 번 연 뒤 업데이트해야 해요. 이전 DB 파일은 해당 버전의 애플리케이션과 함께 보관해야 하며, 호환성 오류를 우회하려고 스키마 번호를 임의로 수정하거나 빈 DB로 대체하면 안 돼요.

1. **업데이트 전 준비**:
   - 대상 릴리스의 릴리스 노트와 [데이터 호환성](DATA-MIGRATIONS.md#현재-버전)을 먼저 읽어요.
   - 진행 중인 본문 생성과 편집 작업을 모두 마쳐요.
   - 앱에서 일관된 SQLite 스냅샷(백업)을 다운로드해 안전하게 보관해요.
   - 현재 실행 중인 앱 버전 또는 컨테이너 이미지 버전을 기록해 둬요.
   - 외부 Codex 로그인 디렉터리(`/data/uimori.sqlite.codex`)와 Antigravity 홈 디렉터리(`/data/acp-home`)는 SQLite 백업에 포함되지 않으니 데이터 볼륨을 유지하거나 따로 보관해요. 자세한 내용은 [Codex 연결 안내](CODEX.md)와 [개인 서버 배포 안내](SELF-HOST.md#antigravity-acp-도우미-연결)를 참고해요.
   - 코드를 교체하거나 데이터를 복원하기 전에 기존 서버를 반드시 정지해요.
   - 기존 작업실을 업데이트할 때는 `reset:dev`나 `docker compose down -v`를 실행하지 마세요. 기존 데이터가 지워질 수 있어요.

2. **소스 설치** (사전 요구사항: **Node `>=26.13.0 <27`**):
   - 기존 서버를 정지한 상태에서, 깨끗한 소스 체크아웃 디렉터리에서 대상 태그로 전환하고 실행해요:
     ```sh
     git fetch origin --tags
     git switch --detach <대상-태그>
     npm ci
     npm run dev
     ```
     (예: `<대상-태그>` 자리에 최신 공개 릴리스 태그 입력)
   - 2026-11-10 이전에 받은 소스 체크아웃은 위 `git fetch`가 `would clobber existing tag` 오류로 기존 태그를 거절해요. 이날 커밋 작성자 정보를 정리하면서 릴리스 태그가 모두 새 커밋을 가리키게 됐기 때문이에요. 한 번만 `git fetch origin --tags --force`로 받으면 그 뒤로는 위 명령을 그대로 쓰면 돼요. 각 태그의 소스 내용은 이전과 같아요.
   - `main`을 따라가던 체크아웃은 로컬 변경을 따로 보관한 뒤 `git reset --hard origin/main`으로 맞춰요.
   - `npm start`만으로는 기존 설치를 다시 빌드하지 않아요. 업데이트 후에는 `npm run dev`로 빌드와 시작을 함께 해요.
   - Git이 없는 소스 압축 파일(archive)인 경우, 별도 디렉터리에 압축을 풀고 이전 설치를 보존한 상태에서 이전 서버를 정지한 뒤 동일한 명시적 `UIMORI_DB` 경로로 새 버전을 시작해요. 기타 설치 환경변수와 외부 런타임 설정도 그대로 유지해요.

3. **Docker Compose 설치**:
   - 기존 환경 설정(`.env.self-host`)과 데이터·백업 named volume을 그대로 유지해요. 데이터 볼륨에는 앱의 외부 Codex 로그인과 대화 이력도 들어 있어요.
   - 일관된 백업을 저장하고 진행 중인 작업을 마친 뒤, 이미지를 교체하기 전에 `app` 서비스를 정지해요.
   - 새 이미지로 `app` 서비스를 다시 생성하고 시작해요(`docker compose up -d --remove-orphans`).
   - 새 릴리스가 해당 데이터베이스 형식을 지원할 때만 기존 `data` 볼륨을 재사용해요.
   - 수동 Compose 명령은 자동으로 백업을 만들거나 실패 시 롤백하지 않으므로 주의해요.

4. **업데이트 후 확인**:
   - 앱의 헬스체크 상태가 정상인지 확인해요.
   - **설정 → 앱 정보**에서 예상한 앱 버전이 맞게 표시되는지 확인해요.
   - 기존 채팅을 하나 열고 저장한 뒤 다시 열기가 정상 작동하는지 확인해요.
   - 이 확인 단계는 직접 생성을 요청하지 않는 한 모델을 호출하지 않아요.

5. **복구 (롤백)**:
   - 복구하려면 새 서버를 즉시 정지하고, 원인 조사를 위해 현재 데이터를 그대로 보관해요.
   - 업데이트 직전의 **이전 애플리케이션/이미지와 사전 DB 스냅샷**을 함께 복원해요.
   - 전체 작업실 복원은 [새 폴더에 전체 작업실 복원하기](AUTOMATIC-BACKUPS.md#새-폴더에-전체-작업실-복원하기)(`npm run backup:restore`)로 DB와 외부 `.blobs` 자산을 검증하고 미완료 작업의 자동 재전송을 막은 뒤, 별도의 복원 DB 경로/볼륨으로 연결해요. 기존 DB의 `-wal`, `-shm` 파일을 스냅샷 파일과 섞어서 실행하면 안 돼요.
   - DB 다운그레이드는 지원하지 않아요.
   - 스냅샷 저장 이후에 저장된 작업 내용은 해당 복구 시점에 포함되지 않아요. 자세한 내용은 [백업 범위와 복구](DATA-MIGRATIONS.md#복구와-자료-교환)를 참고해요.

### Oracle 배포 참고

Oracle 배포 실행기의 `--source-ref`는 현재 릴리스 태그가 아니라 브랜치 이름을 받아요. 태그가 지정된 릴리스를 배포할 때는 계속 진행되는 `main` 브랜치가 태그와 여전히 일치한다고 가정하지 말고, 해당 태그의 커밋을 정확히 가리키는 검증된 릴리스 브랜치에서 배포하세요. 배포 전에 동일한 커밋의 소스 SHA와 GitHub Quality CI 통과 여부를 확인해요. 태그 이름을 브랜치 인자로 전달하면 안 돼요. 태그 생성이나 GitHub 릴리스 발행만으로는 실행 중인 서비스가 배포되지 않아요.

## 버전별 주의사항

> **구형 DB 경유 안내**: 스키마 30과 31은 현재 릴리스에서 바로 열 수 있어요. 스키마 29 이하 작업실은 먼저 `v0.67.0`(스키마 30)으로 한 번 열어 스키마 30으로 올린 뒤 현재 릴리스로 업데이트하세요. 아래 스키마 31 이하 항목은 당시 릴리스 기준 이력 참고용이에요.

- **스키마 30~31에서 업데이트 (스키마 32)** — 첫 실행 때 작품의 되돌리기 이력을 다시 압축하고 복원 결과를 확인해요. 저장본이 많으면 첫 실행이 평소보다 오래 걸려요. 되돌리기 25단계는 유지돼요.

- **스키마 30에서 업데이트 (스키마 31)**: SQLite 스키마가 30에서 31로 올라가요. 기존 스키마 30 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v31-from-v30-*.sqlite`)을 먼저 남긴 뒤 `acp_sessions.harness` 열 제거(`agy` 단독 구조), `narrative_ledger_events.origin` 제약 축소(`'author','mcp','reanchored','writer'`), 구 `storyUiStyle` 별칭 정규화 및 은퇴 JSON 필드·마이그레이션 마커를 정리해요.

- **스키마 29에서 업데이트 (스키마 30)**: SQLite 스키마가 29에서 30으로 올라가요. 기존 스키마 29(또는 27~28) DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v30-from-v29-*.sqlite`)을 먼저 남긴 뒤 은퇴한 1세대 보조 테이블 8개(`attachment_blobs`, `acp_session_messages`, `chat_story_guides`, `context_checkpoints`, `context_heads`, `context_commands`, `context_jobs`, `context_job_attempts`)를 정리하고, `acp_sessions.harness = 'agy'`, `narrative_ledger_events.status = 'confirmed'`, 자유 슬러그 `narrative_entities.kind`·`narrative_voice_seeds.channel` 제약으로 정렬해요.

- **v0.64.0 네이티브 작품 v1 스키마 정리** ([v0.64.0 릴리스 노트](releases/v0.64.0.md)): SQLite 스키마는 **29** 그대로 유지되어 별도 DB 마이그레이션이 필요 없어요. 네이티브 작품(`format: 'native-work-v1'`)에서는 구 Mustache 커스텀 뷰(`views[].htmlTemplate`·`renderMode`), 선언형 상태 단축 `data-ui-*` 태그, 네이티브 작품용 `presentation.storyUi`가 제거되고 QuickJS-NG `renderView(ctx)` + `data-ui-script` 체계로 통합됐어요. 기존 RisuAI 봇과 `<a2ui>` Story UI는 영향을 받지 않아요.

- **스키마 28에서 업데이트 (스키마 29)**: SQLite 스키마가 28에서 29로 올라가요. 기존 스키마 28(또는 27) DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v29-from-v28-*.sqlite`)을 먼저 남긴 뒤 작품 내장 오디오·웹폰트용 `media_blobs` 테이블과 `'writer'` 원장 출처를 추가하고, 구 `chat_variable_outputs`를 `scene_checkpoints`로 이관한 뒤 `chat_variable_journal`·`chat_variable_outputs`를 정리해요.

- **스키마 27에서 업데이트 (스키마 28)**: SQLite 스키마가 27에서 28으로 올라가요. 기존 스키마 27 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v28-from-v27-*.sqlite`)을 먼저 남긴 뒤 `sources.run_id`를 `NULL` 허용으로 확장하고 `scene_checkpoints`·`image_metadata` 정식 테이블로 `app_metadata` 도메인 키를 승격해요.

- **스키마 26 이하 버전에서 업데이트 (스키마 27)**: SQLite 스키마가 26에서 27로 올라가요. 기존 스키마 15~26 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v27-from-v26-*.sqlite`)을 먼저 남긴 뒤 `narrative_ledger_events.origin`에 `'extracted'`를 추가하고, `lore_context_defaults`·`profiles`에 옛 기본값(`judgment.maxInputTokens = 28000`)으로 고착된 설정만 `262000`으로 상향해요(사용자 지정 값은 보존).

- **스키마 25 이하 버전에서 업데이트 (스키마 26)** ([v0.58.0 릴리스 노트](releases/v0.58.0.md)): SQLite 스키마가 25에서 26으로 올라가요. 기존 스키마 15~25 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v26-from-v25-*.sqlite`)을 먼저 남긴 뒤 네이티브 작품·서사 그래프·장면 원장·턴 프레임용 테이블 7개와 `sources_chat_identity` 고유 인덱스를 추가해요. 기존 테이블·컬럼과 Risu `charx`·`risum`·`risup` 저장 자료는 그대로 보존되며, 롤백이 필요할 때는 이전 앱/이미지와 사전 DB 백업을 함께 복원해요.

- **스키마 24에서 업데이트**할 때는 사전 백업을 남기고 도우미의 실행기 메타데이터 공간을 추가해요. 기존 대화는 Antigravity에서 이어져요. [Codex 연결](CODEX.md)은 선택 사항이에요.

- **스키마 23 이하 버전에서 업데이트 (스키마 24)**: SQLite 스키마가 23에서 24로 올라가요. 기존 스키마 15~23 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v24-from-v23-*.sqlite`)을 먼저 남긴 뒤 구 인앱 도우미 테이블 8개(`helper_conversations`·`helper_messages`·`helper_message_attachments`·`helper_conversation_reads`·`helper_tasks`·`helper_events`·`helper_operations`·`helper_task_attempts`)와 `response_stream_tasks.helper_task_id` 열을 정리하고(과거 `attempts` 비용 이력은 보존), 경량 `acp_sessions` 테이블을 추가해요.
- **스키마 22 이하 버전에서 업데이트 (스키마 23)**: SQLite 스키마가 22에서 23으로 올라가요. 기존 스키마 15~22 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v23-from-v22-*.sqlite`)을 먼저 남긴 뒤 종료된 플롯·월드 허브·장면 메모 테이블(`outline_nodes`·`outline_links`·`outline_writings`·`outline_focus`·`scene_commands`·`chat_world_state`·`scene_memos`)과 구 패키지 이미지 배치 잡(`jobs.kind='image'`, 과거 `attempts` 사용량 기록은 보존) 및 관련 JSON 필드를 정리해요.
- **스키마 21 이하 버전에서 업데이트 (스키마 22)**: SQLite 스키마가 21에서 22로 올라가요. 기존 스키마 15~21 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v22-from-v21-*.sqlite`)을 먼저 남긴 뒤 `provider_batches`의 `protocol` 제약에 `vertex-gemini-v1`을 추가하고(기존 `google-gemini-v1` 배치 이력 보존), 구 `google-gemini-v1` 배치 설정과 `vertex-gemini-v1` 실시간 `serviceTier`를 정리해요.
- **스키마 20 이하 버전에서 업데이트 (스키마 21)**: SQLite 스키마가 20에서 21으로 올라가요. 기존 스키마 15~20 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v21-from-v20-*.sqlite`)을 먼저 남긴 뒤 기존 `anthropic_batches`를 프로바이더·작업 공통 테이블 `provider_batches`로 이관하고 구 테이블을 정리해요.
- **스키마 19 이하 버전에서 업데이트 (스키마 20)**: SQLite 스키마가 19에서 20으로 올라가요. 기존 스키마 15~19 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v20-from-v19-*.sqlite`)을 먼저 남긴 뒤 채팅 변수 테이블 3개(`chat_variable_states`·`chat_variable_journal`·`chat_variable_outputs`)를 채팅·장면 삭제에 함께 지워지는 구조로 다시 만들고, 쓰이지 않던 `helper_conversations.limits` 열을 정리해요. 업그레이드가 옮기지 않은 행이 있으면 서버 stderr에 한 줄(`SCHEMA_MIGRATION_ROWS_SKIPPED`)로 남기며 원본 행은 사전 백업 파일에 남아 있어요.
- **스키마 18 이하 버전에서 업데이트 (스키마 19)**: SQLite 스키마가 18에서 19로 올라가요. 기존 스키마 15·16·17·18 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업(`*.pre-v19-from-v18-*.sqlite`)을 먼저 남긴 뒤 작가 노트를 채팅별 단일 테이블(`chat_author_notes`)로 무손실 통합하고, 종료된 채팅 하위 폴더·채팅 전용 로어 오버라이드·레거시 임시 테이블을 정리하며 접속 세션에 400일 슬라이딩 만료 기준 시각(`last_seen_at`)을 채워요.
- **v0.34.0 이전 버전에서 업데이트** ([v0.34.0 릴리스 노트](releases/v0.34.0.md)): SQLite 스키마가 17에서 18로 올라가요. 기존 스키마 15·16·17 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업을 먼저 남긴 뒤 기존 인라인 이미지·테마·폰트를 `<db>.blobs/`로 외부화하며 자동 업그레이드해요. 기존 월드 허브 모달은 우측 통합 『디렉팅 보드』 패널로 대체됐어요.
- **v0.21.0 이전 버전에서 업데이트** ([v0.21.0 릴리스 노트](releases/v0.21.0.md)): SQLite 스키마가 16에서 17로 올라가요. 기존 스키마 15·16 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업을 남긴 뒤 스키마 17로 자동 업그레이드해요. 우측 고정 현황 보드 탭은 상단 `월드 허브` 칩과 3탭 모달로 통합됐어요.
- **v0.20.0 이전 버전에서 업데이트** ([v0.20.0 릴리스 노트](releases/v0.20.0.md)): SQLite 스키마가 15에서 16으로 올라가요. 기존 스키마 15 DB를 처음 열 때 `VACUUM INTO` 자동 사전 백업을 남긴 뒤 자동 업그레이드해요. 별도 `shell-runner` 컨테이너와 다국어 UI 전환, 작문 협업 에이전트 기능은 제거됐어요.
- **v0.19.0 이전 버전에서 업데이트** ([v0.19.0 릴리스 노트](releases/v0.19.0.md)): 전체 작업실 복구와 `.uimori`·`.chat.uimori` 가져오기는 v0.18.0 이후 앱이 만든 백업만 지원해요. 그보다 오래된 백업은 v0.18.x에서 복원한 뒤 새로 백업해 옮겨요. 모델 프리셋의 평가 도구 설정은 사라지고, 이 설정을 켜 둔 프리셋은 더 이상 평가 도구를 보내지 않아요.
- **v0.16.0 이전 버전에서 업데이트** ([v0.16.0 릴리스 노트](releases/v0.16.0.md)): 자동 번역이 **번역 결과 언어**(기본값 한국어)로 이미 쓰인 본문을 건너뛰어요. 한국어가 아닌 언어로 자동 번역하던 작업실은 **설정 → 생성 기본값 → 자동 번역**에서 이 값을 번역하려는 언어로 바꾸거나 **항상 번역**을 골라 주세요.
- **v0.12.16 이전 버전에서 업데이트** ([v0.12.16 릴리스 노트](releases/v0.12.16.md)): 목적 중심의 도우미 도구 검색, 온디맨드 셸 본문 내보내기(`uimori export`), 간결한 도구 보고서, 프로바이더 이어가기 상태 중복 제거가 추가되었어요. 기존 셸 스크립트가 저장된 리소스/채팅 본문 파일을 직접 읽었다면 사전에 `uimori export`로 본문을 내보내야 해요. 내부 프로바이더 이어가기 형식은 v2로 변경되었으며 v1 이어가기 블롭은 지원하지 않으므로, 진행 중인 생성과 재개 대기 Batch 작업을 완료한 뒤 업데이트하세요. 기존 삽화, 대화, 저장 리소스는 유지되며 데이터 마이그레이션은 필요하지 않아요.
- **v0.12.6 이전 버전에서 업데이트** ([v0.12.6 릴리스 노트](releases/v0.12.6.md)): Vertex 서비스 계정 키 파일을 다시 선택하기 전에 이미 열려 있는 브라우저 페이지를 새로고침해야 할 수 있어요.
- **v0.11.1 이전 버전에서 업데이트** ([v0.11.1 릴리스 노트](releases/v0.11.1.md)): 서버 시작 시 기존의 독립 프롬프트 본문을 서재 프리셋으로 자동 보존한 뒤 현재 프롬프트를 프리셋 참조 방식으로 전환해요. 새로운 요청은 선택한 소스와 명시적 옵션 덮어쓰기를 사용해요. 롤백에 대비해 업데이트 전 백업을 보관하고, 폐지된 API와 평가 설정은 릴리스 노트를 확인하세요. 기존 도우미 대화 페르소나, 원고, 과거 실행 기록은 그대로 읽을 수 있어요.
- **평가 Batch (v0.11.1)** ([v0.11.1 릴리스 노트](releases/v0.11.1.md)): 대기 중이거나 실행 중인 평가 Batch 작업은 업데이트 전에 원래 런타임에서 완료해야 해요. 유지된 두 가지 평가 모드는 모두 유효한 최종 제출 도구 호출이 있어야 하며, 폐지된 `source-bound` 모드는 새 실행에서 비활성화돼요. 새 런타임은 이전 평가 프로토콜을 에뮬레이트하지 않아요.

## 운영자 참고

### 업데이트 알림

- **열려 있는 탭의 새 버전 적용 알림**: 서버가 새 빌드로 교체되면 SSE 연결과 `/api/health`의 빌드 식별자를 비교해 상단에 새로고침 안내를 띄워요. 작성 중인 초안이나 미저장 설정이 있으면 자동 새로고침하지 않고 확인을 거쳐 보호해요.
- **GitHub 릴리스 확인 (`GET /api/update-status`, `POST /api/update-status/check`)**: 기본값으로 서버가 GitHub 최신 릴리스 태그를 12시간 캐시와 `ETag` 조건부 요청으로 확인해 **설정 → 앱 정보**에 표시해요. 외부 통신이 없는 폐쇄망이나 수동 관리 환경에서는 `UIMORI_UPDATE_CHECK=0`으로 끌 수 있어요.

### 유지보수 모드

`GET /api/maintenance`는 현재 상태(`status`), `epoch`, `activeWork`를 반환해요. `POST /api/maintenance`는 `{status:"closed"|"open", reason?:string}` 형식을 받아요. 이 설정은 서버를 재시작해도 유지되며 운영자 API로 제어해요.

유지보수 모드를 닫으면(`closed`) 새로운 쓰기와 worker의 작업 할당을 차단해요. 이미 진행 중인 작업은 계속 실행되어 결과를 저장할 수 있고, 읽기, 로그인, 진단 조회, 취소는 계속 이용할 수 있어요. 거절된 쓰기 요청은 `503 MAINTENANCE_CLOSED`를 반환하며, 브라우저는 작성 중인 초안을 보존해요.

진입이 닫힌 동안 대기 큐에 들어간 작업은 유지보수 모드가 다시 열리면(`open`) 재개돼요. 복구된 Anthropic Batch와 Vertex AI Deferred 작업도 프로바이더에 요청하기 전에 다시 열리기를 기다려요. 지연된 자동 제목 생성은 적격한 첫 번째 완료 응답을 사용하며, 이미 시작된 제목 생성 요청은 자동으로 재실행하지 않아요. 그 밖의 결과가 불명확한 중단 작업은 기존의 명시적 재시도 규칙을 유지해요.

`activeWork`에는 실행 중인 본문·번역·삽화 작업, 활성 도우미 턴, 실행 중인 예약·수동 백업과 백업·아카이브 스트리밍 다운로드(전송이 끝날 때까지), 그리고 진행 중인 HTTP 쓰기 요청(클라이언트가 전송 도중 연결을 끊으면 자동 해제)이 포함돼요. 따라서 운영자는 앱을 정지하기 전에 진행 중인 쓰기와 스냅샷 작업이 끝날 때까지 대기할 수 있어요.

`UIMORI_MAINTENANCE=1`로 시작하면 DB 진입과 읽기만 허용하고 작업 복구나 worker는 시작하지 않아요. 이것은 읽기 전용 SQLite 열기가 아니므로 원본 DB 하나만으로 검증하지 말고 반드시 복사본으로 검증하세요. 이 부팅 모드는 API를 통해 열 수 없어요.

Oracle 실행기는 이러한 진입 제어와 부팅 경계를 사용해 진행 중인 작업을 기다리고, 후보 데이터베이스 복사본을 검증한 뒤 배포 후 쓰기를 다시 열어요. 별도의 이미지·백업·복구 점검 옵션은 `npm run release:oracle -- --help` (`scripts/release-oracle.mjs`)에서 확인할 수 있어요.
