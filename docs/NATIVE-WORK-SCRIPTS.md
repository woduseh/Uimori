# 네이티브 작품 스크립트 엔진과 인터랙티브 확장

Uimori Native Work(`format: "native-work-v1"`)는 짧은 의미 태그(`<ui:tag>`)로 렌더링되는 격리 Shadow DOM 커스텀 뷰, 순수 WebAssembly 기반 **QuickJS-NG** ES2023 JavaScript / Erasable TypeScript 스크립트 엔진(`work.scripts`), 상시 스테이지 레이어(`placement: "stage"`), 명시적 프레임리스 뷰(`frameless: true`), 0턴 오프닝 런처 전환, 배열 상태 누적(`appendState`), 호버·포커스 효과음, 안전한 프로시저럴 SVG를 1급 기능으로 지원해요.

타입 선언은 [저장소의 uimori-work-script.d.ts](uimori-work-script.d.ts)에 있어요. MCP에서는 `uimori://capabilities`로 연결된 서버의 호스트 API 버전과 훅 목록을 확인할 수 있어요.

## 핵심 설계 원칙

1. **프롬프트 프리픽스 캐시 불변성**: `projectContext` 훅과 기본 `workState` 요약은 오직 **Zone 5(`turnFrame.context`)**에만 투영되며 Zone 1–3(`constitution`, `canon`, `workingMemory`)과 Zone 4(`immutableTranscript`)는 절대 변경하지 않아요.
2. **분기·되감기·편집**에서 장면별로 훅 실행 직전 값과 실제로 반영한 값을 기록해요. 원문이 바뀌면 `onTurnCommitted`가 처음과 같은 기준에서 다시 계산하므로 경험치가 중복 누적되지 않아요. 이후 독자가 바꾼 값은 유지해요. 같은 원문을 다시 저장하면 훅과 보조 모델을 호출하지 않아요.
   - 두 `onAction`이 겹치면 서로 다른 항목의 변경을 합쳐요. 같은 항목이 먼저 바뀌었으면 늦게 끝난 액션은 `REVISION_CONFLICT`로 중단하고 자동 재시도하지 않아요. 배열은 전체를 한 항목으로 봐요.
3. **실용적 샌드박스 & 가시성 보호**: 호스트 FS·네트워크·외부 모듈 import를 차단하고 메모리(64 MiB)·스택(1 MiB)·타임아웃으로 무한루프를 끊어요. 모든 이미지·엔티티 목록은 가시성 필터를 통과한 공개 범위만 노출되며, 뷰 HTML/CSS/SVG는 Shadow DOM 새니타이저를 통과해요.
4. **단일 경로 아키텍처**: Native Work의 모든 커스텀 뷰는 `renderView(ctx)`로 렌더링하고, 상태·게임 로직은 `data-ui-script` → `onAction(ctx)`로 일원화해요. 스크립트가 없는 단순 산문 작품에는 QuickJS Wasm을 로드하지 않으며 기본 `{{user}}` 치환과 번역 흐름이 그대로 동작해요.

## 스크립트 구조 (`work.scripts`)

아래 모듈은 `data-ui-script="greet"` 버튼을 누르면 알림을 띄워요.

```json
{
  "entry": "main.ts",
  "modules": [
    { "id": "main.ts", "language": "ts", "source": "export function onAction(ctx) { if (ctx.action.name === 'greet') ctx.notify('반가워요!') }" }
  ],
  "aux": { "enabled": false, "maxCallsPerHook": 2, "maxOutputTokens": 1024 }
}
```

