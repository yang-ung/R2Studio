ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS estimated_run_cents INTEGER NOT NULL DEFAULT 10 CHECK (estimated_run_cents >= 0);

ALTER TABLE heartbeat_runs
  ADD COLUMN IF NOT EXISTS reserved_cents INTEGER NOT NULL DEFAULT 0 CHECK (reserved_cents >= 0);
