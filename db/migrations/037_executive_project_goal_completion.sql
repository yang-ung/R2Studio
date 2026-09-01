-- 대표는 검증 완료된 업무의 내부 집계 상태만 전이한다. Project/Goal의 다른 속성은
-- Worker가 수정할 필요가 없으므로 column privilege로 권한을 최소화한다.
GRANT UPDATE (status) ON TABLE public.projects TO r2studio_worker;
GRANT UPDATE (status) ON TABLE public.goals TO r2studio_worker;
