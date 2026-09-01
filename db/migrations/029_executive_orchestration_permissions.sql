-- 대표 heartbeat가 협업 요청을 안전한 내부 검토 Issue로 분해할 수 있게 한다.
-- 이 권한에는 외부 실행·삭제·권한 변경 권한을 포함하지 않는다.
GRANT USAGE ON SEQUENCE public.issue_identifier_sequence TO r2studio_worker;
GRANT INSERT ON public.issue_acceptance_criteria, public.issue_execution_contracts TO r2studio_worker;
