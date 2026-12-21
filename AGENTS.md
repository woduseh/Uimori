# Uimori

개인용 셀프 호스팅 창작 웹앱(한국어 UI 전용). `docs/*.md`와 `docs/skills/`는 `dist/docs`에 패키징되는 제품·도우미 가이드다.

- **설계 지향**: 더 강해질 모델과 에이전트가 자유롭고 창의적으로 일할 수 있도록, 불필요한 제약·절차 강요·과잉 방어 장치(일반 CRUD의 `expectedRevision`, 멱등성 영수증 등)를 덜어내고 단순하고 개방적인 구조로 불편을 줄인다.
- **보호 경계**: 저장 원고·서재, 장문 편집 초안, `v0.18.0` 이후 `.uimori`/`.chat.uimori` 백업 및 지원 범위 DB 무손실 자동 마이그레이션, 유료 모델 호출 비반복, 인증 세션·API 키 비노출.
- **개발 · 릴리스 자율 완주**: 일반 개발 변경은 로컬 검증 통과 후 브랜치 → 커밋 → 푸시 → PR → `quality` CI 통과 → 스쿼시 머지까지(`main`은 `quality` 필수 + `strict: false`라 다중 PR은 `npm run pr:wave`로 일괄 감사·병렬 CI 대기·연속 머지 가능), 버전 릴리스(`npm run release:cut`)와 Oracle 운영 배포(`npm run release:oracle`)도 빌드·테스트·스모크 통과를 전제로 작업 목표상 자연스럽거나 요청된 경우 `release-suite` 절차에 따라 자율 완주한다(비상 판단: [docs/dev/ORACLE-RELEASE.md](docs/dev/ORACLE-RELEASE.md)).
- **사전 승인 경계**: CI 게이트(`.github/workflows/quality.yml`)·린트 규칙(`biome.json`)·브랜치 보호 약화 및 복구 불가능한 파괴 작업은 사전 승인을 받는다.
- **검증 · 지도**: 개발 중 `npm run check:fast -- --fix`, PR 전 `npm run quality:full`(백업 테스트에 임시 폴더 하드 링크 필요), UI 시각 점검 `npm run ui:snap`, 브라우저 회귀 `npm run verify`(`tests/<file>.spec.ts[:line]` 또는 도메인 지정; 구조·DB·도메인 진입점: [docs/dev/REPO-MAP.md](docs/dev/REPO-MAP.md)).
