# 라이선스와 제3자 고지

Uimori 프로젝트 소스의 라이선스는 **GNU Affero General Public License version 3 only (`AGPL-3.0-only`)**예요. 전문은 [LICENSE](LICENSE)에 있어요. 별도 라이선스가 명시된 제3자 구성 요소에는 각자의 조건이 적용돼요. 사용자 봇·프롬프트·이미지·채팅·생성 결과의 권리는 해당 자료의 권리자와 이용 조건에 따르며, 앱을 사용하거나 파일을 가져왔다는 이유만으로 Uimori 소스 라이선스를 부여하지 않아요.

## RisuAI 스냅샷

- 출처: [RisuAI](https://github.com/kwaroran/RisuAI), 기준 revision `cad8595aa39620df4246f56918f0962c2aa0263a`. 원저작권은 Kwaroran과 RisuAI 기여자에게 있어요.
- 적용 조건: RisuAI 본체는 **GPL-3.0-only**예요. 가져온 파일은 GPL-3.0으로 남고 Uimori의 AGPL-3.0-only 소스와는 AGPL-3.0 13조에 따라 결합해요. 전문은 [third_party/risuai/cad8595a/LICENSE](third_party/risuai/cad8595a/LICENSE)에 있고, 다른 조건이 붙은 파일(아래 RPack)은 자기 고지를 따로 둬요.
- 포함 부분과 변경: 파일별 원본 경로·원본 SHA-256·변경 요약은 [SNAPSHOT.json](third_party/risuai/cad8595a/SNAPSHOT.json)이, 경계와 갱신 절차는 [스냅샷 README](third_party/risuai/cad8595a/README.md)가 소유해요. 파일 해독·로어 어댑터는 `server/compat/risu/`, 원본 CBS 실행 연결은 `server/risu-native-cbs.ts`에서 사용하며 자동 갱신은 하지 않아요.

## RPack

- 출처: [RisuAI의 RPack](https://github.com/kwaroran/RisuAI/tree/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/rpack), 기준 revision `cad8595aa39620df4246f56918f0962c2aa0263a`. 위 스냅샷의 일부이며 자기 조건을 따로 가져요.
- 원저작권 고지: Copyright (c) 2026 Kwaroran.
- 포함 부분: `rpack_map.bin`의 해독용 256바이트 치환표를 [third_party/risuai/cad8595a/rpack.ts](third_party/risuai/cad8595a/rpack.ts)에 배열로 표현하고 `server/compat/risu/rpack.ts`를 거쳐 Uimori의 입력 검증 경로에 연결했어요. 인코더나 원본 실행 모듈 전체를 포함하지 않아요.
- 원본 512바이트 파일 SHA-256: `428e939c41617140ef2fad0420d9163cc80ce7c9b2f5e620223a25acc8afd498`.
- 적용 조건: 원본은 RisuAI 내부 사용에 MIT 선택을 허용하지만 다른 앱에는 AGPL-3.0을 요구해요. Uimori에는 **AGPL-3.0** 경로를 적용해요. [원본 조건](third_party/risuai/cad8595a/rpack/LICENSE), [AGPL 전문](third_party/risuai/cad8595a/rpack/LICENSE_AGPL), [원저작권·MIT 고지](third_party/risuai/cad8595a/rpack/LICENSE_MIT), [원본 README](third_party/risuai/cad8595a/rpack/README)를 보존해요. MIT 문서 보존은 Uimori에서 MIT 조건으로 사용한다는 뜻이 아니에요.
- 변경: 2026-09-13, 바이너리 치환표의 해독 부분을 TypeScript 상수로 옮겨 프리셋 파일 가져오기에 사용했어요. 2026-09-14, 위 스냅샷 디렉터리로 옮겼어요. Risu 런타임이나 내부 DB에 의존하지 않아요.

## Wasmoon

- 출처: [Wasmoon](https://github.com/ceifa/wasmoon), npm `wasmoon@1.16.0`과 포함된 Lua WebAssembly 실행기.
- 적용 조건: MIT. 패키지의 원저작권 고지와 전문을 [third_party/wasmoon/LICENSE](third_party/wasmoon/LICENSE)에 보존해요.
- 사용: 별도 Worker에서 Lua 코드를 실행하고 Uimori의 공통 Host API로 JSON 요청·결과만 교환해요. Uimori의 Worker는 포함된 WASM의 메모리 상한을 제한하며 원본 npm 패키지 파일은 수정하지 않아요.

## A2UI

- 출처: [A2UI](https://github.com/a2ui-project/a2ui). npm `@a2ui/agent@0.1.0`, `@a2ui/web_core@0.15.0`, `@a2ui/react@0.15.0`을 사용해요.
- 적용 조건: Apache-2.0. 배포 패키지에 포함된 전문과 부속 고지를 [Agent](third_party/a2ui/AGENT-LICENSE), [Core](third_party/a2ui/CORE-LICENSE), [React](third_party/a2ui/REACT-LICENSE)에 그대로 보존해요.
- 사용: 이야기 UI 출력 컴파일·검증과 카탈로그 기반 렌더링에 사용해요. 원본 npm 파일은 수정하지 않고 Uimori의 카탈로그, 접근 가능한 React 컴포넌트, 저장·번역·액션 계약을 연결해요.
- 스키마: [기본 카탈로그](third_party/a2ui/basic-catalog-v1.json)는 `@a2ui/web_core@0.15.0`의 공개 `basicCatalog.toJson()`으로 생성했어요. 서버의 문맥 투영과 원문 검증이 브라우저 컴포넌트를 초기화하지 않도록 스키마만 분리하며, 설치된 SDK와 일치하는지 테스트해요.

## 로컬 토크나이저

모델별 로컬 계수에 사용하는 고정 자산과 라이선스·변환·검증 기록은
[토크나이저 자산 안내](third_party/tokenizers/README.md)와 각 디렉터리의
`SOURCE.json`에 있어요. Google Gemini용 자산은 Apache-2.0, DeepSeek·GLM 및
Anthropic의 구형 자산은 MIT 계열, Kimi K2.5 자산은 추가 표시 조건이 있는
Modified MIT를 따라요. 각 원저작권과 라이선스 고지를 함께 배포해요.

실행 엔진은 기존 `tiktoken` 1.0.22(MIT)와
[`@huggingface/tokenizers` 0.2.0](https://github.com/huggingface/tokenizers.js)(Apache-2.0)이에요.
설치된 패키지의 라이선스를 보존하고, 모델 가중치나 Python 런타임은 포함하지 않아요.
토크나이저 데이터는 실행 중 다운로드하지 않으며 선택한 계열만 로컬에서 읽어요.

## CodeMirror

- 출처: [CodeMirror 6](https://codemirror.net/)와 [Lezer](https://lezer.codemirror.net/). npm `@codemirror/state`, `view`, `commands`, `language`, `autocomplete`, `lint`, `lang-html`, `legacy-modes`와 `@lezer/highlight`를 사용하고, 이들이 가져오는 `@codemirror/lang-css`, `lang-javascript`, `@lezer/common`, `lr`, `css`, `html`, `javascript`, `crelt`, `style-mod`, `w3c-keyname`, `@marijn/find-cluster-break`가 함께 배포돼요. 정확한 버전은 `package-lock.json`이 기록해요.
- 적용 조건: 모두 MIT예요. 원저작권 고지와 전문을 [CodeMirror](third_party/codemirror/CODEMIRROR-LICENSE), [Lezer](third_party/codemirror/LEZER-LICENSE), [crelt](third_party/codemirror/CRELT-LICENSE), [style-mod](third_party/codemirror/STYLE-MOD-LICENSE), [w3c-keyname](third_party/codemirror/W3C-KEYNAME-LICENSE), [find-cluster-break](third_party/codemirror/FIND-CLUSTER-BREAK-LICENSE)에 보존해요. 같은 고지를 쓰는 패키지는 한 파일로 묶었어요.
- 사용: Risu 편집기의 코드 입력 칸에서만 지연 로딩하며 원본 npm 파일은 수정하지 않아요.

## UI message formatting

The browser uses `intl-messageformat` 12.2.0 from [FormatJS](https://github.com/formatjs/formatjs)
under BSD-3-Clause, without modifying its source. Its copyright and license are preserved in
[intl-messageformat-LICENSE.md](third_party/formatjs/intl-messageformat-LICENSE.md).
Its `@formatjs/fast-memoize`, `@formatjs/icu-messageformat-parser`, and
`@formatjs/icu-skeleton-parser` dependencies use the identical FormatJS MIT notice preserved in
[formatjs-MIT-LICENSE.md](third_party/formatjs/formatjs-MIT-LICENSE.md).

## 배포와 소스 제공

프로젝트 소스 저장소는 [woduseh/Uimori](https://github.com/woduseh/Uimori)예요. 배포자는 실행·배포한 빌드와 일치하는 대응 소스, 로컬 수정 사항, 빌드·설치에 필요한 파일과 라이선스 고지를 제공해야 해요. 네트워크 이용자에게도 해당 소스를 받을 수 있는 안내를 쉽게 찾을 수 있게 제공해요. 다른 revision이나 미공개 변경을 포함하지 않은 저장소 링크만으로 배포본의 대응 소스가 제공됐다고 보지 않아요. 실제 절차는 [개인 서버 안내](docs/SELF-HOST.md#라이선스와-대응-소스)를 따라요.

이 문서는 프로젝트가 채택한 배포 정책과 고지를 기록해요. 전체 의존성의 개별 고지를 대체하지 않으며, 배포 패키지에 포함한 npm·WASM 등 제3자 구성 요소의 라이선스와 고지도 함께 유지해요.

## Web Push delivery dependencies

Optional browser completion notifications use `web-push` 4.0.0
(<https://github.com/web-push-libs/web-push>), distributed under the **Mozilla
Public License 2.0 (MPL-2.0)**, without modifying that package's source. Its
license and notices remain in the installed package. HTTP delivery uses the runtime's standard fetch; Uimori no longer directly
depends on an IP-address parsing library for this feature. These dependencies do
not change Uimori's own license or the rights to user-created manuscripts.

## Radix Colors

- 출처: [Radix Colors](https://github.com/radix-ui/colors/tree/dbdb85470547c7d34b9001f48fddb08ded335979), revision `dbdb85470547c7d34b9001f48fddb08ded335979`.
- 포함: 선택한 밝은색과 어두운색 sRGB 척도의 원래 값을 `core/radix-colors.ts`에 보존했어요. 팔레트별 용도 연결은 Uimori 코드에서 관리해요.
- 적용 조건: MIT. 아래 원저작권과 허가 고지를 보존해요.

```text
MIT License

Copyright (c) 2021-2022 Modulz
Copyright (c) 2022-Present WorkOS
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 내장 테마 글꼴

- 고운바탕(Gowun Batang): Copyright 2021 The Gowun Batang Project Authors. [google/fonts](https://github.com/google/fonts/tree/c1eda9233c33ad7775b27efd794f931095cf6133/ofl/gowunbatang)의 `GowunBatang-Regular.ttf`(revision `c1eda9233c33ad7775b27efd794f931095cf6133`)를 사용해요.
- 나눔손글씨 펜(Nanum Pen Script): Copyright (c) 2010, NHN Corporation. 예약 글꼴 이름(Nanum, NanumPen 등)이 있어요. [google/fonts](https://github.com/google/fonts/tree/f3b0b9a42e276e9c4d4eff27d77e7ccadc9fa973/ofl/nanumpenscript)의 `NanumPenScript-Regular.ttf`(revision `f3b0b9a42e276e9c4d4eff27d77e7ccadc9fa973`)를 사용해요.
- 도현(Do Hyeon): Copyright 2018 The Do Hyeon Project Authors. [google/fonts](https://github.com/google/fonts/tree/1fe07bb1588837d35fbff38e1f3c2b18761ec72e/ofl/dohyeon)의 `DoHyeon-Regular.ttf`(revision `1fe07bb1588837d35fbff38e1f3c2b18761ec72e`)를 사용해요.
- 개구(Gaegu): Copyright 2018 The Gaegu Project Authors. [google/fonts](https://github.com/google/fonts/tree/088df5c822dacc8fad9dd64dbbe5649cd6830e99/ofl/gaegu)의 `Gaegu-Regular.ttf`(revision `088df5c822dacc8fad9dd64dbbe5649cd6830e99`)를 사용해요.
- 적용 조건: 네 글꼴 모두 **SIL Open Font License 1.1**이에요. 전문은 [GowunBatang-OFL.txt](third_party/theme-assets/GowunBatang-OFL.txt), [NanumPenScript-OFL.txt](third_party/theme-assets/NanumPenScript-OFL.txt), [DoHyeon-OFL.txt](third_party/theme-assets/DoHyeon-OFL.txt), [Gaegu-OFL.txt](third_party/theme-assets/Gaegu-OFL.txt)에 있어요.
- 변경: 2026-11-18, 글리프를 빼거나 바꾸지 않고 fontTools로 WOFF2 형식만 바꿔 [third_party/theme-assets](third_party/theme-assets)에 두었어요. 앱 기본 화면 제목·명조 본문과 내장 레이아웃에 쓰며, 글꼴 자체를 따로 판매하거나 이름을 바꾸지 않아요. 도현과 개구는 원본부터 자주 쓰는 한글(2,350~2,437자)만 담고 있어서, 없는 글자는 테마 CSS의 다음 글꼴로 그려요.
- 같은 폴더의 `letter-*.webp`, `scrap-*.webp`, `cinema-*.webp`, `classic-*.webp`는 Uimori가 직접 그린 장식 이미지로 프로젝트 라이선스를 따라요.


## 테스트 글꼴 픽스처

`tests/fixtures/appearance-synthetic.ttf`는 Uimori가 직접 만든 1KB 글꼴로, 삼각형과 공백 글리프만 담고 있어요. 시스템 글꼴을 재배포하지 않고 Chromium의 실제 글꼴 디코더를 시험하려고 둔 파일이며, CC0 1.0으로 공개해요.
