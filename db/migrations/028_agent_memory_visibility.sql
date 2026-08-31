ALTER TABLE memory_proposals
  ADD COLUMN visibility TEXT NOT NULL DEFAULT 'shared'
  CHECK (visibility IN ('personal', 'shared'));

CREATE INDEX memory_proposals_agent_visibility_idx
  ON memory_proposals(company_id, source_agent_id, visibility, status, created_at DESC);
