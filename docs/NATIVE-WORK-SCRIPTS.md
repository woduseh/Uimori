# 네이티브 작품 스크립트 엔진과 인터랙티브 확장

Uimori Native Work(`format: "native-work-v1"`)는 선언형 커스텀 뷰(`<ui:tag>`)에 더해 순수 WebAssembly 기반 **QuickJS-NG** ES2023 JavaScript / Erasable TypeScript 스크립트 엔진(`work.scripts`), 상시 크롬 독(`placement: "dock"`), 0턴 오프닝 런처 전환, 배열 상태 누적(`appendState`), 호버·포커스 효과음, 안전한 프로시저럴 SVG를 1급 기능으로 지원해요.

공식 타입 선언은 [uimori-work-script.d.ts](uimori-work-script.d.ts)에서 확인할 수 있어요.

## 핵심 설계 원칙

1. **프롬프트 프리픽스 캐시 불변성**: `projectContext` 훅과 기본 `workState` 요약은 오직 **Zone 5(`turnFrame.context`)**에만 투영되며 Zone 1–3(`constitution`, `canon`, `workingMemory`)과 Zone 4(`immutableTranscript`)는 절대 변경하지 않아요.
2. **DAG 분기·되감기·편집 멱등성**: 모든 상태·옵션 변경은 장면별 `scene_checkpoints`에 격리 저장돼요. `onTurnCommitted`는 훅 실행 직전 `baseWorkState`를 체크포인트 영수증(`scriptReceipt`)에 기록해, 장면 원문을 편집해 재실행(`trigger: "edit"`)할 때도 경험치·달력·배열이 중복 누적되지 않아요.
3. **실용적 샌드박스 & 가시성 보호**: 호스트 FS·네트워크·외부 모듈 import를 차단하고 메모리(64 MiB)·스택(1 MiB)·타임아웃으로 무한루프를 끊어요. 모든 이미지·엔티티 목록은 가시성 필터를 통과한 공개 범위만 노출되며, 뷰 HTML/CSS/SVG는 Shadow DOM 새니타이저를 통과해요.
4. **기존 v0.63.1 작품 및 선언형 뷰와의 공존**: `work.scripts`가 없는 작품에는 QuickJS Wasm을 로드하지 않으며, `.uimori` v2–v6 아카이브와 기존 `views/*.md`가 그대로 동작해요.

## 스크립트 구조 (`work.scripts`)

```json
{
  "entry": "main.ts",
  "modules": [
    { "id": "main.ts", "language": "ts", "source": "export function onAction(ctx) { ... }" }
  ],
  "aux": { "enabled": false, "maxCallsPerHook": 2, "maxOutputTokens": 1024 }
}
```

- **모듈 상한**: 최대 64개 모듈, 모듈당 최대 2,000,000자, 작품 합계 최대 4,000,000자.
- **Erasable TypeScript**: 서버가 Node 26 내장 `module.stripTypeScriptTypes()`로 타입을 제거해 ES2023 JS로 컴파일하고 브라우저 Web Worker에도 스트립된 JS를 전달해요 (`enum` 등 비소거 문법은 구조화된 오류로 안내).
- **5개 표준 훅**:
  1. `onAction(ctx)`: 버튼·폼의 `data-ui-script` 호출 시 서버에서 0-LLM으로 실행(`POST /api/chats/:chatId/work-script-actions`). 상태·옵션·의상·BGM/SFX·주사위·0턴 오프닝 전환·독/모달/탭/컴포저 프리필을 처리해요.
  2. `onTurnCommitted(ctx)`: 턴 커밋(`trigger: "commit"`) 또는 저장 장면 원문 편집(`trigger: "edit"`) 직후 분기 안전하게 실행돼요.
  3. `renderView(ctx)`: `renderMode: "script"` 뷰를 브라우저 Web Worker(QuickJS-NG Wasm, 0-RTT)에서 실행해 동적 HTML/SVG와 선택적 `css`를 반환해요. `null` 반환 시 선언형 `htmlTemplate`로 폴백해요.
  4. `projectContext(ctx)`: 다음 턴 요청 직전 Zone 5 동적 브리핑(`briefingMd`)과 턴 힌트(`hintsMd`)를 생성해요. `suppressDefaultWorkState: true`로 기본 키-값 요약을 대체할 수 있어요.
  5. `renderOpening(ctx)`: 오프닝 적용(`mode: "apply"`) 및 미리보기(`mode: "preview"`) 시점에 1회 실행해 깨끗한 산문 오프닝과 선택적 초기 `statePatch`/`bgm`을 생성해요. 스크립트가 없는 작품도 기본 `{{user}}` 및 `controls`/`state` 조건 템플릿 치환이 동작해요.
