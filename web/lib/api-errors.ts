import { type AppErrorCode, isAppErrorCode, type ReceivedErrorWire } from '#contracts';
import { ValidationError } from '../../core/validation-error.js';
import { RisuPromptError, risuPromptAppErrorCode } from '../../core/risu-prompt.js';
import { formatNumber } from './format.js';
import { UiError } from './ui-error.js';

type ErrorMessageEntry = string | ((params: Record<string, unknown>) => string);

export const appErrorMessages = {
  MAINTENANCE_CLOSED:
    '업데이트 유지보수 중이라 새 저장과 생성을 잠시 받지 않아요. 작성한 내용은 그대로 두고 유지보수가 끝난 뒤 다시 보내 주세요.',
  STORY_UI_STALE_SOURCE: '이야기 화면이 있는 장면이 바뀌었어요. 최신 장면을 확인해 주세요.',
  STORY_UI_DISABLED: '이 채팅에서 이야기 UI가 꺼져 있어요. 채팅의 생성 설정에서 켤 수 있어요.',
  STORY_UI_INVALID_ACTION: '이야기 화면에서 보낸 선택이나 입력을 확인할 수 없어요.',
  INPUT_TRANSLATION_CANCELLED: '입력 번역이 중단됐어요.',
  INPUT_TRANSLATION_TIMEOUT: '입력 번역이 제한 시간 안에 끝나지 않았어요.',
  INPUT_TRANSLATION_REFUSED: '번역 모델이 이 입력의 번역을 거절했어요.',
  INPUT_TRANSLATION_FAILED: '입력 번역을 완료하지 못했어요. 번역 모델 설정과 연결을 확인해 주세요.',
  INPUT_TRANSLATION_TOO_LONG: (p) =>
    `번역문이 저장 한도인 ${formatNumber(Number(p.limit ?? ''))}자를 넘었어요. 초안을 나누어 번역해 주세요.`,
  SELECTION_REVISION_RANGE_INVALID: '원문에서 퇴고할 구절을 다시 선택해 주세요.',
  SELECTION_REVISION_STALE: '저장된 원문이 바뀌었어요. 초안을 확인한 뒤 다시 요청해 주세요.',
  SELECTION_REVISION_TRANSLATION_STALE: '저장된 번역이 바뀌었어요. 구절을 다시 선택해 주세요.',
  SELECTION_REVISION_TIMEOUT: '퇴고 제안이 제한 시간 안에 끝나지 않았어요.',
  SELECTION_REVISION_CANCELLED: '퇴고 제안 요청이 중단됐어요.',
  SELECTION_REVISION_REFUSED: '선택 문장 수정 모델이 이 구절의 퇴고를 거절했어요.',
  SELECTION_REVISION_FAILED:
    '퇴고 제안을 완료하지 못했어요. 선택 문장 수정 모델 설정과 연결을 확인해 주세요.',
  SELECTION_REVISION_TOO_LONG:
    '제안을 반영하면 원문 저장 한도를 넘어요. 더 짧은 구절로 요청해 주세요.',
  INVALID_REQUEST: '보낸 값이 올바르지 않아요. 입력을 확인해 주세요.',
  REVISION_CONFLICT: '다른 요청이 먼저 반영됐어요. 최신 내용을 확인해 주세요.',
  CHAT_DEFAULT_PERSONA_DELETED:
    '기본 페르소나가 삭제됐어요. 봇 또는 폴더의 기본 페르소나를 다시 선택해 주세요.',
  BOT_DEFAULT_PERSONA_REQUIRED: '기본으로 사용할 페르소나를 선택해 주세요.',
  CHAT_DELETE_HELPER_ACTIVE: '진행 중인 도우미 작업을 취소하거나 완료한 뒤 삭제해 주세요.',
  CHAT_DELETE_WORK_ACTIVE: '진행 중인 생성 또는 보조 작업을 취소하거나 완료한 뒤 삭제해 주세요.',
  CHAT_DELETE_PROVIDER_ACTIVE:
    '프로바이더 요청이 아직 종료되지 않았어요. 요청 종료 후 삭제해 주세요.',
  CHAT_COPY_REMOVED: '이전에 만든 채팅 사본이 삭제됐어요. 새 사본을 만들 수 있어요.',
  CHAT_COPY_RECEIPT_UNVERIFIED:
    '이전 복사 기록을 확인할 수 없어요. 다시 복사하면 새 사본을 만들어요.',
  CHAT_BACKUP_INVALID: '채팅 백업 자료가 올바르지 않아요. 백업 파일을 확인해 주세요.',
  CHAT_TRANSCRIPT_BOT_REQUIRED: '본문을 가져올 봇을 선택해 주세요.',
  CHAT_OPTIONS_CHANGED: '채팅 옵션이 변경됐어요. 입력은 유지하고 최신 설정을 확인해 주세요.',
  CHAT_OPTIONS_PENDING_STALE:
    '다음 요청 옵션의 프롬프트 정의가 바뀌었어요. 창작 옵션에서 선택을 다시 지정해 주세요.',
  CHAT_OPTIONS_EMPTY: '한 개 이상의 옵션을 선택해 주세요.',
  SCENE_CONTEXT_RUN_ACTIVE: '장면 생성 중에는 이전 기록을 변경할 수 없어요.',
  SCENE_DELETE_REFERENCED: '다른 채팅에서 참조하는 장면은 삭제할 수 없어요.',
  SCENE_DELETED_RETRY_UNAVAILABLE: '삭제된 장면이 포함된 작업은 다시 실행할 수 없어요.',
  READING_SCENE_NOT_FOUND: '현재 채팅에서 그 장면을 찾지 못했어요.',
  RUN_RETRY_AUTHORED_FIRST_MESSAGE:
    '작성된 첫 메시지는 생성 요청이 아니에요. 새 장면을 요청해 주세요.',
  RUN_RETRY_REPLACE_LATEST_ONLY:
    '마지막 완료 응답만 교체할 수 있어요. 이전 장면은 새 채팅에서 다시 요청해 주세요.',
  RUN_RETRY_STORY_ADVANCED: '이야기가 이미 진행됐어요. 현재 내용에서 새 요청을 보내 주세요.',
  RUN_REJUDGE_UNAVAILABLE: '보존된 본문의 판정 실패만 다시 판정할 수 있어요.',
  RUN_ACCEPT_PARTIAL_UNAVAILABLE: '본문으로 살릴 수 있는 부분 응답이 없거나 이미 처리됐어요.',
  POSTPROCESS_EMPTY_OUTPUT:
    '카드 출력 처리 또는 이야기 UI 정리 뒤 본문이 비어 있어 반영하지 못했어요.',
  PROMPT_PRESET_ROLE_IN_USE:
    '기본 프롬프트로 사용 중이에요. 현재 프롬프트 설정에서 다른 프리셋을 선택한 뒤 역할을 바꿔 주세요.',
  PROMPT_COMBINATION_MISMATCH: '이 프롬프트의 옵션 조합이 아니거나 옵션 정의가 변경됐어요.',
  PINNED_PROMPT_UNAVAILABLE:
    '이 채팅에 고정한 창작 프롬프트를 사용할 수 없어요. 채팅 설정에서 사용 가능한 프롬프트를 다시 선택하거나 고정을 해제해 주세요.',
  PINNED_PROMPT_NOT_MAIN: '이 채팅에는 창작 프롬프트만 고정할 수 있어요.',
  RESOURCE_CREATION_REMOVED: '이전에 만든 자료가 삭제됐어요. 새로 저장할 수 있어요.',
  RESOURCE_UNDO_UNAVAILABLE: '직전 저장본이 없어요.',
  RESOURCE_CHECKPOINT_NOT_FOUND: '지정한 리소스 체크포인트를 찾을 수 없어요.',
  SCENE_CHECKPOINT_CORRUPT:
    '저장된 장면 상태 체크포인트가 손상되어 안전하게 읽거나 덮어쓸 수 없어요. 백업과 DB 상태를 먼저 확인해 주세요.',
  RESOURCE_BUNDLE_MODULE_CYCLE: '모듈 연결에 순환이 있어요.',
  NATIVE_TRANSFER_DRAFT_CHANGED:
    '확인한 파일 내용이 달라졌어요. 파일을 다시 선택해 내용을 확인해 주세요.',
  BACKUP_LIST_UNAVAILABLE: '백업 목록을 읽지 못했어요. 저장 위치와 권한을 확인해 주세요.',
  BACKUP_UNAVAILABLE: '지금은 백업을 시작할 수 없어요. 잠시 후 다시 시도해 주세요.',
  BACKUP_RUNNING: '이미 백업을 만들고 있어요.',
  NATIVE_TRANSFER_FORMAT:
    '지원하지 않는 자료 파일 형식이나 버전이에요. Uimori의 자료 파일 내보내기로 만든 파일을 선택해 주세요.',
  NATIVE_TRANSFER_MODULE_BINDINGS:
    '연결된 모듈 정보가 맞지 않아요. 필요한 모듈을 포함해 자료 파일을 다시 내보내 주세요.',
  NATIVE_TRANSFER_FILE_INVALID: '자료 백업 파일을 읽을 수 없어요. 파일을 확인해 주세요.',
  NATIVE_TRANSFER_EXPORT_TOO_LARGE: (p) =>
    `자료 백업은 ${p.maxBytes ?? ''}까지 내보낼 수 있어요. 내보낼 자료를 나누어 선택해 주세요.`,
  NATIVE_TRANSFER_IMPORT_TOO_LARGE: (p) =>
    `변환한 자료 백업이 ${p.maxBytes ?? ''}를 넘어요. 자료를 나누어 내보낸 파일을 선택해 주세요.`,
  NATIVE_TRANSFER_EXPIRED: '자료 가져오기가 만료됐어요. 파일을 다시 선택해 주세요.',
  PUSH_TEST_RATE_LIMITED: '잠시 후 다시 테스트해 주세요.',
  PUSH_ENDPOINT_UNSUPPORTED:
    '이 브라우저의 알림 서비스는 지원하지 않아요. 다른 브라우저에서 알림을 켜 주세요.',
  IMAGE_TOO_LARGE: (p) => `이미지는 ${p.maxBytes ?? ''} 이하 파일을 사용해 주세요.`,
  IMAGE_DIMENSIONS_TOO_LARGE: '이미지 해상도나 전체 애니메이션 프레임 크기가 처리 범위를 넘어요.',
  IMAGE_FORMAT_UNSUPPORTED: '지원하지 않는 이미지 형식이에요.',
  IMAGE_INVALID: '이미지를 읽거나 변환하지 못했어요. 파일을 확인해 주세요.',
  IMAGE_NOT_FOUND: '이미지를 찾을 수 없어요.',
  REQUEST_IMAGE_COUNT_INVALID: '참고 이미지는 최대 8장까지 첨부할 수 있어요.',
  REQUEST_IMAGE_UPLOAD_INVALID: '첨부 이미지 업로드를 확인해 주세요. 파일을 다시 첨부할 수 있어요.',
  REQUEST_IMAGE_ANIMATED: '움직이는 이미지는 사용할 수 없어요. 정지 이미지를 첨부해 주세요.',
  REQUEST_IMAGE_FORMAT_INVALID: 'PNG, JPEG 또는 정지 WebP 이미지를 첨부해 주세요.',
  REQUEST_IMAGE_DIMENSIONS_INVALID:
    '이미지 해상도가 처리 범위를 넘어요. 크기를 줄여 첨부해 주세요.',
  REQUEST_IMAGE_TOO_LARGE: '보존할 이미지가 64MiB를 넘어요. 이미지 크기를 줄여 첨부해 주세요.',
  REQUEST_IMAGE_INVALID: '첨부 이미지를 읽거나 변환하지 못했어요. 파일을 확인해 주세요.',
  REQUEST_IMAGE_MISSING:
    '저장된 첨부 이미지를 찾을 수 없어요. 채팅 백업과 이미지 파일을 확인해 주세요.',
  LIBRARY_PROMPT_IN_USE:
    '현재 프롬프트로 사용 중이에요. 현재 프롬프트 설정에서 다른 프리셋을 선택한 뒤 삭제해 주세요.',
  LIBRARY_ITEM_DELETED: '다른 곳에서 삭제된 항목이에요. 목록을 새로 고친 뒤 다시 골라 주세요.',
  SEARCH_CURSOR_STALE: '검색 조건이 바뀌었어요. 처음부터 다시 검색해 주세요.',
  SEARCH_INTERRUPTED: '검색이 중단됐어요.',
  SEARCH_BUSY: '진행 중인 검색이 있어요. 잠시 후 다시 검색해 주세요.',
  SEARCH_TIMEOUT: '검색이 제한 시간 안에 끝나지 않았어요. 검색 범위를 좁혀 다시 검색해 주세요.',
  SEARCH_FAILED: '검색을 완료하지 못했어요. 검색어나 범위를 확인해 주세요.',
  MANUSCRIPT_RANGE_CHANGED: '원고 범위가 바뀌었어요. 내보내기를 다시 열어 범위를 확인해 주세요.',
  MANUSCRIPT_EMPTY: '내보낼 원고가 아직 없어요.',
  MANUSCRIPT_RANGE_INVALID: '내보낼 장면 범위를 확인해 주세요.',
  FONT_NOT_FOUND: '글꼴을 찾을 수 없어요. 글꼴 목록을 다시 불러와 주세요.',
  FONT_TOO_LARGE: (p) => `글꼴 파일은 ${p.maxBytes ?? ''} 이하여야 해요.`,
  FONT_INVALID: '글꼴 파일이 손상됐거나 잘렸어요. 파일을 확인해 주세요.',
  FONT_FORMAT_UNSUPPORTED: 'WOFF2, WOFF, TTF, OTF 글꼴 파일을 선택해 주세요.',
  FONT_STORAGE_FULL: (p) =>
    `글꼴 보관 한도(${formatNumber(Number(p.maxCount ?? ''))}개, ${p.maxBytes ?? ''})에 도달했어요. 쓰지 않는 글꼴을 삭제해 주세요.`,
  THEME_ASSET_STORAGE_FULL: (p) =>
    `테마 자료 파일 보관 한도(${p.maxBytes ?? ''})에 도달했어요. 쓰지 않는 테마를 삭제해 주세요.`,
  THEME_ASSET_NOT_FOUND: '테마 자료 파일을 찾을 수 없어요.',
  THEME_ASSET_MISSING: (p) => `${p.name ?? ''}: 자료 파일을 다시 올려 주세요.`,
  THEME_STORY_UI_MISSING:
    '이 테마에는 이제 이야기 UI가 없어요. 목록을 다시 불러와 이야기 UI가 있는 테마를 골라 주세요.',
  MODEL_REQUIRED: (p) =>
    `설정 > 역할별 모델에서 ${String(p.role ?? '') === 'main' ? '본문' : String(p.role ?? '') === 'translation' ? '번역' : String(p.role ?? '') === 'context' ? '컨텍스트 압축' : String(p.role ?? '') === 'helper' ? '선택 문장 수정' : '필요한'} 모델을 선택해 주세요.`,
  MODEL_UNAVAILABLE: (p) =>
    `${String(p.role ?? '') === 'agent' ? '에이전트 협업에 지정한 모델이나 프로바이더를 사용할 수 없어요. 본문 프롬프트의 에이전트 협업 설정에서 각 에이전트의 모델과 프로바이더의 활성 상태와 인증을 확인해 주세요.' : String(p.role ?? '') === 'main' ? '본문 모델이나 프로바이더를 사용할 수 없어요. 채팅 설정의 고정 모델, 설정 > 역할별 모델, 프로바이더의 활성 상태와 인증을 확인해 주세요.' : String(p.role ?? '') === 'illustration' ? '삽화 모델이나 연결을 사용할 수 없어요. 설정 > 삽화의 모델과 프로바이더의 활성 상태와 인증을 확인해 주세요.' : '선택한 모델이나 프로바이더를 사용할 수 없어요. 설정 > 역할별 모델과 프로바이더의 활성 상태와 인증을 확인해 주세요.'}`,
  MANUSCRIPT_TRANSLATION_MISSING: (p) =>
    `저장된 유효 번역이 없는 장면이 ${formatNumber(Number(p.total ?? ''))}개 있어요: ${p.scenes ?? ''}. 번역을 완료하거나 범위를 바꿔 주세요.`,
  ILLUSTRATION_NOT_FOUND: '삽화를 찾을 수 없어요. 다른 창이나 도우미가 삭제했을 수 있어요.',
  ILLUSTRATION_GENERATOR_UNCONFIGURED: '설정 → 삽화에서 프리셋과 생성 환경을 확인해 주세요.',
  ILLUSTRATION_CODEX_CONTENT_BLOCKED: '노골적인 성적 묘사로 판단해 이 컷을 차단했어요.',
  ILLUSTRATION_ACTIVE: '이 컷은 생성 중이에요.',
  ILLUSTRATION_PLAN_ACTIVE: '이 응답의 삽화 구간을 고르고 있어요.',
  ILLUSTRATION_TARGET_UNAVAILABLE: '이 삽화의 원문 구간을 확인할 수 없어요.',
  ILLUSTRATION_TARGET_CONFLICT:
    '그 사이에 같은 구간의 삽화가 추가됐어요. 새 삽화 생성으로 다시 골라 주세요.',
  ILLUSTRATION_PRESENTATION_CHANGED: '삽화가 갱신됐어요. 다시 선택해 주세요.',
  ILLUSTRATION_LIMIT_REACHED:
    '이 장면의 삽화 개수 한도에 도달했어요. 삽화를 삭제하거나 설정 → 삽화에서 장면당 최대 개수를 늘려 주세요.',
  ILLUSTRATION_MODEL_REQUIRED: '설정 → 삽화에서 Codex 삽화 모델을 선택해 주세요.',
  ILLUSTRATION_MODEL_UNAVAILABLE:
    '삽화 모델 또는 연결을 사용할 수 없어요. 모델 프리셋과 연결 상태를 확인해 주세요.',
  ILLUSTRATION_CODEX_CONNECTION_REQUIRED: 'Codex 삽화 모델은 Codex 연결의 모델 프리셋이어야 해요.',
  ILLUSTRATION_PROMPT_MODEL_REQUIRED: '설정 → 역할별 모델에서 삽화 프롬프트 모델을 선택해 주세요.',
  ILLUSTRATION_SOURCE_CHANGED: '원문이 바뀌었어요. 새로고침한 뒤 다시 요청해 주세요.',
  ILLUSTRATION_NOT_RETRYABLE: '완료되거나 진행 중인 삽화는 다시 요청할 수 없어요.',
  ILLUSTRATION_RESERVATION_FAILED: '삽화 작업을 예약하지 못했어요. 설정 → 삽화를 확인해 주세요.',
  ILLUSTRATION_NOT_RECONCILABLE:
    '기록된 ComfyUI 작업 ID가 있는 미완료 삽화만 결과를 확인할 수 있어요.',
  ILLUSTRATION_REFERENCE_UNAVAILABLE:
    '이 채팅에서 사용할 수 없는 참고 이미지가 있어요. 삽화 참고를 다시 불러온 뒤 이미지를 다시 골라 주세요.',
  ILLUSTRATION_REFERENCES_TOO_MANY: (p) =>
    `삽화 참고 이미지는 인물 기본값에 연결된 이미지를 합쳐 최대 ${formatNumber(Number(p.limit ?? ''))}개까지 사용할 수 있어요.`,
  COMFYUI_UNCONFIGURED: '설정 → 삽화에서 ComfyUI 주소를 입력해 주세요.',
  COMFYUI_WORKFLOW_MISSING: '설정 → 삽화에서 ComfyUI 워크플로 JSON을 입력해 주세요.',
  COMFYUI_WORKFLOW_INVALID:
    'ComfyUI 워크플로 JSON이 API 형식(노드 ID → class_type/inputs)이 아니에요.',
  COMFYUI_BASE_URL_INVALID:
    'ComfyUI 주소는 http:// 또는 https://로 시작하고 인증 정보나 쿼리를 포함하지 않아야 해요.',
  COMFYUI_RESULT_UNAVAILABLE: 'ComfyUI 결과를 읽지 못했어요. ‘결과 확인’을 다시 눌러 주세요.',
  NOVELAI_TOKEN_MISSING: 'NovelAI 생성 환경에 Persistent API 토큰을 저장해 주세요.',
  ACP_UNAVAILABLE:
    '도우미 실행기를 사용할 수 없어요. 설정의 에이전트와 구독에서 연결 상태를 확인해 주세요.',
  ACP_LOGIN_REQUIRED:
    '선택한 실행기에 로그인이 필요해요. 설정의 에이전트와 구독에서 로그인 안내를 확인해 주세요.',
  ACP_TURN_BUSY: '이 도우미 대화에서 이미 응답을 생성하고 있어요. 끝난 뒤 다시 보내 주세요.',
  ACP_TURN_CANCELLED: '도우미에게 메시지를 보내기 전에 요청이 취소됐어요.',
  ACP_SESSION_NOT_FOUND: '도우미 대화를 찾을 수 없어요. 다른 곳에서 삭제됐을 수 있어요.',
  ACP_SESSION_EXPIRED: '이 도우미 대화를 이어서 불러오지 못했어요. 새 대화를 시작해 주세요.',
  ACP_PERMISSION_NOT_FOUND: '이 승인 요청은 이미 처리됐거나 만료됐어요.',
  RISU_IMPORT_INVALID_FILE:
    'v3 CHARX, JPEG, PNG, JSON 또는 Risu 모듈 파일인지, 파일 구조와 처리 한도가 맞는지 확인해 주세요.',
  RISU_IMPORT_TOO_LARGE: (p) => `가져올 파일은 ${p.maxBytes ?? ''} 이하여야 해요.`,
  RISU_IMPORT_IMAGES_TOO_LARGE: (p) =>
    `이미지 전체 크기가 ${p.maxBytes ?? ''}를 넘어요. 이미지를 줄인 파일을 선택해 주세요.`,
  RISU_IMPORT_V3_REQUIRED: 'Character Card v3 파일을 선택해 주세요. v2 카드는 지원하지 않아요.',
  RISU_IMPORT_KIND:
    '가져올 자료 종류를 확인해 주세요. 모듈 JSON과 프로젝트 ZIP은 모듈로만 가져올 수 있어요.',
  RISU_IMPORT_DRAFT_CHANGED: '확인한 파일이 달라졌어요. 파일을 다시 선택해 주세요.',
  RISU_IMPORT_PARTIAL_REQUIRED:
    '자동 이식할 수 없는 부분을 확인하고 부분 가져오기에 동의해 주세요.',
  RISU_IMPORT_BUSY: '다른 자료를 준비하는 중이에요. 완료된 후 진행할 수 있어요.',
  RISU_PRESET_INVALID_FILE:
    '지원하는 Risu 프리셋 파일인지 확인해 주세요. 프로젝트 ZIP에는 preset.json, manifest.json과 분리된 텍스트 파일이 함께 있어야 해요.',
  RISU_PRESET_VERSION_UNSUPPORTED:
    '이 프리셋 바이너리 버전은 아직 지원하지 않아요. RisuToki에서 프로젝트로 추출한 ZIP도 가져올 수 있어요.',
  UPLOAD_TOO_LARGE: (p) => `올릴 수 있는 파일은 ${p.maxBytes ?? ''} 이하예요.`,
  UPLOAD_EMPTY: '빈 파일은 올릴 수 없어요. 파일을 다시 선택해 주세요.',
  UPLOAD_NOT_FOUND:
    '올려 둔 파일을 찾을 수 없어요. 검토 시간이 길어져 정리됐을 수 있으니 파일을 다시 선택해 주세요.',
  RISU_EXPORT_MODULE_UNSUPPORTED: '이 모듈에는 내보낼 수 있는 Risu 원문이 없어요.',
  RISU_EXPORT_MODULE_CONFLICT: '이 자료의 모듈 에셋 이름이 겹쳐요. 에셋을 확인해 주세요.',
  RISU_EXPORT_ASSET_UNAVAILABLE:
    '원문에 연결된 에셋 파일을 찾을 수 없어요. 에셋 탭에서 확인해 주세요.',
  RISU_EXPORT_ASSET_PATH: '원문 에셋의 파일 경로가 겹치거나 올바르지 않아요. 에셋을 확인해 주세요.',
  RISU_EXPORT_TOO_LARGE: '내보낼 자료가 파일 크기 한도를 넘었어요.',
  RISU_NATIVE_TIMEOUT:
    'Risu 스크립트가 제한 시간 안에 끝나지 않았어요. 카드나 모듈의 스크립트를 확인해 주세요.',
  RISU_NATIVE_LUA_FAILED:
    'Risu 스크립트 실행 중 오류가 발생했어요. 카드나 모듈의 스크립트를 확인해 주세요.',
  RISU_NATIVE_ACTION_FAILED:
    '이 스크립트 동작은 이미 실패했어요. 현재 본문을 확인한 뒤 다시 실행해 주세요.',
  RISU_NATIVE_ACTION_CANCELLED:
    '이 스크립트 동작은 취소됐어요. 현재 본문을 확인한 뒤 다시 실행해 주세요.',
  RISU_NATIVE_ACTION_INTERRUPTED:
    '이 스크립트 동작이 중단됐어요. 현재 본문을 확인한 뒤 다시 실행해 주세요.',
  RISU_NATIVE_ACTION_RUNNING:
    '이 스크립트 동작이 아직 실행 중이에요. 끝난 뒤 본문을 확인해 주세요.',
  RISU_NATIVE_ACTION_IMAGES_TOO_MANY: (p) =>
    `스크립트가 한 장면에 참고 이미지를 ${formatNumber(Number(p.limit ?? ''))}장보다 많이 묶었어요. 카드나 모듈의 스크립트를 확인해 주세요.`,
  RISU_NATIVE_INTERACTION_EXPIRED:
    '스크립트의 입력 요청이 이미 끝났어요. 창을 닫고 현재 본문을 확인해 주세요.',
  PACKAGE_START_CONVERSATION_STARTED:
    '대화가 진행됐거나 원래 봇의 첫 메시지를 사용할 수 없어 바꾸지 못했어요. 선택 창을 닫고 현재 대화를 확인해 주세요.',
  PACKAGE_START_OWNER_CHANGED: '채팅의 봇 설정이 바뀌었어요. 선택 창을 닫고 다시 열어 주세요.',
  PACKAGE_START_TEXT_TOO_LONG: (p) =>
    `첫 메시지 하나가 ${formatNumber(Number(p.limit ?? ''))}자 저장 상한을 넘었어요. 기본 첫 메시지와 대체 첫 메시지의 길이를 확인해 주세요.`,
  CHAT_TRANSCRIPT_INVALID: '본문 파일의 형식이 올바르지 않아요. 파일 내용을 확인해 주세요.',
  CHAT_TRANSCRIPT_UNSUPPORTED_VERSION:
    '이 버전의 본문 파일은 가져올 수 없어요. 파일을 내보낸 앱과 현재 앱의 버전을 확인해 주세요.',
  CHAT_TRANSCRIPT_INVALID_REQUEST:
    '본문 파일의 요청 문장이 허용 길이를 넘었거나 형식이 잘못됐어요.',
  CHAT_TRANSCRIPT_INVALID_TEXT: '본문 파일에 비어 있거나 허용 길이를 넘은 응답이 있어요.',
  CHAT_TRANSCRIPT_INVALID_TRANSLATION: '본문 파일의 번역 형식이나 길이를 확인해 주세요.',
  CONTEXT_FIXED_INPUT_TOO_LARGE:
    '고정된 입력만으로 모델의 컨텍스트 한도를 넘었어요. 프롬프트와 첨부 자료를 줄이거나 입력 한도가 더 큰 모델을 선택해 주세요.',
  CONTEXT_COMPACTION_ACTIVE: '컨텍스트 정리가 이미 진행 중이에요. 끝난 뒤 다시 시도해 주세요.',
  IMAGE_INPUT_UNSUPPORTED_MODEL:
    '선택한 모델은 이미지 입력을 지원하지 않아요. 본문 모델을 바꿔 주세요.',
  API_KEY_INVALID: 'API 키를 확인해 주세요. 공백 없이 키만 붙여 넣어 주세요.',
  PROVIDER_ENDPOINT_INVALID: '이 프로토콜에 맞는 API 기본 주소를 입력해 주세요.',
  PROVIDER_CONNECTION_UNAVAILABLE:
    '프로바이더 연결을 사용할 수 없어요. 설정 > 프로바이더와 모델에서 연결의 활성 상태와 인증을 확인해 주세요.',
  MODEL_SELECTION_UNAVAILABLE:
    '선택한 모델이 삭제됐거나 모델 또는 연결이 비활성 상태예요. 다른 모델을 선택해 주세요.',
  TITLE_MODEL_UNSET:
    '제목 추천에 사용할 모델이 설정되어 있지 않아요. 설정 > 프로바이더와 모델에서 제목 모델 또는 기본 본문 모델을 지정해 주세요.',
  TITLE_GENERATION_FAILED: '장면 제목을 추천하지 못했어요. 잠시 후 다시 시도해 주세요.',
  VERTEX_SERVICE_ACCOUNT_INVALID: 'Google 서비스 계정 JSON을 확인해 주세요.',
  VERTEX_SERVICE_ACCOUNT_MISSING: '서비스 계정을 먼저 등록해 주세요.',
  VERTEX_CONNECTION_REQUIRED:
    '서비스 계정은 Vertex 연결에서만 사용할 수 있어요. 프로토콜을 확인해 주세요.',
  VERTEX_PROJECT_MISMATCH: '서비스 계정과 API 주소의 프로젝트가 달라요.',
  CODEX_AUTH_BUSY: '다른 Codex 로그인 작업이 진행 중이에요. 끝난 뒤 상태를 다시 확인해 주세요.',
  CODEX_RUNTIME_BUSY: 'Codex가 다른 작업을 처리하고 있어요. 작업이 끝난 뒤 다시 시도해 주세요.',
  CONNECTION_TEST_RUNNING:
    '이 연결의 응답 테스트가 이미 진행 중이에요. 결과가 나온 뒤 다시 시도해 주세요.',
  CONNECTION_TEST_MODEL_DISABLED:
    '비활성화된 모델은 테스트할 수 없어요. 먼저 모델을 활성화해 주세요.',
  REQUEST_FILE_FORMAT_INVALID: '파일 형식을 읽을 수 없어요. 파일을 확인해 주세요.',
  REQUEST_FILE_NAME_INVALID: '파일 이름을 확인해 주세요.',
  REQUEST_FILE_COUNT_INVALID: '파일은 한 요청에 최대 100개까지 첨부할 수 있어요.',
  REQUEST_FILE_UPLOAD_INVALID: '파일을 다시 첨부해 주세요.',
  REQUEST_FILE_CHANGED: '첨부 파일이 저장된 내용과 달라요. 다시 첨부해 주세요.',
  REQUEST_FILE_MISSING: '첨부 파일을 찾을 수 없어요. 다시 첨부해 주세요.',
  REQUEST_FILES_TOO_LARGE: '첨부 파일 전체 크기를 100MB 이내로 줄여 주세요.',
  ILLUSTRATION_PRESET_OBJECT_REQUIRED: '삽화 프리셋 객체가 필요해요.',
  ILLUSTRATION_PRESET_FIELD_TOO_LONG: (p) =>
    `${p.field ?? ''}: 최대 ${formatNumber(Number(p.limit ?? ''))}자의 문자열을 입력해 주세요.`,
  ILLUSTRATION_PRESET_FIELD_INVALID: '삽화 프리셋 설정 값을 확인해 주세요.',
  ILLUSTRATION_PRESET_TITLE_REQUIRED: '프리셋 이름을 입력해 주세요.',
  ILLUSTRATION_PRESET_GENERATOR_INVALID:
    '삽화 생성기는 Codex, ComfyUI 또는 NovelAI를 선택해 주세요.',
  ILLUSTRATION_PRESET_GENERATOR_REQUIRED: '삽화 프리셋의 생성기가 필요해요.',
  ILLUSTRATION_PRESET_FILE_UNSUPPORTED: 'Uimori 삽화 프리셋 v1 또는 v2 파일이 아니에요.',
  THEME_OBJECT_REQUIRED: (p) => `${p.field ?? ''}: 객체가 필요해요.`,
  THEME_FIELD_TOO_LONG: (p) =>
    `${p.field ?? ''}: 최대 ${formatNumber(Number(p.limit ?? ''))}자의 문자열을 입력해 주세요.`,
  THEME_TITLE_REQUIRED: '테마 이름을 입력해 주세요.',
  THEME_COLOR_UNSUPPORTED: (p) => `지원하지 않는 색상 변수: ${p.key ?? ''}`,
  THEME_COLOR_INVALID: (p) => `${p.key ?? ''}: #RRGGBB 형식의 색상을 입력해 주세요.`,
  THEME_STORY_UI_STYLE_REQUIRED: '이야기 UI 테마의 기본 스타일을 선택해 주세요.',
  THEME_ASSETS_TOO_MANY: (p) =>
    `자료 파일은 최대 ${formatNumber(Number(p.limit ?? ''))}개까지 넣을 수 있어요.`,
  THEME_ASSET_NAME_INVALID:
    '자료 파일 이름은 영문 소문자로 시작하는 32자 이하 영문, 숫자, 하이픈이어야 해요.',
  THEME_ASSET_KIND_INVALID: (p) => `${p.name ?? ''}: 글꼴 또는 이미지 자료만 넣을 수 있어요.`,
  THEME_ASSET_HASH_INVALID: (p) => `${p.name ?? ''}: 자료 파일 해시를 확인해 주세요.`,
  THEME_ASSET_DUPLICATE: (p) => `${p.name ?? ''}: 같은 이름의 자료 파일이 이미 있어요.`,
  THEME_FILE_UNSUPPORTED: 'Uimori 테마 파일이 아니에요. Risu 테마의 자동 변환은 지원하지 않아요.',
  THEME_FILE_ASSET_INVALID: '테마 파일의 자료 파일 형식을 확인해 주세요.',
  THEME_FILE_ASSET_MISSING: (p) => `${p.name ?? ''}: 테마 파일에 이 자료 파일이 들어 있지 않아요.`,
  PALETTE_FILE_INVALID: '팔레트 파일을 확인해 주세요.',
  PALETTE_FILE_UNSUPPORTED: 'Uimori 팔레트 v1 파일이 아니에요.',
  RISU_ASSET_ADD_INVALID: '이미지 개수 또는 식별자를 확인해 주세요.',
  RISU_ASSET_REPLACE_STALE: '교체할 이미지가 변경됐어요. 다시 선택해 주세요.',
  RISU_ASSET_MODULE_ICON_CONFLICT:
    '모듈 대표 이미지와 같은 이름의 에셋이 있어요. 모듈 원문에서 해당 항목을 먼저 확인해 주세요.',
  RISU_ASSET_MODULE_DUPLICATE:
    '모듈에 같은 이름의 에셋이 여러 개 있어요. 모듈 원문에서 해당 항목을 먼저 확인해 주세요.',
  TRANSLATION_GUIDE_INVALID: '번역 지침은 instructions와 terms로 구성된 객체여야 해요.',
  TRANSLATION_GUIDE_INSTRUCTIONS_TOO_LONG: (p) =>
    `번역 지침은 ${formatNumber(Number(p.limit ?? ''))}자 이내로 작성해 주세요.`,
  TRANSLATION_GUIDE_TERMS_TOO_MANY: (p) =>
    `번역 표기는 ${formatNumber(Number(p.limit ?? ''))}개 이내의 목록이어야 해요.`,
  TRANSLATION_GUIDE_TERM_INVALID: (p) =>
    `표기 ${p.term ?? ''}: 원문과 사용할 표기를 각각 ${formatNumber(Number(p.limit ?? ''))}자 이내로 입력해 주세요.`,
  TRANSLATION_GUIDE_NOTE_TOO_LONG: (p) =>
    `표기 ${p.term ?? ''}: 조건과 설명은 ${formatNumber(Number(p.limit ?? ''))}자 이내로 작성해 주세요.`,
  LORE_PINNED_BUDGET_EXCEEDED:
    '고정 자료가 설정한 토큰 한도를 초과했어요. 자료를 줄이거나 고정 자료 한도를 조정해 주세요.',
  PACKAGE_NATIVE_RISU_INVALID:
    'Risu 원본 데이터의 구조가 올바르지 않아요. 카드나 모듈은 JSON 객체여야 해요.',
  PACKAGE_NATIVE_RISU_ASSET:
    'Risu 원본의 에셋 항목을 확인해 주세요. 이름, 주소와 이미지 ID가 필요해요.',
  PACKAGE_NATIVE_RISU_LIMIT: 'Risu 원본 데이터가 너무 크거나 너무 깊게 중첩되어 있어요.',
  PACKAGE_NATIVE_RISU_JSON: 'Risu 원본에는 JSON으로 저장할 수 있는 값만 넣을 수 있어요.',
  ILLUSTRATION_PROFILES_INVALID:
    '삽화 외형 프로필을 확인해 주세요. 프로필마다 고유한 ID, 이름과 외형 설명이 필요해요.',
  RISU_NATIVE_PRESET_INVALID: 'Risu 프리셋 원본의 구조가 올바르지 않아요.',
  RISU_NATIVE_PRESET_TOGGLE_KEY: '토글 키가 겹치거나, 120자를 넘거나, 제어 문자를 포함하고 있어요.',
  RISU_CONTENT_INVALID:
    '자료 구조가 올바르지 않아 처리할 수 없어요. 자료를 다시 불러온 뒤 시도해 주세요.',
  PACKAGE_START_INVALID: '첫 메시지 구성이 올바르지 않아요. 봇의 첫 메시지를 확인해 주세요.',
  PACKAGE_START_NOT_FOUND:
    '선택한 첫 메시지를 봇에서 찾을 수 없어요. 봇을 다시 불러온 뒤 첫 메시지를 다시 골라 주세요.',
  RISU_PROMPT_INVALID: '프롬프트 구성이 올바르지 않아요. 블록과 토글 정의를 확인해 주세요.',
  RISU_PROMPT_TOO_LARGE: '프롬프트 구성이 처리 한도를 넘었어요. 블록 수나 내용 길이를 줄여 주세요.',
  CREATIVE_POLICY_INVALID: '창작 정책 설정이 올바르지 않아요.',
  NATIVE_WORK_INVALID: '네이티브 작품 형식이 올바르지 않아요. 입력 내용을 확인해 주세요.',
  NARRATIVE_GRAPH_INVALID: '인물과 세계 구성 형식이 올바르지 않아요. 항목과 연결을 확인해 주세요.',
  NARRATIVE_ENTITY_NOT_FOUND: '대상 인물이나 세계 항목을 찾을 수 없어요.',
  NARRATIVE_ENTITY_SLUG_CONFLICT: '같은 작품 안에 이미 같은 식별자(slug)를 쓰는 항목이 있어요.',
  NARRATIVE_RELATION_NOT_FOUND: '대상 관계 항목을 찾을 수 없어요.',
  NARRATIVE_VOICE_SEED_NOT_FOUND: '대상 대사와 문체 예문을 찾을 수 없어요.',
  NARRATIVE_EPISTEMIC_NOT_FOUND: '대상 비밀과 인식 항목을 찾을 수 없어요.',
  NARRATIVE_EPISTEMIC_SLUG_CONFLICT:
    '같은 작품 안에 이미 같은 식별자(slug)를 쓰는 비밀 항목이 있어요.',
  NARRATIVE_LEDGER_INVALID: '서사 상태 기록 형식이 올바르지 않아요. 항목 내용을 확인해 주세요.',
  NARRATIVE_LEDGER_EVENT_NOT_FOUND: '대상 서사 상태 기록을 찾을 수 없어요.',
  NARRATIVE_LEDGER_PROPOSAL_STALE:
    '제안 이후 장면 본문이 수정되어 바로 확정할 수 없어요. 본문을 확인한 뒤 다시 확정하거나 삭제해 주세요.',
  NARRATIVE_EXTRACT_CONTEXT_MODEL_REQUIRED:
    '서사 상태 자동 감지와 제안 추출을 사용하려면 설정 → 역할별 모델에서 컨텍스트 요약 모델을 먼저 지정해 주세요.',
  NARRATIVE_EXTRACT_NO_SCENE:
    '제안을 추출할 장면이 아직 없어요. 장면을 작성한 뒤 다시 시도해 주세요.',
  NARRATIVE_EXTRACT_FAILED:
    '장면에서 서사 상태 제안을 추출하지 못했어요. 컨텍스트 요약 모델 설정과 연결을 확인해 주세요.',
  NARRATIVE_EXTRACT_TIMEOUT: '서사 상태 제안 추출이 제한 시간 안에 끝나지 않았어요.',
  NARRATIVE_EXTRACT_CANCELLED: '서사 상태 제안 추출이 중단됐어요.',
  NARRATIVE_GRAPH_CONFLICT:
    '다른 탭이나 도우미에서 같은 항목의 일부 필드를 먼저 수정했어요. 양쪽 내용을 비교해 선택 저장해 주세요.',
  NARRATIVE_FRAME_INVALID:
    '장면 연출 설정 형식이 올바르지 않아요. 시점과 인물 구성을 확인해 주세요.',
  NARRATIVE_TIME_ANCHOR_STALE:
    '회상 기준으로 지정한 장면이 수정되었거나 삭제되었어요. 기준 장면을 다시 선택하거나 현재 시점으로 되돌려 주세요.',
  NATIVE_CREATIVE_PROGRAM_INVALID:
    '네이티브 창작 프리셋 형식이 올바르지 않아요. 입력 내용을 확인해 주세요.',
  NATIVE_PRESET_RISUP_UNSUPPORTED:
    '네이티브 창작 프리셋은 .risup 무손실 내보내기를 지원하지 않아요. .uimori 자료 파일로 내보내 주세요.',
  NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE:
    '이 봇의 Risu 요청 훅이 현재 네이티브 창작 프리셋 실행 환경과 호환되지 않아요. 호환되는 프롬프트 프리셋을 선택해 주세요.',
  NATIVE_PHEME_SOURCE_UNVERIFIED:
    'Phēmē V6.1.1 구조가 유지된 프리셋에서만 네이티브 프리셋으로 복제할 수 있어요.',
  WORK_CONTROLS_RUN_ACTIVE:
    '응답 생성 중에는 작품 설정을 바꿀 수 없어요. 작성 중인 내용은 그대로 유지돼요.',
  WORK_CONTROLS_UNAVAILABLE: '이 채팅에는 작품 설정이 없어요.',
  NATIVE_WORK_REQUIRED: '네이티브 작품에서만 사용할 수 있는 기능이에요.',
  NATIVE_WORK_SCRIPTS_REQUIRED: '이 네이티브 작품에는 실행할 스크립트가 없어요.',
} satisfies Record<AppErrorCode, ErrorMessageEntry>;

