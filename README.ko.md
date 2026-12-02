# Uimori

[English](README.md) · **한국어**

긴 원고를 읽고 다음 장면을 이어 쓰는 개인용 창작 웹앱이에요. 내 PC에서 바로 실행하거나, 개인 서버에 올려 PC와 휴대폰에서 같은 작업실을 쓸 수 있어요.

- 봇별로 채팅을 정리·고정하고, 서재 폴더와 Risu 원본 봇·페르소나·모듈을 사용해요.
- 프롬프트와 모델을 따로 설정해요.
- 원문·번역을 직접 편집하고, 채팅을 독립 사본으로 복사해요.
- 이야기 기억과 백업 기능을 제공해요.

> **현재 버전 `v0.37.0` · DB 스키마 20**
>
> 프로바이더 호출과 자체 후처리 오류 경계 분리(내부 결함의 유료 재시도 차단·`UNEXPECTED_FAILURE` 원인 기록·폴백 추정 비용 보존), 도우미 도구 스키마 전수 계약 검증과 읽기 전용 트랜잭션 분리, SQLite 스키마 20 정렬(`chat_variable_*` 외래 키 `ON DELETE CASCADE` 재구축·죽은 열 제거·건너뛴 행 stderr 요약), 그리고 `web/` 최상위 파일 전면 계층 분리(`web/lib` → `web/ui` → `web/features` 단방향 DAG·순환 참조 검사·`core-shared` 청크 분리)를 담았어요. 기존 스키마 20 작업실은 별도 마이그레이션 없이 즉시 열리며, 스키마 15~19 DB는 처음 열 때 `VACUUM INTO` 자동 사전 백업을 남긴 뒤 손실 없이 스키마 20으로 업그레이드해요. 릴리스 노트: [v0.37.0](docs/releases/v0.37.0.md) · [v0.36.0](docs/releases/v0.36.0.md) · [업데이트 안내](docs/UPDATES.md)

## 빠른 시작 (Windows)

**준비물**: Node **26.13.0 이상 26.x**, npm, Chrome 또는 Edge. SQLite는 Node에 포함된 기능을 사용하므로 따로 설치하지 않아요.

