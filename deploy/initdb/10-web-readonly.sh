#!/bin/sh
# Runs once, when Postgres initializes an empty data volume. Creates the "web" role,
# which can read the tables the associator creates later but cannot change anything.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
     -v pw="$WEB_DB_PASSWORD" -v db="$POSTGRES_DB" <<'SQL'
create role web login password :'pw';
grant connect on database :"db" to web;
grant usage on schema public to web;
alter default privileges in schema public grant select on tables to web;
SQL