const themeFields: Record<string, string> = {
  theme: '테마',
  file: '테마 파일',
  title: '테마 이름',
  description: '설명',
  colors: '색상',
  storyUi: '이야기 UI 테마',
  'storyUi.css': '이야기 UI CSS',
  'storyUi.boardCss': '현황 패널 CSS',
  appCss: '앱 CSS',
  messageCss: '본문 CSS',
  templateHtml: '레이아웃 HTML',
  templateCss: '레이아웃 CSS',
  assets: '자료 파일',
  files: '자료 파일',
};
const illustrationPresetFields: Record<string, string> = {
  title: '프리셋 이름',
  description: '설명',
  styleGuidance: '그림 지침',
  'comfyui.workflow': 'ComfyUI 워크플로',
  'comfyui.fixedPositivePrefix': '고정 긍정 앞부분',
  'comfyui.fixedPositiveSuffix': '고정 긍정 뒷부분',
  'comfyui.fixedNegative': '고정 네거티브',
  'comfyui.negativeGuidance': '제외 지침',
  'novelai.fixedPositivePrefix': '고정 긍정 앞부분',
  'novelai.fixedPositiveSuffix': '고정 긍정 뒷부분',
  'novelai.fixedNegative': '고정 네거티브',
  'novelai.negativeGuidance': '제외 지침',
};
const fieldLabels: Partial<Record<AppErrorCode, Record<string, string>>> = {
  ILLUSTRATION_PRESET_FIELD_TOO_LONG: illustrationPresetFields,
  THEME_OBJECT_REQUIRED: themeFields,
  THEME_FIELD_TOO_LONG: themeFields,
};

