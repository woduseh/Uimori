# Uimori v1.0.0 Permanent Compatibility Fixtures

`1.x` 전 기간에 걸쳐 무손실 자동 마이그레이션과 `.uimori` / `.chat.uimori` 백업 하위 호환성을 회귀 검증하기 위해 고정해 둔 `v1.0.0` 기준 합성 아티팩트입니다.

- **포함 파일**
  - `workspace-backup.db.gz`: 스키마 31 하이드레이션 완료 워크스페이스 백업(gzip 압축 SQLite). 네이티브 작품(모듈 연결, 스크립트 하위 모듈, 커스텀 뷰, CSS, 폰트, 오디오 가이드, 서사 그래프), 네이티브 페르소나, 네이티브 모듈, 레거시 Risu 카드, 분기/회상(`flashback`) `readScope`·`rootWorkState` 이미지 참조·원장·책갈피·장면 제목이 포함된 채팅을 담고 있습니다.
  - `native-work-bundle.uimori`: `v9` 포맷 네이티브 작품·모듈·페르소나 자료 아카이브.
  - `risu-card-bundle.uimori`: `v1` 포맷 레거시 Risu 카드 자료 아카이브.
  - `native-chat-backup.chat.uimori`: 서사 원장·회상 시점·상태 이미지·연결 작품을 포함한 채팅 백업 아카이브.
  - `expected.json`: 복원 후 검증해야 하는 기준 메타데이터 및 해시 기대값.
- **안전 원칙**: 모든 내용은 합성 데이터로만 구성되었으며 개인정보, API 키, 외부 URL을 포함하지 않습니다. `.dockerignore` 및 빌드 출력(`dist/`)에는 포함되지 않습니다.
- **회귀 테스트**: `tests/v1-compatibility-fixtures.test.ts`가 매 CI 실행마다 이 고정 파일을 빈 워크스페이스에 복원하고 수정·재내보내기·재복원 왕복을 검증합니다.
