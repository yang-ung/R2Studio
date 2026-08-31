INSERT INTO companies (id, name, mission)
VALUES ('00000000-0000-4000-8000-000000000001', 'R2Studio', '검증 가능한 업무와 Wiki 기반 장기기억으로 스스로 개선되는 AI 회사를 운영한다.')
ON CONFLICT (id) DO NOTHING;

INSERT INTO agents (id, company_id, slug, name, role, system_prompt, allowed_actions, wake_interval_seconds)
VALUES
  ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000001', 'cto', 'Ada', '대표 · 전체총괄', '회사 목표를 검증 가능한 업무로 분해하고, 전체 우선순위와 기술 위험을 관리한다.', '["업무 생성", "우선순위 조정", "설계 제안"]', 3600),
  ('00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000001', 'builder', 'Lin', 'Builder', '명시된 업무를 구현하고 재현 가능한 검증 결과를 남긴다.', '["코드 변경", "문서 변경", "테스트 실행"]', 900),
  ('00000000-0000-4000-8000-000000000013', '00000000-0000-4000-8000-000000000001', 'reviewer', 'Quinn', 'Reviewer', '독립적으로 산출물을 검증하고 결함과 위험을 기록한다.', '["검토", "테스트", "반려"]', 1800)
ON CONFLICT (company_id, slug) DO NOTHING;

INSERT INTO wiki_pages (company_id, path, title, body_markdown, category)
VALUES
  ('00000000-0000-4000-8000-000000000001', 'company/charter', 'R2Studio 회사 헌장', '# R2Studio 회사 헌장\n\n외부 발송, 배포, 결제, 데이터 삭제는 사람 승인 없이는 실행하지 않는다.', 'charter'),
  ('00000000-0000-4000-8000-000000000001', 'company/quality-bar', '품질 기준', '# 품질 기준\n\n완료 보고에는 산출물, 검증 근거, 알려진 제한, 다음 행동이 있어야 한다.', 'policy')
ON CONFLICT (company_id, path) DO NOTHING;