const MIB = 1024 * 1024;

function sceneList(scenes: unknown, total: unknown): string {
  const numbers = String(scenes).split(',').map(Number);
  const parts = numbers.map((scene) => (scene === 0 ? '첫 메시지' : `장면 ${formatNumber(scene)}`));
  if (typeof total === 'number' && total > numbers.length) parts.push('…');
  return parts.join(', ');
}

function messageValues(
  code: AppErrorCode,
  params: ReceivedErrorWire['params']
): Record<string, unknown> {
  if (!params) return {};
  const values: Record<string, unknown> = Object.fromEntries(
    Object.entries(params).map(([name, value]) => [
      name,
      name.endsWith('Bytes') && typeof value === 'number'
        ? `${Math.round((value / MIB) * 10) / 10} MiB`
        : value,
    ])
  );
  if (code === 'MANUSCRIPT_TRANSLATION_MISSING')
    values.scenes = sceneList(params.scenes, params.total);
  const label = typeof params.field === 'string' ? fieldLabels[code]?.[params.field] : undefined;
  if (label) values.field = label;
  return values;
}

export function appErrorUiMessage(
  code: AppErrorCode,
  params?: ReceivedErrorWire['params']
): string {
  const entry = appErrorMessages[code];
  return typeof entry === 'function' ? entry(messageValues(code, params)) : entry;
}

export function toUiMessage(
  cause: unknown,
  fallback = '작업을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.'
): string {
  if (cause instanceof UiError) return cause.message;
  if (cause instanceof ValidationError)
    return appErrorUiMessage(cause.code, cause.params as ReceivedErrorWire['params']);
  if (cause instanceof RisuPromptError) return appErrorUiMessage(risuPromptAppErrorCode(cause));
  return fallback;
}

function genericError(status: number): string {
  if (status >= 500) return `서버 작업을 완료하지 못했어요. (${status})`;
  if (status === 409)
    return `현재 상태에서는 이 요청을 완료할 수 없어요. 설정과 작업 상태를 확인해 주세요. (${status})`;
  return `요청을 처리할 수 없어요. (${status})`;
}

export function apiErrorMessage(
  wire: ReceivedErrorWire,
  status: number
): { code: string | null; uiMessage: string } {
  if (isAppErrorCode(wire.code))
    return { code: wire.code, uiMessage: appErrorUiMessage(wire.code, wire.params) };
  return { code: null, uiMessage: genericError(status) };
}
