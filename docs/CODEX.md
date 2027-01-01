# Codex 에이전트 연결

Uimori 서버에서 공식 Codex CLI의 App Server를 실행하고 개인 ChatGPT 구독 계정으로 로그인해 사용하는 연동 안내예요.

- **프로토콜 및 주소**: 프로토콜은 `codex-app-server-v1`, 프로바이더 접속 주소는 고정값 `codex://local`을 사용해요.
- **지원 역할**: 본문 집필, 번역, 컨텍스트 요약(실행 중 읽기 정리), 선택 문장 수정(`selectionRevisionModel`), 삽화 프롬프트(및 `refusalFallbackModel`·`storyboardFallbackModel`), 채팅 제목(`titleModel`), 확장 호출(카드 스크립트·네이티브 작품 보조 호출, `scriptModel`)에서 동일한 Codex 모델 프리셋을 지정해 활용할 수 있어요.
- **판단 호출과 삽화 처리**: 로어 선별, 본문·번역 거절 판정, 삽화의 번역 위치 연결은 별도의 [판단 프로바이더](PROVIDERS.md#판단-프로바이더)(기본 TypeSafe AI / JEV)가 담당해요. Codex의 공식 이미지 생성 도구는 **설정 → 삽화**의 장면 삽화 생성에서만 사용하며, 텍스트 호출 턴에는 `features.image_generation=false`를 명시해요. 자세한 삽화 규약은 [장면 삽화](ILLUSTRATIONS.md)를 참고해 주세요.

인앱 도우미 대화 연결은 [Antigravity ACP 도우미 연결](SELF-HOST.md#antigravity-acp-도우미-연결)을 참고하세요.

이 연결은 사용자가 직접 운영하는 개인용 오픈소스 설치를 전제로 해요. [OpenAI의 App Server 인증 안내](https://learn.chatgpt.com/docs/app-server#auth-endpoints)에 따라 상업 서비스나 다른 사용자에게 제공하는 호스팅에는 이 로그인을 사용하지 마세요.

---

## 준비와 로그인 절차

### 1. Codex CLI 설치 및 버전 확인
서버 환경에 공식 Codex CLI를 설치해요. Windows 포터블에 포함된 Node는 우이모리 실행과 복원에 사용할 수 있어요. Codex CLI는 별도로 준비하고, 관리형 Codex 업데이트를 쓰려면 서버에서 `npm`을 실행할 수 있어야 해요.
- **요구 버전**: **0.180.0 이상**을 요구해요.
- 서버 시작 시와 **설정 → 에이전트와 구독 → Codex** 카드에서 바이너리와 요구 버전을 자동으로 확인해요(수동 확인이 필요하면 서버 셸에서 `codex --version`을 실행하세요).

### 2. 서버 환경변수 설정
서버 환경에 다음 변수를 설정하고 Uimori 앱을 시작해요 (기본값은 비활성화 상태예요).
- `UIMORI_CODEX_ENABLED=1`: Codex 연동을 활성화해요.
- 시스템 PATH의 실행 파일 및 일반적인 npm 전역 설치 경로를 자동으로 탐색해요. 자동 탐색이 되지 않으면 `UIMORI_CODEX_EXECUTABLE`에 실제 `codex` (Windows의 경우 `codex.exe`) 바이너리의 절대 경로를 직접 지정해요.
- `.cmd`, `.bat`, `.ps1` 래퍼 스크립트나 임의의 명령 문자열은 보안상 허용되지 않아요.

### 3. ChatGPT 디바이스 로그인
1. 브라우저에서 **설정 → 에이전트와 구독**의 **Codex** 카드로 이동해요.
2. **ChatGPT로 로그인** 버튼을 눌러요.
3. 화면에 표시된 인증 코드를 OpenAI 공식 디바이스 인증 페이지(`https://auth.openai.com/codex/device`)에 직접 입력해요.
4. 로그인은 서버의 공식 Codex 프로세스가 직접 처리해요. 계정에서 device-code 로그인이 허용되어 있어야 하며, 토큰 직접 붙여넣기나 기존 로컬 CLI 로그인 가져오기 기능은 제공하지 않아요.

### 4. 모델 프리셋 등록 및 배정
1. **설정 → 프로바이더와 모델**로 이동해 **Codex, ChatGPT 구독** 프로바이더를 저장해요.
2. 모델 목록을 조회한 후 원하는 모델 프리셋을 저장해요 (모델 목록 조회 시에는 생성 요청이 발생하지 않아요).
3. 각 기능의 모델 선택 화면에서 해당 Codex 프리셋을 지정해요.

### 다중 기기 공유 및 연결 해제
- **서버 단위 연동**: 연결 상태는 개별 브라우저가 아니라 Uimori 서버에 저장돼요. PC와 모바일 브라우저 모두 같은 서버의 단일 Codex 로그인과 구독 한도를 함께 공유해요 (다중 사용자 구독 중계 서비스로는 설계되지 않았어요).
- **구독 상태 조회**: 로그인 전에는 안내 문구와 **ChatGPT로 로그인** 버튼이 보이고, 연결 후에는 플랜·CLI 버전(인라인 업데이트 포함)과 함께 공식 `account/rateLimits/read`가 반환하는 구독 사용량(남은 비율·초기화 시각) 및 사용 가능한 크레딧을 상태 카드로 표시해요. 크레딧 정보가 없으면 해당 행을 생략하고, 잔액 수치가 없으면 사용 가능 여부만 표시해요(조회 시 모델 생성이나 결제가 발생하지 않음). 카드 하단에서 **프로바이더와 모델** 이동과 **연결 해제**를 바로 실행해요.
- **연결 해제**: **설정 → 에이전트와 구독**의 Codex 카드에서 **연결 해제**를 누르면 진행 중인 Codex 작업과 대기열을 즉시 중단하고 Uimori 전용 로그인을 해제해요.

---

## 개인 서버 및 Docker 환경 구성

기본 Compose와 [Tailscale 구성](TAILSCALE-DEPLOY.md)에서는 `.env.self-host`에 빌드용 버전과 실행 시 활성화 옵션을 지정하고 앱 이미지를 다시 빌드해요. Tailscale을 쓰면 아래 명령의 `build`와 `up` 앞에 각각 `-f compose.tailscale.yaml`을 추가해요. [기존 프록시 구성](SELF-HOST.md#기존-리버스-프록시와-ghcr-공식-이미지)은 이미지를 가져와서 실행해요. 공식 이미지에 Codex CLI가 포함되어 있지 않으므로 미리 넣으려면 직접 빌드한 이미지를 `UIMORI_IMAGE`로 지정하세요.

```dotenv
UIMORI_CODEX_VERSION=latest
UIMORI_CODEX_ENABLED=1
```

```sh
docker compose --env-file .env.self-host build app
docker compose --env-file .env.self-host up -d
```

- `latest`는 npm의 안정 버전을 가리켜요. 초기 이미지를 특정 버전(`0.180.0` 등)으로 고정할 수도 있어요. **설정 → 에이전트와 구독 → CLI 자동 업데이트**가 켜져 있으면 서버 시작 3분 후와 12시간마다 활성화한 Codex의 안정 버전을 확인하고 유휴 시 DB 폴더 아래 `cli-tools/`에 반영해요. 예약 확인은 설정 스위치나 `UIMORI_CLI_AUTO_UPDATE=0`으로 끌 수 있어요. `UIMORI_CODEX_EXECUTABLE`로 실행 경로를 고정하면 Codex는 자동 교체 대상에서 빠져요.
- **Oracle 배포 러너**: 배포마다 `latest` 버전을 조회한 뒤 `0.180.0` 같은 실제 버전 번호로 고정해 이미지를 빌드하고 image label과 배포 기록에 남겨요. 따라서 다음 배포 시 새로운 stable 버전을 자동으로 반영하되, 기존 이미지와 롤백 대상은 유지돼요.
- **인증 파일 보관 경로와 임시 파일 정리**: Compose 환경에서는 `/data` 볼륨 내에 DB와 별도로 `/data/uimori.sqlite.codex` 디렉터리가 생성되어 전용 로그인 세션이 보관돼요. 일반 호스트 실행에서도 `UIMORI_DB` 절대 경로 뒤에 `.codex`를 붙인 디렉터리를 사용해요. 서버는 6시간마다 `<db>.codex` 안의 `generated_images`·`.tmp`·`tmp`·`cache` 및 OS 임시 디렉터리의 `uimori-codex-*` 작업 폴더(24시간 경과 또는 용량 상한 초과)와 `sessions`·`log`·유휴 `logs_*.sqlite`(7일 경과 또는 용량 상한 초과)를 자동 정리해요.
- **백업 주의사항**: JSON 내보내기와 SQLite DB 백업에는 Codex 인증 파일이 포함되지 않아요. 서버를 이전할 때는 새 서버에서 다시 로그인해야 해요. 서버 파일 백업에 이 디렉터리를 포함할 경우 민감한 인증 자료로 취급해 보호해야 해요.
- **환경 조건**: 단일 앱 프로세스, HTTPS 보안 접속 및 인증 접근 조건이 필요해요.

---

## 실행 한도와 주요 정책 요약

| 항목 | 한도 및 동작 정책 |
| --- | --- |
| **일반 텍스트 동시 실행** | 최대 **2개**까지 동시에 진행해요. |
| **요청 대기열 (Queue)** | 일반 텍스트·내부 보조 호출은 최대 **32개**, 삽화 생성 슬롯은 최대 **8개**까지 대기 가능하며 언제든 취소할 수 있어요. |
| **내부 보조 호출 전용 슬롯** | 메인 작가가 호스트 컨텍스트 정리 같은 내부 보조 호출을 기다리는 동안 전용 슬롯 **1개**를 제공해요. 두 일반 슬롯이 모두 차 있어도 내부 보조 호출이 시작될 수 있어요. |
| **삽화 동시 실행** | 삽화 생성은 별도의 독립 슬롯 **1개**(대기열 최대 8개)를 사용해요. |
| **웹 검색 (Web Search)** | 집필 중 별도로 보낸 웹 검색 요청만 `web_search=live`를 사용해요. 삽화 프롬프트(`illustration`)와 다음 입력 제안(`inputSuggestion`)은 `web_search=disabled`(`code_mode=false`), 선택 문장 수정(`selectionRevision`)과 본문 집필을 포함한 나머지 텍스트 요청은 `web_search=cached`로 실행해요. 최신 웹 정보는 출처가 확인된 경우에만 답변에 인용해요. |
| **삽화 생성 턴** | `features.image_generation=true`로 실행하며 검색과 Code Mode는 비활성화해요 ([장면 삽화](ILLUSTRATIONS.md)). |
