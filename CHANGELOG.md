# Changelog

모든 릴리스의 상세 변경 내역과 업데이트 유의사항은 [`docs/releases/`](docs/releases/) 및 [GitHub Releases](https://github.com/woduseh/Uimori/releases)에서 확인할 수 있어요. 아래는 주요 마일스톤 요약이에요.

## 주요 마일스톤

- **`v1.3.0` – `v1.3.2`** ([v1.3.0](docs/releases/v1.3.0.md) · [v1.3.1](docs/releases/v1.3.1.md) · [v1.3.2](docs/releases/v1.3.2.md))
  - v1.3.2에서 본문·삽화 알림과 갤러리를 통해 연 장면이 원문으로 고정되던 문제를 고쳤어요. 원고의 기본 보기를 바꾸면 열어 둔 채팅에도 바로 적용돼요.
  - v1.3.1에서 구형 작업실의 복원 순서, 작품 스크립트의 보조 모델 비용과 원격 파일 전송 안내를 바로잡았어요. 앱 동작과 데이터 형식은 v1.3.0과 같아요.
  - 같은 작품에서 창작 프롬프트로 역할극과 소설을 전환해요. 작품별로 구도·시점·형식·인식 경계를 지정하고, 장면에 참고한 인물과 설정을 확인할 수 있어요.
  - 스키마 30~33 작업실은 사전 백업 후 34로 자동 이관해요. 채팅에만 따로 지정한 시점·인식 경계는 다음 집필 전에 작품이나 프롬프트에서 확인해 주세요.
- **`v1.2.0`** ([v1.2.0](docs/releases/v1.2.0.md))
  - 삽화가 생성되는 동안 읽는 위치를 유지하고, 서재에서 최근 채팅을 이어가거나 장면 목록에서 원문과 번역을 전환할 수 있어요. 모바일 장문 입력과 편집기 탭 이동 시 쓰던 곳을 유지해요.
  - 스키마 30~31 작업실은 사전 백업 후 32로 자동 이관해요. 작품 편집 이력을 다시 압축하고 되돌리기 25단계와 체크포인트를 유지해요.
- **`v1.1.0`** ([v1.1.0](docs/releases/v1.1.0.md))
  - 메인 본문 모델 개방형 `web.search` 실시간 웹 검색 도구 추가(프롬프트 프리픽스 캐시 Zone 1~2 0바이트 불변성 유지, Gemini 2/3/4·OpenAI Responses·Anthropic·Codex 지원 및 `helperModel`·`contextModel` 자동 폴백, 동일 턴 병렬·중복 제거 서브호출과 `web-search` 사용량 분리 집계, 새 채팅·채팅별 토글 및 장면 인스펙터 출처 칩 표시).
- **`v1.0.0` – `v1.0.1`** ([v1.0.0](docs/releases/v1.0.0.md) · [v1.0.1](docs/releases/v1.0.1.md) · [v1.0.0-rc.1](docs/releases/v1.0.0-rc.1.md) · [v1.0.0-rc.2](docs/releases/v1.0.0-rc.2.md))
  - `1.x` 호환성·보안 정책 수립 및 신규 작업실 일일 자동 백업 기본 활성화, `.uimori`/`.chat.uimori` 블롭 SHA-256 스트리밍 검증·자가 복구 가져오기와 영구 `v1.0.0` 호환성 픽스처·1,000장면 복원 검증, Work Script `host-v1` 계약 고정 및 `uimori://capabilities` MCP 리소스, 퍼블릭 도메인 체험 작품 《셜록 홈즈: 베이커가의 기록》과 0턴 작품 옵션 배너·Risu HTML 온보딩 보강, RapidCBS(`compat` 모드) 전환 및 구 JS CBS 평가기 은퇴, GHCR 멀티아키텍처(`amd64`/`arm64`) 공식 이미지와 `compose.proxy.yaml` 리버스 프록시 프리셋, Codex CLI `0.180.0+` 설정 스키마 반영 및 스크롤 그리드 선택 목록 행 겹침 수정.
- **`v0.73.0` – `v0.73.1`** ([v0.73.0](docs/releases/v0.73.0.md) · [v0.73.1](docs/releases/v0.73.1.md))
  - 설정 화면 4개 묶음 재구조화(`백업과 복원`·`로어 컨텍스트`·`화면 모드` 용어 통일), 테마와 색상 5탭 분리, PC↔모바일 워크스페이스 선호 동기화, Gemini·OpenAI 커스텀 디시전 모델명 지원, 서사 스튜디오 2패널 워크벤치 및 모바일 집중 읽기 자동 숨김.
- **`v0.72.0`** ([v0.72.0](docs/releases/v0.72.0.md))
  - 다양한 화면 크기에서 쓰기·읽기 컨텍스트 유지, 컴포저 모듈 피커, 비동기 도우미 상태 조회.
- **`v0.71.0` – `v0.71.8`** ([v0.71.0](docs/releases/v0.71.0.md) · [v0.71.5](docs/releases/v0.71.5.md))
  - 배치 프레젠테이션·O(1) 체크포인트 상속·SQLite 인덱스·SSE 무효화 코얼레싱 등 전반적 성능 최적화, 취소 스트림 본문 보존·복구, 구버전 `.uimori` 폐기 필드 자동 호환, 네이티브 작품 중심 온보딩·안내서, 디렉팅 보드 무과금 ‘지난 이야기’ 요약 카드.
- **`v0.70.0`** ([v0.70.0](docs/releases/v0.70.0.md))
  - 원문 편집·복원 시 스크립트 상태·작품 옵션 보존, 웹·도우미·MCP 첫 장면 생성 일치, 서재 5개 에디터 확장.
- **`v0.67.0` – `v0.69.0`** ([v0.67.0](docs/releases/v0.67.0.md) · [v0.68.0](docs/releases/v0.68.0.md) · [v0.69.0](docs/releases/v0.69.0.md))
  - SQLite 스키마 30→31 정리, 이야기 UI v2, 독립 네이티브 페르소나(`native-persona-v1`)·네이티브 모듈(`native-module-v1`), Phēmē·Hermēneía 네이티브 프리셋 정본화, 전 형식 연결 모듈 지원(`.uimori` v8/v9).
- **`v0.64.0` – `v0.66.0`** ([v0.64.0](docs/releases/v0.64.0.md) · [v0.65.0](docs/releases/v0.65.0.md) · [v0.66.0](docs/releases/v0.66.0.md))
  - QuickJS-NG Wasm 스크립트 엔진(`work.scripts`), 상시 스테이지 레이어(`placement: "stage"`), 드래그 스냅·프레임리스 런처, 한글 초성 설정 검색(`Ctrl+K`).
- **`v0.60.0`** ([v0.60.0](docs/releases/v0.60.0.md))
  - 네이티브 비주얼(Native Visuals) 16:9 VN 무대·7종 액자·표정 컷·가시성 최우선 7단계 Zero-Miss 에셋 해석기.
- **`v0.58.0`** ([v0.58.0](docs/releases/v0.58.0.md))
  - CCv3 제약 없는 네이티브 작품(`native-work-v1`), 다중 해상도 인물·세계 서사 그래프, 분기 안전한 서사 상태 원장, 회상 시간 기준점, 6구역 `Semantic Prompt IR`.

업데이트와 데이터 호환성 정책은 [업데이트 안내](docs/UPDATES.md), [데이터 형식](docs/DATA-MIGRATIONS.md), [버전 호환성 정책](docs/COMPATIBILITY.md)을 참고하세요.