- **보조 LLM (`ctx.askAux`)**: `onAction`과 `onTurnCommitted`에서만 사용 가능하며, 작품 설정(`work.scripts.aux.enabled`)과 채팅 설정(`settings.workScriptAuxEnabled`) 모두 허용일 때만 동작해요. 전용 보조 모델(`script` 또는 `context` 역할)만 호출하고 메인 집필 모델로 폴백하지 않으며, `attempts`와 `agent_usage`에 투명하게 기록돼요.

## 선언형 뷰 & 플랫폼 공용 확장

- **상시 크롬 독 (`placement: "dock"`)**: `dock: { label, icon, badgeStateKey, presentation: "drawer" | "popover" | "modal", position: "bottom-right" | "bottom-left" | "top-right", order, defaultOpen }`로 리더 크롬에 상시 FAB + 드로어/팝오버/모달을 띄워요. `data-ui-open-dock`, `data-ui-close-dock`, `data-ui-toggle-dock`으로 인라인 뷰에서도 열거나 닫을 수 있어요.
- **0턴 오프닝 전환 & 상태 유지**: `data-ui-select-opening="<id>"`, `data-ui-random-opening`, `data-ui-reset-opening` 및 `ctx.selectOpening` / `ctx.randomOpening`으로 0턴에서 오프닝을 교체해도 방금 고른 `workControls`와 `workState`가 유실되지 않고 이어져요(1턴 시작 후에는 `409 PACKAGE_START_CONVERSATION_STARTED`로 보호).
- **스택 기반 템플릿 파서**: 중첩 `{{#if}}` / `{{else if}}` / `{{else}}` / `{{#unless}}` / `{{#each}}`, 비교·논리식(`==`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `in`, `&&`, `||`, `!`), 동적 이미지 `{{img:state.*}}` / `{{img:this.*}}`, 그리고 `{{meta.canChangeOpening}}` / `{{meta.openingId}}` / `{{meta.userName}}` / `{{meta.openings}}`를 지원해요.
- **배열 상태 누적**: 선언형 액션(`data-ui-append-state`, `appendState`, `removeStateItem`), 스크립트 헬퍼(`ctx.appendState`, `ctx.removeStateItem`), `<narrative_writeback>`의 `sceneState.appendState`를 모두 지원하며 Writeback 되돌리기도 함께 동작해요.
- **오디오 마이크로 인터랙션 & 프로시저럴 SVG**: `data-ui-hover-sfx` / `data-ui-focus-sfx`(60ms 쿨다운)와 `<marker>`, `<textPath>`, SVG 필터, 프래그먼트 전용 `url(#id)` 참조를 안전하게 지원해요.
- **`.uimori` v7 아카이브**: `work.scripts`, `placement: "dock"`, `renderMode: "script"`를 포함하는 작품은 자동으로 `uimori-native-transfer` **v7**로 내보내며, v1–v6 아카이브와 완전히 하위 호환돼요. 자세한 내용은 [독립 자료 교환](NATIVE-TRANSFER.md)을 참고하세요.
