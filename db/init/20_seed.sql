SET ROLE r2studio_schema_owner;
\i /docker-entrypoint-initdb.d/seed.source
RESET ROLE;
