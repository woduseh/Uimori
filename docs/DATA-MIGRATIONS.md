# 개인 작업실 데이터

Uimori 개인 작업실 데이터베이스의 현재 스키마 버전, 보관 범위, 백업 및 복구 원칙, 기능별 데이터 저장 정책을 안내해요.

## 현재 버전

- **스키마 버전과 형식 식별자**: 개인 작업실 DB는 스키마 **36**, 형식 표시는 `uimori-personal-v1`이에요.
- **초기화 및 호환성 거절 원칙**:
  - 데이터가 없는 빈 DB는 스키마 36으로 새로 초기화해요.
  - 일반 서버에서 기존 스키마 30~35 DB를 처음 열 때는 `VACUUM INTO`로 사전 백업을 만든 뒤 스키마 36으로 이관해요. 파일 이름은 `*.pre-v36-from-v30-*.sqlite`처럼 이전 스키마를 포함해요. `UIMORI_BACKUP_DIR`이 존재하는 디렉터리면 그곳에, 그 외에는 DB 옆에 저장해요. `UIMORI_MAINTENANCE=1`로 검증 부팅하면 이관 전 백업을 만들지 않으니 별도 사본을 사용하세요.
  - 스키마 29 이하 또는 미래 버전 스키마, 다른 형식의 파일은 DB를 변경하기 전에 명시적으로 열기를 거절해요.
  - 호환되지 않는 DB 파일을 자동으로 초기화하거나 덮어쓰지 않아요. 스키마 15~29는 [구형 DB 이관 경로](UPDATES.md#구형-db-이관-경로)에 따라 중간 버전을 거쳐요.
- **채팅 중심의 단일 소유권 모델**: 채팅이 원문 머리(head)와 실행 상태의 유일한 소유자예요. 채팅 내부의 장면 갈림길(`head_revision` 전환·비파괴 되감기)과 자료를 복사한 독립 채팅 분기를 모두 지원해요.
- **수동 자료 체크포인트**의 신규 생성과 MCP 도구 제공을 종료했어요. `app_metadata`의 기존 `resource-checkpoint:*` 저장본과 참조 자산은 `1.x` 동안 보존하고 `v2.0`에서 일괄 정리해요.
- **스키마 36의 기동 시 정리**에서는 구 모델 연결 테스트 작업과 중복 방지 인덱스를 한 트랜잭션에서 삭제해요. 자료의 자동 편집 이력(`resource_undo_entries`), 분기별 장면 상태(`scene_checkpoints`), 모델 사용량(`attempts`)은 유지해요.
- **v35 → v36 OpenAI Batch 지원**
  - `provider_batches`의 프로토콜 제약에 `openai-responses-v1`과 `openai-chat-v1`을 추가해요. 기존 Google AI Studio·Vertex AI·Anthropic의 작업 순서, 원격 식별자, 요청 해시와 결과는 그대로 유지해요.
  - 기존 모델의 실행 방식과 요금은 바뀌지 않아요.
- **v34 → v35 다음 입력 제안 저장**:
  - 생성된 다음 입력 제안 후보와 리롤 누적 이력(슬롯별 최대 12개, 빈 입력창·초안 이어쓰기 분리 보관)을 보관하는 경량 `chat_input_suggestions` 테이블(`chats`·`sources` `ON DELETE CASCADE`)을 추가해요. 새로고침, 채팅 이동, 기기 전환 뒤에도 현재 장면의 제안을 그대로 이어서 볼 수 있고, 장면 본문이 수정되면 해시 비교로 자동 무효화하며 채팅당 최근 8개 장면까지만 유지해요.
- **v33 → v34 채팅별 장면 설정**
  - 기존 `chat_turn_frame.defaults_json.sceneOverrides`(구형 대체문 `restricted` 포함)는 원문을 보존한 채 `scene_context.scene_enabled = 0` 단일 저장소로 무손실 이관하며, 다음 집필에 지정한 회상 기준점·비밀 공개 허용은 유지해요.
  - 예전 채팅별 집필 설정(`defaultPerspective`, `creativeOverrides`)과 일회성 시점·등장인물·장소·상황 태그 설정은 더 이상 적용하지 않아요. 원고와 서사 원장, 과거 요청과 실행 기록은 그대로 보존해요.
- **v32 → v33 네이티브 작품의 집필 설정**
  - 역할극·소설과 서술권은 선택한 프롬프트가 결정해요. 작품에서 프리셋을 따르던 항목과 기존 집필 방식의 기본값은 비워 두고, 그 밖의 구도·시점·형식·맥락 설정만 `work.policy`에 옮겨요. 새 편집기에서 명시한 값은 기본값과 같아도 유지해요. 구형 도구로 같은 작품을 다시 저장할 때도 이전과 같은 명시값은 보존해요. 새 작품으로 복사할 때는 `work.policy`를 포함해야 이런 명시값까지 구분할 수 있어요.
  - 작품의 수정 번호와 이미 확정된 모델 요청은 그대로 유지해요. 되돌리기 이력의 압축 원본은 다시 쓰지 않고, 해당 저장본을 열 때 같은 기준으로 변환해요.
- **v31 → v32 작품 편집 이력**
  - 저장된 작품의 되돌리기 기록을 최대 4개씩 묶어 압축해요. 각 묶음의 최신 저장본은 독립적으로 읽을 수 있고, 내용이 비슷한 앞선 저장본은 바로 다음 저장본을 압축 사전으로 사용해요.
  - 이관할 때는 압축을 풀어 기존 바이트와 일치하는지 확인해요. 최대 25단계의 편집 이력과 각 단계의 서사 그래프는 유지해요.
- **v30 → v31 정리 및 단순화**:
  - 인앱 도우미 세션을 `agy` 단독 구조로 단순화해 `acp_sessions.harness` 열을 제거하고, `narrative_ledger_events.origin` 제약을 `('author','mcp','reanchored','writer')`로 좁혀 은퇴한 `'handover'`·`'extracted'` 값을 정리해요.
  - `chats.settings`의 구 `storyUiStyle` 장르 별칭(예: `'blue-archive'` → `'modern'`)과 `versions(kind='theme')`의 `$.storyUi.baseStyle` 구 별칭을 정본 스타일로 정규화하고, `prompt_workspace`·`profiles`·`provider_settings`의 은퇴 JSON 필드, `app_metadata`의 완료된 일회성 마이그레이션 마커 및 구 `translation-progress:%` 키를 일괄 정리해요.
## 이전 버전의 이관 이력

다음은 과거 릴리스에서 적용한 변경 사항이에요. 현재 앱에서 직접 열 수 있는 범위와 [중간 버전 선택](UPDATES.md#구형-db-이관-경로)을 먼저 확인하세요.

- **v29 → v30 정리 및 표현력 확장**:
  - 서사 그래프·Writeback·도구 조회 체계로 대체된 1세대 보조 테이블 8개(`attachment_blobs`, `acp_session_messages`, `chat_story_guides`, `context_checkpoints`, `context_heads`, `context_commands`, `context_jobs`, `context_job_attempts`)와 `scene_checkpoints.contextCheckpointId`를 정리하고, 대화 문맥 한도 관리를 무과금 슬라이딩 윈도우(`planInputContext`) + 도구 조회(`story.read`)로 단순화해요.
  - 인앱 도우미 세션을 `acp_sessions.harness = 'agy'` 단일 제약으로 정렬하고, 서사 원장 상태를 `status = 'confirmed'` 단일 확정 모델로 통합하며, `narrative_entities.kind`와 `narrative_voice_seeds.channel` SQLite `CHECK` 제약을 자유 슬러그(`length(trim(...)) > 0`)로 개방해요.
- **v28 → v29 확장 및 정리**:
  - 작품 내장 오디오·웹폰트 바이너리 저장소 `media_blobs`(`kind IN ('audio','font')`, `.blobs/sha256/` 콘텐츠 주소 외부화 연동)를 추가하고, 주 집필 모델의 서사 상태 직접 기록(Writeback)을 구분할 수 있도록 `narrative_ledger_events.origin` 제약을 `('author','mcp','handover','reanchored','extracted','writer')`로 확장해요.
  - 구 장면별 변수 테이블 `chat_variable_outputs`의 값을 단일 분기 체크포인트(`scene_checkpoints.variableState`)로 무손실 백필한 뒤, 불필요한 영수증 테이블 `chat_variable_journal` 및 `chat_variable_outputs`를 정리하고 분기별 요약 체크포인트(`contextCheckpointId`)까지 장면 트리 단일 상태 모델로 통합해요.
- **v27 → v28 확장**:
  - 원고(`sources`)를 실행 기록(`runs`)에서 독립시켜 `sources.run_id`를 `NULL` 허용으로 전환하고 `request_text`·`is_opening` 열을 추가해요. 외부 원고 가져오기와 수동 장면 삽입이 더 이상 가짜 `runs` 행을 생성하지 않아요.
  - `app_metadata`에 남아 있던 장면 체크포인트(`scene-checkpoint:*`)와 이미지 메타데이터(`image-meta:*`)를 정식 `ON DELETE CASCADE` 테이블(`scene_checkpoints`, `image_metadata`)로 승격하고, 새 비밀(`narrative_epistemics`)의 기본 공개 정책을 작가 인지 기반 `dramatic_irony`로 정렬해요.
- **v26 → v27 확장**:
  - `narrative_ledger_events.origin` 제약을 `('author','mcp','handover','reanchored','extracted')`로 확장해 opt-in 비동기 서사 원장 자동 추출 제안의 출처를 명시적으로 구분해요. 기존 원장 행과 인덱스는 그대로 보존해요.
  - `lore_context_defaults`와 `profiles`에 옛 JEV 기본값(`judgment.maxInputTokens = 28000`)으로 고착된 항목만 현재 기본값인 `262000`으로 안전하게 상향해요. 사용자가 `28000` 이외의 직접 지정한 값은 건드리지 않아요.
- **v25 → v26 확장**:
  - 네이티브 작품(`format: 'native-work-v1'`)과 인물·세계 서사 그래프, 장면 원장, 턴 프레임을 보관하는 정식 테이블 7개(`narrative_entities`, `narrative_relations`, `narrative_voice_seeds`, `narrative_epistemics`, `narrative_epistemic_holders`, `narrative_ledger_events`, `chat_turn_frame`)와 `sources_chat_identity` 고유 인덱스를 추가해요. 기존 테이블·컬럼과 저장 데이터는 그대로 보존해요.
- **v24 → v25 전환**
  - 기존 도우미 대화는 모두 Antigravity로 유지해요. 새 대화는 실행기와 연결된 세션을 `acp_sessions`에 기록해요. 이미지 원본과 실행기 로그인 정보는 DB에 복사하지 않아요.
  - 실행기가 보관하는 대화 이력은 별개예요. SQLite 백업을 복원해도 CLI 기록이 없으면 해당 대화를 이어갈 수 없어요.
- **v23 → v24 전환**:
  - 앱 내 도우미를 표준 ACP(`agy acp`) 기반으로 교체하면서 구 자체 도우미 하네스 테이블 8개(`helper_conversations`·`helper_messages`·`helper_message_attachments`·`helper_conversation_reads`·`helper_tasks`·`helper_events`·`helper_operations`·`helper_task_attempts`)와 `response_stream_tasks.helper_task_id` 열 및 `helper:%` 컨텍스트 키를 정리해요. 채팅 요청 파일 저장소(`attachment_blobs`)와 과거 비용·토큰 집계용 `attempts` 행은 그대로 보존해요.
  - ACP 도우미 대화 메타데이터를 저장하는 경량 `acp_sessions` 테이블(`chat_id` `ON DELETE CASCADE`)을 추가해요.
- **v22 → v23 정리**:
  - 종료된 계층형 플롯(`outline_nodes`·`outline_links`·`outline_writings`·`outline_focus`·`scene_commands`), 월드 허브(`chat_world_state`), 장면 인라인 메모(`scene_memos`) 테이블을 제거해요.
  - 구 패키지 이미지 배치 잡(`jobs.kind='image'`)을 정리하되 과거 비용·토큰 집계용 `attempts` 기록은 `job_id = NULL`로 분리해 보존하고, `profiles.body`의 `image`/`imageTranslation`과 `versions(kind='content')`의 `package.imageHandoff` 필드를 정리해요.
- **v21 → v22 확장**:
  - `provider_batches`의 `protocol` 제약을 `('anthropic-messages-v1', 'google-gemini-v1', 'vertex-gemini-v1')`로 확장해 과거 Google AI Studio 배치 기록을 그대로 보존하면서 Vertex AI Deferred 실행을 수용해요.
  - 기존 `google-gemini-v1` 모델 프리셋의 `executionMode: 'batch'`와 `vertex-gemini-v1` 모델 프리셋의 `serviceTier`를 정리해 새 Interactions API 및 Vertex Deferred 계약과 맞췄어요.
- **v20 → v21 통합**:
  - `anthropic_batches`를 프로바이더·작업 공통 테이블 `provider_batches`(`owner_kind` `run`/`job`, `protocol` `anthropic-messages-v1`/`google-gemini-v1`)로 통합해 기존 Anthropic Batch 기록을 손실 없이 이관하고 구 `anthropic_batches` 테이블을 제거해요.
- **v19 → v20 정렬**:
  - `chat_variable_states`·`chat_variable_journal`·`chat_variable_outputs` 3개 테이블을 `ON DELETE CASCADE` 외래 키가 포함된 정본 정의로 재구축해 옛 DB와 새 DB의 스키마를 일치시켜요.
  - 작업을 접수할 때 스냅샷에 기록하므로 읽는 곳이 없던 `helper_conversations.limits` 열을 제거해요.
- **v18 → v19 정리**:
  - 전체 테이블 정의를 `server/db/schema-ddl.ts` 단일 출처로 통합해요.
  - 작가 메모·가져온 기록을 `author_notes`·`author_note_heads`·`author_note_commands` 3개 테이블에서 `chat_author_notes` 1개 테이블로 이전해요.
  - `access_sessions`에 400일 슬라이딩 만료용 `last_seen_at` 컬럼을 추가하고 기존 세션을 백필해요.
  - 더 이상 사용하지 않는 유령·레거시 테이블(`helper_artifacts`, `helper_artifact_jobs`, `helper_conversation_groups`, `helper_conversation_memberships`, `helper_message_changes`, `helper_seed_messages`, `outline_reviews`, `chat_lore_overrides`, `chat_override_heads`, `chat_override_operations`, `chat_folders`, `chat_option_operations`, `outline_batches`)을 제거하고, 완료된 `illustration_jobs.input`의 중복 캐시 키와 과거 노이즈 `events`를 정리해요.
- **v17 → v18 확장**:
  - `image_blobs`, `theme_assets`, `font_assets`의 바이너리를 `<db>.blobs/sha256/` 콘텐츠 주소 파일로 외부화하고 `byte_length` 컬럼을 추가해요(백업 다운로드 시에는 단일 `.sqlite` 파일로 자동 하이드레이션해요).
  - 장문 편집기 실행 취소 이력을 `resource_undo_entries` 행 단위 테이블로 분리하고, `versions` 테이블에 `title`·`subkind`·`summary_json` 요약 컬럼을 추가해요.
- **v16 → v17 확장**:
  - 분기 채팅 계보(`chats.forked_from_chat_id`, `chats.forked_from_source_id`), 장면 인라인 메모(`scene_memos`), 월드 허브 상태(`chat_world_state`), 원작 참고 캐릭터 캐해 카드 캐시(`chat_story_guides.cards`)를 정식 테이블·컬럼으로 추가하고 기존 분기 이력을 자동 백필해요.
- **v15 → v16 정식 승격 및 기존 데이터 보존**:
  - `app_metadata`에 흩어져 있던 도메인 키(`chat-pin:*`, `source-title:*`, `reader-dismissed-run:*`, `illustration-presentation:*`, `illustration-continuity:*`, `activity-feed:ack:*`, `helper-read:*`, `bot-defaults:*`)와 `sqlite_sequence` 우회를 정식 컬럼(`chats.pinned_at`) 및 `ON DELETE CASCADE` 정식 테이블(`scene_titles`, `dismissed_reader_runs`, `illustration_presentations`, `illustration_continuity`, `activity_acknowledgements`, `helper_conversation_reads`, `bot_defaults`, `event_sequence`, `prompt_workspace_state`, `response_stream_sequence`)로 승격해요.
  - 기존 도우미 대화와 실행 진단 메타데이터는 스키마 19~23까지 그대로 읽고 이어갈 수 있었어요(사용되지 않던 레거시 `helper_seed_messages`·`helper_conversation_groups`·`helper_conversation_memberships` 테이블은 스키마 19에서 정리했고, 구 자체 도우미 테이블 8개는 스키마 24에서 ACP 기반으로 전환하며 정리했어요).
  - 더 이상 쓰지 않는 `helper_changes` 표는 마이그레이션 시 정리하고, 그 기록만 가리키던 이미지와 테마 자산은 정리 대상으로 넘겨요. 저장된 원고, 자료, 도우미 대화와 작업 결과는 그대로 유지돼요.

## 현재 자료와 보관 범위

- **문맥 및 분기 체크포인트 데이터**: 전체 원고나 프롬프트를 복제했던 완료된 작업 입력은 정리하지만, 현재 진행 중이거나 재시도 가능한 작업이 참조하는 정확한 입력은 보존해요. 변수 현재값과 과거 장면에서 독립 사본을 만들거나 분기·되감기·회상 시 복원하는 변수·로어·작가 노트·삽화 연속성·실시간 작품 옵션(`workControls`)·작품 상태(`workState`) 체크포인트(`scene_checkpoints` 단일 분기 상태 테이블)도 유지해요.
- **원문 텍스트**: 실제 메시지 구성에 사용되는 최초 원문과 최신·직전 수정본을 보관해요. 외부 대화록 가져오기(참고 이미지 없음)와 수동 장면 추가(`story_edit` `append`)는 가짜 `runs` 없이 `sources.run_id = NULL` 단독 원고(`request_text`·`is_opening` 포함)로 저장되며, 원문을 이전 해시와 동일하게 복원하면 검증 완료 이력이 있는 번역 판본이 자동으로 다시 활성화돼요. 원문 편집기의 저장본 비교는 이 범위를 읽어서 제공해요. 진행 중이거나 재시도 가능한 작업이 특정 수정본을 참조하고 있다면 그 작업이 끝날 때까지 해당 저장본을 유지해요. 완료되지 않고 끝난 본문 실행은 고정했던 대화 기록 사본을 정리하고 현재 원문으로 재시도하므로 수정본을 붙잡지 않아요. JEV 판정을 다시 받을 수 있는 실행은 예외로 고정 입력을 유지해요.
- **끝난 실행의 고정 입력 및 이벤트 정리**: 실행이 끝날 때 고정 입력을 정리하고, 완료된 `illustration_jobs.input`의 대형 캐시 필드(`research`, `characterProfiles`, `sceneAppearanceNotes`; 재생성 일관성용 `visualCanon`은 보존)도 즉시 비워요. 일시적인 `events` 행은 7일이 지나면 자동 정리하되 `chat.title.*`와 `chat.forked` 이력은 영구 보존해요. 멱등성 영수증 테이블(`import_operations`)도 원본·재시도 실행이 삭제되어 재실행될 수 없는 고아·만료 재시도 영수증(`retry:*`)을 정리하고 일반 영수증은 최신 500건 이내로 상한을 유지해요(원본 실행이나 활성 재시도가 살아 있는 `retry:*` 영수증은 중복 유료 실행 방지를 위해 보존해요). 실행의 요청·상태·오류·사용량·부분 결과는 바뀌지 않아요.
- **번역 및 실행 메타데이터**: 최신 및 직전 성공 번역 결과와 미완료 작업의 입력을 유지해요. 비용 기록이 있는 작업은 작은 크기의 사용량 및 실행 메타데이터로 남겨요.
- **선택적 장면 제목**: 장면 제목은 `scene_titles` 정식 테이블(`ON DELETE CASCADE`)에 보관해요. 채팅·장면 삭제 시 함께 정리되고, 독립 사본 복사나 개별 백업 시에는 새로운 장면 ID에 이름이 연결돼요.
- **작업 중 이미지 보존**: 진행 중인 작업으로 인해 당장 삭제할 수 없는 이미지 해시는 임시 후보로 보관했다가, 마지막 작업이 끝나거나 서버가 재시작될 때 정리해요. 현재 자료, 복원용으로 남긴 이전 저장본, 미완료 작업이 참조하는 이미지는 보존돼요.
- **브라우저 미저장 초안**: 브라우저의 미저장 초안과 미확정 요청은 서버 DB와 분리되어 있어요. 장문 서재 자료·프리셋 편집기 초안과 채팅·장면 원문/번역 초안은 기기의 IndexedDB 복구 저장소(탭별 격리, 저장 불가 시 `sessionStorage`나 메모리로 대체)를, 읽기 위치는 `localStorage`를 사용하며, 도우미 입력 초안과 미전송 채팅·도우미 첨부 파일은 현재 탭 메모리에 보관해요. 이전 형식의 브라우저 키(예: 세션 저장소의 활동 확인 키, 수정 번호나 복구 토큰이 없는 버퍼)는 읽거나 삭제하지 않아요. 복구 가능한 현재 요청은 기존 요청 키로 서버 수락 여부를 확인하되 자동으로 새 작업을 만들지는 않아요.

- **이전 채팅 복사 기록**: 복사 명령이 기록되지 않은 이전 복사 기록은 고치지 않고 더 이상 복구에 쓰지 않아요. 그 기록의 요청 키로 다시 복사하면 `CHAT_COPY_RECEIPT_UNVERIFIED`(409)를 안내하고 브라우저에 남은 요청 키를 지워서, 다음 시도는 새 사본을 만들어요.

## 복구와 자료 교환

- **지원하는 백업 범위**: 전체 작업실 SQLite 복구(`npm run backup:restore`)는 현재 앱이 지원하는 스키마 30~36 백업을 대상으로 해요. 이전 백업은 [시작 스키마별 경로](UPDATES.md#구형-db-이관-경로)를 따라요. 개별 자료(`.uimori` v1~v10)와 독립 채팅 백업(`.chat.uimori`) 가져오기는 v0.18.0 이후 앱이 만든 파일과 계속 호환돼요. 자동 백업 스냅샷의 `manifest.json`에 있는 `appVersion`과 `schema`로 백업 버전을 확인할 수 있어요.

- **최신 자료와 수정 번호 기준**: 항상 현재 자료와 최신 수정 번호가 복구와 교환의 기준이 돼요. 일반 자료 저장에서 최근 저장본은 최대 25단계(`resource_undo_entries`)까지 되돌리기에 사용되며, 서사 그래프가 붙은 네이티브 작품과 하이브리드 봇은 본문과 서사 그래프를 통합 스냅샷(`WorkUndoEnvelope`)으로 함께 원자적으로 되돌려요. 다만 모든 과거 저장본이나 실행 입력을 영구적으로 재현하지는 않아요.
- **전체 작업실 복구**는 [새 폴더에 복원하는 절차](AUTOMATIC-BACKUPS.md#새-폴더에-전체-작업실-복원하기)를 따르세요. 이전 백업도 미완료 요청의 자동 재전송을 막도록 사본을 준비해요. 서버에 보관된 [자동·수동 백업](AUTOMATIC-BACKUPS.md)을 직접 옮길 때는 스냅샷 폴더와 같은 상위 경로의 `blobs/`도 함께 복사하세요. 원문과 API 키가 들어 있으니 개인 저장소에 안전하게 보관하세요. 외부 Codex 로그인 디렉터리와 Antigravity 홈 디렉터리(`/data/acp-home`)는 DB 백업 범위에 포함되지 않아요.
- **백업 무결성**을 확인하려고 서버는 백업에 필요한 외부 이미지·테마·글꼴·작품 내장 미디어(`media_blobs`: 오디오·웹폰트)의 SHA-256을 대조해요. 백업 파일이 손상됐다면 해시가 맞는 원본으로 다음 백업 때 교체해요. 보관본을 내려받을 때는 DB 해시와 합쳐 넣을 파일의 해시를 확인해요. 일치하는 사본을 찾지 못하면 작업을 중단하고 기존 백업을 남겨요.
- **저장 공간**은 기존 백업과 운영 파일이 하드 링크로 연결된 경우 다음 백업에서 두 파일을 분리할 때 추가로 필요할 수 있어요. 여러 백업에 같은 파일이 들어가면 백업 폴더 안에서는 한 번만 저장해요.
- **개별 자료 교환**: [개별 자료](NATIVE-TRANSFER.md)와 [채팅 백업](CHAT-BACKUP.md)은 현재 사용자 자료를 새 사본으로 가져오며, 내부 실행 기록을 재생하지 않아요.
- 이전 백업은 해당 형식을 지원하던 앱 버전과 함께 보관해요. 전체 복원 시 운영 DB를 덮어쓰지 않고 새 경로에서 사본을 확인해요. 호환 범위 안의 사본은 서버를 시작할 때 자동으로 이관돼요.

### 채팅 실행 설정

- **호출 한도 저장**: 채팅 설정에는 본문 작업의 모델 호출 한도(`maxCalls`)를 저장해요.
- **장면 해설 자동 생성 종료**:
  - 장면 해설 자동 생성 기능은 완전히 종료되었어요.
  - `status` 설정과 역할별 해설 모델은 새로운 생성에 사용하지 않으며, 스키마 `30 → 31` 마이그레이션 시 `prompt_workspace`의 `modelRoutes.status` 항목을 정리해요.
- **기존 데이터 보존**: 기존 DB 및 백업에 남아 있는 과거 `jobs(kind='status')`, `job_results`, `attempts` 사용량 기록은 삭제하거나 다른 작업으로 자동 변환하지 않아요.
- **읽기 화면 및 실행 제어**: 읽기 화면에는 해설을 표시하지 않으며, 기존 job은 진단용으로 조회할 수 있지만 새로운 해설 생성이나 재시도는 허용하지 않아요. 서버가 시작될 때 기존 해설 작업을 다시 실행하지도 않아요.
- **번역 기능 유지**: 실제 본문 번역 기능과 번역 정책은 변함없이 정상 유지돼요.

### 도우미의 과거 가정 장면

- **가정 장면 기능 종료 및 테이블 정리**:
  - 도우미를 통한 가정 장면(artifact) 기능은 종료되었고, 스키마 19에서 사용되지 않던 `helper_artifacts`·`helper_artifact_jobs` 테이블을 정리했어요.
  - 다른 이야기 전개를 시도하려면 채팅 사본을 만든 뒤 일반 집필로 작성해 주세요.
  - 구 자체 도우미 하네스의 `helper_conversations.limits` 열은 스키마 20에서, 나머지 구 하네스 테이블 8개와 `HelperLimits` 경로는 스키마 24에서 모두 정리했어요.

### 삽화 프리셋

- **저장 위치**: 삽화 프리셋은 공통 `versions` 테이블에, 사용자의 선택 상태는 `app_metadata`에 저장해요.
- **기본 프리셋과 하위 호환**:
  - 프리셋 선택이 없는 새 작업실은 내장 기본 프리셋을 사용하며, 사용자가 선택할 때 저장돼요.
  - 기존 프리셋, 사용자 선택 상태, 진행 중인 작업의 고정 입력은 변경하지 않아요. 전체 DB 백업에는 카탈로그와 선택 상태가 모두 포함돼요.
- **v1 및 v2 호환 규칙**:
  - 프리셋 v2는 생성기 정보를 포함하며, 생성 실행 환경은 로컬 공용 설정에 남아요.
  - 생성기가 없는 v1 프리셋 파일은 워크플로가 있으면 ComfyUI, 없으면 Codex로 읽어요.
  - `novelai` 항목이 없는 프리셋 파일은 NovelAI 제외 지침을 빈 값으로 읽어요. NovelAI 토큰은 공통 `credentials` 테이블(`novelai`)에만 저장해요.
  - 설정의 `generator`에는 테스트 모드의 `fixture`만 저장돼요.
  - 새로운 요청은 프리셋에 지정된 생성기를 사용하고, 과거 작업의 재시도는 당시 고정된 생성기를 유지해요.
  - 자세한 사용 및 자료 교환 계약은 [장면 삽화](ILLUSTRATIONS.md#삽화-프리셋)를 참고해요.

### 문단 삽화

- **스키마 및 입력 저장**: `codex.promptModel`이 없는 과거 완료 작업은 그대로 두며, 그런 입력을 실행하면 `ILLUSTRATION_PROMPT_MODEL_REQUIRED`로 실패해요. 새로운 `plan / render / placement`와 타깃 정보는 JSON 입력에 저장해요.
- **표시 선택 메타데이터**: 응답별 대표 이미지, 표시 선택, 번역 위치는 `illustration_presentations` 정식 테이블(`ON DELETE CASCADE`)에 보관해요.
- **삭제 및 교환 범위**: 채팅을 삭제하면 관련 삽화 메타데이터도 함께 정리돼요. 채팅 복사 및 개별 백업 시에는 내부 실행 기록이나 모델 호출 로그 대신 성공한 컷, 변형 그룹, 검증 가능한 위치 정보만 옮겨요.