- `entry`를 생략하면 `modules` 순서대로 루트의 `main.js`·`main.mjs`·`main.ts`·`main.mts` 중 처음 발견한 모듈을 실행해요. 일치하는 파일이 없으면 첫 모듈을 써요.
- **모듈 상한**: 최대 64개 모듈, 모듈당 최대 2,000,000자, 작품 합계 최대 4,000,000자.
- 스크립트에 `/api/package-image-blobs/<해시>` 주소를 그대로 적으면 해당 이미지를 `.uimori`에 함께 담아요. 가져올 때 이미지가 변환되면 모듈 소스의 주소도 갱신해요. 실행 중 문자열을 조합해서 만드는 주소는 내보낼 때 찾을 수 없어요.
- **공개 호스트 계약 (`host-v1`) 및 상태 검증**: 서버와 브라우저 워커의 모든 훅 컨텍스트는 `ctx.meta.hostApi === "host-v1"`을 노출해요. `workState`는 선언형 액션·스크립트 훅·오프닝 `statePatch`·라이트백·백업 복원 전 경로에서 동일한 규칙(최대 중첩 깊이 16단계)으로 검증하며, 훅 반환값의 `state`나 오프닝 `statePatch`에서 `{ key: undefined }`를 지정하면 해당 최상위 상태 키를 삭제해요.
- **Erasable TypeScript**: 서버가 Node 26 내장 `module.stripTypeScriptTypes()`로 타입을 제거해 ES2023 JS로 컴파일하고 브라우저 Web Worker에도 스트립된 JS를 전달해요 (`enum` 등 비소거 문법은 구조화된 오류로 안내).
- **5개 표준 훅**:
  1. `onAction(ctx)`은 버튼이나 폼의 `data-ui-script` 액션을 서버에서 처리해요(`POST /api/chats/:chatId/work-script-actions`). 새 장면을 요청하지 않고 상태·옵션·의상·BGM·효과음·주사위·0턴 오프닝을 바꾸거나 패널과 입력창을 제어할 수 있어요.
  2. `onTurnCommitted(ctx)`: 턴 커밋(`trigger: "commit"`) 또는 저장 장면 원문 편집(`trigger: "edit"`) 직후 분기 안전하게 실행돼요.
     - 도우미와 외부 MCP의 `story_edit`에서 `patch`, `patch_many`, `restore`로 원문이 실제로 달라지면 저장이 끝난 뒤 다시 계산해요. 이 편집 과정의 `ctx.askAux`는 유료 호출 없이 `SCRIPT_AUX_DISABLED`를 반환해요. 번역만 고치거나 일괄 편집 전체가 취소된 경우에는 실행하지 않아요.
     - 현재 마지막 장면의 턴 처리에 성공하면 열어 둔 리더에서 알림과 효과음을 받아요. 다른 분기를 편집하거나 리더를 다시 열 때 이전 효과를 재생하지 않아요.
  3. `renderView(ctx)`: 작품에 등록된 모든 `<ui:tag>`(`block` / `inline`)와 `placement: "stage"` 뷰를 브라우저 Web Worker(QuickJS-NG Wasm, 0-RTT)에서 실행해 동적 HTML/SVG/MathML/`<video>`와 선택적 `css`를 반환해요. 독자에게 노출된 현재 장면 본문(`ctx.sceneText`)과 최근 3장면(`ctx.recentScenes`)도 함께 전달되며, SVG SMIL 애니메이션(`<animate>`, `<animateTransform>`, `<animateMotion>`, `<mpath>`, 안전 속성 한정)과 표현형 MathML(`<math>`)도 지원해요.
  4. `projectContext(ctx)`: 다음 턴 요청 직전 Zone 5 동적 브리핑(`briefingMd`)과 턴 힌트(`hintsMd`)를 생성해요. `suppressDefaultWorkState: true`로 기본 키-값 요약을 대체할 수 있어요.
  5. `renderOpening(ctx)`: 오프닝 적용(`mode: "apply"`) 및 미리보기(`mode: "preview"`) 시점에 1회 실행해 깨끗한 산문 오프닝과 선택적 초기 `statePatch`/`bgm`을 생성해요. 훅이 없는 작품에는 기본 `{{user}}` 치환만 안전하게 적용돼요.
## 보조 모델과 비용

작품의 버튼을 누르거나 원문을 직접 고칠 때도 스크립트가 **`ctx.askAux`를 호출하면 비용이 발생할 수 있어요**. `onAction`과 `onTurnCommitted`에서만 이 함수를 쓸 수 있어요. 호출을 막으려면 **채팅 설정 → 생성 설정 → 작품 스크립트 보조 모델 호출 → 차단**을 선택해요.

