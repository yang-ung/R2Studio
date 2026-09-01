-- Reviewer가 검증된 review handoff에서 구현 담당자에게 후속 협업 요청을 만들 수 있어야 한다.
-- RLS tenant policy와 table-level UPDATE/SELECT 권한은 유지하며 INSERT만 최소로 연다.
GRANT INSERT ON public.agent_collaboration_handoffs TO r2studio_worker;
