#!/bin/sh
set -eu

: "${R2STUDIO_API_DATABASE_PASSWORD:=r2studio_api}"
: "${R2STUDIO_BOOTSTRAP_DATABASE_PASSWORD:=r2studio_bootstrap}"
: "${R2STUDIO_MIGRATOR_DATABASE_PASSWORD:=r2studio_migrator}"
: "${R2STUDIO_WORKER_DATABASE_PASSWORD:=r2studio_worker}"

psql \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set ON_ERROR_STOP=1 \
  --set api_password="$R2STUDIO_API_DATABASE_PASSWORD" \
  --set bootstrap_password="$R2STUDIO_BOOTSTRAP_DATABASE_PASSWORD" \
  --set migrator_password="$R2STUDIO_MIGRATOR_DATABASE_PASSWORD" \
  --set worker_password="$R2STUDIO_WORKER_DATABASE_PASSWORD" <<'SQL'
SELECT set_config('r2studio.init.api_password', :'api_password', false);
SELECT set_config('r2studio.init.bootstrap_password', :'bootstrap_password', false);
SELECT set_config('r2studio.init.migrator_password', :'migrator_password', false);
SELECT set_config('r2studio.init.worker_password', :'worker_password', false);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r2studio_schema_owner') THEN
    CREATE ROLE r2studio_schema_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r2studio_auth_owner') THEN
    CREATE ROLE r2studio_auth_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r2studio_migrator') THEN
    EXECUTE format('CREATE ROLE r2studio_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 2 PASSWORD %L', current_setting('r2studio.init.migrator_password'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r2studio_api') THEN
    EXECUTE format('CREATE ROLE r2studio_api LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 20 PASSWORD %L', current_setting('r2studio.init.api_password'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r2studio_worker') THEN
    EXECUTE format('CREATE ROLE r2studio_worker LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 10 PASSWORD %L', current_setting('r2studio.init.worker_password'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r2studio_bootstrap') THEN
    EXECUTE format('CREATE ROLE r2studio_bootstrap LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 1 PASSWORD %L', current_setting('r2studio.init.bootstrap_password'));
  END IF;
END;
$$;

GRANT r2studio_schema_owner TO r2studio_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
GRANT r2studio_auth_owner TO r2studio_schema_owner WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
-- `IN SCHEMA` default ACL은 global function PUBLIC EXECUTE를 덮지 않는다. 초기
-- object 생성 전 두 owner의 global baseline을 고정해 future DDL의 자동 노출을 막는다.
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON TYPES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON SCHEMAS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON TYPES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON SCHEMAS FROM PUBLIC;
ALTER DATABASE r2studio OWNER TO r2studio_schema_owner;
ALTER SCHEMA public OWNER TO r2studio_schema_owner;
REVOKE ALL ON DATABASE r2studio FROM PUBLIC;
GRANT CONNECT ON DATABASE r2studio TO r2studio_api, r2studio_bootstrap, r2studio_migrator, r2studio_worker;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO r2studio_api, r2studio_auth_owner, r2studio_bootstrap, r2studio_worker;
SQL
