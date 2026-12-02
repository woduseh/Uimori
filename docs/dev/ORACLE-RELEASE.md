# Oracle 릴리스

Oracle 운영 진입점은 `npm run release:oracle` 하나예요. 소스 검증은 정확한 커밋의 GitHub Actions가 담당하고, 실제 이미지·데이터·접속 검증은 Oracle 호스트가 담당해요. main push는 자동 배포하지 않아요.

## 준비

컨트롤러에는 Node `>=26.13.0 <27`, Git, 로그인된 GitHub CLI(`gh`, 저장소 Actions 읽기 권한), SSH/SCP가 필요해요. CI의 Node 기준은 `.nvmrc`, Oracle 이미지의 Node 기준은 Dockerfile에 명시돼 있어요. 로컬 Docker·Playwright·미리 만든 `dist`·운영 접속 토큰 사본은 배포 조건이 아니에요.

Oracle에는 기존 Uimori 앱, Docker/Compose, Python 3, Git, Tailscale 경로가 있어야 해요. SSH 사용자는 `sudo -n docker`를 비대화식으로 실행할 수 있어야 해요. 운영 앱은 healthy이고 checkout은 clean이어야 해요. 진행 중인 생성이나 기존 maintenance가 있으면 먼저 정상 종료·해제하고 배포해요. 배포 도구는 사용자 작업을 강제로 취소하지 않아요.

[예시 설정](../../deploy/oracle-release.example.json)을 ignored `.local/oracle-release.json`에 복사해요.

```json
{
  "host": "ubuntu@oracle.example",
  "identityFile": "C:/private/uimori-oracle.pem",
  "knownHostsFile": "C:/private/known_hosts",
  "appDirectory": "/opt/uimori/app",
  "releaseRoot": "/opt/uimori/releases",
  "expectedOrigin": "https://uimori.example.ts.net",
  "sourceRef": "main"
}
```

`expectedOrigin`은 운영 `.env.self-host`의 `UIMORI_PUBLIC_ORIGIN`과 같은 HTTPS origin이며 경로나 후행 `/`를 넣지 않아요. `releaseRoot`는 `/opt/uimori/releases`로 고정돼요. 키와 `known_hosts` 파일은 기존 개인 파일 경로를 사용해요. **이전 설정의 `accessEnvFile`과 `area`는 제거하고 `expectedOrigin`으로 바꿔요.** 컨트롤러는 운영 접속 토큰 파일을 더 이상 읽지 않아요. 서버의 기존 origin·토큰·인증 파일은 유지해요.

배포 도구는 실행한 checkout의 파일을 해당 release 디렉터리에 올려 사용해요. `--status`와 `--cleanup-plan`도 실행한 checkout의 조회 코드를 SSH로 전달해요. 이전 release 디렉터리는 당시 기록과 복구 자료이며, 최신 도구 설치를 위해 덮어쓰는 위치가 아니에요.

시아·티아가 공유하는 `/workspace/Uimori` checkout에서 최신 도구를 사용하려면 먼저 `git status --short`로 작업 중인 변경이 없는지 확인하고 `git pull --ff-only`로 갱신해요. 배포 도구가 자동으로 pull하거나 작업 중인 변경을 정리하지는 않아요.

## 검증과 배포

```bash
npm run release:cut -- --version X.Y.Z --notes-file <notes.md> --push --deploy
npm run release:oracle -- --config .local/oracle-release.json --plan
npm run release:oracle -- --config .local/oracle-release.json --source-ref main
```

재연님의 명시적 릴리스·배포 지시가 있을 때는 `npm run release:cut`이 버전업(`package.json`·`package-lock.json`·`README*.md`·`docs/releases/v<version>.md`) → 로컬 `quality`·`build`·`verify -- browser-smoke`(버전업까지 반영한 바로 그 트리에서 실행) → `main` 단일 푸시(`UIMORI_ALLOW_RELEASE=1`) → `main` `Quality` CI 통과 확인 → 태그·GitHub Release 발행 → `release:oracle` 배포까지 원스톱으로 실행해요. PR과 `main`에서 동일한 `Quality` CI를 이중 실행하지 않고, `main` exact-SHA `Quality` 통과를 필수 관문으로 유지해요.

브라우저 스모크는 CI PR 관문에 없으므로 `release:cut`이 직접 실행해요(`scripts/release-cut.mjs`의 `releaseChecks`). 하나라도 실패하면 커밋·푸시·태그 전에 멈추고 다시 돌릴 명령과 버전업 되돌리기 방법을 알려줘요. 로컬 테스트 브라우저가 없는 컨트롤러에서는 컷 자체가 진행되지 않아요. `release:oracle`을 단독 실행할 때는 이 관문이 적용되지 않아요.

