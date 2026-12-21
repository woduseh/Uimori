# 도우미 첨부

## 선택한 원문

리더에서 도우미에게 원문을 보내면 선택한 범위를 그대로 참고해요. 앞부분 최대 32,000자(UTF-16 기준)를 먼저 전달하고, 더 긴 글은 전체 길이와 이어 읽을 위치를 함께 알려줘요. 도우미는 그 요청(턴)을 처리하는 동안 해당 세션의 그 턴에서만 `resource_read(source="selection")`으로 첨부한 범위의 나머지를 이어 읽을 수 있어요(후속 턴으로 유지되지 않으며 외부 `/api/mcp`에서는 차단돼요). 저장된 장면을 나중에 고쳐도 이미 보낸 범위는 바뀌지 않아요.

## 열린 편집 자료

서재 자료나 프롬프트 편집기를 연 상태에서 도우미에게 묻거나(`Alt+I` / **도우미에게 묻기**) 요청하면, 현재 편집 중인 대상 메타데이터와 포커스 위치(`section`/`item`/`field` 및 `editorPath`)가 요청 문맥(`[UIMORI_CONTEXT]`)에 함께 첨부되고, 선택한 구절은 화면의 추천 질문 칩 생성에 활용돼요. 서버에 저장된 상태(`editorSource="saved"`)에서는 `resource_read(kind=..., id=...)`로 직접 읽도록 안내하며, 아직 서버에 저장하지 않은 기기 초안(`editorSource="unsaved"`)은 인앱 도우미가 `resource_read(source="editor")`로 읽을 수 있어요(외부 `/api/mcp`에서는 `source="editor"`와 `source="selection"` 모두 차단돼요). 자세한 동작은 [편집기에서 도우미에게 묻기](EDITING.md#편집기에서-도우미에게-묻기)를 참고해요.

## 이미지

도우미 입력창의 이미지 첨부 버튼이나 클립보드 붙여넣기(`Ctrl+V`)로 이미지를 함께 보낼 수 있어요. 이미지가 첨부된 상태라면 짧은 질문이나 지시만 덧붙여 바로 요청할 수 있어요.

### 지원 범위

- **형식**: `PNG`, `JPEG`, `WebP`, `GIF` 이미지 (PDF·오디오·영상 등 비이미지 파일 첨부는 지원하지 않아요)
- **개수 및 용량**: 한 턴당 최대 6장, 이미지당 Base64 최대 16 MiB(원본 약 12 MiB), 한 턴 전체 요청 본문 최대 48 MiB
- **전달 방식**: 선택한 이미지가 현재 대화의 Antigravity 실행기로 전달돼요.

### 서재 이미지 조회와 보안

도우미는 사용자가 새로 첨부하지 않아도 저장된 CHARX·콘텐츠 이미지와 삽화 프리셋 대표 썸네일(`presetId`)을 `resource_read`(`kind: "image"`, `action: "list"` / `"read"`)로 찾고 볼 수 있어요. 채팅 삽화 컷과 레퍼런스는 `illustration_manage`(`images_list` / `image_read` / `cut_read`)로 조회해요. 필요한 이미지만 조회하며 원본은 변경하지 않아요. 이 조회는 저장된 라이브러리 자료를 기준으로 하며, 미저장 편집기 입력이나 과거 채팅의 고정된 이미지 버전을 대신하지 않아요.

일반 문자열 인자나 도구 출력에 파일 경로처럼 보이는 문자열이 있어도 임의의 서버 호스트 파일을 읽을 권한은 생기지 않아요. 예외적으로 에셋 등록 전용 도구 `resource_save`(`action="asset_upload"|"asset_upload_batch"`)의 `filePath` 인자도 인앱 ACP 세션의 현재 에어락(`staged-images/<sessionId>`)과 `brain/<sessionId>` 디렉터리 내부(실제 경로 `realpath` 기준)로 엄격히 제한되며, 허용 확장자(이미지·웹폰트·오디오)·심볼릭 링크가 아닌 일반 파일·UNC·디바이스 경로·`/proc/`·`/sys/`·`/dev/`·`/etc/` 및 SQLite DB 파일 차단 규칙을 함께 적용해 로컬 미디어 파일을 읽어 등록해요. 외부 `/api/mcp`에서는 `filePath`가 기본 차단되므로 `uploadId` 또는 `base64`를 사용해야 해요. Antigravity는 격리된 작업 디렉터리와 `PreToolUse` 허용목록 훅을 통해 `mcp_uimori_*`(해시 접두사 포함), `search_web`, 나노바나나 이미지 생성(`invoke_subagent(TypeName="image-generator")`, `generate_image`의 입력 `ImagePaths`는 현재 세션 에어락과 `brain/<sessionId>` 내부로 제한, 서브에이전트 `send_message`), 그리고 같은 범위 이미지 파일 `read_file`만 허용하며 그 밖의 호스트 파일·소스코드·셸 도구는 모두 차단해요.
