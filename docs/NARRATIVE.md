# 네이티브 작품과 서사 엔진

네이티브 작품(`native-work-v1`)과 서사 엔진은 RisuAI 카드(CCv3)·CBS·Lua 제약 없이 Uimori에서 직접 작품의 세계관, 인물·관계·비밀 그래프, 분기 안전한 서사 상태 원장, 실시간 장면 연출을 관리하는 기능이에요. 기존 Risu 봇·모듈·프리셋과 같은 작업실에서 100% 무손실로 공존하며, 기존 0-엔티티 Risu 채팅의 화면과 실행 경로는 그대로 유지돼요.

## 네이티브 작품 (`native-work-v1`)

**서재 → 봇 → 새 작품**에서 CCv3 카드 래퍼 없는 네이티브 작품을 만들 수 있어요. 0-엔티티(인물 그래프 없이 전제·세계관·첫 장면만으로 시작)도 일급 지원해요.

같은 작품과 채팅에서 **Phēmē RP**와 **Phēmē 소설**을 바꾸면 다음 요청부터 집필 방식과 서술권, 행동의 성패를 다루는 방식, 응답 단위가 함께 바뀌어요. 새 작품은 모두 **프리셋 따르기**로 시작해요. 창작 프리셋이 전혀 없는 네이티브 작품에는 기본 소설 프롬프트를 사용해요.

**기본 정보 → 작품별 집필 설정**에서 구도, 인식 경계, 시점, 형식, 말투와 인물 자료를 개별 지정할 수 있어요. 예를 들어 작품에서 인식 경계만 엄격하게 지정하면 프롬프트를 바꿔도 엄격한 경계는 유지되고 구도와 시점은 새 프롬프트를 따라요. 첫 장면에 지정한 초점 인물을 우선하고, 일시적인 시점 지시는 작가 노트에 적을 수 있어요.

이전 작품을 열거나 가져올 때는 당시 집필 방식의 자동 기본값과 같은 항목과 이미 프리셋에 맡긴 항목을 비워요. 예전 역할극 작품에서 구도를 군상극으로 바꿨다면 그 선택은 남아요. 새 편집기에서 직접 지정한 값은 현재 프리셋과 같아도 그대로 저장돼요.

