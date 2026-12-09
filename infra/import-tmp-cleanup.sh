#!/bin/sh
# Run in ai-engine, whose locked Python environment already includes psycopg.
# Default dry-run; --apply removes only old files absent from the DB reference set.
set -eu
if [ -x /app/.venv/bin/python ]; then
    exec /app/.venv/bin/python /usr/local/lib/import-tmp-cleanup.py "$@"
fi
exec python3 "$(dirname "$0")/import-tmp-cleanup.py" "$@"
