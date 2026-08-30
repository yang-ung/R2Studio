-- 020은 과거 migration의 파일명을 내용 무결성의 증거로 바꾸는 일회성 trust anchor다.
-- 이 목록은 runtime 파일을 다시 읽어 만든 값이 아니라, 이 migration을 작성할 때 검토한 001-019의 고정 digest다.
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT;

DO $$
DECLARE
  invalid_record TEXT;
BEGIN
  WITH manifest(name, checksum) AS (
    VALUES
      ('001_initial.sql', '2748198029270422ecfaaefe30462175bd35e906d4315ebfce259a3b41baa1d6'),
      ('002_agent_os.sql', 'ad124e523dd3387cf00427c08ed13fdf19f2fd3a22dec20efcf0fd6e27d8524d'),
      ('003_budget_reservations.sql', 'd86b4dc0b1a37ee240aa2929e64ff1e417c4bb13545a2e49b61d7c558c415c01'),
      ('004_paperclip_work_model.sql', '03f9b3f87c2a5469da09d0d6d2fd3f994728f75549f827df817d23dd38710edc'),
      ('005_issue_execution.sql', 'ed04bd8a7899a30a7c751ad610c65ca85d6f4b67192ffe8c0d573a339a38fb8b'),
      ('006_goal_acceptance.sql', 'b705b492f4fbb99226e58798ac73c38b31afd9882fa39781930243eb69b8f7d2'),
      ('007_issue_identifier_sequence.sql', 'fc5e30b9bb344f8dea86579402be18ce9407f322ce9deb1e04440c885c253995'),
      ('008_issue_acceptance_criteria.sql', '5e80c3ffd8be8275eadcc9399b4ae5ed22e2d0f9d65c0cd12b318c6b765926e6'),
      ('009_issue_verifier_registry.sql', '95bb818ba47c3bc39a86b5b4311593648a3740b861e9bd3307c33ea7eb90f92f'),
      ('010_issue_execution_contract.sql', '311d003bff0c85b271c54c368fc38eded538b9d4c0b194cacf835b250cd2ad8c'),
      ('011_auth_identity.sql', 'a36f2cec603bd1c0e0537b05513fca78ec91577c8ee7a13754708a0f6f7646d9'),
      ('012_workspace_references.sql', 'dbb723a66af4b6c81516031272a05461b14659eca16c481d2747538533c3d88c'),
      ('013_verification_generation_pin.sql', '899e1faad4f2480e439dc485c990c058941e3f4207a9de9f40a6ea93ef77044d'),
      ('014_candidate_verification_provenance.sql', '8cb18d79ff057a26a25ed5102c8c13ca20c770844ae8a04401cf4a76d02bd00b'),
      ('015_execution_contract_delivery_mode.sql', '0d82f9955ffef5e0ba79b5b88340244ab41386abded0ef81c7f7c68ba03b6833'),
      ('016_runtime_roles_rls.sql', '4fb835576935515b32ef5e9b954a687e90288353b13ad02e9f2fe75f07517972'),
      ('017_legacy_security_definer_guard.sql', '206f1185615e128e3c183ea5ffc1d0400c31db07e6e521cdd7c5518db4b89562'),
      ('018_tenant_reference_integrity.sql', '5bc8b27ee70a6a4a2f2636d23c3e309ec3972d4f469d7276dc5ba51978afaf68'),
      ('019_default_privilege_guard.sql', 'f1893f1715854a518beda411b4c1156be2702fac81fc63c5f54cd9910a5f1569')
  )
  SELECT migration.name
    INTO invalid_record
    FROM schema_migrations AS migration
    LEFT JOIN manifest ON manifest.name = migration.name
   WHERE manifest.name IS NULL
      OR (migration.checksum IS NOT NULL AND migration.checksum <> manifest.checksum)
   LIMIT 1;

  IF invalid_record IS NOT NULL THEN
    RAISE EXCEPTION 'cannot establish migration checksum manifest for %', invalid_record;
  END IF;

  WITH manifest(name, checksum) AS (
    VALUES
      ('001_initial.sql', '2748198029270422ecfaaefe30462175bd35e906d4315ebfce259a3b41baa1d6'),
      ('002_agent_os.sql', 'ad124e523dd3387cf00427c08ed13fdf19f2fd3a22dec20efcf0fd6e27d8524d'),
      ('003_budget_reservations.sql', 'd86b4dc0b1a37ee240aa2929e64ff1e417c4bb13545a2e49b61d7c558c415c01'),
      ('004_paperclip_work_model.sql', '03f9b3f87c2a5469da09d0d6d2fd3f994728f75549f827df817d23dd38710edc'),
      ('005_issue_execution.sql', 'ed04bd8a7899a30a7c751ad610c65ca85d6f4b67192ffe8c0d573a339a38fb8b'),
      ('006_goal_acceptance.sql', 'b705b492f4fbb99226e58798ac73c38b31afd9882fa39781930243eb69b8f7d2'),
      ('007_issue_identifier_sequence.sql', 'fc5e30b9bb344f8dea86579402be18ce9407f322ce9deb1e04440c885c253995'),
      ('008_issue_acceptance_criteria.sql', '5e80c3ffd8be8275eadcc9399b4ae5ed22e2d0f9d65c0cd12b318c6b765926e6'),
      ('009_issue_verifier_registry.sql', '95bb818ba47c3bc39a86b5b4311593648a3740b861e9bd3307c33ea7eb90f92f'),
      ('010_issue_execution_contract.sql', '311d003bff0c85b271c54c368fc38eded538b9d4c0b194cacf835b250cd2ad8c'),
      ('011_auth_identity.sql', 'a36f2cec603bd1c0e0537b05513fca78ec91577c8ee7a13754708a0f6f7646d9'),
      ('012_workspace_references.sql', 'dbb723a66af4b6c81516031272a05461b14659eca16c481d2747538533c3d88c'),
      ('013_verification_generation_pin.sql', '899e1faad4f2480e439dc485c990c058941e3f4207a9de9f40a6ea93ef77044d'),
      ('014_candidate_verification_provenance.sql', '8cb18d79ff057a26a25ed5102c8c13ca20c770844ae8a04401cf4a76d02bd00b'),
      ('015_execution_contract_delivery_mode.sql', '0d82f9955ffef5e0ba79b5b88340244ab41386abded0ef81c7f7c68ba03b6833'),
      ('016_runtime_roles_rls.sql', '4fb835576935515b32ef5e9b954a687e90288353b13ad02e9f2fe75f07517972'),
      ('017_legacy_security_definer_guard.sql', '206f1185615e128e3c183ea5ffc1d0400c31db07e6e521cdd7c5518db4b89562'),
      ('018_tenant_reference_integrity.sql', '5bc8b27ee70a6a4a2f2636d23c3e309ec3972d4f469d7276dc5ba51978afaf68'),
      ('019_default_privilege_guard.sql', 'f1893f1715854a518beda411b4c1156be2702fac81fc63c5f54cd9910a5f1569')
  )
  UPDATE schema_migrations AS migration
     SET checksum = manifest.checksum
    FROM manifest
   WHERE migration.name = manifest.name
     AND migration.checksum IS NULL;
END
$$;

ALTER TABLE schema_migrations ALTER COLUMN checksum SET NOT NULL;
ALTER TABLE schema_migrations
  ADD CONSTRAINT schema_migrations_checksum_format_check
  CHECK (checksum ~ '^[0-9a-f]{64}$');
