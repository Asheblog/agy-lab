import base64
import hashlib
import io
import sys
import tempfile
import unittest
import zipfile
import zlib
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import bundle_base  # noqa: E402
import renderer_patch  # noqa: E402


def mixed_renderer():
    # The native bundle alternates between JavaScript and encoded assets.
    code = "".join(f"const item{i} = {i * 93};\n" for i in range(400))
    image = base64.b64encode(hashlib.shake_128(b"img").digest(6000)).decode("ascii")
    return code + f'const image = "{image}";\n' + code.replace("item", "value")


class RendererPatchTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.server = Path(directory.name) / "language_server.exe"

    def embed(self, source, level=0, catalog=None):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
            bundle.writestr("style.css", "body {}")
            if catalog is not None:
                bundle.writestr("i18n/en.json", catalog)
            bundle.writestr("main.js", source, compresslevel=level)
            bundle.writestr("other.js", "const other = 1;")
        binary = b"prefix" + archive.getvalue() + b"suffix"
        self.server.write_bytes(binary)
        return binary

    def test_chinese_bundle_checks_patched_script_with_its_own_catalog(self):
        root = self.server.parent
        (root / "dist/lab").mkdir(parents=True)
        src = root / "src"
        src.mkdir()
        (src / "ui-compatibility.mjs").write_text("""
            export function checkUiCompatibility(source, catalog) {
              const compatible = source === 'legacy' ? catalog === null
                : source === 'chrome.i18n.getMessage("123")' && catalog?.['123']?.message === 'Settings';
              return { compatible, missing: ['locale-catalog'] };
            }
        """, encoding="utf-8")
        (src / "app-page.mjs").write_text("export function isAppPath() { return true; }", encoding="utf-8")
        (src / "runtime-script.mjs").write_text(
            "export function createRuntimeScript() { return 'translateLab();'; }", encoding="utf-8")
        output = root / "dist/lab/zh-runtime.js"
        bundle_base.bundle_chinese(root, "legacy", root, root, server=self.server)
        self.assertFalse((root / "renderer-en.json").exists())
        self.assertTrue(output.is_file())

        source = 'chrome.i18n.getMessage("123")'
        self.embed(source, catalog='{"123":{"message":"Settings"}}')
        # A later ZIP in the executable must not supply the renderer's catalog.
        with self.server.open("ab") as stream, zipfile.ZipFile(stream, "w") as unrelated:
            unrelated.writestr("i18n/en.json", '{"123":{"message":"Wrong"}}')
        bundle_base.bundle_chinese(root, source, root, root, server=self.server)
        runtime = output.read_text(encoding="utf-8")
        self.assertIn("translateLab();", runtime)
        self.assertNotIn("Settings", runtime)

    def test_chinese_bundle_rejects_missing_catalog_before_generating_runtime(self):
        source = 'chrome.i18n.getMessage("123")'
        self.embed(source)
        root = self.server.parent
        with self.assertRaisesRegex(RuntimeError, "i18n/en.json"):
            bundle_base.bundle_chinese(root, source, root, root, server=self.server)
        self.assertFalse((root / "dist/lab/zh-runtime.js").exists())

    def test_mixed_bundle_fits_without_moving_other_entries(self):
        before = self.embed(" " * 10000)
        local, central, start, capacity = renderer_patch.find_renderer(before)
        updated = mixed_renderer()
        log = io.StringIO()
        with patch.object(renderer_patch, "patch_source", return_value=updated), redirect_stdout(log):
            self.assertEqual(renderer_patch.patch_renderer(self.server), updated)

        after = self.server.read_bytes()
        self.assertIn("memLevel=7", log.getvalue())
        self.assertEqual(len(after), len(before))
        self.assertEqual(after[:local + 14], before[:local + 14])
        self.assertEqual(after[local + 26:start], before[local + 26:start])
        self.assertEqual(after[start + capacity:central + 16], before[start + capacity:central + 16])
        self.assertEqual(after[central + 28:], before[central + 28:])
        _, _, _, size = renderer_patch.find_renderer(after)
        self.assertLess(size, capacity)
        self.assertEqual(after[start + size:start + capacity], bytes(capacity - size))
        with zipfile.ZipFile(self.server) as bundle:
            self.assertIsNone(bundle.testzip())
            self.assertEqual(bundle.read("main.js"), updated.encode())

    def test_exact_fit_preserves_original_compression(self):
        source = "const hello = 'world';"
        before = self.embed(source, level=9)
        with patch.object(renderer_patch, "patch_source", return_value=source), redirect_stdout(io.StringIO()):
            renderer_patch.patch_renderer(self.server)
        self.assertEqual(self.server.read_bytes(), before)

    def test_oversize_reports_compression_details_and_leaves_binary_untouched(self):
        before = self.embed("small")
        capacity = renderer_patch.find_renderer(before)[3]
        with patch.object(renderer_patch, "patch_source", return_value=mixed_renderer()):
            with self.assertRaisesRegex(RuntimeError, "no longer fits") as raised:
                renderer_patch.patch_renderer(self.server)
        message = str(raised.exception)
        for detail in (sys.version.split()[0], zlib.ZLIB_RUNTIME_VERSION, f"slot={capacity}", "memLevel=8", "memLevel=7"):
            self.assertIn(detail, message)
        self.assertNotIn("\n", message)
        self.assertEqual(self.server.read_bytes(), before)