- **편집 영역 (8개 탭)**: 스튜디오는 **이야기** 5개 탭(**기본 정보**, **인물과 세계**, **참고 문서**, **첫 장면**, **작품 옵션**)과 **표현과 시각** 3개 탭(**표현과 UI**, **커스텀 뷰와 미디어**, **에셋**)으로 구성돼요.
  - **기본 정보**: 작품 전제(`premiseMd`), 세계관·규칙(`worldMd`), 작품별 집필 설정(`work.policy`), 대표 이미지, 기본 출연진·주인공·기본 장소, 그리고 접이식 **번역 지침**(`translationInstructionsMd` 최대 20,000자, `extraTranslationTerms` 최대 500개)을 편집해요.
  - **인물과 세계**: 작품에 귀속된 다중 해상도 서사 그래프를 편집해요. 기존 Risu 봇에서도 편집 영역 끝의 **더 보기 → 인물과 세계**를 열어 하이브리드 그래프로 함께 쓸 수 있어요. 인물·관계·비밀 편집기는 수정한 필드만 전송해 3-way 자동 병합을 수행하며, 같은 필드가 동시에 수정됐을 때만 양쪽 본문을 비교·선택하는 충돌 배너(`GraphConflictBanner`)를 표시해요.
  - **참고 문서 (`work.documents`)**: 이 작품에만 있는 고유 규칙, 연표, 조사 기록, 세계관 부록을 최대 100개의 자유로운 마크다운 문서로 남겨요. 전달 방식(`canon`: 공개 조건이 충족되면 본문에 항상 포함 / `on-demand`: 색인만 알려 주고 모델이 필요할 때 도구로 조회)과 공개 범위(`public` / `known-by` / `requires-secret` / `author-only`)를 문서마다 지정할 수 있어요.
  - **첫 장면**: 최대 200개의 시작 장면을 작성하고, 기본 시작 장면(`defaultOpeningId`: 특정 장면 지정·`null` 자유 시작·미지정 시 첫 공개 항목), 새 채팅 목록 숨김 여부(`hidden?: boolean`: 전용 0턴 런처가 호출하는 에피소드를 새 채팅 모달·갤러리에서 감춤), 장면별 초기 무대 배치(`staging`: 출연진, 장소, 분위기 태그 등), 초기 비주얼 프리셋(`visualPresetId`), 오프닝 갤러리 카드(`card`: `routeId`, `language`, `group`, `coverImageId`, `summary`, `tags`, `recommended`)를 지정할 수 있어요.
  - **작품 옵션**: 최대 40개의 선언형 작품 선택지(`controls`: `boolean`·`select`[`allowCustomText`]·`multi`·`text`·`number`)를 정의하고, 우측 실시간 미리보기로 실제 선택 UI 동작을 바로 점검해요.
  - **표현과 UI · 커스텀 뷰와 미디어**: **표현과 UI**에서 작품 기본 독서 레이아웃·안전 색상·본문 디자인(`presentation.reader`: `prose`/`stage`/`figure`)과 네이티브 비주얼 기본 밀도(`visuals.defaultDensity`)·연출 가이드(`visuals.guideMd`)를 설정하고, **커스텀 뷰와 미디어**에서 작품 전용 CSS(`presentation.css`: 본문 스테이지 범위에 격리되는 `readerCss`와 커스텀 뷰 공통 `viewCss`, 각 최대 120,000자), QuickJS-NG `renderView(ctx)`로 렌더링되는 **커스텀 뷰**(`work.views`, 최대 64개: `<ui:tag attr="...">...</ui:tag>`, `block`[`frameless?`]·`inline`·상시 스테이지 레이어 `stage`)와 스크립트(`work.scripts`), 내장 **웹폰트**(`work.fonts`: WOFF2/WOFF/TTF/OTF 최대 24개·파일당 32 MiB, `@font-face` + `font-size-adjust: from-font` 자동 생성) 및 **오디오**(`work.audio`: MP3/OGG/WAV/WebM/MP4/AAC/FLAC BGM·효과음 SFX 트랙 최대 200개·파일당 48 MiB 및 크로스페이드 BGM 테마 풀 `themes` 최대 100개)를 관리해요.
  - **에셋**: 작품 이미지(`work.images`, 최대 12,288장)와 각 이미지의 비주얼 메타(`role`, `use`, `entityId`, `locationId`, `outfitId`, `expression`, `aliases`, `tags`, `framing`, `visibility`)를 관리해요.
- **통합 문서 편집·원샷 생성·원자적 되돌리기**: 에이전트(`resource_read` / `resource_patch` / `resource_save`)와 스튜디오는 작품 본문, 커스텀 뷰, 내장 미디어, 서사 그래프를 하나의 논리적 문서로 다뤄요. `resource_save(action: "save", kind: "content")` 단 한 번으로 작품 본문 + 초기 서사 그래프 + 커스텀 뷰를 함께 생성할 수 있고, 바이너리 에셋 등록·삭제는 `resource_save(action: "asset_upload" | "asset_delete")`로 다루며, `resource_patch`로 `/entities/<slug>/...`, `/relations/<id>/...`, `/epistemics/<slug>/...`, `/openings/<id>/textMd`, `/documents/<id>/textMd`, `/views/<tag>/...`, `/presentation/css/...` 및 기존 미디어 항목의 하위 메타 필드(`/images/<id>/description`, `/fonts/<id>/family`, `/audio/tracks/<id>/volume` 등)를 한 트랜잭션에 수정하고 `dryRun: true`로 저장 전 검증할 수 있어요. 직전 저장본 되돌리기(`undo`, 최대 25단계)와 명명 체크포인트(`resource_save(action: "checkpoint")`, 리소스당 최대 10개)는 작품 본문(`/work`)과 서사 그래프 변경을 한꺼번에 원자적으로 보존하고 되돌려요.
- **교환과 Risu 경계**: 네이티브 작품은 `.charx`·`.risum` 내보내기와 `Uifumi에서 열기`를 지원하지 않아요. 작품 본문과 서사 그래프, 참고 문서, 커스텀 뷰, 스크립트, 연결 모듈, 이미지, 내장 웹폰트·오디오(`media/<SHA-256>.bin`)를 온전히 옮길 때는 [독립 자료 교환](NATIVE-TRANSFER.md)(`.uimori` v2~v9, 네이티브 페르소나·모듈은 v8, `work.modules` 포함 시 v9)을 사용해요. 복제 시 서사 그래프도 함께 깊은 복사돼요.