- **기본값**은 작품의 `work.scripts.aux.enabled`를 따라요. 이 값이 없으면 호출하지 않아요. 채팅에서 **허용**이나 **차단**을 고르면 그 선택이 우선해요.
- 원문을 바꿔 저장하면 `onTurnCommitted`가 `trigger: "edit"`로 다시 실행될 수 있어요. 같은 원문을 다시 저장하거나 번역만 고칠 때는 재실행하지 않아요. 도우미·MCP의 `story_edit`로 원문을 수정하는 동안은 채팅 설정과 관계없이 보조 호출을 차단해요.
- **설정 → 역할별 모델**의 **확장 호출 모델**을 쓰고, 지정하지 않았을 때는 **도구 결과 정리 모델**을 사용해요. 둘 다 없으면 본문 모델로 대신 보내지 않아요. 호출 기록은 `attempts`와 `agent_usage`에서 확인할 수 있어요.
- 훅 한 번당 `maxCallsPerHook`은 기본 2회, 최대 6회예요. 요청당 `maxOutputTokens`는 기본 1,024토큰, 최대 65,536토큰이에요.

## Shadow DOM 뷰 배선 & 플랫폼 확장

Shadow DOM 뷰에서 `<script>`와 인라인 `on*` 이벤트 핸들러는 차단돼요. 브라우저에서 처리할 동작은 아래 속성으로 지정하고, 서버에서 작품 상태를 바꿀 때는 `data-ui-script`를 사용해요.

- **서버 액션 호출**: `data-ui-script="<액션명>"` (+ `data-ui-payload`, `data-ui-arg-*`, `<form data-ui-script="...">`, `<select>`/`<input>`의 `$value` 페이로드 치환) — 상태·옵션·오프닝·BGM·주사위·의상·`askAux` 처리를 전부 `onAction(ctx)`로 전달해요.
- **브라우저 효과음**: `data-ui-sfx`, `data-ui-hover-sfx`, `data-ui-focus-sfx` (60ms 쿨다운).
- **서재 편집**에서 커스텀 뷰의 열거형 속성 선택지와 이름 있는 슬롯의 번역 여부를 지정해요. `includeInPrompt`를 생략하면 `block`·`inline` 뷰는 집필 모델에게 안내하고 `stage` 뷰는 생략해요. 상시 스테이지도 안내하려면 `includeInPrompt: true`로 지정해요. 오디오와 BGM 탭에서는 집필 지침과 테마별 전환 시간을 조정할 수 있어요. 마지막 트랙을 지워도 지침은 남아요.
- 웹과 도우미, 외부 MCP에서 네이티브 작품으로 새 채팅을 만들 때 모두 선택한 첫 장면의 `renderOpening` 결과와 초기 상태, BGM을 함께 적용해요.
- **브라우저에서 처리하는 화면 전환**:
  - 로컬 탭: `data-ui-tab`, `data-ui-tab-panel`, `data-ui-tab-group`
  - 로컬 모달 & 크로스 뷰 브리지: `data-ui-open-modal="<id>"` (또는 `"<tag>:<id>"`로 다른 스테이지 뷰의 모달 제어), `data-ui-close-modal`, `data-ui-modal="<id>"`
  - 상시 스테이지 모달 제어: `data-ui-open-dock`, `data-ui-close-dock`, `data-ui-toggle-dock` (`placement: "stage"` 뷰 태그를 지정하면 해당 뷰의 첫 `<dialog data-ui-modal>`을 열거나 토글해요)
