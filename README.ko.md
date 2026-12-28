# Uimori

[English](README.md) · **한국어**

긴 원고를 읽고 다음 장면을 이어 쓰는 개인용 창작 웹앱이에요. 내 PC에서 바로 실행하거나, 개인 서버에 올려 PC와 휴대폰에서 같은 작업실을 쓸 수 있어요.

- 봇별로 채팅을 정리·고정하고, CCv3 제약 없는 네이티브 작품(`native-work-v1`)·네이티브 페르소나(`native-persona-v1`)·네이티브 모듈(`native-module-v1`)·서사 그래프·분기 안전 서사 원장과 기존 Risu 원본 봇·페르소나·모듈을 함께 사용해요.
- 6구역 `Semantic Prompt IR`·네이티브 창작 프리셋과 프로바이더·모델 설정을 따로 관리해요.
- 원문·번역을 직접 편집하고, 회상 시점·장면 갈림길·독립 채팅 사본으로 분기를 자유롭게 오가요.
- 이야기 기억, 작가 노트, 장면 삽화, 독립/전체 백업 기능을 제공해요.

> **현재 버전 `v1.6.0` · DB 스키마 34**
>
> Windows 무설치 포터블 환경의 Antigravity 도우미(`agy.exe`) 원클릭 자동 설치 및 앱 내 Google OAuth 코드 로그인을 연결하고, 첫 화면 온보딩 `Risu 파일 가져오기`와 서재 봇 메뉴 `이 봇으로 본문 가져오기` 동선을 보강했어요. 아울러 `Hermēneía v2.0.0` 재작성(미수정 `v1.3.0` 사본 1회 자동 승격), 번역 2-앵커·삽화 공통 디렉터 프리픽스·반복 보조 호출 자동 캐싱, `GPT-6.3 Astra` 지원, 초장편 85% 히스테리시스 절삭 경계 승계, Risu 다중 파일 세트 드롭존·`.risuChat` 대화 가져오기와 새 모델 빠른 역할 배정을 포함해요. v1.3.x부터 v1.5.6까지는 별도 이관이 필요 없어요. 이전 버전에서 업데이트한다면 [DB 이관 경로](docs/UPDATES.md#구형-db-이관-경로)를 먼저 확인하고 첫 집필 전에 창작 프롬프트와 작품의 인식 경계를 살펴보세요. [변경 이력](CHANGELOG.md) · [호환성 정책](docs/COMPATIBILITY.md) · [업데이트 안내](docs/UPDATES.md)

## 화면 미리보기

![원고지 리더와 디렉팅 보드](docs/images/reader-directing.png)

| 네이티브 작품 스튜디오 (인물과 세계) | 오프닝 갤러리와 새 채팅 | 모바일 리더 |
| :---: | :---: | :---: |
| ![네이티브 작품 스튜디오](docs/images/native-studio.png) | ![오프닝 갤러리](docs/images/opening-gallery.png) | <img src="docs/images/mobile-reader.png" alt="모바일 원고지 리더" width="220" /> |

## 빠른 시작 (Windows)

### 방법 1. 무설치 포터블 패키지 (권장 · Git/Node 설치 불필요)

**준비물**: 64비트 Windows와 최신 **Chrome 또는 Edge**(Chromium 기반 브라우저 전용). Node.js와 SQLite 런타임이 함께 들어 있어요.

1. [GitHub Releases](https://github.com/woduseh/Uimori/releases)에서 최신 Windows 무설치 압축 파일(`uimori-v1.6.0-win-x64.zip`)을 내려받아 원하는 폴더에 **모두 압축 해제**해요.
2. 폴더 안의 **`Uimori 실행.cmd`**를 더블클릭하면 서버가 켜지고 브라우저에서 [로컬 앱](http://127.0.0.1:4310)이 자동으로 열려요 (종료할 때는 실행 창에서 `Ctrl+C`).
3. 새 버전이 나오면 서버를 종료한 뒤 **`Uimori 업데이트.cmd`**를 더블클릭해요. 원고·서재(`data/`)와 백업(`backups/`)은 그대로 보존한 채 앱 런타임(`app/`)만 최신 릴리스로 안전하게 교체해요.

### 방법 2. 소스에서 직접 실행

**준비물**: Node **26.13.0 이상 26.x**, npm, 최신 데스크톱·모바일 **Chrome 또는 Edge**(Chromium 기반 브라우저 전용). SQLite는 Node에 포함된 기능을 사용하므로 따로 설치하지 않아요.

1. [GitHub Releases](https://github.com/woduseh/Uimori/releases)에서 `v1.6.0` 릴리스가 공개됐는지 확인해요.
2. 소스를 받아 실행해요.

   ```powershell
   git clone --branch v1.6.0 --single-branch https://github.com/woduseh/Uimori.git
   cd Uimori
   npm ci
   npm run dev
   ```

3. 브라우저에서 [로컬 앱](http://127.0.0.1:4310)을 열어요.

참고:

- 이미 소스를 받았다면 프로젝트 루트에서 `npm ci`부터 실행해요.
- `npm run dev`는 빌드 후 서버를 시작해요. 이미 빌드했다면 `npm start`로 바로 실행할 수 있어요.
- 이전 서버가 켜져 있으면 해당 터미널에서 Ctrl+C로 종료한 뒤 다시 시작해요.

### 처음 사용할 때

**API 키 없이 둘러보기** — 빈 작업실의 첫 화면 또는 **우이모리 시작 안내**에서 **체험 작품 열기**를 누르면 퍼블릭 도메인 원작 **《셜록 홈즈: 베이커가의 기록》**과 데모 채팅이 추가돼요. 모델을 연결하기 전에도 원고지 리더·서사 상태·책갈피·오프닝 갤러리를 바로 살펴볼 수 있어요.

1. **채팅 만들기**: **서재 → 봇**에서 자료를 만들거나 고른 뒤 **봇으로 새 채팅**을 눌러요. 왼쪽 탐색에서 봇을 고르고 **새 채팅**을 눌러도 돼요.
   - 봇은 필수이며, 채팅을 만든 뒤에도 채팅 설정에서 소속 봇을 바꿀 수 있어요.
   - 페르소나·프롬프트·창작 프리셋은 선택 사항이에요.
2. **모델 등록**: **설정 → 프로바이더와 모델**에서 프로바이더와 모델을 등록하고 **역할별 모델**에서 역할마다 골라요. API 키는 앱에서 바로 입력해요.
   - 모델 없이도 채팅을 만들거나 작성된 시작문을 사용할 수 있어요. 본문 생성·번역처럼 모델을 실행하는 역할에는 모델 선택이 필요해요.
3. **장면 요청**: 하단 입력창에 장면 요청을 보내요. 기본 전송 키는 Ctrl/Cmd+Enter예요.
4. **번역**: 원고의 **번역 생성**을 누르면 번역을 시작해요. 저장된 번역은 **번역 보기**로 열고, 실패한 번역은 **번역 다시 시도**로 다시 요청해요.
   - 저장된 번역을 열거나 직접 수정해도 모델을 호출하지 않아요. 네이티브 작품의 원문을 바꿔 저장할 때는 [작품 스크립트가 보조 모델을 호출](docs/NATIVE-WORK-SCRIPTS.md#보조-모델과-비용)할 수 있어요.

> **판단 프로바이더와 JEV (선택)**: 본문·번역 거절 판정, 로어 관련성, 삽화의 번역 위치 연결은 **설정 → 역할별 모델 → 판단 프로바이더**에서 고른 하나의 판단 모델을 함께 써요. 기본값은 **TypeSafe AI / JEV**이며, 프로바이더 추가에서 **TypeSafe AI**를 선택하면 JEV가 모델 목록에 등록돼요. OpenAI, Gemini 및 호환 API를 대신 고를 수도 있어요. 판단 프로바이더를 사용하는 기능에만 키 등록이 필요해요. 새 워크스페이스에서는 본문과 번역의 거절 판정이 모두 꺼져 있어요.

앱 화면은 한국어 단일 인터페이스로 제공되며, 원고·번역·프롬프트는 모든 언어를 그대로 지원해요.

### 개인 구독으로 도우미·에이전트 실행 (선택)

인앱 도우미는 **Antigravity (`agy acp`)**를 지원하며, **Codex (ChatGPT 구독)**는 모델·삽화 프로바이더로 함께 사용할 수 있어요. 사용할 서버 실행기를 준비한 뒤([Codex 연결 안내](docs/CODEX.md), [Antigravity ACP 도우미 연결](docs/SELF-HOST.md#antigravity-acp-도우미-연결)) **설정 → 에이전트와 구독**에서 로그인, 구독 할당량, NovelAI 삽화 구독, CLI 자동 업데이트(`agy`·`codex`)를 한곳에서 관리해요.

## 개인 Linux 서버에서 사용

[개인 서버 배포 안내](docs/SELF-HOST.md)에 Docker Compose + Nginx HTTPS 구성과 기존 리버스 프록시(Caddy·Traefik·Cloudflare Tunnel 등)용 GHCR 공식 이미지 구성(`compose.proxy.yaml`), 그리고 [Tailscale 배포 안내](docs/TAILSCALE-DEPLOY.md)가 있어요. 도메인·인증서·접속 토큰을 설정하면 PC와 휴대폰에서 같은 작업실에 접속할 수 있어요. SQLite DB는 영구 volume에 저장해요.

## 버전 확인과 업데이트

- **설정 → 앱 정보**에서 현재 서버의 앱 버전과 빌드 식별자를 확인하고, GitHub Releases의 새 버전 여부도 확인할 수 있어요(12시간 캐시, `UIMORI_UPDATE_CHECK=0`으로 비활성화 가능). 서버 빌드가 바뀌면 열려 있는 탭 상단에 새로고침 안내가 떠요. 앱 버전은 릴리스 번호이며 DB 스키마 번호와는 별개예요.
- **설정 → 일반 → 앱과 알림**에서 [PWA로 설치](docs/PWA.md)하면 같은 서버를 독립 창에서 열 수 있어요. 서버는 수동으로 업데이트하고, `agy`·`codex` CLI 자동 업데이트는 **설정 → 에이전트와 구독**에서 관리해요.
- 기존 설치는 [수동 업데이트](docs/UPDATES.md#수동-릴리스-업데이트) 절차를 따라요. 운영 중인 Oracle 설치는 [비상 운영 판단](docs/dev/ORACLE-RELEASE.md)과 `npm run release:oracle`을 사용해요.
- 태그나 GitHub Release를 만드는 것만으로는 서버가 업데이트되지 않아요.

## 문서

RisuAI 카드·모듈·프리셋을 평문 폴더로 편집할 때는 [우이후미](https://github.com/woduseh/Uifumi/blob/main/README.ko.md), 이미지 후보를 검수하고 내보낼 때는 [우이베니](https://github.com/woduseh/Uibeni/blob/main/README.ko.md)를 함께 쓸 수 있어요. 우이모리 네이티브 작품은 작품 스튜디오나 [MCP](docs/HELPER-TOOLS.md)로 편집해요.

### 사용 안내

| 문서 | 내용 |
| --- | --- |
| [사용 안내](docs/USAGE.md) | 봇별 채팅 정리·고정, 장면 갈림길·디렉팅 보드, 설정 검색, 프롬프트·창작 프리셋, 전달 영수증, 번역·독립 채팅 복사, 백업 |
| [읽기](docs/READING.md) · [원문과 번역 편집](docs/EDITING.md) | 장면 메뉴, 모바일 탐색, 구절 수정, 초안 복구와 저장본 비교 |
| [본문 생성과 번역](docs/GENERATION.md) · [입력 한도](docs/CONTEXT-LIMITS.md) · [응답별 작업 현황](docs/TURN-ACTIVITY.md) | 웹 검색과 출처, 다음 요청 예약, 거절과 재시도, 장면별 호출 기록 |
| [네이티브 작품과 서사 엔진](docs/NARRATIVE.md) · [작품 스크립트](docs/NATIVE-WORK-SCRIPTS.md) | 인물과 세계, 작품별 집필 설정, 오프닝과 작품 옵션, 비밀 공개, 회상과 서사 기록, 커스텀 뷰와 QuickJS |
| [프롬프트 실행과 Semantic Prompt IR](docs/PROMPT-RUNTIME.md) · [기본 제공 프롬프트](docs/BUILTIN-PROMPTS.md) | 6구역 Semantic Prompt IR·창작 의도/캐시 분리와 전달 영수증, 정본 네이티브 Phēmē·Hermēneía 프리셋과 선언형 창작 옵션, 레거시 Risu 프롬프트 실행 |
| [서재와 프롬프트](docs/LIBRARY.md) · [항목 삭제](docs/DELETION.md) | 자료 분류·폴더·대표 이미지, 삭제 위치와 참조 보호 |
| [이야기 UI](docs/STORY-UI.md) · [테마 제작](docs/THEME-AUTHORING.md) | `<story-ui>`·`<Canvas>` 상호작용 화면, 디렉팅 보드 현황판, 사용자 레이아웃·팔레트·글꼴·이야기 UI 테마 |
| [로어 컨텍스트](docs/LORE-CONTEXT.md) · [봇 창작 가이드](docs/BOT-CRAFT.md) | 고정·판단 모델·키워드 로어 활성, Uimori와 Risu의 제작 규격 |
| [번역 지침](docs/TRANSLATION-GUIDES.md) · [입력 번역](docs/INPUT-TRANSLATION.md) | 자료별 말투와 표기, 보내기 전에 요청문 번역 |
| [Risu 원본 가져오기](docs/RISU-IMPORT.md) · [Risu 자료 내보내기](docs/RISU-EXPORT.md) | `.charx`·CCv2 카드·모듈·`.risup` 프롬프트, CBS·Lua·정규식·CSS 지원, CHARX·RISUM·RISUP 내보내기 |
| [Risu Lua API](docs/RISU-LUA-API.md) · [Risu 실행 순서](docs/RISU-RUNTIME-INTEROP.md) · [Risu 프리셋 필드](docs/RISU-PRESET-FIELDS.md) | Uimori가 제공하는 Lua 트리거 함수, CBS·Lua·트리거·정규식이 실행되는 순서, Uimori가 보관하는 프리셋 필드 |
| [읽기 위치·책갈피](docs/READING-STATE.md) · [원고 검색](docs/MANUSCRIPT-SEARCH.md) | 기기별 이어 읽기, 패널 전환 시 위치 보존, 책갈피, 본문 검색과 일괄 찾아 바꾸기 |
| [장면 삽화](docs/ILLUSTRATIONS.md) | Codex 이미지 생성·원격 ComfyUI·NovelAI로 응답별 삽화 생성, 스타일 미리보기·갤러리·재요청·한도 |
| [도우미 도구](docs/HELPER-TOOLS.md) · [첨부](docs/HELPER-ATTACHMENTS.md) · [Codex 연결](docs/CODEX.md) | Antigravity 도우미, 부분 조회·편집, 설정·작업 제어와 MCP 도구, Codex 프로바이더 연결 |
| [본문 가져오기](docs/CHAT-TRANSCRIPT.md) · [독립 채팅 백업](docs/CHAT-BACKUP.md) · [독립 자료 교환](docs/NATIVE-TRANSFER.md) | 본문 JSON, 휴대용 `.chat.uimori` 백업, Markdown·HTML·EPUB 원고 내보내기, `.uimori` 자료 묶음 |
| [작업실 사용량](docs/USAGE-REPORT.md) | 일별·모델별·용도별 호출·토큰·보고/추정 비용 |
| [앱 설치·완료 알림](docs/PWA.md) | PWA 설치, 원고 캐시 없는 서비스 워커, 명시적 기기별 Web Push |

### 설정과 운영

| 문서 | 내용 |
| --- | --- |
| [역할별 모델](docs/GLOBAL-MODELS.md) · [생성 설정](docs/MODEL-PARAMETERS.md) · [단가](docs/MODEL-PRICING.md) | 본문·번역·보조 모델 선택, 프롬프트 캐시, 응답 테스트와 비용 추정 |
| [프로바이더](docs/PROVIDERS.md) | Vertex(Interactions·Deferred)·Google AI Studio Gemini, Responses·Chat 호환, Anthropic 실시간·Batch, Vercel, DeepSeek, Codex 프로바이더와 합성 시험 |
| [개인 서버 배포](docs/SELF-HOST.md) · [Tailscale 배포](docs/TAILSCALE-DEPLOY.md) | Docker Compose, Nginx HTTPS·Tailscale Serve/Funnel, 로그인, 영구 데이터, 에이전트 CLI와 업데이트 |
| [자동 백업](docs/AUTOMATIC-BACKUPS.md) · [데이터 형식](docs/DATA-MIGRATIONS.md) · [호환성 정책](docs/COMPATIBILITY.md) · [업데이트 안내](docs/UPDATES.md) | 한국 시간 일일 스냅샷, 검증된 `backup:restore`, 1.x 호환 원칙, 스키마 업그레이드, 수동 업데이트와 롤백 |
| [보안 정책](SECURITY.md) · [변경 이력](CHANGELOG.md) | 인증·API 키·샌드박스 보안 경계, 취약점 제보 절차, 주요 마일스톤 요약 |
| [실행 입력과 보관](docs/EXECUTION.md) · [진단](docs/DIAGNOSTICS.md) | 작업 상태·오류·남아 있는 실행 입력, 복구 동작과 서버 지연·SQL 진단 |

### 개발

| 문서 | 내용 |
| --- | --- |
| [에이전트·개발 기준](AGENTS.md) · [저장소 지도](docs/dev/REPO-MAP.md) | 개방 설계 지향, 보호 경계, 디렉토리 지도, 개발·릴리스 기준과 검증 명령 |

## 데이터와 접속

**DB와 백업**

- 기본 DB는 `.local/uimori.sqlite`예요.
- 빈 DB와 [현재 데이터 형식](docs/DATA-MIGRATIONS.md#현재-버전)(스키마 34) DB는 바로 열고, 기존 스키마 30~33 DB는 처음 열 때 `VACUUM INTO` 자동 사전 백업을 남긴 뒤 스키마 34로 업그레이드해요. 스키마 29 이하의 작업실은 [시작 스키마에 맞는 중간 버전](docs/UPDATES.md#구형-db-이관-경로)을 거쳐야 해요. 전체 작업실 복원(`npm run backup:restore`)은 스키마 30~34 백업을 지원하고, 개별 `.uimori`·`.chat.uimori` 가져오기는 v0.18.0 이후 앱이 만든 파일과 계속 호환돼요. 구형 DB 백업은 당시 앱 버전과 함께 보관해요.
- **설정 → 백업과 복원**에서 SQLite 백업을 저장하고, 전체 작업실 복원은 `npm run backup:restore`([복원 절차](docs/AUTOMATIC-BACKUPS.md#새-폴더에-전체-작업실-복원하기))로 사본을 검증해 준비해요. 개별 자료와 채팅은 새 사본으로 가져올 수 있어요. [백업·격리 DB 사용법](docs/USAGE.md)
- 테스트용 개발 DB를 초기화하려면 서버를 종료한 뒤 `npm run reset:dev`를 실행해요.

**접속**

- 기본은 `127.0.0.1` 로컬 모드이며, `UIMORI_ACCESS_TOKEN`으로 인증을 켤 수 있어요.
- 개인 서버 모드는 `UIMORI_PUBLIC_ORIGIN`에 HTTPS 주소 하나를 지정하고, 32자 이상의 접속 토큰이 필수예요.
- `UIMORI_HOST`로 수신 주소를 정해요. 외부 수신은 개인 서버 모드에서만 허용해요. [접속 조건](docs/SELF-HOST.md#프록시와-접속-조건)

**API 키**

- 프로바이더 API 키와 JEV 키는 앱에서 입력하고 DB에 저장해요.
- 전체 SQLite 백업에는 키와 이미지가 포함돼요. 사용자 DB와 실행 산출물은 Git에서 제외해요.

## 라이선스

- Uimori 프로젝트 소스는 [AGPL-3.0-only](LICENSE)로 제공해요.
- RPack과 RapidCBS를 포함한 제3자 구성 요소의 원본 조건·저작권은 [제3자 고지](THIRD_PARTY_NOTICES.md)를 확인해요.
- 사용자 자료·채팅·생성 결과의 권리는 각자의 이용 조건을 따르며, 앱 소스 라이선스가 자동으로 적용되지 않아요.
- 서버로 제공하거나 수정본을 배포할 때는 [실행 빌드에 맞는 대응 소스 제공 안내](docs/SELF-HOST.md#라이선스와-대응-소스)를 따라요.