## 인물과 세계 (서사 그래프)

**인물과 세계** 편집기는 **인물과 항목**, **관계**, **비밀과 인식** 3개 탭으로 구성돼요. 작품당 최대 엔티티 1,000개, 관계 5,000개, 상황별 말투 씨앗(`VoiceSeed`) 5,000개, 비밀(`Epistemic`) 1,000개(비밀당 보유자 500명)까지 저장할 수 있어요.

### 다중 해상도 엔티티와 자동 캐스팅
- **3단계 해상도(Tier 0/1/2)와 표준 규모 정적 시트 캐시**:
  - **Tier 0 (`summaryMd` · 표준 규모 정적 시트)**: 프롬프트의 안정 캐시 영역(`<entity_index>`, 최대 16,000토큰 예산 안에서 대표 별칭 최대 1개·짧은 참조 키 `entity:<slug>`와 엔티티 수에 맞춘 적응형 요약 한도로 자동 조절)에 항상 포함되는 공개 정체성이에요. 전체 엔티티의 요약·장면 브리프(`sceneBriefMd`)·공개 기본 말투 프로필·비타깃 공개 기본 말투 예문이 8,000토큰(`STATIC_CANON_SHEET_BUDGET_TOKENS`) 안에 들어오는 표준 규모 작품에서는 이 시트 전체를 정적 Zone 2 `<entity_index>`에 한 번에 캐시해 모델이 모든 등장인물의 말투와 설정을 스스로 참조하게 하고, 휘발성 `<turn_frame>`에서는 중복 출력하지 않아요. 대규모 작품에서는 적응형 Tier 0 요약으로 자동 전환돼요.
  - **Tier 1 (`sceneBriefMd` · 동적 관계/인식)**: 현재 장면에 등장하거나 관련된 엔티티(동시 `present` 출연진 최대 16명까지 수용)의 현장 배역, 등장인물 간 관계, 시점 허용 내면(`interiorityMd`), 상대/상황/비밀 해금 말투 예문을 휘발성 `<turn_frame>`으로 주입해요.
  - **Tier 2 (`canonDetailMd` · `on-demand` 참고 문서 · 비주얼 검색)**: 모델이 필요할 때 도구(`knowledge.search`/`knowledge.read`)로 `<entity_index>`에 병기된 짧은 안정 키(`entity:<slug>`)나 정규 ID(`entity:<contentId>:<entityId>`), 그리고 `on-demand` 참고 문서(`doc:<id>` 또는 `doc:<contentId>:<docId>`)를 조회해 읽어요. 엔티티 읽기 본문은 `canonDetailMd`에 이미 원문 그대로 포함된 요약·장면 브리프 중복 줄을 무손실로 정리해 토큰 낭비를 줄이고, 비주얼 자산이 있는 작품은 가시성 최우선 시맨틱 검색 도구(`assets.search`)도 정적으로 등록돼요. 이미 `<entity_index>`에 실린 엔티티는 휘발성 카탈로그에서 중복 제거해 캐시 효율을 높여요.
- **자동 캐스팅(Auto-Cast)과 개방형 말투 씨앗**: 현재 입력, 최근 장면, 시작 장면 배치, `Turn Frame` 지시를 종합해 출연진을 6역할로 자동 선별해요. 각 인물은 기본 말투 프로필(`voiceProfile`: 기본 어조, 내면, 호칭, `피하는 표현`)과 마크다운 대사 씨앗(`VoiceSeed`: `dialogue`/`interior`/`narration`/`letter` 및 커스텀 채널 슬러그, 상대·상황·의도 태그, 공개 범위)을 가지며, 제한 시점 비초점 인물의 `interior`만 가리고 나머지 모든 채널을 개방해 전달해요.

