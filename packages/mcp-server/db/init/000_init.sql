-- claude-memory-postgres init script
-- Bootstrapped at first container start (docker-entrypoint-initdb.d). Idempotent (IF NOT EXISTS).
-- Requires the pgvector extension in the server (image pgvector/pgvector:pg16).
-- Stage #7 of the Barman et al. tiered-memory overhaul.
--
-- Tables land in later stages:
--   audit.*       → Stage #8 (operational data offload)
--   memory.*      → Stage #11 (cold tier), Stage #13 (episodic + transcripts)
--   operational.* → Stage #8 (benchmarks, consolidation, nhi_*, compliance_*)

-- Extensions
CREATE EXTENSION IF NOT EXISTS pg_trgm;       -- trigram similarity for COLD-tier lookup (#11)
CREATE EXTENSION IF NOT EXISTS vector;        -- pgvector, reserved for future hybrid retrieval
CREATE EXTENSION IF NOT EXISTS pgcrypto;      -- gen_random_uuid() for primary keys
CREATE EXTENSION IF NOT EXISTS btree_gin;     -- GIN over scalar types for composite indexes

-- Schemas (namespaces only — tables land in later stages)
CREATE SCHEMA IF NOT EXISTS audit;
CREATE SCHEMA IF NOT EXISTS memory;
CREATE SCHEMA IF NOT EXISTS operational;

-- Grant privileges to the role that runs this script (the container's POSTGRES_USER,
-- i.e. the role the MCP server connects as). CURRENT_USER keeps the script independent
-- of whatever role name the operator picks (MEMPG_USER).
GRANT ALL PRIVILEGES ON SCHEMA audit, memory, operational TO CURRENT_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit, memory, operational
  GRANT ALL ON TABLES TO CURRENT_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit, memory, operational
  GRANT ALL ON SEQUENCES TO CURRENT_USER;
