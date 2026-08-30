ALTER TABLE issues ALTER COLUMN acceptance_criteria DROP DEFAULT;

ALTER TABLE issues
  ADD CONSTRAINT issues_acceptance_criteria_nonempty
  CHECK (
    jsonb_typeof(acceptance_criteria) = 'array'
    AND jsonb_array_length(acceptance_criteria) > 0
  );
