-- NULL은 이 migration 이전 v2 계약이다. 기존 SHA-256 snapshot을 다시 쓰지 않고,
-- 새 계약에서만 대표가 처리할 필수 협업 전달 계획을 digest에 결속한다.
ALTER TABLE issue_execution_contracts
  ADD COLUMN IF NOT EXISTS collaboration_plan JSONB;

ALTER TABLE issue_execution_contracts
  DROP CONSTRAINT IF EXISTS issue_execution_contracts_collaboration_plan_array_check,
  ADD CONSTRAINT issue_execution_contracts_collaboration_plan_array_check
  CHECK (collaboration_plan IS NULL OR jsonb_typeof(collaboration_plan) = 'array');

COMMENT ON COLUMN issue_execution_contracts.collaboration_plan IS
  'NULL is a historical v2 snapshot. New rows store required internal handoff directives as a JSON array.';