배포 시작 시 clean HEAD와 `origin/<sourceRef>`의 전체 SHA가 일치해야 해요. 도구는 그 SHA를 고정하고 `Quality` workflow의 해당 branch/SHA 실행을 GitHub에서 조회해요. 필수 잡 `quality`가 성공해야 해요. PR 임시 merge commit, 다른 SHA, 취소·누락·실패한 job은 대체 증거가 아니에요. 같은 SHA의 더 최신 실행이 실패했으면 오래된 초록불로 돌아가지 않아요. GitHub 조회 실패도 검증 생략으로 처리하지 않아요.

CI 관문이 막히면 선택한 실행의 링크·ID·attempt·status·conclusion과 실패·진행 중·누락·중복된 필수 job을 함께 표시해요. job 조회 자체가 실패하면 확인 불가로 구분하고 선택한 실행 정보를 유지해요. 도구는 CI를 자동 재실행하거나 오래된 성공으로 대체하지 않아요.

`workflow_dispatch`의 `browser=true`는 대표 브라우저 스모크(`browser-smoke`, `self-host`)까지 함께 실행해요. 진행 중 main이 앞서가더라도 이미 선택한 검증 SHA를 바꾸거나 정상 전환을 롤백하지 않아요.

## 실행 모드

| 옵션 | 동작 |
| --- | --- |
| `--cleanup-plan` | 현재 운영 상태와 보존 정책으로 삭제 후보만 조회해요. 삭제·배포·CI 실행은 하지 않아요. |
| `--plan` | 설정과 선택한 로컬 소스를 표시해요. GitHub·SSH 접속이나 서버 변경은 없어요. |
| `--check-only` | CI 확인 후 실제 이미지를 만들고 빈 DB 및 운영 DB 복제본을 검증해요. 운영 앱을 중지하거나 maintenance를 변경하지 않아요. 상태 조회용 인증 세션은 만들 수 있어요. |
| 기본 실행 | 검증·쓰기 중지·백업·전환·호스트 HTTPS smoke·쓰기 재개까지 진행해요. |
| `--image <image ID 또는 digest>` | 기본 서버 build 대신 이미 준비한 이미지 하나를 검사해 사용해요. `--check-only` 결과의 immutable image ID를 재사용할 수 있어요. |
| `--status` | 현재 checkout, image/volume/health, 배포 lock과 최근 서버 기록을 읽어요. CI를 재실행하거나 배포를 재개하지 않아요. |
| `--status --run-id <id>` | 지정한 실행 기록과 실제 운영 상태를 나란히 읽어요. 없는 실행은 `release: null`로 표시해요. |
| `--fresh` | 명시적 초기화예요. 새 데이터 볼륨을 만들고 외부 로그인 파일만 복사해요. 기존 DB·설정·앱 API 키는 새 앱에 이어지지 않아요. |

`--check-only --fresh`를 함께 사용하면 빈 DB 후보만 검증하고 운영 DB 복제본 검사는 생략해요. 이 조합은 새 운영 데이터 볼륨을 만들거나 전환하지 않아요. 일반 업데이트의 기존 DB 호환성을 확인하려면 `--fresh` 없이 `--check-only`를 실행해요.

기본 경로는 Oracle에서 정확한 SHA를 한 번 빌드해요. 이후 모든 probe와 전환은 같은 immutable image ID를 사용해요. `package.json`·`package-lock.json`의 루트 `version`만 바뀐 일반 릴리스에서 `npm ci`를 매번 두 번 반복하지 않도록, 호스트 러너는 `Dockerfile`의 Node 베이스 이미지와 루트 `version`을 정규화한 의존성 해시(`depsHash`)로 캐시 이미지(`uimori:deps-<depsHash>`, `io.uimori.deps-cache=true`)를 먼저 확인해요. 의존성과 Node 버전이 같으면 기존 `deps` 이미지를 재사용해 `npm run build`만 실행하고, 의존성이 바뀔 때만 `deploy/Dockerfile.deps`로 새 `deps` 이미지를 한 번 빌드해요. `UIMORI_CODEX_VERSION=latest`이면 배포 시 npm의 stable dist-tag를 조회하고 실제 버전 번호로 고정해 빌드해요. 요청값과 해석된 버전을 배포 기록에 함께 남기므로 다음 배포는 새 stable을 따라가면서 현재 이미지와 롤백 대상은 immutable하게 유지돼요. 외부 `--image`를 명시하면 이미 검증된 이미지의 exact Codex label을 사용하며 다시 최신판으로 바꾸지 않아요. 이미지에는 `io.uimori.managed=true`, `org.opencontainers.image.revision=<전체 SHA>`, `io.uimori.codex-version=<실제 버전>` label이 있어야 해요. Dockerfile은 소스 커밋 SHA 라벨을 마지막에 적용해 서로 다른 SHA로 반복 빌드하더라도 Codex CLI 설치 및 런타임 의존성 레이어를 재사용해요. 단, Codex 버전이 변경되거나 Docker 캐시가 제거되면 해당 레이어를 다시 빌드하고, 앱 소스가 바뀌면 앱 빌드는 계속 실행해요. 별도 캐시 서버나 Buildx 플러그인은 필요하지 않아요. 새 registry나 멀티아키텍처 배포 체계를 만들지는 않아요. 외부 이미지도 이 label과 현재 Codex 빌드 설정이 일치해야 하며 Oracle 호스트의 실제 부팅 검사를 통과해야 해요.