1. [GitHub Releases](https://github.com/woduseh/Uimori/releases)에서 `v0.37.0` 릴리스가 공개됐는지 확인해요.
2. 소스를 받아 실행해요.

   ```powershell
   git clone --branch v0.37.0 --single-branch https://github.com/woduseh/Uimori.git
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

1. **채팅 만들기**: **서재 → 봇**에서 자료를 만들거나 고른 뒤 **봇으로 새 채팅**을 눌러요. 왼쪽 탐색에서 봇을 고르고 **새 채팅**을 눌러도 돼요.
   - 봇은 필수이며, 채팅을 만든 뒤에도 채팅 설정에서 소속 봇을 바꿀 수 있어요.
   - 페르소나·프롬프트·창작 프리셋은 선택 사항이에요.
2. **모델 등록**: **설정 → 프로바이더와 모델**에서 프로바이더와 모델을 등록하고 **역할별 모델**에서 역할마다 골라요. API 키는 앱에서 바로 입력해요.
   - 모델 없이도 채팅을 만들거나 작성된 시작문을 사용할 수 있어요. 본문 생성·번역처럼 모델을 실행하는 역할에는 모델 선택이 필요해요.
3. **장면 요청**: 하단 입력창에 장면 요청을 보내요. 기본 전송 키는 Ctrl/Cmd+Enter예요.
4. **번역**: 원고의 **번역 생성**을 누르면 번역을 시작해요. 저장된 번역은 **번역 보기**로 열고, 실패한 번역은 **번역 다시 시도**로 다시 요청해요.
   - 저장된 번역의 보기 전환과 원문·번역 직접 저장은 모델을 호출하지 않아요.

> **판단 프로바이더와 JEV (선택)**: 본문·번역 거절 판정, 로어 관련성, 이미지 배치와 생성 전 검사는 **설정 → 역할별 모델 → 판단 프로바이더**에서 고른 하나의 판단 모델을 함께 써요. 기본값은 **TypeSafe AI / JEV**이며, 프로바이더 추가에서 **TypeSafe AI**를 선택하면 JEV가 모델 목록에 등록돼요. OpenAI, Gemini 및 호환 API를 대신 고를 수도 있어요. 기존 이미지 배치에는 본문 모델이나 판단 모델을 선택해요. 판단 프로바이더를 사용하는 기능에만 키 등록이 필요해요. 새 워크스페이스에서는 본문과 번역의 거절 판정이 모두 꺼져 있어요.

앱 화면은 한국어 단일 인터페이스로 제공되며, 원고·번역·프롬프트는 모든 언어를 그대로 지원해요.

### ChatGPT 구독으로 에이전트 실행 (선택)

개인 ChatGPT 구독으로 에이전트를 실행하려면 [Codex 연결 안내](docs/CODEX.md)에 따라 서버 실행기를 준비하고 **설정 → Codex 연결**에서 로그인해요.

## 개인 Linux 서버에서 사용

[개인 서버 배포 안내](docs/SELF-HOST.md)에 Docker Compose와 Nginx HTTPS 구성이 있어요. 도메인·인증서·접속 토큰을 설정하면 PC와 휴대폰에서 같은 작업실에 접속할 수 있어요. SQLite DB는 영구 volume에 저장해요.

## 버전 확인과 업데이트

- **설정 → 앱 정보**에서 현재 서버의 앱 버전과 빌드 식별자를 확인해요. 앱 버전은 릴리스 번호이며 DB 스키마 번호와는 별개예요.
- 업데이트 알림, 앱 내 설치, 무인 자동 업데이트는 제공하지 않아요.
- 기존 설치는 [수동 업데이트](docs/UPDATES.md#수동-릴리스-업데이트) 절차를 따라요. 운영 중인 Oracle 설치는 [전용 배포 안내](docs/dev/ORACLE-RELEASE.md)를 사용해요.
- 태그나 GitHub Release를 만드는 것만으로는 서버가 업데이트되지 않아요.

## 문서

### 사용 안내

| 문서 | 내용 |
| --- | --- |
| [사용 안내](docs/USAGE.md) | 봇별 채팅 정리·고정, 장면 갈림길·디렉팅 보드, 설정 검색, 프롬프트·창작 프리셋, 번역·독립 채팅 복사, 백업 |
| [플롯과 집필](docs/OUTLINE.md) | 계층형 플롯, 관련 계획 연결, 일반 이어쓰기를 안내하는 진행 중 플롯, 선택한 단위 집필과 원문 점검 |
| [원작 참고](docs/STORY-GUIDE.md) | 선택형 집필 참고문·참고문 미리 생성, 캐해 카드 캐시, 도우미를 통한 원작 질문, 메모·정정 |
| [서재와 프롬프트](docs/LIBRARY.md) · [항목 삭제](docs/DELETION.md) | 자료 분류·폴더·대표 이미지, 삭제 위치와 참조 보호 |
| [Risu 원본 가져오기](docs/RISU-IMPORT.md) | `.charx` 카드·모듈·`.risup` 프롬프트 원본, CBS·Lua·정규식·CSS 실행과 지원 범위 |
| [Risu 자료 내보내기](docs/RISU-EXPORT.md) | 저장한 카드·모듈·프롬프트를 CHARX·RISUM·RISUP으로 내보내기 |
| [Risu Lua API](docs/RISU-LUA-API.md) · [Risu 실행 순서](docs/RISU-RUNTIME-INTEROP.md) · [Risu 프리셋 필드](docs/RISU-PRESET-FIELDS.md) | Uimori가 제공하는 Lua 트리거 함수, CBS·Lua·트리거·정규식이 실행되는 순서, Uimori가 보관하는 프리셋 필드 |
| [읽기 위치·책갈피](docs/READING-STATE.md) | 기기별 이어 읽기, 책갈피와 개인 백업 |
| [원고 검색](docs/MANUSCRIPT-SEARCH.md) | 원문·번역·요청의 본문 검색과 장면 이동 |
| [장면 삽화](docs/ILLUSTRATIONS.md) | Codex 이미지 생성·원격 ComfyUI·NovelAI로 응답별 삽화 생성, 자동 생성·재요청·개수 한도 |
| [도우미 도구](docs/HELPER-TOOLS.md) · [Codex 연결](docs/CODEX.md) | 부분 조회·편집, 설정·작업 제어와 네이티브 실행 |
| [작업실 사용량](docs/USAGE-REPORT.md) | 일별·모델별·용도별 호출·토큰·보고/추정 비용 |
| [앱 설치·완료 알림](docs/PWA.md) | PWA 설치, 원고 캐시 없는 서비스 워커, 명시적 기기별 Web Push |

### 설정과 운영

| 문서 | 내용 |
| --- | --- |
| [프로바이더](docs/PROVIDERS.md) | Vertex·Google AI Studio Gemini, Responses·Chat 호환, Anthropic 실시간·Batch, Vercel, Codex 프로바이더와 합성 시험 |
| [개인 서버 배포](docs/SELF-HOST.md) | Docker Compose, HTTPS, 로그인, 영구 데이터, 모델 API 키와 업데이트 |
| [자동 백업](docs/AUTOMATIC-BACKUPS.md) | 한국 시간 일일 스냅샷, 검증·보관·다운로드 |
| [문제 확인과 실행 상세](docs/DIAGNOSTICS.md) | 작업 상태·오류·남아 있는 실행 입력과 복구 동작 확인 |
| [Oracle 릴리스](docs/dev/ORACLE-RELEASE.md) | 검증·배포 명령, 데이터 보존과 실패 복구 |

### 개발

| 문서 | 내용 |
| --- | --- |
| [개발과 검증](docs/dev/DEVELOPMENT.md) | 검사·정리 명령, 격리 실행, 코드 구조와 증거 보관 |
| [코드 지도](docs/dev/CODE-MAP.md) | 기능별 현행 문서와 구현 진입점 |

## 데이터와 접속

**DB와 백업**

- 기본 DB는 `.local/uimori.sqlite`예요.
- 빈 DB와 [현재 데이터 형식](docs/DATA-MIGRATIONS.md#현재-버전)(스키마 20) DB는 바로 열고, 기존 스키마 15~19 DB는 처음 열 때 `VACUUM INTO` 자동 사전 백업을 남긴 뒤 스키마 20으로 업그레이드해요. 스키마 14 이하 구형 DB는 변경하지 않고 거절해요. 전체 복원과 `.uimori`·`.chat.uimori` 가져오기는 v0.18.0 이후 앱이 만든 백업을 지원하고, 그보다 옛 백업은 당시 앱 버전과 함께 보관해요.
- **설정 → 데이터 관리 → 백업과 복원**에서 SQLite 백업을 저장해요. 개별 자료와 채팅은 새 사본으로 가져올 수 있어요. [백업·격리 DB 사용법](docs/USAGE.md)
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
- RPack을 포함한 제3자 구성 요소의 원본 조건·저작권은 [제3자 고지](THIRD_PARTY_NOTICES.md)를 확인해요.
- 사용자 자료·채팅·생성 결과의 권리는 각자의 이용 조건을 따르며, 앱 소스 라이선스가 자동으로 적용되지 않아요.
- 서버로 제공하거나 수정본을 배포할 때는 [실행 빌드에 맞는 대응 소스 제공 안내](docs/SELF-HOST.md#라이선스와-대응-소스)를 따라요.