- **상시 스테이지 레이어 (`placement: "stage"`)**: 원형 인장·리본 책갈피·아크릴 키링·우측 밀착 풀탭·다중 플로팅 버튼·전용 카드/바텀시트 등 작품 고유의 자유로운 UI를 그대로 구현하는 1급 캔버스예요.
  - **안전 영역 격리 (`contain: layout; overflow: clip`)**: 리더 스테이지(`.reader-stage`) 내부의 `pointer-events: none` Shadow DOM 레이어로 마운트되어 일반 `position: absolute`/`fixed` 플로팅 요소의 그리기와 포인터 입력이 스테이지 경계 밖(입력창·헤더·도킹 패널)으로 새어 나가지 않아요. 전체화면·바텀시트·외곽 연출은 Top Layer `<dialog data-ui-modal>`로 자유롭게 표현할 수 있어요.
  - **최상위 레이어 패널 (`<dialog data-ui-modal>`)**: `<dialog data-ui-modal="panel">`은 브라우저 Top Layer(`showModal()`)로 승격되어 데스크톱 우상단 플로팅 카드, 중앙 모달, 모바일 바텀시트, 커스텀 `::backdrop` 블러, `Escape`·바깥 클릭 닫기를 제약 없이 표현해요. 모달이 열리면 루트(`[data-cv-root]`)에 `data-modal-open`이 자동 토글되어 플로팅 버튼을 숨길 수 있고, 턴 전송이 시작되면 열린 모달이 자동 수납돼요(`data-ui-keep-open` 속성으로 예외 지정 가능).
  - **선언형 드래그 & 가장자리 스냅 (`data-ui-draggable`)**: 플로팅 트리거 요소(또는 버튼 묶음 컨테이너)에 `data-ui-draggable`을 붙이면 포인터 드래그·키보드 방향키 이동·`Home` 초기화·데스크톱/모바일별 `localStorage` 위치 기억이 자동으로 붙어요. `data-ui-drag-flush`로 벽면 0px 밀착(풀탭용), `data-ui-drag-mode="free"`로 자유 배치, 자동 갱신되는 `data-edge="left"|"right"` 속성으로 좌우 반전 스타일링, `data-ui-reset-drag`로 위치 초기화 버튼을 구성할 수 있어요.
- 첫 장면에서 `block` 뷰가 독립된 줄에 있고 `frameless: true`이면 액자를 생략해요. 본문 전체가 `includeInPrompt: false`인 블록 태그 하나(예를 들어 `<ui:menu />`)라면 자동으로 같은 모양을 적용해요. 태그 이름은 자유롭게 지을 수 있고, `frameless: false`를 명시하면 액자를 유지해요.
- **0턴 오프닝 전환 & 상태 유지**: `ctx.selectOpening` / `ctx.randomOpening`으로 0턴에서 오프닝을 교체해도 방금 고른 `workControls`와 `workState`가 유실되지 않고 이어져요(1턴 시작 후에는 `409 PACKAGE_START_CONVERSATION_STARTED`로 보호). 전용 0턴 런처 작품은 에피소드 오프닝에 `openings[].hidden: true`를 지정해 새 채팅 모달·갤러리에서는 숨기면서도 `ctx.selectOpening(id)` / `ctx.randomOpening({ hidden: 'only' })`로 그대로 전개할 수 있어요(`ctx.meta.openings` / `ctx.work.openings`에도 `hidden?: boolean`과 함께 포함).
- **배열 상태 누적**에는 스크립트 헬퍼 `ctx.appendState`, `ctx.removeStateItem`을 사용해요. 집필 모델도 `<narrative_writeback>`의 `sceneState.appendState`로 항목을 추가할 수 있어요.
- **장면 완료 훅과 자동 기록**을 함께 쓰면 `onTurnCommitted`에 작품 상태와 옵션 갱신을 맡겨요. 모델에는 인물 그래프가 있는 경우에만 원장과 장소 기록을 안내해요. 작품이 직접 요청한 기록 블록은 계속 읽고, 훅에서는 `ctx.writebackApplied`로 반영 여부를 확인할 수 있어요.
- **안전한 프로시저럴 SVG**: `<marker>`, `<textPath>`, SVG 필터, 프래그먼트 전용 `url(#id)` 참조를 안전하게 지원해요.
- **백업과 교환**에서 스크립트·스테이지·프레임리스 뷰·숨김 오프닝이 있는 작품은 `uimori-native-transfer` v7 이상을 사용해요. 함께 묶은 자료에 네이티브 페르소나·모듈이 있으면 최소 v8, 작품의 `work.modules`에 연결 모듈이 있으면 v9가 필요해요. 묶음 전체에서 요구하는 가장 높은 버전을 자동으로 선택해요. [독립 자료 교환](NATIVE-TRANSFER.md)