### 단일 원본 투영 (번역 · 삽화 · 이야기 UI)
엔티티의 투영 설정(`entity.projection`)을 한 번 적어 두면 세 가지 하위 기능에 자동으로 반영돼요.

- **번역 투영**: 인물의 원문/번역 표기, 참고 설명, 말투 레지스터가 작품 전역 번역 지침(`translationInstructionsMd`, `extraTranslationTerms`)과 자동 병합돼요([번역 지침](TRANSLATION-GUIDES.md)).
- **삽화 투영**: 고정 외형, 성별, 기본 참고 이미지와 최대 50벌의 의상(`outfits[]`, 이름 ≤200자, 설명 ≤8,000자, 의상별 `referenceImageId`·`referenceCrop` 포함)이 삽화 기본 인물 프로필과 참조 이미지로 자동 투영돼요([장면 삽화 생성](ILLUSTRATIONS.md)).
- **이야기 UI·비주얼 에셋 별칭 투영**: 엔티티당 최대 250개의 `assetAliases`, `visuals.assets[imageId].aliases`(최대 32개), 작품 기본 별칭(`image.id`·`work/<imageId>`·모호하지 않은 `image.title`)이 통합 카탈로그에 등록돼요. 채팅의 **봇 에셋 사용**(`botAssets`)이 켜져 있으면 Risu CBS 실행 없이 7단계 Zero-Miss 해석기가 `{{img::<alias>}}`와 `{{img::<slug>/<alias>}}`를 시작문·본문·번역·미리보기에서 실제 이미지로 렌더링해요([이야기 UI](STORY-UI.md)). `profile` 전용·`hidden`·미허용 `visibility` 에셋은 별칭·검색·폴백 이전에 선제 차단되며, 네이티브 작품 본문에서 해석에 실패한 `{{img::...}}` 태그는 원문을 노출하지 않고 자동 생략돼요.

## 비밀 격리와 단일 가시성 관문

- **진실과 인식의 분리(극적 아이러니 기본값)**: 숨겨진 진실은 **비밀과 인식** 탭의 `epistemics`(`truthMd`, 공개 조건, 공개 정책 `disclosurePolicy`: `dramatic_irony`[기본값] / `hint_only` / `strict`, 초기 공개 여부 `defaultRevealed` 불리언)에 보관하고, 각 인물의 시선은 보유자(`holders`: `knows` / `believes` / `suspects` / `unaware`, 믿는 내용, 겉으로 보이는 행동, 둘러대기, 허용 단서)로 나눠 적어요. 기본적으로 집필 모델에게는 진실과 인물의 무지 상태를 함께 알려 자연스러운 복선과 극적 아이러니를 살리게 맡기며, 집필 모델에게도 진실을 완전히 가려야 할 때만 `strict`를 선택해요.
- **fail-closed 단일 관문과 작가 에이전트 뷰 분리**: 본문 집필, 실행 중 컨텍스트 정리, 모델 내부 도구 조회(`knowledge.*`·`story.*`·`assets.search`), 번역, 삽화는 모두 같은 fail-closed 가시성 관문을 거쳐 미공개 비밀이 옆길로 새지 않게 차단해요. 반면 작가의 도우미·외부 MCP가 호출하는 읽기 전용 `db_query`(18개 `agent_*` 뷰: `agent_narrative_epistemics`·`agent_narrative_epistemic_holders`·`agent_narrative_ledger`·`agent_turn_frames`·`agent_scene_checkpoints` 및 비활성 분기 포함 `agent_messages`)는 숨김 자료(`library_hidden`)와 인증·세션 테이블을 차단한 상태에서 작가가 전체 서사 그래프·비밀·원장·분기 상태를 한눈에 점검할 수 있게 제공해요. 공개 설정(`summaryMd`·`sceneBriefMd`·`canonDetailMd`)은 인물의 인식과 관계없이 집필 모델이 참고할 수 있으므로 숨겨야 할 진실은 **비밀과 인식** 탭에 분리해 작성해요.
- **오프스크린 위치 분리**: 자동·전지·객관 시점에서 화면 밖 인물의 개별 이동 기록(`entityLocations`)과 현재 장면 전체 위치(`currentLocationId`)를 분리해, 비활성 인물의 동선이 활성 장면의 무대를 덮어쓰지 않아요.

