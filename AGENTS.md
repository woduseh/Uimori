# Uimori

재연님 개인용 셀프 호스팅 창작 웹앱(한국어 UI 전용).

- **보호 경계**: 저장 원고·서재, 장문 편집 초안, `v0.18.0` 이후 DB/백업 호환, 유료 모델 호출 비반복, 인증 세션·API 키 비노출.
- **릴리스 권한**: 버전 변경, 태그 푸시, 릴리스 노트, Oracle 배포(`npm run release:oracle`)는 재연님의 명시적 지시가 있을 때만 `UIMORI_ALLOW_RELEASE=1`로 실행한다.
- **단순함**: 일반 CRUD에는 불필요한 `expectedRevision`이나 멱등성 영수증 테이블을 두지 않는다.
- **검증**: `npm run check:fast`, `npm run quality:full`.
