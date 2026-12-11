-- Creates the two database roles the app uses. Runs once, as the superuser, when the Postgres volume is first created.
-- The passwords below are local-only dummies: in a hosted database, create the same roles with strong passwords.
--
-- app_migrator  owns the database and its tables, and runs migrations
-- app_runtime   used by the api and worker; row-level security always applies to it
CREATE ROLE app_migrator LOGIN PASSWORD 'migrator' NOBYPASSRLS;
CREATE ROLE app_runtime  LOGIN PASSWORD 'runtime'  NOBYPASSRLS;

-- The migrator owns the database, and so (Postgres 15+) the public schema. Nobody else can create tables in it.
DO $$ BEGIN EXECUTE format('ALTER DATABASE %I OWNER TO app_migrator', current_database()); END $$;

GRANT USAGE ON SCHEMA public TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;

-- Temp tables outlive a transaction on a pooled connection, so one user's rows copied into one could be read by the
-- next user's transaction. Nobody gets to create them.
DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()); END $$;

-- pgvector is not a trusted extension, so the superuser creates it here; migrations only use it.
CREATE EXTENSION IF NOT EXISTS vector;