## 오프닝 갤러리 · 작품 옵션 · 네이티브 비주얼 (Native Visuals)

- **오프닝 갤러리와 선언형 작품 옵션**:
  - 시작 장면에 갤러리 카드(`openings[].card`)를 채우면 새 채팅 화면에 반응형 오프닝 갤러리(언어 전환 시 `routeId` 보존, 그룹 필터, 추천 배지, 로컬 무작위 선택, 본문 미리보기, 자유 시작)가 열려요. 세로 비율 표지(`naturalHeight > naturalWidth * 1.1`)는 블러 배경과 상단 정렬 전경으로 자동 프레이밍해 인물 얼굴 잘림을 막아요.
  - 작품에 `controls[]`가 있으면 자유 시작에서는 **이번 세계의 시작 조건**, 일반 오프닝에서는 첫 장면 위 **작품 설정**을 눌러 조절해요. 이후에는 **디렉팅 보드 → 작품**에서 바꿔요.
  - 시작 조건은 `workSession`에 고정해요. 0턴 커스텀 런처에서는 `ctx.setControl`로 조합할 수 있어요. 변경값은 장면 체크포인트(`scene_checkpoints`)에 기록해 분기·되감기·회상 시 함께 복원하고, 프리픽스 캐시를 유지하도록 Zone 5a(`volatile`)에만 주입해요.
- **네이티브 비주얼 (`work.visuals` & `presentation.reader`)**:
  - **표현과 UI → 첫 장면 시각 프리셋**에서 ID를 정하고 배경, 배우 이미지와 인물, 초점, 분위기를 지정해요. **첫 장면 → 시각 프리셋**에서 원하는 구도를 연결하고 미리 볼 수 있어요. 여러 장면에서 쓰는 프리셋은 연결을 모두 해제한 뒤 삭제할 수 있어요. 원장에 열린 떡밥과 관련된 인물을 언급 후보로 넣으려면 **첫 장면 연출 설정 → 활성 떡밥 ID**에 해당 `claimId`를 쉼표로 구분해 적어요.
  - **표현과 UI → 표정 동의어**에서 에셋에 쓰인 기준 표정과 같은 뜻으로 처리할 말을 추가해요. 예를 들어 `smile`에 `미소`와 `웃음`을 차례로 연결할 수 있어요.
  - **작품 옵션**을 만든 뒤 **표현과 UI → 조건 추가**를 누르고 옵션과 조건값을 고르면 해당 조건에만 적용할 디자인을 편집할 수 있어요. 예를 들어 장르가 누아르일 때만 표면 질감을 필름으로 바꿔요. 복수 선택은 해당 값이 포함될 때, 숫자는 값이 같을 때 적용해요. 미리보기는 선택한 조건 하나만 반영하고 채팅에서는 일치하는 조건을 위에서 아래로 적용해요. 같은 항목은 마지막 지정값이 우선해요.
  - `visuals`는 연출 가이드(`guideMd`, 최대 12,000자), 기본 연출 밀도(`defaultDensity`: `off` / `subtle` / `expressive` / `vn`), 에셋별 역할·용도·가시성 메타(`assets`), 한·영 표정 동의어(`expressionAliases`, 최대 100그룹×32), 장면 프리셋(`presets`, 최대 200개·배우 최대 8명), 작품 옵션 조건부 오버라이드(`variants`, 최대 32개)를 선언해요. `presentation.reader`는 작품 고유 본문 디자인(`prose`: `surface` 7종·`typeface` 5종·`frame` 4종·`dialogue` 4종·`divider` 6종·`dropCap`), VN 무대 기본값(`stage`: `aspect` 3종·`framing` 3종·`atmosphere` 8종), 액자 스타일(`figure`: `plain`·`polaroid`·`editorial`·`manga`·`cinema`·`print`·`paper` 7종 및 `defaultScale`)을 지정해요.
  - **가시성 최우선 게이트와 7단계 Zero-Miss 해석기**: `profile` 전용·아카이브 전용·`hidden`·미허용 `visibility` 에셋은 별칭/검색/폴백 이전에 선제 차단돼 본문·회상·스트리밍·오프닝 표지·Story UI 직접 경로로 누출되지 않아요. 허용된 에셋은 정확 일치 → 정규화 → 기본 ID/제목 → 인물 이름/별칭→슬러그 → 한·영 표정 동의어/브리지 → 동일 의상 `default` 스탠딩 폴백 → `null` 순으로 해석하며, 다른 인물·다른 의상·반대 감정·스탠딩↔CG/배경 교차 치환을 금지해요.
  - **프리픽스 캐시 불변과 독자 즉시 제어**: 프롬프트에는 정적 Zone 2 `<work_visual_guide>`와 `assets.search`를, 휘발성 Zone 5에만 활성 무대 팔레트(최대 3,600자·배우 3명·배경 6·CG 6)를 투영해 Zone 1~4 캐시를 유지해요. 리더에서는 접이식 스티키 16:9 VN 무대(`SceneStage`, 1~3인 고정 슬롯 스탠딩·화자 스포트라이트·8종 분위기 오버레이·양방향 스크롤 비트 추적), 7종 액자(`NativeFigure`+라이트박스+접기), 표정 컷(`InlineBeatCut`), 연속 스트립(`NativeStrip`)을 렌더링하며, 독자는 재생성 0회로 헤더 빠른 메뉴와 **읽기 설정 → 화면 연출**에서 밀도(`작품 기본`/`끄기`/`은은하게`/`풍부하게`/`VN 무대`)·이미지 크기·**작품 고유 디자인** 토글을 즉시 전환할 수 있어요.
