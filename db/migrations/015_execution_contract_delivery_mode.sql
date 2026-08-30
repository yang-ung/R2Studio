-- NULL은 migration 이전 계약 snapshot이다. 기존 digest와 heartbeat/verification
-- evidence를 다시 쓰지 않기 위해 loader가 v1 canonical form으로 검증한다.
ALTER TABLE issue_execution_contracts
  ADD COLUMN IF NOT EXISTS delivery_mode TEXT;

ALTER TABLE issue_execution_contracts
  DROP CONSTRAINT IF EXISTS issue_execution_contracts_delivery_mode_check,
  ADD CONSTRAINT issue_execution_contracts_delivery_mode_check
  CHECK (delivery_mode IS NULL OR delivery_mode IN ('evidence_only', 'candidate_required'));

COMMENT ON COLUMN issue_execution_contracts.delivery_mode IS
  'NULL is a legacy v1 contract snapshot; new rows require evidence_only or candidate_required.';
