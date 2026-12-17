# 봇 창작과 우이모리 런타임 가이드

프론티어 모델(제미나이 네온·카본, 클로드, GPT 등)로 봇·로어북·번역 지침을 작성하거나 다듬을 때 모델이 알아야 할 **아티팩트 배치 경계·번역 생존 설계·우이모리/Risu 고유 규격**만 모은 고밀도 참고서예요. 작품의 고유한 분위기와 비대칭·장르적 쾌감을 평준화하지 말고 그대로 살려요.

> **작품 형식 선택**: RisuAI와 겸용할 `.charx`·`.risum` 카드를 제작할 때는 아래 Risu 규격을 따르고, CCv3·CBS·Lua 없이 Uimori 고유 서사 그래프·비밀 인식 격리·상황별 `VoiceSeed`·단일 원본 투영·자유 참고 문서(`documents`)·선언형 작품 옵션(`controls`/`startSetup`)·오프닝 갤러리·네이티브 비주얼 무대 연출(`visuals`)을 활용하는 **네이티브 작품(`native-work-v1`)**을 제작할 때는 [네이티브 작품과 서사 엔진](NARRATIVE.md) 및 `uimori-native-works` 스킬을 기준으로 작성해요.

## 1. 아티팩트 표면별 역할과 소유권

| 표면 | 역할 | 우이모리 런타임 특성 |
| --- | --- | --- |
| `description` | 매 요청 상시 전달되는 인물·세계 핵심 전제 | 상시 물리 규칙(스케일 배율·세계 법칙 등)과 핵심 인물축 배치 |
| 상시 로어 (`alwaysActive` / `@@activate`) | 매 요청 고정 전달되는 확장 배경·기억 요약(`Summary of Events` 등) | 기본 상시 예산 100,000토큰. 세션이 쌓인 관계·사건 연대기를 보관하기 적합 |
| 선택형 로어 (`character_book`) | 장면 맥락에 따라 관련 항목만 동적 주입 | 우이모리는 패키지별로 **판단 모델(JEV) 의미 선별(`model`, 기본값)** · **본문 모델 `knowledge.read` 전용(`discoverable`)** · **원문 전문 Risu 키워드 매칭(`risu-keyword`)** 3가지 모드를 지원해요. 기본 모드에서는 `comment`(제목)가 주제를 분명히 드러내고 첫 문장에 대상이 명시되어야 잘 찾아져요. (RisuAI 겸용 시 `keys`도 함께 채움) |
| `first_mes` / `alternate_greetings` | 첫 장면 또는 `[Start New Session]` 같은 세션 시작점 | 모델이 문체를 직접 모방하는 표면 |
| 채팅 변수 / Lua (`chatVars`, `getState`) | 수치·호감도·날짜·토글처럼 정확히 누적해야 하는 상태 | 산문 요약만으로 수치를 기억시키지 말고 상태 소유자를 분리 |
| 사용자 페르소나 | 플레이어 고유 설정 | 카드가 관계 전제를 깔 수는 있으나 페르소나 정체성을 임의로 덮어쓰지 않음 |

## 2. 데이터 층과 산문(레지스터) 층 분리

- **데이터 층 (프로필·스펙·물리 법칙·상태 표)**: 나이, 신장, 스케일 비율, 외형 특징, 관계 조건 같은 불변 앵커는 표나 간결한 구조화 목록으로 명확히 적어 일관성을 고정해요.
- **산문/레지스터 층 (`first_mes`, 대사 예시, 자기소개 독백)**: 모델이 문체를 모방하는 영역이에요. 판에 박힌 문예체 상투어를 피하고 캐릭터 고유의 어휘·호흡·시선만 남겨요.
- **자기소개형 시트 원리**: 사실 프로필(객관적 외형·복장·배경)과 캐릭터 본인의 독백(말투·강조·회피·생략으로 성격이 드러남)을 분리하고, 마지막에 *"이 인터뷰를 씨앗 삼아 행동·대사·내면을 자유롭게 확장하라"*는 여지를 둬요. 인터뷰·일기·편지·방송·심문 등 전제에 따라 드러내고 숨기는 정보가 달라져요.

## 3. 번역 생존형 음성 & 한국어 번역 지침 (`extensions.uimori.translationGuide`)

영어·일본어 원문 생성 후 한국어 번역으로 읽는 경우, 원문에 격식과 호칭이 암묵적이면 번역 단계에서 어조가 무너져요.

