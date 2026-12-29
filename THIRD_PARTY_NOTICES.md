# 저작권 및 제3자 고지

Uimori 소스는 **GNU Affero General Public License v3 (`AGPL-3.0-only`)**를 따릅니다. 라이선스 전문은 [LICENSE](LICENSE)에 있으며, 대응 소스는 [github.com/woduseh/Uimori](https://github.com/woduseh/Uimori)에서 제공합니다. 함께 포함된 제3자 오픈소스 구성 요소에는 각 원저작권과 라이선스가 적용됩니다.

## RisuAI, RPack과 RapidCBS

- **[RisuAI](https://github.com/kwaroran/RisuAI)** (`GPL-3.0-only`, rev `cad8595a`) — Copyright Kwaroran and RisuAI contributors. AGPL-3.0 13조에 따라 결합하며, 원문 라이선스와 변경 목록은 [third_party/risuai/cad8595a/LICENSE](third_party/risuai/cad8595a/LICENSE)와 [SNAPSHOT.json](third_party/risuai/cad8595a/SNAPSHOT.json)에 있습니다.
- **[RPack](https://github.com/kwaroran/RisuAI/tree/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/rpack)** (`AGPL-3.0`, rev `cad8595a`) — Copyright (c) 2026 Kwaroran. 해독 치환표(`rpack.ts`)를 포함하며 원본 고지는 [third_party/risuai/cad8595a/rpack](third_party/risuai/cad8595a/rpack)에 보존합니다.

- **[RapidCBS](https://github.com/panpka/rapidcbs/tree/v0.3.3)** (`@panpka/rapidcbs` 0.3.3, `GPL-3.0-or-later`, rev `886c7ecf`) — panpka 및 기여자. Risu CBS 호환 평가에 사용합니다. 라이선스 전문은 [third_party/rapidcbs/LICENSE.txt](third_party/rapidcbs/LICENSE.txt)에 있으며, 해당 버전의 대응 소스는 [panpka/rapidcbs v0.3.3](https://github.com/panpka/rapidcbs/tree/886c7ecfa89ddc417148b0f9f1ee00b9931983a6)에서 제공합니다.

## 런타임과 푸시

- **[Wasmoon](https://github.com/ceifa/wasmoon)** 1.16.0 (`MIT`) — Copyright (c) 2023 Gabriel Francisco. Lua WebAssembly 실행기. 전문은 [third_party/wasmoon/LICENSE](third_party/wasmoon/LICENSE)에 있습니다.
- **[quickjs-emscripten](https://github.com/justjake/quickjs-emscripten)** (`quickjs-emscripten-core`, `@jitl/quickjs-ng-wasmfile-release-sync` 0.32.0, `MIT`) — Copyright Jake Teton-Landis; **[QuickJS-NG](https://github.com/quickjs-ng/quickjs)** (`MIT`) — Copyright Fabrice Bellard, Charlie Gordon, and QuickJS-NG contributors. 네이티브 작품 ES2023 JavaScript WebAssembly 샌드박스 실행기.
- **[web-push](https://github.com/web-push-libs/web-push)** 4.0.0 (`MPL-2.0`) — 웹 푸시 알림 전송에 원소스 그대로 사용합니다.

## 로컬 토크나이저

- **엔진**: `tiktoken` (`MIT`), [@huggingface/tokenizers](https://github.com/huggingface/tokenizers.js) (`Apache-2.0`)
- **어휘 자산** ([third_party/tokenizers](third_party/tokenizers)): Gemini Gemma (`Apache-2.0`), DeepSeek (`MIT`, DeepSeek), GLM (`MIT`, Zhipu AI), Claude 구형 (`MIT`, Anthropic, PBC), Kimi K2.5 (`Modified MIT`, Copyright (c) 2026 Moonshot AI)

## 내장 글꼴

네 글꼴 모두 **SIL Open Font License 1.1**을 따르며 WOFF2 형식으로 변환해 [third_party/theme-assets](third_party/theme-assets)에 포함합니다. 각 전문은 같은 폴더의 `*-OFL.txt`에 있습니다.

- **고운바탕 (Gowun Batang)** — Copyright 2021 The Gowun Batang Project Authors
  - **Uimori Folio**는 고운바탕에서 앱 이름과 장면 표시에 쓰는 글자만 추려 이름을 변경한 글꼴입니다. 같은 [라이선스](third_party/theme-assets/GowunBatang-OFL.txt)를 적용하며 [생성 스크립트](scripts/theme-art/folio.py)로 다시 만들 수 있습니다.
- **나눔손글씨 펜 (Nanum Pen Script)** — Copyright (c) 2010, NHN Corporation (예약 글꼴 이름: Nanum, NanumPen 등)
- **도현 (Do Hyeon)** — Copyright 2018 The Do Hyeon Project Authors
- **개구 (Gaegu)** — Copyright 2018 The Gaegu Project Authors

## Radix Colors

[Radix Colors](https://github.com/radix-ui/colors/tree/dbdb85470547c7d34b9001f48fddb08ded335979) (`MIT`, rev `dbdb8547`)의 색상 척도를 `core/radix-colors.ts`에 반영했습니다.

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

## 기타 오픈소스

그 밖의 npm 의존성 패키지의 저작권과 라이선스는 각 설치 패키지에 포함된 고지를 따릅니다.
