"""Cleanup policy regressions; no real files outside the fixture are touched."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cleanup", Path(__file__).with_name("import-tmp-cleanup.py"))
module = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"psycopg": SimpleNamespace(connect=None)}):
    spec.loader.exec_module(module)


class CleanupTest(unittest.TestCase):
    def fixture(self):
        root = Path(tempfile.mkdtemp(prefix="perf-import-"))
        for name in ("protected", "abandoned", "recent", "literal.[x]"):
            path = root / name
            path.write_text("fixture")
            if name != "recent":
                os.utime(path, (time.time() - 90000,) * 2)
        (root / "symlink").symlink_to(root / "abandoned")
        return root

    def run_cleanup(self, root, *, apply=False, failure=False):
        from unittest.mock import MagicMock
        conn = MagicMock()
        conn.__enter__.return_value.execute.return_value = [("protected",), ("literal.[x]",)]
        connect = MagicMock(side_effect=RuntimeError("DB unavailable")) if failure else MagicMock(return_value=conn)
        with patch.object(module.psycopg, "connect", connect), patch.dict(os.environ, {"DATABASE_URL": "fixture"}), patch.object(sys, "argv", ["cleanup", str(root)] + (["--apply"] if apply else [])):
            module.main()

    def test_dry_run_and_apply_preserve_references_recent_files_and_symlinks(self):
        root = self.fixture()
        self.run_cleanup(root)
        self.assertTrue((root / "abandoned").exists())
        self.run_cleanup(root, apply=True)
        self.assertFalse((root / "abandoned").exists())
        for name in ("protected", "literal.[x]", "recent"):
            self.assertTrue((root / name).exists())
        self.assertTrue((root / "symlink").is_symlink())

    def test_db_failure_never_deletes(self):
        root = self.fixture()
        with self.assertRaises(RuntimeError):
            self.run_cleanup(root, apply=True, failure=True)
        self.assertTrue((root / "abandoned").exists())


if __name__ == "__main__":
    unittest.main()