- **원문 설계**: 캐릭터의 기본 격식(존댓말/반말), 상대별 호칭(`성+씨`, `이름`, `애칭`, `직함`), 말투 전환 조건(사적인 자리·감정 누설·분노 등)을 카드나 로어에 명시해요.
- **우이모리 번역 지침 저장 경로 및 병합**:
  - `.charx` 카드(봇·페르소나·모듈): `content.package.nativeRisu.card.extensions.uimori.translationGuide`
  - 독립 `.risum` 모듈: `content.package.nativeRisu.module.extensions.uimori.translationGuide`
  - 번역 시 현재 채팅에 연결된 **봇 → 페르소나 → 모듈**(의존 필수 모듈 포함)의 지침이 자동으로 무손실 병합돼요.
- **구조 (`{ instructions, terms }`)**:
  - `instructions` (≤20,000자): 관계·상황별 말투(존비어), 호칭과 지칭 구분, 특수 어미·사투리·입버릇, 대조 예시를 자연어 문장으로 적어요.
  - `terms` (≤500개, 각 `source`/`target` ≤300자, `note` ≤2,000자): 번역 모델이 흔들리기 쉬운 **고유명사·인명·고유 용어**만 등록해요(예: `Seo-yeon` → `서연`, `Rose` → `로즈` / `note: "인물 이름일 때만. 꽃은 장미."`). 번역 지침은 단순 문자열 치환이 아니라 번역 모델에 전달되는 컨텍스트예요.

## 4. 우이모리 전용 확장 및 RisuAI 최신 런타임 기준

- **삽화 캐릭터 프로필 (`extensions.uimori.illustrationProfiles`)**: 최대 256명, `{ id, name, gender?, appearance, outfits?, activeOutfitId?, referenceImageId?, referenceCrop? }` 구조를 지원해요. `appearance`에는 머리색·눈색·체형·고유 특징 같은 불변 신체 태그를 적고, `outfits`는 최대 16개의 5부위 구조화 의상 슬롯(`parts: { head, top, bottom, legs, feet }`)과 활성 의상(`activeOutfitId`)으로 분리하며, `referenceCrop`으로 레퍼런스 이미지 영역을 지정해 일관성을 유지해요. 카드·모듈의 `extensions.uimori.illustrationProfiles`를 직접 저장(`resource_patch`)할 때는 각 의상 슬롯에 비어 있지 않은 고유 `id`를 명시해야 하며, `outfit-<8hex>` ID 자동 부여는 채팅별 오버라이드(`illustration_manage` `profiles_save` 또는 UI) 저장 시 적용돼요.
- **RisuAI 최신 핵심 파서 기준 확인 포인트**:
  - **로어 데코레이터**: `@@depth`, `@@reverse_depth`, `@@end`, `@@role`, `@@activate`, `@@dont_activate`는 본문 맨 앞 연속 `@@` 줄에만 둬요. 본문 중간의 `@@` 줄은 일반 텍스트로 남아요.
  - **정규식 (`editinput`·`editoutput`·`editprocess`·`edittrans`·`editdisplay`)**: `<order N>` 내림차순으로 실행되고 치환 뒤 CBS가 다시 평가돼요. `@@move_top`·`@@move_bottom` 이동 명령을 지원하며 `<script>`·`<iframe>`·`<link>` 등 위험 태그가 차단되고 에셋 태그(`{{img::...}}`)는 패키지 로컬 에셋만 해석해요.
  - **HTML/CSS & Shadow DOM**: 지속 `<style>`은 모듈의 `backgroundEmbedding`(카드는 `backgroundHTML`)에 두고, 동적 UI는 정규식 `editdisplay` 한 줄 HTML + `risu-btn` / `risu-trigger` / `<form risu-form>` / `<input type="checkbox">` 조합으로 만들어요. 플로팅 단말·사이드패널 토글 아이콘(FAB)은 데스크톱·모바일 모두 **우상단**에 두고 `top: calc(var(--uimori-chrome-top, 56px) + 12px); right: calc(var(--uimori-chrome-right, 0px) + 16px);`처럼 작업공간 안전 여백 변수(`--uimori-chrome-top`·`bottom`·`right`·`left`, fallback 포함)를 쓰면 상단 배너·하단 작업 상태(`상세`)·도킹 패널과 겹치지 않고 RisuAI에서도 그대로 호환돼요.
  - **Lua (`triggerlua`)**: `onInput`·`onStart`·`onOutput`·`onButtonClick`·`onFormSubmit`·`listenEdit`과 채팅 변수(`getChatVar`/`setChatVar`/`getState`/`setState`)를 사용해요. 자세한 지원 API는 `guide_read name=RISU-LUA-API`, 실행 순서는 `RISU-RUNTIME-INTEROP`, CBS 함수 목록은 `CBS-REFERENCE`에서 확인해요.
