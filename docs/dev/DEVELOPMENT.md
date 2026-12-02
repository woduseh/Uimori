# Development

기능 진입점은 [CODE-MAP](CODE-MAP.md), 검증 선택 기준은 [CHECKS](CHECKS.md)를 참고해요.

## 환경과 실행

Node `>=26.13.0 <27`([package.json](../../package.json), [.nvmrc](../../.nvmrc))을 사용합니다. SQLite는 Node 내장 `node:sqlite`를 써요.

```powershell
npm ci --no-audit --no-fund
npm run dev
```

로컬 개발 DB는 `.local/uimori.sqlite`이며, 초기화하려면 서버를 끈 뒤 `npm run reset:dev`를 실행해요. `git config core.hooksPath .githooks`를 클론당 한 번 설정해 두면 프리커밋 Biome 포맷 검사 및 릴리스 태그 푸시 가드가 동작합니다. Windows PowerShell에서 실행 정책으로 `npm.ps1`이 막힐 때는 `npm.cmd`를 사용해요.

## 주요 명령

| 명령 | 용도 |
| --- | --- |
| `npm run dev` | 빌드 후 로컬 서버 실행 (`http://127.0.0.1:4310`) |
| `npm run dev:hmr` | 백엔드 감시 재시작 + Vite 프런트엔드 HMR 개발 서버 (`http://127.0.0.1:5173` → `/api` 프록시) |
| `npm run start` | 기존 `dist/` 빌드로 서버 바로 실행 |
| `npm run build` | `dist/` 원자적 빌드 (`tsc -p tsconfig.server.json` + `vite` + `docs/*.md` 복사) |
| `npm run fix` | `biome check --write .` (포맷 + 자동 수정 가능한 린트 일괄 적용) |
| `npm run check:fast` | 빠른 중간 점검 (`biome check` + 증분 `tsc` + 변경 연관 `vitest related` + 1,000줄 초과 파일 `[size-warning]`) |
| `npm run quality` | `biome check . --error-on-warnings` + `tsc --noEmit` |
| `npm run quality:full` | `quality` → `build` → `vitest run` |
| `npm test` | 핵심 단위·통합 Vitest 스위트 실행 |
| `npm run verify -- <name>...` | [feature map](../../tests/feature-map.json) 도메인, `browser-smoke`, `self-host`, `all` 브라우저 검증 |
| `npm run verify:snapshot` | 실제 SQLite 스냅샷 사본으로 구버전↔신버전 읽기·복원 호환성 비교 |
| `npm run doctor` | Node, SQLite, 로컬 포트, Chromium 환경 점검 |
| `npm run cleanup` | 브라우저 검증 임시 산출물(`output/playwright/`) 정리 |
| `npm run check:risu-lua -- --risu ../Risuai` | 업스트림 Risu Lua API 변경점 비교 |
| `npm run release:cut` | 버전업·릴리스 노트·태그·GitHub Release·Oracle 배포 원스톱 실행 (명시적 릴리스 지시 시에만 사용) |
| `npm run release:smoke` | 운영 HTTPS 호스트 읽기·인증 스모크 단독 점검 |
| `npm run release:oracle` | Oracle 운영 배포 ([ORACLE-RELEASE](ORACLE-RELEASE.md)) |

## 코드 계층 구조

- **`core/`**: 순수 도메인 규칙·프롬프트 계산·코덱·상태머신(`core/story-submission-machine.ts`, `core/provider-fetch.ts` 등). 서버·브라우저 I/O에 의존하지 않아요.
- **`packages/contracts/` (`#contracts`)**: HTTP 라우트와 도우미가 공유하는 Zod 입출력 스키마 및 엔드포인트 계약.
- **`packages/story-ui/` (`#story-ui`)**: `<a2ui>` 스캔·컴파일·인터랙티브 변수 동기화 계약.
- **`server/`**: HTTP 라우트·SQLite 단일 DDL(`server/db/schema-ddl.ts`)·실행기·도우미·삽화·프로바이더 I/O 셸.
- **`web/`**: 공통 UI 프리미티브(`web/ui/`), 도메인별 기능 모듈(`web/features/helper/`, `web/features/illustration/`, `web/features/library/`, `web/features/providers/`, `web/features/reader/`, `web/features/story/`, `web/features/workspace/`), TanStack Query 상태 버스(`web/lib/query-client.ts`).

## 정적 경계와 CI

- **[biome.json](../../biome.json)**: 포맷터, 기본 추천 린트, 그리고 3대 레이어 import 경계(`core` / `server` / `web`)를 정적 설정 파일 하나로 관리합니다.
- **[.github/workflows/quality.yml](../../.github/workflows/quality.yml)**: PR과 `main` 푸시에서 단일 고속 잡 `quality`(`ubuntu-latest`: `npm run quality` → `npm run build` → `npm test`)를 실행합니다. 수동 실행(`workflow_dispatch`)에서 `browser=true`를 켜면 `browser-smoke`와 `self-host` 검증이 추가됩니다.
- **`main` 브랜치 보호**: 필수 체크 이름은 `quality` 하나입니다. Oracle 배포 게이트([scripts/ci-gate.mjs](../../scripts/ci-gate.mjs))도 동일한 `quality` 잡 성공을 확인합니다.

## 실데이터 스냅샷 재생 검증

스키마 마이그레이션이나 대규모 리팩터링 전에는 운영 SQLite 백업 사본을 저장소 밖 비공개 경로에 두고 재생 검사를 돌릴 수 있어요.

```powershell
npm run build
npm run verify:snapshot -- --snapshot "D:\private\uimori.sqlite" --old v0.19.1
```

## Docker 빌드 경계

`.dockerignore`는 `core/`, `packages/`, `server/`, `third_party/`, `web/`, `docs/*.md`, `docs/skills/`, 그리고 빌드 필수 스크립트(`scripts/build.mjs`, `scripts/build-runner.mjs`, `scripts/lib.mjs`, `scripts/browser-path.mjs`)만 이미지 컨텍스트에 포함합니다. 테스트나 개발 문서는 제외돼요.