로컬 `dist`를 다시 만들어 원격 빌드와 비교하지 않아요. 컨트롤러는 소스 build fingerprint를 계산하고, 실제 이미지에서 해당 fingerprint와 이미지 내부 manifest·artifact hash를 검증해요. Node와 최종 dist hash는 서버 기록에 남아요.

## 서버 안전장치와 결과 해석

```text
CI 확인 → Oracle preflight → pinned SHA 이미지 준비
→ 빈 DB maintenance boot → 운영 DB 복제본 maintenance boot
→ maintenance 닫기 → 이미 승인된 작업/HTTP 쓰기 종료 확인
→ 앱 정지 → DB·동반 파일·기존 환경 백업과 무결성 확인
→ 빈 공간이 많으면 DB 압축
→ 후보 이미지 전환 (쓰기 계속 닫힘)
→ health·maintenance 닫힘·DB 무결성 확인
→ Oracle 호스트의 실제 HTTPS/API smoke
→ 쓰기 재개 요청 및 상태 확인 → PASS
```

복제본 probe는 `UIMORI_MAINTENANCE=1`로 외부 작업과 복구 worker를 시작하지 않아요. 실제 전환에는 재시작 후에도 보존되는 DB maintenance 상태를 사용해요. 이미 승인된 비동기 HTTP 쓰기도 active work로 집계해요. 종료가 늦으면 배포를 중단하고 기존 앱의 admission을 돌려놓으며 생성 작업을 강제로 취소하지 않아요.

일반 업데이트는 백업을 확인한 뒤 DB 파일의 빈 페이지가 20% 이상이고 64MiB 이상일 때만 DB를 압축해요. 지운 자리는 이후 저장이 다시 쓰므로 평소 배포에서는 이 단계가 아무 일도 하지 않고, 채팅이나 이미지를 많이 지운 뒤의 배포에서만 실행돼요. 압축본을 따로 만들어 무결성·스키마·테이블별 행 수를 원본과 비교한 다음에 원본과 바꾸고, 여유 공간이 모자라거나 15분을 넘기면 원본을 그대로 둬요. 실패해도 배포를 멈추지 않고 요약의 `compaction`에 `WARN`과 원인을 남겨요. `--check-only`와 `--fresh`는 압축하지 않아요.

호스트 control은 기존 운영 환경 파일을 read-only mount한 일회성 컨테이너에서 실행돼요. admission 제어는 정확한 Host/Origin을 가진 loopback HTTP를 사용하고, 최종 smoke는 host network에서 실제 HTTPS 주소와 인증서를 검증해요. 컨트롤러의 Tailscale 라우팅 유무는 배포 조건이 아니에요. smoke는 인증 세션과 읽기 API·HTML/JS만 확인하며 유료 모델 호출은 하지 않아요. 호스트에서의 성공이 외부 인터넷·모든 휴대폰 경로의 성공을 증명하지는 않아요.

control과 smoke는 작업 성공·실패에 관계없이 자신이 만든 임시 세션만 로그아웃해요. 기존 기기 세션은 유지해요. 로그아웃을 확인하지 못하면 `sessionCleanup.status=WARN`으로 남기고, 확인된 maintenance 변경이나 smoke 결과를 뒤집지 않아요. 도구가 정상 종료하면 배포 요약의 `sessionCleanupWarnings`에도 해당 작업과 진단을 기록해요. 작업이 실패해 도구도 실패 종료하면 원래 원인과 세션 정리 진단을 비공개 명령 오류 로그에 함께 남겨요.

