# Oracle 릴리스 비상 판단

배포 절차·옵션·정리 규칙은 `scripts/release-cut.mjs`와 `scripts/release-oracle.mjs`가 진실 공급원이다. 아래는 스크립트 밖 운영 판단만 남긴다.

- **SSH 단절 시 즉시 재실행 금지**: 같은 명령을 다시 돌리지 말고 먼저 `npm run release:oracle -- --config .local/oracle-release.json --status --run-id <id>`로 실제 컨테이너·이미지·볼륨·`deploy.lock`을 확인한다.
- **`REOPENING` 이후 자동 DB 롤백 금지**: 쓰기 재개 요청 직전에 `REOPENING`을 기록한다. 응답 유실 시 새 앱에서 사용자가 저장했을 가능성을 보호하기 위해 과거 백업으로 자동 덮어쓰지 않으며, `REFUSED_AFTER_REOPEN` 보고 후 `--status`로 수동 판단한다.
- **자동 정리 제외 대상**: 운영 데이터 볼륨, `--fresh`의 이전 볼륨, PocketRisu, 타 서비스 이미지·네트워크, SSH·인증 파일, 공유 Docker builder 캐시는 절대 정리하지 않으며 `docker system prune`을 실행하지 않는다.
- **실행 전 확인**: 공유 체크아웃에서는 `git status --short`가 깨끗한지 확인한 뒤 `git pull --ff-only`로 맞추고, 진행 중인 생성이나 유지보수 모드가 있으면 정상 종료 후 배포한다. 오라클 호스트 안에서 직접 실행할 때는 `.local/oracle-release.json`에 `"transport": "local"`을 지정해 SSH/SCP 없이 동일한 스테이징·검증·배포 경로를 사용한다.
- 정지 백업에서 `cli-tools/`와 `uimori.sqlite.presentation-cache/`는 제외한다. 롤백은 운영 볼륨의 관리형 CLI를 그대로 두고 표시 캐시를 다시 생성한다. 새 볼륨으로 복구할 때는 필요한 CLI의 설치 상태를 확인한다.
- `scripts/oracle-data.mjs`가 복원 전 볼륨 안에 검증할 사본을 만들므로 작업실 사본 하나가 더 들어갈 공간이 필요하다. 복원 도중 중단되어 `.uimori-restore-*` 폴더가 남으면 서버를 멈춘 상태에서 `previous`, `candidate`와 볼륨 루트, 별도 정지 백업을 대조한다. 이전 파일이 여러 경로에 나뉘어 있을 수 있어 이 폴더는 자동 삭제하지 않는다.
