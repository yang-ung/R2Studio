ALTER TABLE agents
  ADD COLUMN heartbeat_mode TEXT NOT NULL DEFAULT 'task_assigned'
  CHECK (heartbeat_mode IN ('task_assigned', 'executive'));

-- 기본 조직의 CTO만 기존 역할에서 전체총괄로 승격한다. 다른 회사는 owner가 명시적으로 지정한다.
UPDATE agents
SET heartbeat_mode = 'executive',
    role = '대표 · 전체총괄'
WHERE company_id = '00000000-0000-4000-8000-000000000001'
  AND slug = 'cto'
  AND role = 'CTO';

CREATE UNIQUE INDEX agents_one_executive_heartbeat_idx
  ON agents(company_id)
  WHERE heartbeat_mode = 'executive';

CREATE INDEX agents_task_assigned_scheduler_idx
  ON agents(company_id, status, heartbeat_mode);
