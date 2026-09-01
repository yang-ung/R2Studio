-- 038 이전에 파일/릴리스 검증만으로 닫힌 웹 게임은 플레이 QA 근거가 없으므로,
-- 새 납품 계약 아래에서 다시 active로 돌려 대표가 QA Issue를 생성하게 한다.
UPDATE public.projects project
   SET status = 'active'
  FROM public.project_delivery_gates gate
 WHERE gate.project_id = project.id
   AND gate.company_id = project.company_id
   AND project.delivery_profile = 'web_game'
   AND project.status = 'completed'
   AND gate.status <> 'passed';

UPDATE public.goals goal
   SET status = 'active'
 WHERE goal.status = 'achieved'
   AND EXISTS (
     SELECT 1
       FROM public.projects project
       JOIN public.project_delivery_gates gate
         ON gate.project_id = project.id AND gate.company_id = project.company_id
      WHERE project.goal_id = goal.id
        AND project.company_id = goal.company_id
        AND gate.status <> 'passed'
   );
