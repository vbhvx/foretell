#!/usr/bin/env bash
# Throwaway local Postgres 16 for development and tests (unix socket only, no TCP listener).
#   bash scripts/pg-local.sh start   -> prints DATABASE_URL / TEST_DATABASE_URL to export
#   bash scripts/pg-local.sh stop
# Data lives in .pgdata/ (gitignored). The socket dir is a short mktemp dir in /tmp because unix
# socket paths must stay under ~100 bytes.
set -euo pipefail
cd "$(dirname "$0")/.."
DATA="${PGDATA_DIR:-$PWD/.pgdata}"
PORT="${PGPORT_LOCAL:-55486}"
BIN="${PG_BIN:-$(dirname "$(command -v pg_ctl || echo /opt/homebrew/bin/pg_ctl)")}"
case "${1:-}" in
  start)
    if [ ! -f "$DATA/PG_VERSION" ]; then "$BIN/initdb" -D "$DATA" -U postgres -A trust --no-locale -E UTF8 >/dev/null; fi
    SOCK="$(cat "$DATA/.sockdir" 2>/dev/null || true)"
    if [ -z "$SOCK" ] || [ ! -d "$SOCK" ]; then SOCK="$(mktemp -d /tmp/ftpg.XXXX)"; echo "$SOCK" > "$DATA/.sockdir"; fi
    "$BIN/pg_ctl" -D "$DATA" -l "$DATA/server.log" -o "-k $SOCK -p $PORT -c listen_addresses=''" -w start >/dev/null
    for db in foretell foretell_test; do
      "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -q 1 || "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -qc "CREATE DATABASE $db"
    done
    echo "export DATABASE_URL='postgres://postgres@/foretell?host=$SOCK&port=$PORT'"
    echo "export TEST_DATABASE_URL='postgres://postgres@/foretell_test?host=$SOCK&port=$PORT'"
    ;;
  stop) "$BIN/pg_ctl" -D "$DATA" -m fast stop ;;
  *) echo "usage: $0 start|stop"; exit 1 ;;
esac