- **짧은 의미 태그 → 네이티브 커스텀 뷰 (`work.views`) · 내장 CSS/웹폰트/오디오 · 무과금(0-LLM) 상태 액션**:
  - **오디오와 BGM** 탭에서 집필 지침을 최대 12,000자까지 적고 테마마다 크로스페이드 시간을 0~10,000ms로 지정할 수 있어요. 비워 두면 기본 시간을 사용해요. 새 테마의 첫 트랙은 BGM에서 고르며 효과음만 있을 때는 테마를 추가하지 않아요.
  - **커스텀 뷰 (`<ui:tag>`)와 QuickJS-NG 스크립트 (`work.scripts`)**: 작품에 `work.views`와 `work.scripts`를 정의하면 모델은 정규식이나 장황한 HTML 대신 `<ui:quest-card rank="S" reward="500G">북쪽 탑의 봉인을 조사하라</ui:quest-card>` 같은 짧은 의미 태그만 출력해요. 프롬프트 문맥에는 짧은 원본 태그만 유지해 토큰을 아끼고, 리더에서는 브라우저 Web Worker(QuickJS-NG Wasm)의 `renderView(ctx)` 훅과 DOM 트리 정화기(`sanitizeCustomViewHtml`), `adoptedStyleSheets` 기반 격리 Shadow DOM(`CustomViewSurface`: `block`[`frameless?`]/`inline`/`stage` 배치)으로 동적 HTML/CSS/SVG를 0-RTT 렌더링해요([네이티브 작품 스크립트 엔진](NATIVE-WORK-SCRIPTS.md)). 번역 시에는 `translatable`로 지정된 속성·텍스트 슬롯만 안전하게 번역하고 구조·미디어 토큰은 원본을 보존해요.
  - **작품 내장 CSS·웹폰트·BGM/효과음**: `presentation.css.readerCss`는 `@scope ([data-work-reader-stage])`로 감싸 앱 크롬 침범과 외부 `url()`/`@import` 유출을 원천 차단하며, 내장 웹폰트(`work.fonts`)는 작품 범위에 자동 로드돼요. 본문에서 `{{bgm::<테마-또는-트랙>}}`(또는 `{{bgm::stop}}`)·`{{sfx::<효과음>}}` 토큰과 스크립트 `ctx.setBgm`/`ctx.playSfx` 및 0ms 효과음 속성(`data-ui-sfx`/`data-ui-hover-sfx`/`data-ui-focus-sfx`)으로 오디오 연출을 제어하며, 리더 하단 오디오 독(`WorkAudioPlayer`)에서 음소거·볼륨을 바로 조절해요(HTTP `Range` `206 Partial Content` 스트리밍 지원).
  - **무과금(0-LLM) 스크립트 액션과 0ms 로컬 UI**: 커스텀 뷰의 `data-ui-script="<액션명>"` 버튼·폼은 유료 LLM 생성 턴을 전혀 호출하지 않고(`0토큰 · $0`) 서버의 `onAction(ctx)` 훅을 실행해 장면 분기 체크포인트(`scene_checkpoints.workState` / `workControls`), 주사위 굴림, 의상·BGM 상태, 0턴 오프닝 전환, 컴포저 프리필을 즉시 반영해요. 탭 전환(`data-ui-tab`), 모달(`data-ui-open-modal`/`close-modal`), 독 토글(`data-ui-open-dock`/`close-dock`/`toggle-dock`), 호버·클릭 효과음은 서버 왕복 없이 0ms로 반응해요.

