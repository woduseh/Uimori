# RapidCBS · af13cade

[panpka/rapidcbs](https://github.com/panpka/rapidcbs/tree/af13cade6676e02870afba423f372972e1126a61)의 커밋 `af13cade6676e02870afba423f372972e1126a61`을 사용해요. 저작자는 panpka와 기여자이며 [GPL-3.0-or-later](LICENSE.txt)를 따릅니다. [Uimori #625](https://github.com/woduseh/Uimori/issues/625)에서 panpka님이 제안하고 검증 자료를 제공해 주셨어요.

이 커밋은 npm 0.3.2 이후에 추가된 `isMobile` 호스트 콜백을 지원해요. SDK와 엔진의 버전을 맞추기 위해 원본 `pkgs/risu-sdk/src/index.ts`를 그대로 복사하고 같은 소스에서 `rcbs.wasm`을 빌드했어요. 일반 설치와 Docker 빌드에는 Rust가 필요 없어요.

## 빌드와 검증

[source.tar.gz](source.tar.gz)는 고정 커밋에서 실행에 필요한 Rust 워크스페이스, 잠금 파일, SDK, 빌드 설정과 고지를 묶은 소스예요. 이 폴더에서 별도의 작업 디렉터리에 풀어 빌드할 수 있어요. 검증 환경은 Windows x64, Rust 1.100.1, `wasm32-unknown-unknown`이에요.

```sh
tar -xzf source.tar.gz
cd rapidcbs-af13cade
rustup target add wasm32-unknown-unknown
cargo risu-sdk --locked
```

`.cargo/config.toml`의 별칭이 릴리스 모드와 SIMD를 설정해요. SDK는 Uimori 서버 빌드에서 TypeScript로 컴파일해요. 아래는 배포 파일의 SHA-256이에요.

| 파일 | SHA-256 |
| --- | --- |
| `target/wasm32-unknown-unknown/release/rcbs.wasm` | `a822e5213c3e78defa4dc51bed521337d7b5f7614da63dc1c89cc120c4c3c1ed` |
| `pkgs/risu-sdk/src/index.ts` | `d2fca1f06b7b3f781ccfca3729135f63f034bb1bdb04ea71d43fc4364323baa2` |
| `source.tar.gz` | `ddc0668be9ed8ab9c6595cfb64f9e17318ca74a088923442b9ee63b8c06a1ae8` |

원본 저장소에서 소스 묶음을 다시 만들려면 다음 명령을 사용해요.

```sh
git -c core.autocrlf=false archive --format=tar.gz --prefix=rapidcbs-af13cade/ --output=source.tar.gz af13cade6676e02870afba423f372972e1126a61 .cargo Cargo.toml Cargo.lock LICENSE.txt README.md README.ko.md src pkgs xtask fuzz
```

## npm 전환

`isMobile`을 지원하는 정식 SDK를 채택할 때는 `@panpka/rapidcbs`와 패키지의 `rcbs.wasm`을 함께 사용해요. `compat` 모드와 워커의 상태 격리를 유지하고 `tests/risu-cbs-contract.test.ts`와 `tests/package-presentation-batch.test.ts`로 모바일 경계, 캐시와 변수 처리를 확인해요. 그때 직접 빌드한 파일을 정리하고 제3자 고지를 갱신해요.
