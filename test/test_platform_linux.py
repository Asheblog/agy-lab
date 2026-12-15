from contextlib import ExitStack
import hashlib
import json
import posixpath
import re
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import build_app  # noqa: E402
from bundle_base import extract_zip_safely, patch_main  # noqa: E402
from bundle_linux_server import LINUX_X64_SERVER_SHA256  # noqa: E402
from package_installer import package_installer  # noqa: E402
from bundled_resources import MANIFEST, SSH_SERVER, ZH_ROOT  # noqa: E402
from platform_linux import LINUX_APP_SHA256, LINUX_UNPACKED_TREE_SHA256, identify_verified_source  # noqa: E402


class BuildDispatchTest(unittest.TestCase):
    def test_native_platform_defaults_and_macos_windows_source(self):
        with tempfile.TemporaryDirectory() as temporary:
            windows_source = Path(temporary) / "Antigravity Windows"
            windows_source.mkdir()
            (windows_source / "Antigravity.exe").touch()
            for platform, args, expected in (
                ("linux", [], "linux"),
                ("win32", [], "windows"),
                ("darwin", [], "macos"),
                ("darwin", ["--source", "/Applications/Antigravity.app"], "macos"),
                ("darwin", [f"--source={windows_source}"], "windows"),
            ):
                with self.subTest(platform=platform, args=args):
                    with (
                        patch("sys.platform", platform),
                        patch("sys.argv", ["build_app.py", *args]),
                        patch(f"platform_{expected}.main") as main,
                    ):
                        build_app.main()
                    main.assert_called_once_with()

    def test_macos_dispatches_linux_source_to_linux_builder(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            (source / "antigravity").touch()
            with patch("sys.platform", "darwin"), patch("sys.argv", ["build_app.py", "--source", str(source)]), \
                 patch("platform_linux.main") as main:
                build_app.main()
            main.assert_called_once_with()


class InstallerPackageTest(unittest.TestCase):
    def assert_document_links_resolve(self, archive, prefix):
        names = set(archive.namelist())
        readmes = ("README.md", "README.en.md")
        for name in (*readmes, "SECURITY.md"):
            self.assertIn(prefix + name, names)
        pages = {prefix + name for name in readmes}
        pages.update(name for name in names if name.startswith(prefix + "docs/") and name.endswith(".md"))
        for name in pages:
            for target in re.findall(r"\[[^\]\n]+\]\(([^)\s]+)\)", archive.read(name).decode("utf-8")):
                url = urlsplit(target)
                if url.path and not url.scheme and not url.netloc:
                    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), url.path))
                    self.assertIn(resolved, names, f"{name} links to missing file {target}")

    def test_packages_the_installer(self):
        client = {"client_id": "fixture-client", "client_secret": "fixture-secret"}
        prefix = "Antigravity-Lab-Installer/"
        config_name = prefix + "build/source/google-oauth-client.json"
        with tempfile.TemporaryDirectory() as temporary:
            default = Path(temporary) / "installer.zip"
            package_installer(default)
            with zipfile.ZipFile(default) as archive:
                names = set(archive.namelist())
                self.assert_document_links_resolve(archive, prefix)
            self.assertIn(prefix + "Install.command", names)
            self.assertIn(prefix + "scripts/install.py", names)
            self.assertNotIn(config_name, names)
            self.assertNotIn(prefix + "lab/google-oauth-client.json", names)

            optional = Path(temporary) / "installer-google-import.zip"
            with patch("package_installer.read_google_oauth_client", return_value=client):
                package_installer(optional, google_import=True)
            with zipfile.ZipFile(optional) as archive:
                names = set(archive.namelist())
                config = json.loads(archive.read(config_name))
                self.assert_document_links_resolve(archive, prefix)
            self.assertEqual(config, {"installed": client})
            self.assertNotIn(prefix + "lab/google-oauth-client.json", names)

    def test_embeds_ssh_server_and_chinese_resources(self):
        prefix = "Antigravity-Lab-Installer/"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            server = root / "language_server-linux-x64"
            server.write_bytes(b"fake linux server")
            zh = root / "antigravity-zh"
            for name in ("src", "runtime", "locales"):
                (zh / name).mkdir(parents=True)
            (zh / "src" / "runtime-script.mjs").write_text("// runtime")
            (zh / "runtime" / "translator.js").write_text("// translator")
            (zh / "locales" / "desktop-0.json").write_text("[]")
            output = root / "installer.zip"
            with patch("package_installer.ssh_server_version", return_value="2.36.0"):
                package_installer(output, ssh_server=server, zh_project=zh, zh_compatible=["2.36.0"])
            with zipfile.ZipFile(output) as archive:
                names = set(archive.namelist())
                manifest = json.loads(archive.read(prefix + MANIFEST.as_posix()))
            self.assertIn(prefix + SSH_SERVER.as_posix(), names)
            self.assertIn(prefix + "lab/wsl-nat.cjs", names)
            self.assertIn(prefix + "lab/wsl-http-peer.py", names)
            self.assertIn(prefix + "lab/wsl-history.py", names)
            self.assertIn(prefix + "lab/wsl-mcp.py", names)
            self.assertIn((prefix + ZH_ROOT.as_posix()) + "/src/runtime-script.mjs", names)
            self.assertIn((prefix + ZH_ROOT.as_posix()) + "/runtime/translator.js", names)
            self.assertIn((prefix + ZH_ROOT.as_posix()) + "/locales/desktop-0.json", names)
            self.assertEqual(manifest, {"ssh_server_version": "2.36.0", "zh_compatible": ["2.36.0"]})


    def test_packages_arm64_server_with_its_own_version(self):
        prefix = "Antigravity-Lab-Installer/"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            x64 = root / "x64"
            arm64 = root / "arm64"
            x64.write_bytes(b"x64 server")
            arm64.write_bytes(b"arm64 server")
            output = root / "installer.zip"
            with patch("package_installer.ssh_server_version", return_value="2.39.0"):
                package_installer(output, ssh_server=x64, ssh_server_arm64=arm64)
            with zipfile.ZipFile(output) as archive:
                manifest = json.loads(archive.read(prefix + MANIFEST.as_posix()))
                self.assertEqual(manifest["ssh_server_version"], "2.39.0")
                self.assertEqual(manifest["ssh_server_arm64_version"], "2.39.0")
                self.assertEqual(archive.read(prefix + "bundled/linux-server/language_server-linux-arm64"), b"arm64 server")

    def test_slim_package_omits_ssh_but_keeps_chinese(self):
        prefix = "Antigravity-Lab-Installer/"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            zh = root / "antigravity-zh"
            for name in ("src", "runtime", "locales"):
                (zh / name).mkdir(parents=True)
            (zh / "src" / "runtime-script.mjs").write_text("// runtime")
            (zh / "runtime" / "translator.js").write_text("// translator")
            (zh / "locales" / "desktop-0.json").write_text("[]")
            output = root / "installer.zip"
            package_installer(output, ssh=False, zh_project=zh)
            with zipfile.ZipFile(output) as archive:
                names = set(archive.namelist())
                manifest = json.loads(archive.read(prefix + MANIFEST.as_posix()))
                self.assert_document_links_resolve(archive, prefix)
            self.assertNotIn(prefix + SSH_SERVER.as_posix(), names)
            self.assertNotIn(prefix + "lab/wsl-nat.cjs", names)
            self.assertNotIn(prefix + "lab/wsl-http-peer.py", names)
            self.assertNotIn(prefix + "lab/wsl-history.py", names)
            self.assertNotIn(prefix + "lab/wsl-mcp.py", names)
            self.assertIn((prefix + ZH_ROOT.as_posix()) + "/src/runtime-script.mjs", names)
            self.assertEqual(manifest, {"ssh_disabled": True})


