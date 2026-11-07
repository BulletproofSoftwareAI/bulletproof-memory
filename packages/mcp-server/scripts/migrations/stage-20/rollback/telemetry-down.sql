-- Stage-20 rollback: drop the metadata-only telemetry schema and everything in it.
-- Read rollback/README.md first: stop any telemetry ingester BEFORE running this.
DROP SCHEMA IF EXISTS telemetry CASCADE;
