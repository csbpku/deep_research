#!/usr/bin/env python3
"""Preview stale import files; DB lookup failures always abort before deletion."""
import argparse
import os
from pathlib import Path
import time

import psycopg


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("temp_dir", nargs="?", type=Path, default=Path("/data/import-tmp"))
    parser.add_argument("max_age_hours", nargs="?", type=int, default=24)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.max_age_hours < 1:
        parser.error("max_age_hours must be positive")
    if not args.temp_dir.is_dir():
        print(f"[import-tmp-cleanup] nothing to do: {args.temp_dir}")
        return
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        parser.error("DATABASE_URL is required; nothing removed")
    # Fetch all references, including completed jobs, just like the prior script.
    # A missing driver/DB/table/query error propagates before any unlink call.
    with psycopg.connect(database_url, connect_timeout=10) as conn:
        protected = {row[0] for row in conn.execute(
            'SELECT "tempObjectKey" FROM content_import_jobs WHERE "tempObjectKey" IS NOT NULL'
        )}
    cutoff = time.time() - args.max_age_hours * 3600
    removed = kept = 0
    for path in sorted(args.temp_dir.iterdir()):
        if path.is_symlink() or not path.is_file() or path.stat().st_mtime >= cutoff:
            continue
        if path.name in protected:
            kept += 1
            print(f"[import-tmp-cleanup] keep: {path.name} (referenced in DB)")
        else:
            if args.apply:
                path.unlink()
            removed += 1
            print(f"[import-tmp-cleanup] {'removed' if args.apply else 'dry-run would remove'}: {path.name}")
    print(f"[import-tmp-cleanup] removed={removed} kept={kept} (apply={args.apply})")


if __name__ == "__main__":
    main()