전환 전 실패는 기존 앱을 유지해요. 전환 후 **쓰기 재개 요청 전** 실패는 maintenance가 닫혀 있고 진행 중인 작업이 없는지 확인한 뒤 직전 이미지/DB/환경으로 롤백해요. 후보 앱에서 쓰기가 열려 있으면 DB를 복원하지 않고 롤백을 실패로 남겨요. 쓰기 재개 요청을 보내기 전에 `REOPENING`을 저장하므로 응답을 잃어도 DB를 과거 백업으로 자동 복원하지 않아요. 사용자가 새 앱에서 저장했을 가능성이 있는 상태를 덮어쓰지 않기 위해서예요. 이 경우 `REFUSED_AFTER_REOPEN` 또는 상태 불확실성을 보고하고 `--status`로 조사해요.

maintenance 중에도 로그인·로그아웃은 가능해요. 일반 업데이트의 롤백은 배포 전 백업을 그대로 복원하므로 배포 중에 생기거나 사라진 로그인 세션과 Push 구독도 백업 시점으로 돌아가요. 쓰기가 닫혀 있던 동안이라 저장한 글은 달라지지 않아요. 로그아웃 응답을 받은 기기는 쿠키가 이미 지워졌으므로 로그인 상태로 돌아오지 않아요. 응답을 못 받아 로그인 상태가 남은 기기는 다시 로그아웃하고, 이전 세션과 Push 구독까지 확실히 끊으려면 접속 토큰을 교체해요. `--fresh` 롤백은 별도 새 DB를 이전 볼륨으로 바꾸는 기존 계약을 따르므로 새 DB의 로그인 상태도 이전 볼륨에 합치지 않아요.

`--status`는 container, checkout, lock, 실행 기록을 각각 조회해요. 일부 조회가 실패하면 확인된 정보는 유지하고 해당 필드는 `null`, 전체 `status`는 `WARN`, 원인은 `warnings`로 출력하며 종료 코드는 1이에요. 손상된 최신 실행 기록을 예전 성공 기록으로 대체하지 않아요. 지정한 run ID가 없는 정상 조회는 기존처럼 `release: null`이에요.

배포·상태 조회·정리 preview는 checkout 위치와 무관하게 `releaseRoot` 부모의 `deploy.lock`을 공유해요.

SSH가 끊기면 같은 명령을 바로 재실행하지 말고 알려진 run ID로 상태를 조회해요. 실제 image·volume·health와 lock이 확인되기 전에는 성공이나 실패를 추정하지 않아요. 실행 중인 작업을 자동 재개하거나 새로운 배포로 덮어쓰는 기능은 없어요.

컨트롤러 보고서는 `output/release/oracle/<run>/summary.json`, 서버 보고서는 `/opt/uimori/releases/<run>/oracle-summary.json`이에요. 단계 시작·종료와 경과시간을 바로 출력하고 CI 실행 번호, image identity, 백업, smoke, 쓰기 재개 및 롤백 결과를 분리해서 남겨요. 비밀 설정 전체는 출력하지 않으며 하위 명령 오류의 비공개 진단 로그 위치를 기록해요.

## 성공 후 자동 정리

정리는 새 앱의 smoke와 쓰기 재개가 모두 확인된 뒤, 동일 배포 lock 안에서 한 번 실행돼요. 배포 성공과 정리 결과는 별도예요. 오래된 파일이나 이미지 하나를 지우지 못해도 정상 운영 앱을 실패 처리하거나 롤백하지 않고 `retention.status=WARN` 및 남은 대상을 기록해요.

현재 실행 이미지와 직전 복구용 이미지, 최신 성공 배포의 직전 DB·동반 파일·환경 백업을 한 복구 세트로 보존해요. 실제 컨테이너 image/volume, 백업 무결성 기록, 백업 파일 존재, 두 이미지의 존재가 확인되어야 오래된 세트를 지워요. 기존 컨테이너가 참조하는 이미지(중지된 컨테이너 포함)도 보존해요.

