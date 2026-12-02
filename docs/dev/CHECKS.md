# Choosing checks

Uimori는 개인용 셀프 호스팅 창작 앱이에요. 변경이 깨뜨릴 수 있는 핵심 경계만 빠르게 확인하고, 통과하면 바로 다음 작업으로 넘어갑니다.

| 변경 내용 | 권장 검증 명령 |
| --- | --- |
| 빠른 중간 점검 (수정 중 수시 확인) | `npm run check:fast` (`biome check` + 증분 `tsc` + 변경 연관 `vitest related` + 1,000줄 초과 프로덕션 파일 비차단 `[size-warning]`) |
| 일반 코드 변경 | `npm run quality` (`biome check` + `tsc`) |
| 핵심 도메인·저장소·프로바이더·Risu 변경 | `npm run quality && npm test -- tests/<file>.test.ts` (필요 시 `npm test`) |
| 빌드 산출물(`dist/`) 검증 포함 전체 확인 | `npm run quality:full` (`quality` → `build` → `test`) |
| UI·화면 동작 확인 | `npm run build && npm run verify -- browser-smoke` 또는 `npm run verify -- <domain>` |
| DB 스키마·마이그레이션 변경 | `npm run build && npm run verify:snapshot -- --snapshot "<private-copy.sqlite>" --old <tag>` |

> 릴리스 관문: `npm run release:cut`은 버전업한 트리에서 `quality` → `build` → `verify -- browser-smoke`를 실행하고 하나라도 실패하면 커밋 전에 멈춰요(`scripts/release-cut.mjs`의 `releaseChecks`). PR CI(`quality.yml`)에는 브라우저 스모크가 없으므로, 응답 스트림이 끝까지 화면에 닿는지는 PR 관문에서 `tests/streamed-text-reaches-reader.test.ts`(실제 앱 + 가짜 프로바이더)와 `tests/story-ui-marker-stream-splits.test.ts`(모든 분할 지점)가 지켜요.

> `npm run doctor`와 `npm run verify`는 통과 시 `output/playwright/`의 임시 실행 폴더를 자동 정리해요(보관이 필요하면 `--keep-output`). `--visual` 실행이 통과하면 최신 스크린샷만 `output/visual-latest/<prefix>/`에 고정 경로로 복사해요.

## 남기고 작성할 테스트 기준

테스트는 아래 **5대 보호 경계와 복잡한 순수 파서/프로토콜**만 지킵니다:

1. **저장된 사용자 데이터**: 원고·번역·서재 저장, 백업·복원, 가져오기·내보내기, 삭제 경계.
2. **장문 편집기 초안 보존**: 로어북·카드·프리셋·원고 편집 중 오류·새로고침 복구.
3. **유료 생성 비반복**: 본문·번역·삽화 등 유료 모델 호출의 중복 실행·무단 실행 방지.
4. **인증 게이트와 비밀 키**: 세션 인증, 네트워크 정책, API 키 보호.
5. **순수 도메인 프로토콜·파서**: Risu CHARX/CBS/Lua/프리셋 코덱, LLM 프로바이더 와이어 인코딩, 마크다운 조판.
6. **대표 브라우저 스모크**: 기능당 대표 흐름 1건 내외 (`tests/feature-map.json`에 등록된 핵심 스펙).

구현을 거울처럼 베끼는 테스트, 문구·CSS 클래스 고정 테스트, 일반 CRUD의 다중 리비전/409-before-400 조합 테스트, 불필요한 실시간 `sleep` 대기는 작성하지 않습니다.
