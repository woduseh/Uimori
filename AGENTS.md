# Uimori

Uimori는 재연님이 혼자 쓰는 개인용 셀프 호스팅 창작 웹앱이에요. 복잡한 방어막보다 단순하고 유지보수하기 좋은 코드, 장문 읽기 경험, 그리고 사용자 데이터 보존을 최우선으로 둡니다.

## 5대 보호 경계 (절대 타협하지 않는 기준)

1. **저장된 글과 서재 자료**: 원고·번역·봇·페르소나·프리셋은 어떤 변경이나 실패에서도 손실되지 않는다.
2. **장문 편집기 초안**: 로어북·카드·프리셋·원고 편집 중 작성하던 초안은 오류나 새로고침에서도 살아남는다. (짧은 채팅 입력창은 별도 복구 상태머신을 두지 않는다.)
3. **백업 복원과 마이그레이션**: 기존 DB와 `v0.18.0` 이후 백업(`.sqlite`, `.uimori`, `.chat.uimori`)은 데이터 손실 없이 열리고 복원된다. 스키마 마이그레이션 전에는 `VACUUM INTO` 자동 사전 백업을 남긴다.
4. **유료 생성 비반복**: 본문·번역·삽화 등 유료 모델 호출은 사용자의 명시적 요청 없이 실행되거나 중복 실행되지 않는다.
5. **인증 게이트와 비밀 키**: 외부 접속 게이트(`UIMORI_ACCESS_TOKEN` 세션)와 프로바이더 API 키는 외부에 노출되지 않는다.

## 릴리스와 운영 배포 권한

- 버전 변경(`package.json` version), 태그 푸시, 릴리스 노트 작성, Oracle 운영 배포(`npm run release:oracle`), 저장소 외부 메시지 전송은 **재연님의 명시적 지시가 있을 때만** 수행한다.
- 재연님이 배포·릴리스를 명시적으로 지시하면, 실행 직전 대상 버전과 커밋 SHA를 안내한 뒤 `UIMORI_ALLOW_RELEASE=1`로 버전업·태그 푸시·CI 확인·`release:oracle` 배포까지 원스톱으로 진행할 수 있다.
- 일반 개발 브랜치 생성, 커밋, 푸시, PR 생성·머지는 로컬 검증 통과 후 자율적으로 진행한다.

## 자율 실행 루프

- 큰 개선은 재연님과 방향·범위를 합의한 뒤, 독립적으로 머지 가능한 **Wave 단위(PR 1개 = 기능 축 1개)**로 브랜치 생성 → 구현 → 로컬 검증 → PR → `quality` CI 통과 → 스쿼시 머지(`--delete-branch`)까지 자율적으로 완주한다. (`~/bin`의 `gh-ship --in-place --title ... --body-file ... --cleanup-body-file --merge`로 리베이스·푸시·PR·CI 대기·스쿼시 머지·`main` 동기화를 한 번에 처리할 수 있으며, 병렬 작업 시에는 `wt-init`, 운영 DB·`/data` 읽기 전용 점검에는 `uimori-oracle-sql --overview` / `--stdin`을 사용한다.)
- UI를 바꾼 Wave는 `npm run doctor`·`npm run verify -- browser-smoke`에 더해 변경 화면의 **데스크톱(1440px)·모바일(390px) 라이트/다크 스크린샷을 직접 열어** 줄바꿈·잘림·대비를 확인한다.
- 별도 상태 파일(`STATE.md`·`journal.md`)이나 릴레이 코디네이터 없이 `git log`와 PR 이력을 진실 공급원으로 삼고, 머지가 끝난 브랜치와 임시 산출물은 즉시 정리한다.

## 설계와 작업 원칙

재연님의 개인 작업실이므로 눈치 보거나 과하게 방어하지 말고, 자신감 있고 자유롭게 근본 원인을 고치고 더 나은 구조나 UI 디자인을 적극 제안하세요.

- **삭제 테스트(The Deletion Test)와 완결된 치환**: 추상화·래퍼·호환 레이어를 지웠을 때 복잡도가 사라진다면 그 레이어 자체가 군살이다. 새 구조를 도입하면 `공통 프리미티브 작성 → 호출처 일괄 이전 → 구 경로 삭제`로 한 번에 닫아 다중 지층을 남기지 않는다.
- **명시적 상태머신과 No User Stuck**: 서로 얽힌 boolean 플래그 사다리(`isLoading` + `isError` 등) 대신 판별 유니온(`status`)과 순수 뷰 파생 함수를 써서, 어떤 오류·취소·새로고침에서도 무한 로딩이나 먹통 UI에 갇히지 않게 한다.
- **순수 코어 / 얇은 I/O 셸 & Post-Commit 부수효과**: 도메인 규칙·프롬프트 계산·코덱은 `core/`의 순수 함수로 두고, SSE 알림·웹푸시 같은 부수효과는 SQLite 트랜잭션 커밋 이후에만 발행한다.
- **1인 앱다운 단순함**: 클라이언트·서버가 같은 빌드에서 배포되므로 버전 스큐 방어, 다중 운영자 락, 일반 CRUD(폴더·핀·설정 스위치 등)의 다중 리비전·멱등성 영수증은 두지 않는다. `expectedRevision`은 장문 저작물 저장에만, `requestKey` 멱등성은 유료 생성 경로에만 둔다.

## 검증 기준

- 수정 중 빠른 반복 점검에는 `npm run check:fast`(~3초, `biome check` + 증분 `tsc` + 변경 연관 `vitest`)를 쓰고, PR 직전 전체 확인에는 `npm run quality` 또는 `npm run quality:full` (`quality` → `build` → `test`)을 실행한다.
- 테스트는 **5대 보호 경계와 복잡한 순수 파서/프로토콜(Risu·프로바이더·마크다운)**만 지킨다. 구현을 거울처럼 베끼는 테스트, 문구·CSS 클래스 고정 테스트, 불필요한 실시간 `sleep` 대기는 작성하지 않고 발견 시 정리한다.
- UI 변경 시에는 대표 스모크(`npm run verify -- browser-smoke`)나 실제 화면으로 확인하고, 재연님이 직접 봐야 할 화면을 짧게 짚어준다.

## 주요 참고 문서

- [README.ko.md](README.ko.md) / [README.md](README.md): 제품 개요 및 실행 방법
- [docs/dev/DEVELOPMENT.md](docs/dev/DEVELOPMENT.md) · [docs/dev/CHECKS.md](docs/dev/CHECKS.md): 개발·검증 명령
- [docs/dev/ORACLE-RELEASE.md](docs/dev/ORACLE-RELEASE.md): Oracle 운영 배포 절차
- [docs/dev/CODE-MAP.md](docs/dev/CODE-MAP.md) · [docs/dev/UI-PRINCIPLES.md](docs/dev/UI-PRINCIPLES.md): 기능 진입점 및 UI 원칙
- `docs/*.md`: 사용자 및 도우미 가이드 (`dist/docs`에 패키징됨)
