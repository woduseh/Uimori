# Uimori

개인용 셀프 호스팅 창작 웹앱(한국어 UI 전용). `docs/*.md`와 `docs/skills/`는 `dist/docs`에 패키징되는 제품·도우미 가이드다.

- **보호 경계**: 저장 원고·서재, 장문 편집 초안, `v0.18.0` 이후 `.uimori`/`.chat.uimori` 백업 및 스키마 `v28→v29`(`v27→v29` 포함) DB 무손실 자동 마이그레이션, 유료 모델 호출 비반복, 인증 세션·API 키 비노출.
- **개발 · 릴리스 자율 완주**: 일반 개발 변경은 로컬 검증 통과 후 브랜치 → 커밋 → 푸시 → PR → `quality` CI 통과 → 스쿼시 머지까지, 버전 릴리스(`npm run release:cut`)와 Oracle 운영 배포(`npm run release:oracle`)도 빌드·테스트·스모크 통과를 전제로 작업 목표상 자연스럽거나 요청된 경우 `release-suite` 절차에 따라 자율 완주한다(비상 판단: [docs/dev/ORACLE-RELEASE.md](docs/dev/ORACLE-RELEASE.md)).
- **사전 승인 경계**: CI 게이트(`.github/workflows/quality.yml`), 린트 규칙(`biome.json`), 브랜치 보호 약화 및 복구 불가능한 파괴 작업은 사전 승인을 받는다.
- **단순함**: 일반 CRUD에는 불필요한 `expectedRevision`이나 멱등성 영수증 테이블을 두지 않는다.
- **탐색**은 `npm run focus -- "화면 문구"` 또는 심볼·경로로 시작한다. 검색어 생략 시 현재 변경 기준이다. `--in server/risu`로 좁히고 `--impact`로 두 단계까지의 주요 연결·스타일·후속 검색어를 본다. 반복 수정 후에는 `npm run focus -- --gaps`로 빠진 호출·화면 문구 후보를 확인할 수 있다. [저장소 지도](docs/dev/REPO-MAP.md)에 사용법과 도메인·DB 진입점이 있다.
- **검증**은 개발 중 `npm run check:fast -- --fix`, PR 전 `npm run quality:full`(백업 테스트에 임시 폴더 하드 링크 필요). 브라우저는 별도 실행한다. 추천된 `npm run verify` 명령의 `행@제목키`를 유지하고 불일치 시 다시 탐색한다. 시각 점검은 `--visual`이나 `npm run ui:snap`을 쓴다.
