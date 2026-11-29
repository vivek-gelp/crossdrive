#!/bin/bash
# Runs once, when the PostgreSQL data directory is empty (docker-entrypoint-initdb.d): a login role for Temporal and
# its two databases, owned by that role, next to the Postiz database. Temporal's auto-setup then installs the schemas
# (SKIP_DB_CREATE=true in docker-compose.yml). btree_gin is created here by the superuser because Temporal's
# PostgreSQL visibility schema uses it.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v pw="$TEMPORAL_DB_PASSWORD" <<'SQL'
CREATE ROLE temporal LOGIN PASSWORD :'pw';
CREATE DATABASE temporal OWNER temporal;
CREATE DATABASE temporal_visibility OWNER temporal;
\connect temporal_visibility
CREATE EXTENSION IF NOT EXISTS btree_gin;
SQL