## 실시간 연출과 서사 상태 원장

### 디렉팅 보드 중심 연출과 `Turn Frame` API
평소 집필 화면에서는 입력창 상단을 비워 본문과 입력에만 집중하고, **디렉팅 보드**에서 현황판·작품 옵션·서사 상태·작가 노트(채팅 작가 노트 및 메모와 정정 통합)를 한곳에서 다뤄요. 회상 시간 기준점이 켜진 동안에만 입력창 상단에 1줄 회상 상태 배너와 **현재 시점으로 해제** 버튼이 나타나요.

- 도우미와 MCP의 `context_notes`에서 `frame_update`로 채팅에 남길 장면 숨김(`defaults.sceneOverrides`)과 다음 집필 한 번에만 쓸 회상 기준(`direction.timeAnchor`)·비밀 공개 허용(`direction.revealAuthorizations`)을 설정할 수 있어요. 한 번만 쓸 설정은 지정한 분기의 최신 장면에서만 적용돼요.
- 시점과 인식 경계는 창작 프롬프트와 작품 설정을 따라요. 출연진과 장소는 작품의 첫 장면이나 서사 원장에 기록하고, 그 장면에만 필요한 연출은 작가 노트에 적어 주세요. 이전 채팅의 시점·집필 방식·임시 출연진과 장소·상황 태그는 정리하고, 대체문으로 가렸던 장면은 원문이 노출되지 않게 숨김으로 옮겨요.

### 분기 안전한 서사 상태 원장과 선택 즉시 기록
- **디렉팅 보드 → 서사 상태**: 확정 사건, 인식과 비밀 변화, 열린/해결된 떡밥을 현재 장면 갈래 기준으로 조회하고 직접 추가·대체·해결·철회할 수 있어요. 원장은 append-only 이벤트로 저장되므로 장면 갈림길이나 되감기·복사를 해도 다른 분기를 오염시키지 않아요.
- **자동 기록을 제안하는 범위**는 작품 설정을 따라요. 인물과 세계에 활성 항목이 있으면 사실·인식·사건·장소의 변화를 제안하고, 네이티브 작품에서는 선언한 작품 옵션과 배경음도 해당할 때만 안내해요. 인물 그래프나 이런 연동이 없는 산문과 일반 Risu 카드에는 자동 기록 형식을 싣지 않아요. 기존 원장은 읽고 직접 수정할 수 있어요.
- **스크립트 연동**에서 `onTurnCommitted`가 있으면 장면 상태·옵션·배경음은 훅에 맡겨요. `projectContext`만으로 상태를 집필 모델에 전달하는 작품에는 상태값 갱신 형식을 알려 줘요. 실제로 내보낸 훅을 기준으로 삼아 한 턴의 힌트나 등장인물이 바뀌어도 자동 기록 안내는 그대로예요.
- **주 집필 모델의 서사 상태 자동 Writeback과 1클릭 되돌리기**: 주 집필 모델은 이미 읽은 프리픽스 캐시 문맥 위에서 장면을 제출할 때(`story.submit` 구조화 필드 또는 본문 말미 `<narrative_writeback>` 블록; 본문에서는 자동 제거) 이번 장면에서 확정된 새 사실, 인물 인식 변화, 스레드 오픈/해소, 장소·의상·BGM·`workState` 변화를 추가 유료 호출 없이 바로 원장(`origin: "writer"`)과 분기 체크포인트에 기록할 수 있어요. 반영된 내역은 장면 하단 요약 배지와 `context_notes(action: "writeback_undo")` 또는 UI **되돌리기** 버튼으로 이전 스냅샷까지 한 번에 원자적으로 되돌릴 수 있어요.
- **비용 $0 공개 확인 칩**: **이번 장면 공개 허용**(`revealAuthorizations`)으로 보낸 비밀은 장면 완료 직후 최신 장면 하단 인라인 스트립에 LLM 호출 없이(`$0`) 확인 칩(**알게 됨** / **의심함** / **변화 없음**)으로 표시돼 한 번의 클릭으로 원장에 반영할 수 있어요.
- **원고 선택 → 서사 기록**: 본문 읽기 중 구절을 드래그해 선택 막대의 **서사 기록**을 누르면 LLM 호출 없이 **서사 상태 확정** 팝오버(`사실로 기록`, `인식 변화`, `관계 변화`, `떡밥 등록`)로 바로 원장에 기록할 수 있어요.
- **장면 인스펙터 → 이 장면의 상태 변화**: 각 장면에 고정된 원장 이벤트, 실행 당시 서사 영수증, 그리고 해당 장면의 공개 범위(**원문 사용** / **범위에서 제외**)를 확인하고 조정해요.

