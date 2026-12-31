# 개인 서버에서 사용하기

[시작하기](../README.ko.md) · [프로바이더](PROVIDERS.md)

> Linux/Docker 개인 서버 실행 안내예요. 기존 설치의 수동 업데이트와 복구 절차는 [업데이트 안내](UPDATES.md)를 확인해요.

한 사람이 PC와 휴대폰에서 같은 작업실을 사용하는 구성이에요. Linux 서버의 Docker Compose가 **Nginx HTTPS → Uimori 단일 프로세스 → 영구 SQLite**를 실행해요. 접속 토큰을 아는 기기는 같은 자료·채팅에 접근해요. 사용자별 계정·권한 분리는 없어요.

호스트에 Tailscale이 있다면 [Tailscale 배포 안내](TAILSCALE-DEPLOY.md)의 별도 Compose로 Serve 또는 Funnel을 사용할 수도 있어요. Funnel은 휴대폰의 Tailscale 연결 없이 접속할 수 있는 공개 HTTPS 경로예요. 이미 Caddy·Traefik·Nginx Proxy Manager·Cloudflare Tunnel 같은 리버스 프록시를 운영 중이라면 [기존 리버스 프록시 구성](#기존-리버스-프록시와-ghcr-공식-이미지)으로 소스 빌드 없이 공식 이미지를 바로 띄울 수 있어요.

## 준비와 실행

서버에 Docker Engine과 Compose 플러그인, 이 저장소의 코드가 필요해요. 설치는 사용 중인 배포판의 [Docker 공식 안내](https://docs.docker.com/engine/install/)를 따르세요. 호스트에 Node.js를 따로 설치할 필요는 없어요. [Dockerfile](../Dockerfile)은 Debian 기반 `node:26.13.0-bookworm-slim`을 사용하고 Node `>=26.13.0 <27`를 검사해요. 빌드 단계에서 `npm ci`와 빌드를 수행하고 실행 이미지에는 production 의존성, `dist`, 라이선스·제3자 고지·토크나이저·테마 자산과 필요한 런타임 도구를 복사·설치해요. [Node 공식 이미지](https://github.com/nodejs/docker-node/blob/main/README.md), [Docker 다단계 빌드](https://docs.docker.com/build/building/multi-stage/)

1. 사용할 호스트 이름이 서버를 가리키도록 DNS를 설정하고, 그 이름에 유효하며 PC·휴대폰이 신뢰하는 TLS 인증서를 준비해요. 예시는 `story.example.com`이에요. 서버 방화벽·공유기에서는 HTTPS 포트만 열어요. 기본 번들은 HTTP 80 포트를 열거나 인증서를 발급하지 않아요.
2. 서버의 전용 디렉터리에 `fullchain.pem`, `privkey.pem`을 둬요. 예시는 `/srv/uimori/tls`예요. Nginx가 이 디렉터리를 읽기 전용으로 마운트해요. 파일이 바깥 경로를 가리키는 심볼릭 링크이면 컨테이너에서 읽지 못하므로 두 파일과 링크 대상이 마운트 안에 있어야 해요. 인증서는 접속할 도메인과 일치해야 해요. [Nginx TLS 설정](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_certificate)
3. 저장소 루트에서 환경 파일을 준비해요.

```sh
cp deploy/self-host.env.example .env.self-host
chmod 600 .env.self-host
openssl rand -hex 32
```

마지막 명령의 결과를 `.env.self-host`의 `UIMORI_ACCESS_TOKEN`에 넣고 아래 값을 실제 서버에 맞춰 편집해요. 빈 토큰으로는 시작하지 않아요. 이 파일은 Git과 Docker 빌드 컨텍스트에서 제외돼요.

| 변수 | 값과 의미 |
| --- | --- |
| `UIMORI_PUBLIC_ORIGIN` | `https://story.example.com`처럼 브라우저가 사용할 HTTPS origin 하나. 경로·후행 `/`·query·fragment는 넣지 않아요. |
| `UIMORI_ACCESS_TOKEN` | 공백 없는 무작위 접속 토큰 32–1000자. 위 명령은 64자리 hex를 생성해요. |
| `UIMORI_TLS_DIR` | 두 TLS 파일이 있는 서버의 절대 디렉터리. |
| `UIMORI_HTTPS_PORT` | 기본 `443`. `8443`이면 public origin에도 `:8443`을 넣어요. |

4. 설정을 확인하고 시작해요. 아래 명령은 저장소 루트에서 실행해요. `config --quiet`는 비밀 값을 출력하지 않고 Compose 설정을 검사해요. 보간에 필요한 값이 없으면 시작 전에 오류를 반환해요. [Compose 환경 파일](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/), [필수 값 보간](https://docs.docker.com/reference/compose-file/interpolation/)

```sh
docker compose --env-file .env.self-host config --quiet
docker compose --env-file .env.self-host up --build -d
docker compose --env-file .env.self-host ps
docker compose --env-file .env.self-host logs --tail=100 app proxy
```

처리하지 못한 서버 오류(HTTP 500 이상)는 앱 로그에 `REQUEST_FAILED <메서드> <경로 패턴> <원인>` 한 줄로 남아요. 원인은 `RISU_NATIVE_TIMEOUT` 같은 오류 코드이거나, 코드가 없으면 예외 종류와 소스 위치예요. 본문·설정이 섞일 수 있는 오류 문장은 기록하지 않아요.

PC·휴대폰에서 설정한 HTTPS 주소로 접속하고 토큰을 입력해요. 각 브라우저는 별도 로그인 세션을 가지며(최대 64개 세션 유지, 푸시 구독·최근 활동 우선), 마지막 활동 시각(`last_seen_at`) 기준 **400일 슬라이딩 만료**로 서버 재시작 후에도 로그인을 유지해요(400일 이상 사용하지 않은 세션은 자동 만료). 브라우저 쿠키 삭제·명시적인 로그아웃·접속 토큰 변경은 로그인을 즉시 해제해요. 작업 중 세션이 만료되면 열려 있는 화면과 미전송 초안을 버리지 않고 **세션 다시 연결** 대화상자를 띄워 제자리에서 다시 로그인할 수 있어요. 저장한 자료·채팅은 공유하지만 미전송 초안 같은 브라우저 저장 정보는 기기별이에요.

잘못된 토큰으로 10번 연속 접속하면 10번째 실패부터 60초 동안 새 로그인을 제한해요. 로그인에 성공하면 실패 횟수를 초기화해요. 개인 작업실 전체에 적용하고 이미 로그인한 기기의 사용은 유지해요. 서버는 토큰을 생성·보관해주지 않으므로 설정한 값을 따로 관리하세요.

## 모델 API 키

API 키는 앱의 프로바이더 설정에서 직접 입력해요. JEV와 서비스 계정 JSON도 DB에 보관해요. 환경변수로 모델 키를 등록하거나 별도의 origin 승인 목록을 설정할 필요는 없어요. 주소·키를 저장하면 다음 요청부터 사용해요. [프로바이더 안내](PROVIDERS.md)

다른 PC의 모델에는 해당 PC의 접근 가능한 주소를 사용해요. 컨테이너의 localhost는 컨테이너 자신이에요. LAN HTTP도 사용할 수 있지만 외부 인터넷 구간에는 HTTPS 주소를 권장해요.

## 저장과 운영

DB는 Compose의 `data` named volume 안의 `/data/uimori.sqlite`에 저장돼요. 큰 자료를 가져오는 동안에는 같은 볼륨의 `/data/uploads`에 임시 파일을 두고 등록이 끝나면 지워요. 실제 볼륨 이름은 `.env.self-host`의 `UIMORI_DATA_VOLUME`이며 기본값은 기존 `uimori_data`예요. 초기 volume은 이미지에서 준비한 UID 1000 소유 디렉터리를 사용해요. 프로그램 이미지를 다시 빌드하거나 컨테이너를 교체해도 volume은 유지돼요. 같은 DB를 여러 앱 프로세스에 연결하거나 `app`을 복제하지 마세요. [Docker volume의 수명과 초기 복사](https://docs.docker.com/engine/storage/volumes/)

자동 백업과 마이그레이션 사전 백업은 `backups` volume(`/backups`)에 저장돼요.

실행 중 작업을 마치고 앱의 일관된 DB 스냅샷과 기존 이미지 정보를 보관한 뒤 진행해요. 코드는 원하는 릴리스 태그로 선택하고, `UIMORI_IMAGE`를 지정했다면 이전 이미지를 덮어쓰지 않는 새 참조를 사용해요. 실제 설치의 Compose 파일·프로젝트·환경 파일·데이터 볼륨은 계속 동일하게 사용해요.

```sh
# 중지: DB volume 유지
docker compose --env-file .env.self-host down

# 코드 업데이트를 반영한 뒤 이미지 재빌드·시작
docker compose --env-file .env.self-host build --pull
docker compose --env-file .env.self-host pull proxy
docker compose --env-file .env.self-host up -d

# 인증서 파일 갱신 후 문법/파일 접근 확인·재시작
docker compose --env-file .env.self-host exec proxy nginx -t
docker compose --env-file .env.self-host restart proxy
```

데이터를 유지하려면 `down`에 `-v`를 붙이지 마세요. Compose 프로젝트 이름은 기본 `uimori`로 고정돼요. 이미지 태그와 호환되는 `UIMORI_DATA_VOLUME`을 함께 지정해요. 현재 앱은 **빈 DB, 스키마 36, 스키마 30~35(자동 사전 백업 후 스키마 36으로 업그레이드)**을 열며 스키마 29 이하 구형 DB는 변경 없이 거절해요. 이전 작업실은 [구형 DB 이관 경로](UPDATES.md#구형-db-이관-경로)를 확인해요. 기존 자료는 같은 volume에서 유지하고, 의도적으로 처음부터 시작할 때만 별도의 빈 volume을 지정해요. 업데이트 전 백업과 실행 이미지 정보를 함께 보관해요. 앱 자체의 Update 버튼과 무인 앱 자동 업데이트는 제공하지 않아요(단, `agy`·`codex` 에이전트 CLI 바이너리는 아래 **CLI 자동 업데이트**로 별도 관리할 수 있어요). [수동 업데이트와 복구](UPDATES.md#수동-릴리스-업데이트)에서 앱과 DB를 함께 되돌리는 절차를 확인해요. Oracle 운영에는 `npm run release:oracle` (`scripts/release-oracle.mjs`)을 사용해요.

프로그램과 Docker 서비스가 정상적으로 재시작되면 `restart: unless-stopped`가 앱과 프록시를 다시 시작해요. 서버 중지로 끊긴 모델 작업은 자동 재호출하지 않아요. 브라우저만 닫았다면 서버의 생성 작업은 계속 진행되고, 다시 로그인해 저장된 진행 상태와 결과를 볼 수 있어요.

### 유지보수 모드

업데이트 전후로 **새 저장·생성·가져오기만 잠시 멈추는** 유지보수 모드를 앱이 직접 제공해요. 상태 조회는 `GET /api/maintenance`, 전환은 `POST /api/maintenance`의 `{"status":"closed","reason":"update"}`·`{"status":"open"}`이에요. Oracle에서는 배포 runner가 제어하고, 수동 운영에서는 로그인한 세션으로 API를 사용해요. 앱 화면은 유지보수 안내를 표시하며 시작·재개 버튼은 제공하지 않아요.

아래 `$COOKIE`는 `/api/session` 로그인 응답으로 받은 `uimori_session=...` 쿠키 문자열이에요.

```sh
curl -sS -X POST https://story.example.com/api/maintenance \
  -H 'Content-Type: application/json' -H 'Origin: https://story.example.com' \
  -b "$COOKIE" -d '{"status":"closed","reason":"update"}'
```

닫힌 상태에서는 읽기·로그인·검색·유지보수 제어와 진행 중인 작업의 **취소**를 허용하고, 새로운 일반 쓰기는 `503 MAINTENANCE_CLOSED`로 거절해요. 이미 승인된 실행은 계속 끝나고 결과를 저장하며, 그 결과가 만든 후속 작업은 큐에 남고 새 외부 호출로 시작하지 않아요. 닫힌 상태는 DB에 남으므로 재시작해도 유지돼요. `activeWork`에는 실행 중인 본문·번역·삽화 작업, 활성 도우미 턴, 실행 중 백업·아카이브 스트리밍 다운로드, 그리고 진행 중인 HTTP 쓰기 요청(클라이언트가 전송 도중 연결을 끊으면 자동 해제)이 포함되며, `activeWork`가 0이 된 것을 확인한 뒤 앱을 정지해요.

`UIMORI_MAINTENANCE=1`로 시작하면 **후보 검증 부팅**이에요. 현재 DB 형식의 호환성을 검사하고 읽기를 제공하되 작업 복구·worker를 시작하지 않으며, 이 모드는 API로 열 수 없어요(`409 MAINTENANCE_BOOT`). DB 초기화나 이관이 실행될 수 있고 이관 직전 자동 백업은 생략하므로, 반드시 데이터 볼륨의 별도 사본으로 검사해요.

앱의 **설정 → 백업과 복원**에서 SQLite 백업을 다운로드해 별도로 보관할 수 있어요. 전체 작업실을 복원할 때는 `npm run backup:restore`([새 폴더에 전체 작업실 복원하기](AUTOMATIC-BACKUPS.md#새-폴더에-전체-작업실-복원하기))로 사본을 검증하고 대기 중이던 생성 재실행을 막은 뒤 `UIMORI_DB`에 연결해요. 복원할 백업의 형식이 사용할 앱에서 지원되는지 [데이터 형식](DATA-MIGRATIONS.md#현재-버전)을 확인해요. 구버전 앱으로 돌아갈 때는 갱신된 DB가 아니라 그 앱에 맞는 업데이트 전 백업을 사용해요. 백업·컨테이너 전환은 [수동 업데이트와 복구](UPDATES.md#수동-릴리스-업데이트)를 봐요. 실행 중 DB 파일 하나만 복사하면 WAL의 변경분을 놓칠 수 있어요.

## 프록시와 접속 조건

기본 [Compose](../compose.yaml)는 프록시의 HTTPS 포트만 호스트에 공개해요. 앱의 `4310`은 Docker 네트워크 안에 두고, `UIMORI_HOST=0.0.0.0`은 컨테이너 내부 수신에만 사용해요. 앱 포트를 호스트에 추가 공개하지 마세요. 원격 모드의 HTTPS는 이 TLS 종료·네트워크 구성으로 보장하며 앱은 전달된 `X-Forwarded-*`를 HTTPS나 인증의 증거로 신뢰하지 않아요.


[Nginx 설정](../deploy/nginx.conf)은 TLS 1.2/1.3과 HTTP/2(`http2 on;`)를 활성화하고 요청의 원래 `Host`와 `Origin`을 그대로 전달해 앱이 `UIMORI_PUBLIC_ORIGIN`과 비교하게 해요. 임의 Host를 허용된 Host로 덮어쓰면 이 검사가 약해져요. SSE용 응답 버퍼링·캐시는 끄고 응답 읽기 간격 제한을 3600초로 설정했어요. Docker DNS를 다시 조회하므로 앱 컨테이너 교체 후 새 주소를 사용해요. [Nginx Host 전달·버퍼링·timeout](https://nginx.org/en/docs/http/ngx_http_proxy_module.html), [DNS resolver](https://nginx.org/en/docs/http/ngx_http_core_module.html#resolver)

앱 서버는 이름에 해시가 붙은 `/assets/*` 파일을 1년 `immutable` 캐시로 보내고, 빌드할 때 만든 Brotli·gzip 사본을 브라우저가 지원하는 경우 그대로 보내요. `index.html`, 서비스 워커, 매니페스트는 압축 사본 없이 `Cache-Control: no-cache`로 보내 배포 직후 열려 있던 탭이 새로고침할 때 최신 화면을 바로 받도록 해요. 1 KiB 이상인 JSON·텍스트 API 응답은 앱 서버가 Brotli(품질 4)나 gzip으로 압축하고, SSE와 이미지·글꼴·압축 파일은 압축하지 않아요. 서재, 채팅 목록, 활동, 프롬프트 설정, 글꼴 목록, Reader 응답과 연결의 모델 목록은 로그인이 확인된 요청에만 `ETag`와 `Cache-Control: private, no-cache`를 붙여 바뀌지 않았으면 `304`로 답해요.

기본 [Nginx 설정](../deploy/nginx.conf)의 프록시 요청 본문 한도는 **2,049 MiB**예요. 앱 서버는 일반 업로드(`/api/uploads`)를 **1 GiB**, `.uimori`와 `.chat.uimori` 백업 아카이브(`/api/uploads?purpose=backup`)를 **2 GiB**(메타데이터 **128 MiB**), native transfer JSON과 채팅 백업 JSON을 **256 MiB**까지 받아요. 또한 base64 방식 Risu 파일의 **64 MiB** 제한, 원문·번역 직접 저장의 HTTP 본문 **8 MiB** 제한 등 route별 검사를 계속 적용해요. 프록시 한도를 높여도 이 route별 제한은 바뀌지 않아요. [Nginx 본문 크기 제한](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)

다른 리버스 프록시를 사용한다면 동일한 조건을 유지해요. 호스트에서 앱을 직접 실행할 때는 Node `>=26.13.0 <27`, 빌드 산출물, 영구 `UIMORI_DB` 경로를 준비하고 `UIMORI_HOST=127.0.0.1`로 프록시만 접근하게 할 수 있어요. `/uimori` 같은 하위 경로 배포는 지원하지 않아요.

## 기존 리버스 프록시와 GHCR 공식 이미지

이미 HTTPS를 처리하는 리버스 프록시가 있다면 [compose.proxy.yaml](../compose.proxy.yaml)로 공식 이미지(`ghcr.io/woduseh/uimori`)를 실행할 수 있어요. Git 태그가 생긴 뒤 [Release Container Image](https://github.com/woduseh/Uimori/actions/workflows/release-image.yml)에서 `linux/amd64`·`linux/arm64` 이미지를 검증하고 게시해요. `latest`는 정식 릴리스만 따라가요. 버전을 고정할 때는 해당 태그의 게시가 끝났는지 확인한 뒤 `UIMORI_IMAGE`에 지정해요.

아래 예제는 처음 설치할 때 사용해요. 기존 서버는 `.env.self-host`를 유지하고 [업데이트 안내](UPDATES.md)를 따라 주세요.

```sh
cp deploy/proxy.env.example .env.self-host
chmod 600 .env.self-host
# .env.self-host에 UIMORI_PUBLIC_ORIGIN과 UIMORI_ACCESS_TOKEN을 채운 뒤 실행해요.
docker compose --env-file .env.self-host -f compose.proxy.yaml pull
docker compose --env-file .env.self-host -f compose.proxy.yaml up -d
```

- `compose.proxy.yaml`은 호스트의 루프백 주소에만 바인딩해요. 기본값은 `127.0.0.1:4310`이고 `UIMORI_LISTEN_PORT`를 바꾸면 프록시의 전달 포트도 맞춰 주세요.
- 프록시에서는 반드시 **원본 `Host`와 `Origin` 헤더를 그대로 전달**하고, SSE 스트리밍이 끊기지 않도록 **응답 버퍼링 해제**와 장시간 읽기 타임아웃(3600초 권장)을 설정해요.
- 대용량 `.uimori` 아카이브(최대 2 GiB)를 업로드하려면 프록시 본문 한도도 맞춰 주세요. 특히 Cloudflare Tunnel 무료 구간처럼 외부 프록시 자체에 100 MiB 요청 제한이 있는 환경에서는 대용량 아카이브 업로드가 제한될 수 있어요.

Caddy 예시:

```caddyfile
story.example.com {
    reverse_proxy 127.0.0.1:4310 {
        flush_interval -1
    }
}
```

## 첫 접속 확인

`app`이 healthy 상태인지 확인해요. 기본 Compose에서는 `proxy` 컨테이너가 실행 중인지, 다른 구성에서는 직접 준비한 프록시나 Tailscale이 연결됐는지 살펴봐요. 사용할 기기에서 HTTPS 접속·로그인·저장을 확인해요. 내부 healthcheck는 TLS를 검사하지 않으므로 인증서와 공개 주소는 브라우저에서 확인해요. 추가 검사는 설치 환경과 문제가 있는 동작에 맞춰 선택해요.

## Codex 구독 연결

공식 Codex App Server를 선택적으로 설치해 본문·보조·삽화 생성에 사용할 수 있어요. Docker 빌드 변수, 전용 로그인 보관과 검증 범위는 [Codex 연결 안내](CODEX.md)를 따라요. 기본값은 비활성이며 API 키 방식으로 자동 전환하지 않아요.

## Antigravity ACP 도우미 연결

인앱 도우미는 서버의 Antigravity 실행기(`agy acp`)와 내부 전용 MCP 브리지(`/api/acp/mcp`)를 사용해요. Windows 포터블과 원격 서버 모두 앱에서 연결할 수 있어요. 자동 설치는 Windows·macOS·Linux의 x64·arm64를 지원해요.

1. 도우미 패널이나 **설정 → 에이전트와 구독**을 열어요. 실행기가 없으면 **도우미 실행기 자동 설치**를 눌러 서버의 DB 폴더 아래 `cli-tools/`에 설치해요.
2. **Google 계정으로 로그인**을 눌러 브라우저에서 인증해요. 새 창이 열리지 않으면 **Google 로그인 페이지 다시 열기**를 누르세요.
3. 우이모리의 **인증 코드 또는 완료 페이지 주소** 입력란에 코드나 완료 주소 전체를 붙여넣고 **로그인 완료**를 눌러요. 로그인 요청은 10분 동안 유효해요. 만료됐다면 **취소**한 뒤 새로 시작하세요. 새 요청을 시작하면 서버에서 진행 중이던 이전 인증은 종료돼요.

로그인 상태, 재연결, Antigravity 할당량·남은 AI 크레딧과 NovelAI 구독 잔여량은 **설정 → 에이전트와 구독**에서 확인해요. Compose에서는 인증 정보와 세션을 `/data/acp-home`에 보관해요.

**CLI 자동 업데이트**는 기본으로 켜져 있어요. 서버 시작 3분 후와 12시간마다 실행기를 확인하고 유휴 시 반영해요. 지원 환경에서는 설치되지 않은 `agy`도 내려받을 수 있어요. 예약 확인을 끄려면 설정 스위치를 끄거나 서버에서 `UIMORI_CLI_AUTO_UPDATE=0`을 지정하세요. `UIMORI_AGY_EXECUTABLE`로 실행 경로를 고정하면 해당 실행기는 자동 교체 대상에서 빠져요.

### Docker에서 실행기를 준비할 때

GHCR 공식 이미지에는 `agy`와 [Codex CLI](CODEX.md#개인-서버-및-docker-환경-구성)가 들어 있지 않아요. `agy`는 컨테이너를 띄운 뒤 위 절차로 설치할 수 있어요. 기본 Compose와 Tailscale 구성에서 미리 설치하려면 `.env.self-host`에 `UIMORI_AGY_VERSION=latest`를 넣고 이미지를 다시 빌드해요. 이 값은 설치 여부만 결정해요. `compose.proxy.yaml`에서 미리 설치한 이미지를 쓰려면 직접 빌드해 `UIMORI_IMAGE`로 지정하세요.

서버에서 직접 로그인하려면 **터미널 명령으로 직접 로그인**을 펼쳐 실행 경로를 확인하세요. 앱에서 설치한 `agy`는 컨테이너의 `PATH`에 없을 수 있어요. 이때는 아래 명령에서 `app` 뒤의 `agy`를 화면에 표시된 실행 파일의 절대 경로로 바꾸세요. Tailscale이나 기존 프록시를 쓰면 `exec` 앞에 각각 `-f compose.tailscale.yaml`이나 `-f compose.proxy.yaml`을 추가해요.

```sh
docker compose --env-file .env.self-host exec -e HOME=/data/acp-home app agy acp --login --gemini-dir /data/acp-home/.gemini --app-data-dir antigravity-cli
```

## 라이선스와 대응 소스

Uimori 소스에는 [AGPL-3.0-only](../LICENSE)를 적용하고 [제3자 고지](../THIRD_PARTY_NOTICES.md)를 함께 제공해요. 배포자는 이용자가 앱에서 쉽게 찾을 수 있는 소스 안내를 유지하고, 배포 빌드와 정확히 일치하는 대응 소스를 무료로 받을 수 있는 위치를 연결해요. 수정한 소스와 빌드·설치에 필요한 파일도 포함하고 비밀 키·사용자 DB·개인 자료는 포함하지 않아요.

공개 저장소는 [woduseh/Uimori](https://github.com/woduseh/Uimori)예요. 배포 revision이 그 저장소에 실제 공개되어 있고 다운로드할 수 있는지 확인한 뒤 해당 revision의 소스 링크를 안내해요. 로컬 수정이나 미공개 커밋으로 빌드했다면 그 수정까지 포함하는 대응 소스를 먼저 제공해야 해요.
