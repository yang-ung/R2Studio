# Paperclip 참조 재구성

R2Studio는 Paperclip의 MIT 라이선스 구조를 참조한다. 직접 복사한 코드는 없으며, 다음 도메인 경계를 채택한다.

```text
Company → Goal → Project → Issue → Run → Work Product
                 ↘ Agent 조직도 / 위임 / 승인 / Activity
```

우선 순위는 문제의 계층화, 의존성 차단, 실행 단위의 원자적 checkout, 검증 가능한 산출물, 불변 활동 로그다. LLM Wiki는 이 실행 모델에 컨텍스트를 공급하는 R2Studio 고유 모듈로 유지한다.

참조: PaperclipAI/paperclip, MIT License, commit `ad474ab` (2026-08-29 확인).