DESKTOP_MAIN_PREFIX = """\"use strict\";
const electron_1 = require("electron");
const gotTheLock = electron_1.app.requestSingleInstanceLock();
if (!gotTheLock) {
    electron_1.app.quit();
    process.exit(0);
}
// RUN_REST
        await (0, ideInstall_1.maybeShowIdeInstallWizard)(storageManager);
const PROTOCOL = (0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName());
if (!electron_1.app.isDefaultProtocolClient(PROTOCOL, ...protocolClientArgs)) {
    electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);
}
electron_1.app.on('second-instance', (_event, commandLine) => {
    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`));
    handleDeepLink(url);
});
"""


class DesktopMainPatchTest(unittest.TestCase):
    def test_linux_owns_protocol_registration_but_reuses_upstream_uri_dispatch(self):
        original = DESKTOP_MAIN_PREFIX + """// LS_FAILURE_BEGIN
async function failedLanguageServer(err, HEADLESS) {
        const msg = err.message;
        if (HEADLESS) {
            console.error('Startup failed:', msg);
        }
        else {
            await electron_1.dialog.showErrorBox('Startup failed', msg);
        }
        electron_1.app.quit();
        return;
}
// LS_FAILURE_END
        });
        // The app menu bar isn't reachable on Windows (hidden title bar), so"""
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary)
            main = app / "dist" / "main.js"
            main.parent.mkdir()
            for linux_desktop in (False, True):
                with self.subTest(linux_desktop=linux_desktop):
                    main.write_text(original, encoding="utf-8")
                    patch_main(app, linux_desktop=linux_desktop)
                    patched = main.read_text(encoding="utf-8")
                    self.assertLess(patched.index("process.exit(0);"), patched.index('require("./lab/main.cjs");'))
                    self.assertIn("const PROTOCOL = 'agy-lab';", patched)
                    self.assertIn("    handleDeepLink(url);", patched)
                    if linux_desktop:
                        self.assertNotIn("setAsDefaultProtocolClient", patched)
                        self.assertIn("if (!HEADLESS) require('./lab/main.cjs').registerLinuxDesktop();", patched)
                        self.assertIn("if (!url && !HEADLESS && require('./lab/main.cjs').linuxDesktopAction.handle(commandLine)) return;", patched)
                        self.assertIn("lab.addTrayMenu(tray_1.insertTrayMenuItem);\n        lab.linuxDesktopAction.ready();", patched)
                    else:
                        self.assertIn("setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);", patched)
                        self.assertNotIn("linuxDesktopAction", patched)

                    # Exercise the patched startup prefix with a simulated Electron process.
                    # A second instance must exit before Lab can change history directories.
                    script = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const patched = fs.readFileSync(process.argv[1], 'utf8');
