CREATE SEQUENCE issue_identifier_sequence AS BIGINT START WITH 1;

DO $$
DECLARE
  current_max BIGINT;
BEGIN
  SELECT MAX((regexp_match(identifier, '^R2-([0-9]+)$'))[1]::BIGINT)
  INTO current_max
  FROM issues
  WHERE identifier ~ '^R2-[0-9]+$';

  IF current_max IS NULL THEN
    PERFORM setval('issue_identifier_sequence', 1, false);
  ELSE
    PERFORM setval('issue_identifier_sequence', current_max, true);
  END IF;
END $$;
