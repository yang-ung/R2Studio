-- applyMigrations가 파일 단위 transaction과 advisory lock을 소유한다. 여기서는
-- CONCURRENTLY/명시적 BEGIN을 쓰지 않아 어떤 DDL 실패도 이 파일 전체를 rollback한다.
ALTER TABLE issue_verification_runs
  ADD COLUMN IF NOT EXISTS verification_target_kind TEXT,
  ADD COLUMN IF NOT EXISTS candidate_provenance JSONB,
  ADD COLUMN IF NOT EXISTS verifier_image_digest TEXT;

ALTER TABLE issue_verification_runs
  DROP CONSTRAINT IF EXISTS issue_verification_runs_verification_target_kind_check,
  ADD CONSTRAINT issue_verification_runs_verification_target_kind_check CHECK (
    verification_target_kind IS NULL
    OR verification_target_kind IN ('stage_pin', 'candidate')
  ) NOT VALID,
  DROP CONSTRAINT IF EXISTS issue_verification_runs_resolved_target_evidence_check,
  ADD CONSTRAINT issue_verification_runs_resolved_target_evidence_check CHECK (
    (
      verification_target_kind IS NULL
      AND candidate_provenance IS NULL
      AND verifier_image_digest IS NULL
    )
    OR (
      verification_target_kind = 'stage_pin'
      AND candidate_provenance IS NULL
      AND verifier_image_digest ~ '^[0-9a-f]{64}$'
      AND workspace_generation_id IS NOT NULL
      AND workspace_generation_content_sha256 IS NOT NULL
      AND workspace_generation_stage_format_version IS NOT NULL
      AND workspace_generation_root_key IS NOT NULL
      AND workspace_generation_relative_path IS NOT NULL
    )
    OR (
      verification_target_kind = 'candidate'
      AND candidate_provenance IS NOT NULL
      AND verifier_image_digest ~ '^[0-9a-f]{64}$'
      AND workspace_generation_id IS NOT NULL
      AND workspace_generation_content_sha256 IS NOT NULL
      AND workspace_generation_stage_format_version IS NOT NULL
      AND workspace_generation_root_key IS NOT NULL
      AND workspace_generation_relative_path IS NOT NULL
    )
  ) NOT VALID,
  DROP CONSTRAINT IF EXISTS issue_verification_runs_candidate_provenance_shape_check,
  ADD CONSTRAINT issue_verification_runs_candidate_provenance_shape_check CHECK (
    verification_target_kind <> 'candidate'
    OR (
      jsonb_typeof(candidate_provenance) = 'object'
      AND candidate_provenance ?& ARRAY['pin', 'verifierImageDigest']
      AND (candidate_provenance - 'pin' - 'verifierImageDigest') = '{}'::jsonb
      AND jsonb_typeof(candidate_provenance -> 'pin') = 'object'
      AND (candidate_provenance ->> 'verifierImageDigest') ~ '^[0-9a-f]{64}$'
      AND candidate_provenance ->> 'verifierImageDigest' = verifier_image_digest
    )
  ) NOT VALID,
  DROP CONSTRAINT IF EXISTS issue_verification_runs_candidate_provenance_binding_check,
  ADD CONSTRAINT issue_verification_runs_candidate_provenance_binding_check CHECK (
    verification_target_kind <> 'candidate'
    OR COALESCE(
      candidate_provenance #>> '{pin,binding,issueId}' = issue_id::text
      AND candidate_provenance #>> '{pin,binding,executionContractRevision}' = execution_contract_revision::text
      AND candidate_provenance #>> '{pin,binding,executionContractDigest}' = execution_contract_sha256
      AND candidate_provenance #>> '{pin,generation,generationId}' = workspace_generation_id::text
      AND candidate_provenance #>> '{pin,generation,contentSha256}' = workspace_generation_content_sha256
      AND candidate_provenance #>> '{pin,generation,stageFormatVersion}' = workspace_generation_stage_format_version::text
      AND candidate_provenance #>> '{pin,workspace,rootKey}' = workspace_generation_root_key
      AND candidate_provenance #>> '{pin,workspace,relativePath}' = workspace_generation_relative_path
      AND candidate_provenance #>> '{pin,workspaceFingerprint}' = workspace_fingerprint_sha256
      AND (
        source <> 'worker'
        OR (
          heartbeat_run_id IS NOT NULL
          AND candidate_provenance #>> '{pin,binding,heartbeatRunId}' = heartbeat_run_id::text
        )
      ),
      false
    )
  ) NOT VALID;

ALTER TABLE issue_verification_runs
  VALIDATE CONSTRAINT issue_verification_runs_verification_target_kind_check,
  VALIDATE CONSTRAINT issue_verification_runs_resolved_target_evidence_check,
  VALIDATE CONSTRAINT issue_verification_runs_candidate_provenance_shape_check,
  VALIDATE CONSTRAINT issue_verification_runs_candidate_provenance_binding_check;

-- 승인 lookup은 현재 Issue 상태와 exact target/image를 함께 찾는다. target NULL legacy row는
-- index에서 제외되어 application fail-closed 경로 외에는 현재 evidence로 보이지 않는다.
CREATE INDEX IF NOT EXISTS issue_verification_runs_review_target_lookup_idx
  ON issue_verification_runs (
    issue_id,
    criteria_revision,
    issue_status_version,
    source,
    execution_contract_revision,
    execution_contract_sha256,
    verification_target_kind,
    verifier_image_digest,
    finished_at DESC
  )
  WHERE verification_target_kind IS NOT NULL;

-- 하나의 verifier heartbeat/source가 같은 sealed candidate pin을 중복 evidence로
-- 기록할 수 없게 한다. Builder와 Reviewer는 각자 다른 heartbeat를 가지므로 재현 자체는 막지 않는다.
CREATE UNIQUE INDEX IF NOT EXISTS issue_verification_runs_candidate_heartbeat_pin_key
  ON issue_verification_runs (
    source,
    heartbeat_run_id,
    (candidate_provenance -> 'pin')
  )
  WHERE verification_target_kind = 'candidate'
    AND heartbeat_run_id IS NOT NULL;