const source = patched.split('// RUN_REST')[0] + "\nevents.push('start-language-server');";
const failureHandler = patched.split('// LS_FAILURE_BEGIN')[1].split('// LS_FAILURE_END')[0];
function run(hasLock, fail) {
  const events = [];
  const exit = Symbol('exit');
  let ready;
  const app = {
    getPath() { return '/tmp'; }, setName() {}, setPath() {},
    requestSingleInstanceLock() { events.push('lock'); return hasLock; },
    quit() { events.push('quit'); }, exit(code) { events.push('app.exit:' + code); },
    once(event, callback) { events.push('once:' + event); ready = callback; },
  };
  const electron = { app, dialog: { showErrorBox(title, message) { events.push('dialog:' + message); } } };
  const fakeRequire = name => {
    if (name === 'electron') return electron;
    if (name === 'node:fs') return { mkdirSync() {} };
    if (name === 'node:path') return require(name);
    if (name === './lab/main.cjs') {
      events.push('init');
      if (fail) throw new Error('fixture failure');
      return {};
    }
    throw new Error('unexpected import: ' + name);
  };
  try {
    vm.runInNewContext('(function() {\n' + source + '\n})()', {
      require: fakeRequire,
      process: { platform: 'linux', exit(code) { events.push('exit:' + code); throw exit; } },
      console: { error() { events.push('error'); } },
      events,
    });
  } catch (error) { if (error !== exit) throw error; }
  if (ready) { events.push('ready'); ready(); }
  return events;
}
async function failedLanguageServer(code, headless) {
  const events = [];
  const context = {
    err: { code, message: 'fixture failure' }, headless,
    hasStartedMainApplication: false,
    require: () => ({ openProxyRecovery: message => events.push('recovery:' + message) }),
    electron_1: {
      app: { quit: () => events.push('quit') },
      dialog: { showErrorBox: (title, message) => events.push('dialog:' + message) },
    },
    console: { error: () => events.push('error') },
  };
  await vm.runInNewContext(failureHandler + '\nfailedLanguageServer(err, headless);', context);
  return events;
}
(async () => {
  const conflict = 'AGY_LAB_PROXY_ROUTE_CONFLICT';
  const events = [run(false, false), run(true, false), run(true, true)];
  events.push(await failedLanguageServer(conflict, false), await failedLanguageServer(conflict, true),
    await failedLanguageServer('unrelated', false));
  process.stdout.write(JSON.stringify(events));
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
                    result = subprocess.run(["node", "-e", script, str(main)], check=True, capture_output=True, text=True)
                    self.assertEqual(json.loads(result.stdout), [
                        ["lock", "quit", "exit:0"],
                        ["lock", "init", "start-language-server"],
                        ["lock", "init", "error", "once:ready", "ready", "dialog:fixture failure", "app.exit:1"],
                        ["recovery:fixture failure"],
                        ["error", "quit"],
                        ["dialog:fixture failure", "quit"],
                    ])

            legacy = original.replace("console.error('Startup failed:', msg);", "console.error(msg);")
            main.write_text(legacy, encoding="utf-8")
            patch_main(app)
            patched = main.read_text(encoding="utf-8")
            self.assertNotIn("openProxyRecovery", patched)
            self.assertIn("await electron_1.dialog.showErrorBox('Startup failed', msg);", patched)

    def test_modern_tray_adds_items_and_marks_linux_actions_ready_after_sync(self):
        original = DESKTOP_MAIN_PREFIX + """
// TRAY_BEGIN
    function startTray(initialRunInBackground, traySettingChangedDuringInit) {
        const syncTray = (enabled) => {
            if (enabled) {
                tray_1.createTray({
                    openWindow: () => {},
                });
                // The app menu bar isn't reachable on Windows (hidden title bar), so
                tray_1.insertTrayMenuItem('native');
            }
        };
        if (traySettingChangedDuringInit) syncTray(true);
        if (!traySettingChangedDuringInit) {
            syncTray(initialRunInBackground);
        }
        return syncTray;
    }
// TRAY_END
"""
        activity_tray = original.replace(
            """        if (traySettingChangedDuringInit) syncTray(true);
        if (!traySettingChangedDuringInit) {
            syncTray(initialRunInBackground);
        }""",
            """        const computer_1 = { isComputerTrayActive: () => traySettingChangedDuringInit };
        let computerTrayActive;
        const refreshTray = () => syncTray(initialRunInBackground || computerTrayActive);
        computerTrayActive = (0, computer_1.isComputerTrayActive)();
        refreshTray();""",
        )
        script = """
const fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(process.argv[1], 'utf8').split('// TRAY_BEGIN')[1].split('// TRAY_END')[0];
function run(platform, initial, changedDuringInit, changeAfterInit) {
  const events = [];
  const tray_1 = {
    createTray() { events.push('create'); },
    insertTrayMenuItem(item) { events.push(item); },
  };
  const requireLab = () => ({
    addTrayMenu: insert => insert('lab'),
    linuxDesktopAction: { ready() { events.push('ready'); } },
  });
  const syncTray = vm.runInNewContext(source + '\\nstartTray(initial, changedDuringInit);', {
    process: { platform }, require: requireLab, tray_1, initial, changedDuringInit,
  });
  if (changeAfterInit) syncTray(true);
  return events;
}
const events = process.argv[2] === 'linux'
  ? [run('linux', true, false, false), run('linux', false, false, true), run('linux', false, true, false)]
  : [run('win32', true, false, false), run('darwin', true, false, false)];
console.log(JSON.stringify(events));
"""
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary)
            main = app / "dist" / "main.js"
            main.parent.mkdir()
            for variant, expected in (
                ("linux", [["create", "lab", "native", "ready"], ["ready", "create", "lab", "native"],
                           ["create", "lab", "native", "ready"]]),
                ("other", [["create", "lab", "native"], ["create", "native"]]),
            ):
                for mode, source in (("background", original), ("activity", activity_tray)):
                    with self.subTest(variant=variant, mode=mode):
                        main.write_text(source, encoding="utf-8")
                        patch_main(app, linux_desktop=variant == "linux")
                        result = subprocess.check_output(["node", "-e", script, str(main), variant], text=True)
                        self.assertEqual(json.loads(result), expected)


class LinuxSourceTest(unittest.TestCase):
    OLDER_ASSET = b"official asset from 2.38.0"

    def setUp(self):
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        self.source = Path(contexts.enter_context(tempfile.TemporaryDirectory()))
        (self.source / "antigravity").touch()
        self.archive = self.write("app.asar", b"official archive")
        self.server_header = b"\x7fELF\x02\x01" + bytes(12) + struct.pack("<H", 62)
        self.server = self.write("bin/language_server", self.server_header + b"official server")
        self.unpacked = self.write("app.asar.unpacked/assets/data.bin", b"official asset")
        contexts.enter_context(patch("platform_linux.LINUX_APP_SHA256", {
            "2.39.0": hashlib.sha256(self.archive.read_bytes()).hexdigest(),
        }))
        contexts.enter_context(patch("platform_linux.LINUX_X64_SERVER_SHA256", {
            "2.39.0": hashlib.sha256(self.server.read_bytes()).hexdigest(),
        }))
        tree_prefix = b"assets/data.bin\0"
        contexts.enter_context(patch("platform_linux.LINUX_UNPACKED_TREE_SHA256", {
            "2.38.0": hashlib.sha256(tree_prefix + hashlib.sha256(self.OLDER_ASSET).digest()).hexdigest(),
            "2.39.0": hashlib.sha256(tree_prefix + hashlib.sha256(self.unpacked.read_bytes()).digest()).hexdigest(),
        }))

    def write(self, relative, data):
        path = self.source / "resources" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_accepts_exact_official_inputs(self):
        self.assertEqual(identify_verified_source(self.source), "2.39.0")

    def test_accepts_verified_arm64_inputs(self):
        arm_header = b"\x7fELF\x02\x01" + bytes(12) + struct.pack("<H", 183)
        self.server.write_bytes(arm_header + b"arm64 server")
        with patch("platform_linux.LINUX_ARM64_APP_SHA256", {"2.39.0": hashlib.sha256(self.archive.read_bytes()).hexdigest()}), \
             patch("platform_linux.LINUX_ARM64_SERVER_SHA256", {"2.39.0": hashlib.sha256(self.server.read_bytes()).hexdigest()}):
            self.assertEqual(identify_verified_source(self.source), "2.39.0")

    def test_rejects_changed_asar(self):
        self.archive.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar does not match"):
            identify_verified_source(self.source)

    def test_rejects_changed_language_server(self):
        self.server.write_bytes(self.server_header + b"tampered")
        with self.assertRaisesRegex(RuntimeError, "language_server SHA-256 mismatch") as failed:
            identify_verified_source(self.source)
        self.assertIn("重新下载受支持的原版 Antigravity", str(failed.exception))
        self.assertIn("不要删除用户数据", str(failed.exception))

    def test_rejects_unpacked_tree_from_another_version(self):
        self.unpacked.write_bytes(self.OLDER_ASSET)
        with self.assertRaisesRegex(RuntimeError, r"app\.asar\.unpacked SHA-256 tree mismatch") as failed:
            identify_verified_source(self.source)
        self.assertIn("重新下载受支持的原版 Antigravity", str(failed.exception))
        self.assertIn("不要删除用户数据", str(failed.exception))


class LinuxVersionAndArchiveTest(unittest.TestCase):
    def test_registered_app_versions_are_supported_by_the_shared_elf_patch(self):
        self.assertEqual(set(LINUX_APP_SHA256), {"2.36.0", "2.37.0", "2.38.0", "2.39.0", "2.40.0", "2.41.1"})
        self.assertEqual(set(LINUX_APP_SHA256), set(LINUX_UNPACKED_TREE_SHA256))
        self.assertLessEqual(set(LINUX_APP_SHA256), set(LINUX_X64_SERVER_SHA256))

    @unittest.skipUnless(sys.platform.startswith("linux"), "requires Unix executable modes")
    def test_extracts_electron_executable_modes_without_privileged_bits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "electron.zip"
            with zipfile.ZipFile(archive, "w") as zip_file:
                for name, mode in (("electron", 0o755), ("chrome-sandbox", 0o4755), ("version", 0o644)):
                    member = zipfile.ZipInfo(name)
                    member.create_system = 3
                    member.external_attr = (stat.S_IFREG | mode) << 16
                    zip_file.writestr(member, b"file content")
            output = root / "extract"
            extract_zip_safely(archive, output, preserve_unix_modes=True)
            self.assertEqual(stat.S_IMODE((output / "electron").stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((output / "chrome-sandbox").stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((output / "version").stat().st_mode), 0o644)


if __name__ == "__main__":
    unittest.main()