삭제 대상은 `uimori-oracle-v2` 관리 표식과 정상 종료 기록이 있는 오래된 릴리스, `io.uimori.managed=true`와 유효한 전체 SHA 라벨이 붙은 `uimori:*` 태그(또는 무태그) 이미지 중 보호되지 않는 이미지, 그리고 현재 정상 배포 영수증이나 중단된 배포가 참조하지 않는 이전 의존성 캐시 이미지(`io.uimori.deps-cache=true`, `uimori:deps-*`)예요. 빌드 중간 단계는 별도 `io.uimori.build-layer=true` 라벨을 달아 식별하고, 무태그이면서 생성된 지 48시간이 지난 것만 정리해요. 한 이미지에 관리 대상 태그가 여러 개 붙어 있으면 각각이 같은 이미지 ID를 가리키는지 확인하고 `--force` 없이 순서대로 제거해요. 한 이미지 삭제가 다른 계획 대상 parent/intermediate 이미지까지 함께 회수한 경우에는 최신 Docker image inventory로 이미 사라진 ID를 확인해 정상 정리로 처리하고, 실제 ID가 남아 있거나 현재 상태를 다시 확인할 수 없을 때만 경고를 기록해요. 최근 종료된 실패 기록은 5개 남겨요. 중단/롤백 실패/쓰기 상태 불명확/임시 정리 실패 기록과 관련 이미지는 자동 삭제하지 않아요. 이전 배포 도구가 만든 미표식 디렉터리·이미지는 자동으로 관리 대상으로 편입하지 않아요. 첫 개편 배포 뒤에도 이런 예전 자료가 남을 수 있으며 `--cleanup-plan`에서 미확인 대상으로 표시해요.

```bash
npm run release:oracle -- --config .local/oracle-release.json --cleanup-plan
```

삭제 후보가 없는 정상 preview는 `status: PLAN`과 빈 후보 목록을 반환해요. Docker 조회나 복구 세트 검증에 실패해 후보를 결정하지 못하면 `status: WARN`과 원인을 출력하고 종료 코드 1을 반환해요. 이를 정리할 것이 없는 정상 결과로 해석하지 않아요.

컨트롤러 preview는 읽기 전용이며 별도 수동 apply 모드를 제공하지 않아요. 실제 정리는 정상 배포 뒤 자동 수행해요. 동작 중인 배포가 lock을 잡고 있다면 preview도 재시도하기 전 해당 배포 종료를 확인해요.

Sisters Workspace도 별도 보존 규칙을 적용해요. 실행 중인 `tia-workspace-workspace-1`이 확인될 때만 `tia-workspace-local`, `tia-workspace-candidate`, `sisters-workspace-candidate`, `sisters-workspace-herdr-candidate`, `sisters-workspace-rollback` 태그를 가진 이미지를 대상으로 판단해요. 모든 컨테이너(중지 포함)가 참조하는 이미지를 먼저 보호하고, `sisters-workspace-rollback:previous`가 있으면 그것을, 없으면 가장 최근의 미사용 후보 이미지 하나를 추가 보존해요. 더 오래된 후보도 생성된 지 7일이 지나야 제거하며 이미지 생성 순서를 확인할 수 없으면 해당 서비스 정리를 건너뛰어요. Sisters의 다음 정상 배포부터 직전 이미지를 `sisters-workspace-rollback:previous`로 고정하므로, 그 전에는 최근 후보 보존이 보수적인 대체 규칙일 뿐 실제 직전 이미지임을 보증하지 않아요.

**운영 데이터 볼륨과 fresh 모드의 이전 볼륨은 자동 삭제하지 않아요.** PocketRisu, 인식되지 않은 타 서비스 이미지/태그, SSH·인증 파일, 개발 브랜치·worktree, 공유 Docker builder 캐시와 서버 전체 네트워크도 정리 대상이 아니에요. `docker system prune`, 전역 image/volume/builder prune을 실행하지 않아요. 이 정리는 Uimori의 정상 배포가 완료된 때 실행되므로 Sisters Workspace만 단독 업데이트했다면 다음 Uimori 정상 배포 전까지 과거 후보가 남을 수 있어요.

## 데이터 호환성과 초기화

일반 업데이트는 운영 데이터 볼륨을 유지해요. 앱은 빈 DB와 [현재 데이터 형식](../DATA-MIGRATIONS.md#현재-버전)(스키마 20) DB를 바로 열고, 기존 스키마 15~19 DB는 처음 열 때 `VACUUM INTO` 자동 사전 백업을 남긴 뒤 스키마 20으로 안전하게 업그레이드해요. 스키마 14 이하 구형 DB는 변경 없이 거절하며 자동 초기화하지 않아요.

`--fresh`는 새 볼륨에 기존 `<database>.vertex-credentials`와 `<database>.codex/auth.json`만 복사해요. 새 DB를 격리 부팅한 뒤 persisted maintenance를 닫고 전환하므로 검증 중 쓰기가 열리지 않아요. 이전 볼륨과 배포 전 백업은 보존하고, fresh 롤백은 이전 볼륨으로 돌아가며 새 사용자 자료를 이전 DB에 섞지 않아요.