### 회상 시간 기준점과 인물의 눈으로 보기
- **회상 시간 기준점(`NarrativeTimeAnchor`)**: 과거 장면 인스펙터의 **이 장면 시점으로 회상 쓰기**(또는 `Turn Frame` 지시)로 기준 장면을 지정하면, 그 시점 직후까지의 원고·인식·관계·변수·삽화 연속성만으로 회상 장면을 집필해요. 회상이 켜져 있는 동안 입력창 위에 기준 장면 안내와 **현재 시점으로 해제** 버튼이 표시되며, 작성된 회상 장면은 현재 원고 뒤에 이어지되 이후 현재 흐름을 오염시키지 않도록 자동으로 비오염 장면 숨김 처리돼요.
  - 채팅 복사·JSON 백업·`.chat.uimori` 복원에서도 회상 범위(`readScope`)를 그대로 보존·재매핑해요.
  - 기준 장면이 삭제되더라도 미래 장면으로 넘어가지 않고 살아 있는 직전 선행 장면 또는 초기 기준선(`readThroughRevision: null`)으로만 안전하게 재앵커링해요.
- **인물의 눈으로 보기**: **디렉팅 보드 → 서사 상태** 또는 **다음 요청 미리보기** 안에서 **인물의 눈으로 보기**를 열면 LLM 호출 0회로 선택한 인물이 지금(또는 회상 기준 시점에서) 알고 있는 사실, 믿고 있거나 의심하는 것, 겉으로 볼 수 있는 정황, 현재 관계, 활성 말투 씨앗을 읽기 전용으로 점검할 수 있어요.
- **의미론적 요청 미리보기와 창작 의도 전달 영수증**: 입력창 더보기의 **다음 요청 미리보기**에서 **Turn Frame과 캐시 경계** 카드를 통해 시점·서술권·문학 형식·구도·비밀 가시성·등장인물 적재·캐시 배치의 실제 반영 상태를 정리한 **창작 의도 전달 영수증**(`deliveryReceipt`), 6구역 토큰 분포, 캐시 앵커, 회상 기준 상태, 프로바이더 프로토콜 배치 진단을 실행 전에 확인할 수 있어요. 프롬프트 캐시 안정화 스위치는 배치와 경계만 조절하며 문학 형식이나 창작 의도를 바꾸지 않아요.

## 관련 문서

- [프롬프트 실행과 Semantic Prompt IR](PROMPT-RUNTIME.md)
- [기본 제공 프롬프트와 네이티브 창작 프리셋](BUILTIN-PROMPTS.md)
- [이야기 UI](STORY-UI.md)
- [서재와 자료 편집](LIBRARY.md)
- [독립 자료 교환](NATIVE-TRANSFER.md)
- [도우미 도구](HELPER-TOOLS.md)
