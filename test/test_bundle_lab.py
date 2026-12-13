import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))
from bundle_base import copy_lab, patch_lab_pick_retention  # noqa: E402


class CopyLabTest(unittest.TestCase):
    def test_desktop_lab_resolves_every_sibling_module(self):
        for wsl_nat in (False, True):
            with self.subTest(wsl_nat=wsl_nat), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / "lab"
                copy_lab(PROJECT_ROOT / "lab", target, wsl_nat=wsl_nat)
                self.assertFalse(list(target.glob("cli-*.cjs")))
                self.assertEqual((target / "wsl-nat.cjs").is_file(), wsl_nat)

    def test_lab_pick_retention_uses_the_snapshot_before_applying_the_patch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'dist').mkdir()
            storage = root / 'dist' / 'storage.js'
            loop = "            for (const [key, value] of Object.entries(changes)) {"
            storage.write_text("const currentItems = await read();\n" + loop + "}", encoding="utf-8")
            patch_lab_pick_retention(root)
            source = storage.read_text(encoding="utf-8")
            self.assertLess(source.index(".retainPicks(currentItems, changes)"), source.index(loop))
            with self.assertRaises(RuntimeError):
                patch_lab_pick_retention(root)

    def test_module_requiring_an_excluded_cli_module_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            (source / "main.cjs").write_text("require('./cli-store.cjs');\n")
            (source / "cli-store.cjs").write_text("module.exports = {};\n")
            with self.assertRaisesRegex(RuntimeError, "main.cjs -> cli-store.cjs"):
                copy_lab(source, Path(directory) / "lab", wsl_nat=False)


if __name__ == "__main__":
    unittest.main()
