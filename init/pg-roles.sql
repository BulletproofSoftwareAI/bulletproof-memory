-- Separate Postgres roles for the stack (OWASP Agent Memory Guard P2 item 8).
-- Applied by init/init-pg-roles.sh, which sets the psql variables below and runs this as the
-- superuser the postgres service was created with (MEMPG_USER). Idempotent: re-run it after
-- every schema upgrade (apply-schema.sh) so new tables and schemas get their grants.
--
--   app_user      the MCP server and the dashboard. Reads and writes rows in the memory
--                 schemas; no DDL anywhere (owns nothing, no CREATE on any schema or on the
--                 database, no TRUNCATE, TRIGGER or REFERENCES); on the journal it may only
--                 SELECT and INSERT (inline journaling), on the anchor table only SELECT;
--                 on operational.audit_log and audit.security_events only SELECT and INSERT.
--   n8n_user      n8n's own store. Owns its tables in the public schema (n8n runs its own
--                 migrations there) and nothing else: no access to the memory schemas at all.
--   journal_user  the scheduled journal cycle. Owns memory.journal and memory.journal_anchor,
--                 so it can restore a dropped or disabled append-only trigger, and reads
--                 memory.memories_cold. No CREATE on any schema. The guard function stays
--                 owned by the superuser.
--
-- Variables: app_user, app_password, n8n_user, n8n_password, journal_user, journal_password.
\set ON_ERROR_STOP on
\set VERBOSITY terse
\set SHOW_CONTEXT never

BEGIN;

-- Roles: created once, then their attributes and password set on every run.
SELECT format('CREATE ROLE %I', r) FROM unnest(ARRAY[:'app_user', :'n8n_user', :'journal_user']) AS r
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec
SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L', r, p)
  FROM (VALUES (:'app_user', :'app_password'), (:'n8n_user', :'n8n_password'), (:'journal_user', :'journal_password')) AS v(r, p) \gexec
-- Membership in another role would carry that role's rights; these roles are members of none.
SELECT format('REVOKE %I FROM %I', g.rolname, m.rolname)
  FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
 WHERE m.rolname IN (:'app_user', :'n8n_user', :'journal_user') \gexec

-- Database: CONNECT only for these roles (and the superuser); nobody else, no CREATE, no TEMP.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM %I, %I, %I', current_database(), :'app_user', :'n8n_user', :'journal_user') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I, %I, %I', current_database(), :'app_user', :'n8n_user', :'journal_user') \gexec

-- public: extensions live here (USAGE stays with PUBLIC); only n8n may create in it.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT format('REVOKE CREATE ON SCHEMA public FROM %I, %I', :'app_user', :'journal_user') \gexec
SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', :'n8n_user') \gexec
-- An install where n8n ran as the superuser: hand n8n its existing tables, views and free-standing
-- sequences in public (owned sequences follow their table), and its enum and composite types.
-- Extension members are never touched.
SELECT format('ALTER %s public.%I OWNER TO %I',
              CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
              c.relname, :'n8n_user')
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
   AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
   AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i'))) \gexec
SELECT format('ALTER TYPE public.%I OWNER TO %I', t.typname, :'n8n_user')
  FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
 WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd')
   AND t.typowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e') \gexec

-- The memory schemas: no PUBLIC access, no CREATE for any of the three roles.
SELECT format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', nspname) FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('REVOKE ALL ON SCHEMA %I FROM %I, %I, %I', nspname, :'app_user', :'n8n_user', :'journal_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I, %I', nspname, :'app_user', :'n8n_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I, %I', nspname, :'app_user', :'n8n_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec

-- app_user: rows, not structure.
SELECT format('GRANT USAGE ON SCHEMA %I TO %I', nspname, :'app_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', nspname, :'app_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO %I', nspname, :'app_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO %I', nspname, :'app_user') FROM pg_namespace
 WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
-- Tables and sequences the superuser creates later in these schemas get the same grants.
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', current_user, nspname, :'app_user')
  FROM pg_namespace WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I', current_user, nspname, :'app_user')
  FROM pg_namespace WHERE nspname IN ('audit', 'memory', 'operational', 'telemetry') \gexec

-- The journal: owned by journal_user; append-only for the app.
SELECT format('GRANT USAGE ON SCHEMA memory TO %I', :'journal_user') \gexec
SELECT format('ALTER TABLE memory.journal OWNER TO %I', :'journal_user') WHERE to_regclass('memory.journal') IS NOT NULL \gexec
SELECT format('ALTER TABLE memory.journal_anchor OWNER TO %I', :'journal_user') WHERE to_regclass('memory.journal_anchor') IS NOT NULL \gexec
SELECT format('REVOKE ALL ON memory.journal, memory.journal_anchor FROM %I', :'app_user')
 WHERE to_regclass('memory.journal') IS NOT NULL AND to_regclass('memory.journal_anchor') IS NOT NULL \gexec
SELECT format('GRANT SELECT, INSERT ON memory.journal TO %I', :'app_user') WHERE to_regclass('memory.journal') IS NOT NULL \gexec
SELECT format('GRANT SELECT ON memory.journal_anchor TO %I', :'app_user') WHERE to_regclass('memory.journal_anchor') IS NOT NULL \gexec
SELECT format('GRANT SELECT ON memory.memories_cold TO %I', :'journal_user') WHERE to_regclass('memory.memories_cold') IS NOT NULL \gexec

-- The audit mirror and the security events (AMG P2 item 12): append-only for the app. Their
-- triggers (db/init/010) refuse UPDATE, DELETE and TRUNCATE for every role as well.
SELECT format('REVOKE UPDATE, DELETE, TRUNCATE ON operational.audit_log FROM %I', :'app_user')
 WHERE to_regclass('operational.audit_log') IS NOT NULL \gexec
SELECT format('REVOKE UPDATE, DELETE, TRUNCATE ON audit.security_events FROM %I', :'app_user')
 WHERE to_regclass('audit.security_events') IS NOT NULL \gexec

COMMIT;

-- Summary (no secret): each role's attributes and whether it can create anywhere.
SELECT r.rolname AS role, r.rolsuper AS superuser, r.rolcanlogin AS login,
       has_database_privilege(r.rolname, current_database(), 'CREATE') AS db_create,
       (SELECT string_agg(n.nspname, ',' ORDER BY n.nspname) FROM pg_namespace n
         WHERE n.nspname IN ('public', 'audit', 'memory', 'operational', 'telemetry')
           AND has_schema_privilege(r.rolname, n.nspname, 'CREATE')) AS create_in
  FROM pg_roles r WHERE r.rolname IN (:'app_user', :'n8n_user', :'journal_user') ORDER BY 1;
