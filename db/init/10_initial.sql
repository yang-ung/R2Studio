SET ROLE r2studio_schema_owner;
\i /docker-entrypoint-initdb.d/001_initial.source
RESET ROLE;
