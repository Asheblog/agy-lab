import hashlib
import io
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))

import bundle_base  # noqa: E402
import installer_dependencies  # noqa: E402
import release_manifest  # noqa: E402
import update_build  # noqa: E402


def load_swap_helper():
    path = PROJECT_ROOT / "lab" / "updater-swap.py"
    spec = importlib.util.spec_from_file_location("updater_swap", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


swap_helper = load_swap_helper()


class SwapHelperTest(unittest.TestCase):
    def test_atomic_swap_replaces_target_cleans_staging_and_relaunches(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / "Antigravity Lab"
            target.mkdir()
            (target / "version.txt").write_text("0.9.6", encoding="utf-8")

            staging_root = root / ".agy-lab-staging-1"
            staged = staging_root / "Antigravity Lab"
            staged.mkdir(parents=True)
            (staged / "version.txt").write_text("0.10.0", encoding="utf-8")

            backup = root / ".agy-lab-backup-0.9.6"
            result_file = root / "last-result.json"
            relaunched = []

            code = swap_helper.execute_swap(
                {
                    "platform": sys.platform,
                    "pids": [],
                    "target": str(target),
                    "staged": str(staged),
                    "stagingRoot": str(staging_root),
                    "backup": str(backup),
                    "relaunch": str(target),
                    "resultFile": str(result_file),
                    "fromVersion": "0.9.6",
                    "toVersion": "0.10.0",
                },
                relaunch_fn=lambda path, plat: relaunched.append((path, plat)),
            )
            self.assertEqual(code, 0)
            self.assertEqual((target / "version.txt").read_text(encoding="utf-8"), "0.10.0")
            self.assertEqual((backup / "version.txt").read_text(encoding="utf-8"), "0.9.6")
            self.assertFalse(staging_root.exists())
            self.assertEqual(relaunched, [(str(target), sys.platform)])
            result = json.loads(result_file.read_text(encoding="utf-8"))
            self.assertEqual(result["status"], "succeeded")
            self.assertEqual(result["toVersion"], "0.10.0")

    def test_failed_second_rename_rolls_back_to_original_target(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / "Antigravity Lab"
            target.mkdir()
            (target / "version.txt").write_text("0.9.6", encoding="utf-8")

            staging_root = root / ".agy-lab-staging-2"
            staged = staging_root / "Antigravity Lab"
            staged.mkdir(parents=True)
            (staged / "version.txt").write_text("0.10.0", encoding="utf-8")

            backup = root / ".agy-lab-backup-0.9.6"
            result_file = root / "last-result.json"
            real_rename = os.rename
            calls = []

            def failing_second_rename(src, dst):
                calls.append((Path(src), Path(dst)))
                if len(calls) == 2:
                    raise OSError("simulated swap failure")
                return real_rename(src, dst)

            relaunched = []
            with patch.object(swap_helper.os, "rename", side_effect=failing_second_rename):
                code = swap_helper.execute_swap(
                    {
                        "platform": sys.platform,
                        "pids": [],
                        "target": str(target),
                        "staged": str(staged),
                        "stagingRoot": str(staging_root),
                        "backup": str(backup),
                        "relaunch": str(target),
                        "relaunchOnFailure": True,
                        "resultFile": str(result_file),
                        "fromVersion": "0.9.6",
                        "toVersion": "0.10.0",
                    },
                    relaunch_fn=lambda path, plat: relaunched.append(path),
                    rename_timeout=0.05,
                )
            self.assertEqual(code, 1)
            self.assertEqual((target / "version.txt").read_text(encoding="utf-8"), "0.9.6")
            self.assertFalse(backup.exists())
            self.assertEqual(relaunched, [str(target)])
            result = json.loads(result_file.read_text(encoding="utf-8"))
            self.assertEqual(result["status"], "rolled_back")
            self.assertTrue(result["rolledBack"])

    def test_timeout_waiting_for_running_process_preserves_target(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / "Antigravity Lab"
            staging_root = root / ".agy-lab-staging-test"
            staged = staging_root / "Antigravity Lab"
            target.mkdir()
            staged.mkdir(parents=True)
            result_file = root / "last-result.json"
            with patch.object(swap_helper, "pid_running", return_value=True):
                code = swap_helper.execute_swap(
                    {
                        "platform": sys.platform,
                        "pids": [999999],
                        "target": str(target),
                        "staged": str(staged),
                        "stagingRoot": str(staging_root),
                        "backup": str(root / ".agy-lab-backup-test"),
                        "resultFile": str(result_file),
                    },
                    exit_timeout=0.05,
                )
            self.assertEqual(code, 1)
            self.assertTrue(target.exists())
            self.assertTrue(staged.exists())
            result = json.loads(result_file.read_text(encoding="utf-8"))
            self.assertEqual(result["status"], "failed")
            self.assertIn("超时", result["error"])

    def test_interrupted_swap_recovers_original_without_starting_a_new_update(self):
        for replace_done in (False, True):
            with self.subTest(replace_done=replace_done), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                target = root / "Antigravity Lab"
                staging_root = root / ".agy-lab-staging-test"
                staged = staging_root / "Antigravity Lab"
                backup = root / ".agy-lab-backup-test"
                result = root / "last-result.json"
                target.mkdir()
                staged.mkdir(parents=True)
                (target / "version").write_text("old", encoding="utf-8")
                (staged / "version").write_text("new", encoding="utf-8")
                plan = {"target": str(target), "staged": str(staged), "stagingRoot": str(staging_root),
                        "backup": str(backup), "resultFile": str(result)}

                def interrupted_rename(source, destination, **_options):
                    if source != staged or replace_done:
                        source.rename(destination)
                    if source == staged:
                        raise SystemExit(99)

                with patch.object(swap_helper, "rename_with_retry", side_effect=interrupted_rename):
                    with self.assertRaises(SystemExit):
                        swap_helper.execute_swap(plan)
                self.assertFalse(result.exists())
                self.assertEqual((backup / "version").read_text(encoding="utf-8"), "old")

                self.assertEqual(swap_helper.execute_swap(plan, recovery_only=True), 0)
                data = json.loads(result.read_text(encoding="utf-8"))
                self.assertEqual(data["status"], "succeeded" if replace_done else "rolled_back")
                self.assertEqual((target / "version").read_text(encoding="utf-8"), "new" if replace_done else "old")
                self.assertFalse((root / "swap-progress.json").exists())
                self.assertEqual(swap_helper.execute_swap(plan, recovery_only=True), 0)

    @unittest.skipIf(os.name == "nt", "requires directory symlink privileges")
    def test_swap_refuses_to_use_a_symlink_as_the_staging_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / "Antigravity Lab"
            target.mkdir()
            elsewhere = root / "user-data"
            (elsewhere / "Antigravity Lab").mkdir(parents=True)
            staging_root = root / ".agy-lab-staging-test"
            staging_root.symlink_to(elsewhere, target_is_directory=True)
            plan = {"target": str(target), "staged": str(staging_root / "Antigravity Lab"),
                    "stagingRoot": str(staging_root), "backup": str(root / ".agy-lab-backup-test"),
                    "resultFile": str(root / "last-result.json")}
            with self.assertRaises(RuntimeError):
                swap_helper.execute_swap(plan)
            self.assertTrue(target.exists())
            self.assertTrue((elsewhere / "Antigravity Lab").exists())


class BuildPatchesAndCacheTest(unittest.TestCase):
    def test_patch_updater_and_ipc_wire_desktop_updater_and_keep_headless_disabled(self):
        with tempfile.TemporaryDirectory() as temporary:
            app_root = Path(temporary)
            dist = app_root / "dist"
            (dist / "lab").mkdir(parents=True)
            (dist / "updater.js").write_text(
                "function initAutoUpdater(isHeadless, settingsService) {\n}\n"
                "function checkForUpdates(isManual = false) {\n}\n"
                "async function quitAndInstall(isSilent = false) {\n}\n"
                "function getHostUpdateStatus() {\n}\n"
                "function applyHostUpdate() {\n}\n"
                "function headlessQuitAndInstall(downloadedFilePath) {\n}\n",
                encoding="utf-8",
            )
            (dist / "ipcHandlers.js").write_text(
                "    localOnly('updater:apply', async () => {\n"
                "        (0, updater_1.broadcastState)({ type: types_1.UpdateState.Ready });\n"
                "    });\n",
                encoding="utf-8",
            )
            bundle_base.patch_updater(app_root)
            bundle_base.patch_ipc_updater(app_root)
            bundle_base.write_build_info(
                app_root,
                antigravity_version="2.38.0",
                platform_name="darwin",
                arch="arm64",
                electron_version="44.9.1",
                zh=True,
                ssh=False,
                wsl=False,
                google_import=False,
            )
            updater_js = (dist / "updater.js").read_text(encoding="utf-8")
            ipc_js = (dist / "ipcHandlers.js").read_text(encoding="utf-8")
            info = json.loads((dist / "lab" / "build-info.json").read_text(encoding="utf-8"))
            self.assertIn("require('./lab/updater-desktop.cjs').initAutoUpdater", updater_js)
            self.assertIn("require('./lab/updater-desktop.cjs').quitAndInstall", updater_js)
            self.assertIn("does not self-replace in headless mode", updater_js)
            self.assertIn("require('./lab/updater-desktop.cjs').applyUpdate()", ipc_js)
            self.assertEqual(info["antigravityVersion"], "2.38.0")
            self.assertEqual(info["zh"], True)
            self.assertEqual(info["ssh"], False)

    def test_persistent_asar_and_linux_server_caches_are_reused(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            project = root / "project"
            cache = root / "cache"
            project.mkdir()
            (project / "package.json").write_text('{"name":"fixture"}', encoding="utf-8")
            (project / "package-lock.json").write_text('{"lockfileVersion":3}', encoding="utf-8")
            npm_calls = []

            def fake_which(name, path=None):
                return {"node": "/fixture/node", "npm": "/fixture/npm", "npm.cmd": "/fixture/npm.cmd"}.get(name)

            def fake_run(args, *, cwd, env, check):
                npm_calls.append(args)
                target = Path(cwd) / "node_modules" / "@electron" / "asar" / "bin" / "asar.mjs"
                target.parent.mkdir(parents=True)
                target.write_text("// asar", encoding="utf-8")

            env = {"PATH": "/fixture"}
            with patch.object(bundle_base, "PROJECT_ROOT", project), \
                 patch.object(installer_dependencies, "PROJECT_ROOT", project), \
                 patch.object(bundle_base.shutil, "which", fake_which), \
                 patch.object(installer_dependencies.shutil, "which", fake_which), \
                 patch.object(installer_dependencies.subprocess, "run", fake_run):
                installer_dependencies.prepare_asar(env, cache_dir=cache)
                first_path = env["AGY_LAB_ASAR_MJS"]
                installer_dependencies.prepare_asar(env, cache_dir=cache)
            self.assertEqual(len(npm_calls), 1)
            self.assertTrue(Path(first_path).is_file())

            fake_server = root / "language_server-linux-x64"
            fake_server.write_bytes(b"linux-server-fixture")
            digest = hashlib.sha256(b"linux-server-fixture").hexdigest()
            with patch.dict(installer_dependencies.LINUX_X64_SERVER_SHA256, {"2.38.0": digest}, clear=True):
                cached = installer_dependencies.cache_linux_server(fake_server, "2.38.0", cache)
                self.assertEqual(cached, installer_dependencies.cached_linux_server("2.38.0", cache))
                self.assertEqual(cached.read_bytes(), b"linux-server-fixture")


class ReleaseManifestAndUpdateBuildTest(unittest.TestCase):
    def test_release_manifest_indexes_assets_and_supported_versions(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            lite = root / "Antigravity-Lab-Installer-Lite.zip"
            full = root / "Antigravity-Lab-Installer.zip"
            cli = root / "Antigravity-Lab-CLI-Installer.zip"
            with zipfile.ZipFile(cli, "w") as zf:
                zf.writestr("Antigravity-Lab-CLI-Installer/package.json", json.dumps({"version": "0.10.0"}))
            with zipfile.ZipFile(lite, "w") as zf:
                zf.writestr("Antigravity-Lab-Installer/package.json", json.dumps({"version": "0.10.0"}))
                zf.writestr("Antigravity-Lab-Installer/bundled/manifest.json", json.dumps({"ssh_disabled": True}))
            with zipfile.ZipFile(full, "w") as zf:
                zf.writestr("Antigravity-Lab-Installer/package.json", json.dumps({"version": "0.10.0"}))
                zf.writestr("Antigravity-Lab-Installer/bundled/manifest.json", json.dumps({
                    "ssh_server_version": "2.38.0", "ssh_server_arm64_version": "2.38.0",
                }))
            manifest = release_manifest.build_manifest(
                [lite, full, cli],
                lab_version="0.10.0",
                notes="New updater",
                zh_compatible=["2.38.0"],
            )
            self.assertEqual(manifest["labVersion"], "0.10.0")
            # Legacy clients only accept the exact value of cliSupportedVersion, not the version list.
            self.assertEqual(manifest["cliSupportedVersion"], "1.5.16")
            self.assertEqual(manifest["cliSupportedVersions"], list(release_manifest.SUPPORTED_CLI_VERSIONS))
            self.assertEqual(manifest["cliRecommendedVersion"], "1.5.31")
            self.assertEqual(manifest["assets"][cli.name]["sha256"], hashlib.sha256(cli.read_bytes()).hexdigest())
            self.assertEqual(manifest["sshServerVersion"], "2.38.0")
            self.assertEqual(manifest["sshServerArm64Version"], "2.38.0")
            self.assertEqual(manifest["supportedAntigravity"]["win32-arm64"], ["2.39.0", "2.40.0", "2.41.1"])
            self.assertEqual(manifest["supportedAntigravity"]["linux-arm64"], ["2.39.0", "2.40.0", "2.41.1"])
            self.assertEqual(manifest["zhCompatible"], ["2.38.0"])
            self.assertIn("2.38.0", manifest["supportedAntigravity"]["darwin-arm64"])
            self.assertIn("2.39.0", manifest["supportedAntigravity"]["darwin-arm64"])
            for target in ("darwin-arm64", "darwin-x64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64"):
                self.assertIn("2.40.0", manifest["supportedAntigravity"][target])
                self.assertIn("2.41.1", manifest["supportedAntigravity"][target])
            self.assertEqual(
                manifest["assets"][lite.name]["sha256"],
                hashlib.sha256(lite.read_bytes()).hexdigest(),
            )

    def test_update_build_orchestrates_build_and_publishes_staged_output(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "official"
            source.mkdir()
            cache = root / "cache"
            staged = root / "staging" / "Antigravity Lab"
            commands = []

            def fake_run(cmd, *, env=None, capture_output=False, text=False, check=False, **_kwargs):
                commands.append(cmd)
                built = Path(cmd[cmd.index("--output") + 1])
                built.mkdir(parents=True)
                (built / "rebuilt").write_text("ok", encoding="utf-8")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            def fake_publish(built, target):
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(built, target)

            with patch.object(update_build, "source_version", return_value="2.38.0"), \
                 patch.object(update_build, "prepare_dependencies", return_value=(root / "e.zip", root / "sha.txt", {})), \
                 patch.object(update_build, "publish", side_effect=fake_publish), \
                 patch.object(update_build.subprocess, "run", side_effect=fake_run):
                result = update_build.update_build(source, cache, staged, zh=False, ssh=False, json_progress=True)
            self.assertEqual(result["antigravityVersion"], "2.38.0")
            self.assertTrue((staged / "rebuilt").is_file())
            self.assertIn("--no-ssh", commands[0])

    def test_update_build_checks_source_arch_for_old_and_current_updater_calls(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "official"
            source.mkdir()

            def fake_run(cmd, **_kwargs):
                Path(cmd[cmd.index("--output") + 1]).mkdir()
                return subprocess.CompletedProcess(cmd, 0, "", "")

            for host, module in (("win32", "platform_windows"), ("linux", "platform_linux")):
                for source_arch, current_arch, built_arch in (
                    ("arm64", None, "arm64"),
                    ("x64", None, "x64"),
                    ("arm64", "arm64", "arm64"),
                    ("x64", "arm64", "x64"),
                    ("x64", None, "arm64"),
                ):
                    with self.subTest(host=host, source=source_arch, current=current_arch, built=built_arch):
                        expected_arch = current_arch or "x64"
                        source_matches = source_arch == expected_arch
                        matches = source_matches and built_arch == expected_arch
                        staged = root / f"{host}-{source_arch}-{current_arch}-{built_arch}"
                        output = io.StringIO()
                        env = {"AGY_LAB_UPDATE_CURRENT_ARCH": current_arch} if current_arch is not None else {}
                        args = ["update_build.py", "--source", str(source), "--cache-dir", str(root / "cache"),
                                "--output-staged", str(staged), "--no-zh", "--no-powertools", "--no-ssh",
                                "--json-progress"]
                        with patch.object(sys, "platform", host), patch.object(sys, "argv", args), \
                             patch.dict(os.environ, env, clear=True), redirect_stdout(output), \
                             patch.object(update_build, "PROJECT_ROOT", root), \
                             patch.object(update_build, "source_version", return_value="2.39.0"), \
                             patch(f"{module}.detect_source_arch", return_value=source_arch), \
                             patch.object(update_build, "staged_desktop_arch", return_value=built_arch) as staged_arch, \
                             patch.object(update_build, "prepare_dependencies", return_value=(root / "e.zip", root / "sha.txt", {})) as prepare, \
                             patch.object(update_build.subprocess, "run", side_effect=fake_run):
                            if matches:
                                update_build.main()
                            else:
                                with self.assertRaises(SystemExit) as failure:
                                    update_build.main()
                                self.assertEqual(failure.exception.code, 1)
                            self.assertEqual(prepare.call_count, int(source_matches))
                            self.assertEqual(staged_arch.call_count, int(source_matches))
                        last = json.loads(output.getvalue().splitlines()[-1])
                        self.assertEqual(staged.is_dir(), matches)
                        if matches:
                            self.assertEqual(last["arch"], source_arch)
                        else:
                            self.assertEqual(last["stage"], "error")
                            self.assertIn("架构不一致", last["message"])

    def test_windows_update_preserves_wsl_helpers_independently_of_ssh(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "official"
            lab = root / "bundle" / "lab"
            source.mkdir()
            lab.mkdir(parents=True)
            for name in bundle_base.WSL_HELPER_FILES:
                (lab / name).touch()
            server = root / "language_server-linux-x64"
            commands = []

            def fake_run(cmd, **_kwargs):
                commands.append(cmd)
                Path(cmd[cmd.index("--output") + 1]).mkdir()
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with patch.object(update_build.sys, "platform", "win32"), \
                 patch.object(update_build, "PROJECT_ROOT", lab.parent), \
                 patch.object(update_build, "source_version", return_value="2.38.0"), \
                 patch.object(update_build, "native_architecture", return_value="x64"), \
                 patch.object(update_build, "resolve_linux_server", side_effect=lambda _v, _r, _c, arch="x64": server if arch == "x64" else None) as resolve_server, \
                 patch.object(update_build, "prepare_dependencies", return_value=(root / "e.zip", root / "sha.txt", {})), \
                 patch.object(update_build.subprocess, "run", side_effect=fake_run):
                wsl_only = update_build.update_build(source, root / "cache", root / "wsl", ssh=False, wsl=True)
                ssh_only = update_build.update_build(source, root / "cache", root / "ssh", ssh=True, wsl=False)
                (lab / bundle_base.WSL_HELPER_FILES[0]).unlink()
                with self.assertRaisesRegex(RuntimeError, "未内置 WSL 助手"):
                    update_build.update_build(source, root / "cache", root / "missing", ssh=False, wsl=True)

            self.assertEqual(resolve_server.call_count, 4)
            for command in commands:
                self.assertEqual(command[command.index("--linux-server") + 1], str(server))
            self.assertIn("--no-ssh", commands[0])
            self.assertNotIn("--no-wsl-helpers", commands[0])
            self.assertNotIn("--no-ssh", commands[1])
            self.assertIn("--no-wsl-helpers", commands[1])
            self.assertEqual((wsl_only["ssh"], wsl_only["wsl"]), (False, True))
            self.assertEqual((ssh_only["ssh"], ssh_only["wsl"]), (True, False))
            self.assertTrue((root / "wsl").is_dir())
            self.assertFalse((root / "missing").exists())

    def test_emulated_windows_wsl_update_builds_with_the_native_companion(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            lab = root / "bundle" / "lab"
            lab.mkdir(parents=True)
            for name in bundle_base.WSL_HELPER_FILES:
                (lab / name).touch()
            servers = {arch: root / f"language_server-linux-{arch}" for arch in ("x64", "arm64")}

            def fake_run(cmd, **_kwargs):
                Path(cmd[cmd.index("--output") + 1]).mkdir()
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with patch.object(update_build.sys, "platform", "win32"), \
                 patch.object(update_build, "PROJECT_ROOT", lab.parent), \
                 patch.object(update_build, "source_version", return_value="2.39.0"), \
                 patch("platform_windows.detect_source_arch", return_value="x64"), \
                 patch.object(update_build, "native_architecture", return_value="arm64") as native_arch, \
                 patch.object(update_build, "resolve_linux_server", side_effect=lambda _v, _r, _c, arch: servers.get(arch)), \
                 patch.object(update_build, "prepare_dependencies", return_value=(root / "e.zip", root / "sha.txt", {})), \
                 patch.object(update_build.subprocess, "run", side_effect=fake_run) as build:
                info = update_build.update_build(root / "official", root / "cache", root / "wsl",
                                                 ssh=False, wsl=True, preferred_wsl_arch="arm64")
                native_arch.assert_not_called()
                command = build.call_args.args[0]
                self.assertEqual(info["arch"], "x64")
                self.assertTrue(info["wsl"])
                self.assertEqual(command[command.index("--linux-server") + 1], str(servers["x64"]))
                self.assertEqual(command[command.index("--linux-server-arm64") + 1], str(servers["arm64"]))
                del servers["arm64"]
                with self.assertRaisesRegex(RuntimeError, "Linux arm64"):
                    update_build.update_build(root / "official", root / "cache", root / "missing",
                                              ssh=True)
                native_arch.assert_called_once_with("Windows")
                build.assert_called_once()

    def test_windows_arm64_ssh_only_update_accepts_x64_server(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "official"
            source.mkdir()
            x64_server = root / "language_server-linux-x64"
            commands = []

            def fake_run(cmd, **_kwargs):
                commands.append(cmd)
                Path(cmd[cmd.index("--output") + 1]).mkdir()
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with patch.object(update_build.sys, "platform", "win32"), \
                 patch.object(update_build, "source_version", return_value="2.39.0"), \
                 patch("platform_windows.detect_source_arch", return_value="arm64"), \
                 patch.object(update_build, "native_architecture", return_value="arm64"), \
                 patch.object(update_build, "resolve_linux_server", side_effect=lambda _v, _r, _c, arch="x64": x64_server if arch == "x64" else None), \
                 patch.object(update_build, "prepare_dependencies", return_value=(root / "e.zip", root / "sha.txt", {})), \
                 patch.object(update_build.subprocess, "run", side_effect=fake_run):
                result = update_build.update_build(source, root / "cache", root / "ssh-arm64", ssh=True, wsl=False)
                with self.assertRaisesRegex(RuntimeError, "Linux arm64"):
                    update_build.update_build(source, root / "cache", root / "wsl-arm64", ssh=False, wsl=True)

            self.assertEqual(commands[0][commands[0].index("--linux-server") + 1], str(x64_server))
            self.assertIn("--no-wsl-helpers", commands[0])
            self.assertEqual((result["ssh"], result["wsl"]), (True, False))

    def test_update_build_surfaces_real_stderr_from_failed_build_app(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "official"
            source.mkdir()

            def failing_run(cmd, *, env=None, capture_output=False, text=False, check=False, **_kwargs):
                return subprocess.CompletedProcess(
                    cmd, 1, "", "Error: Renderer is not compatible with the Chinese UI: missing_key\n",
                )

            with patch.object(update_build, "source_version", return_value="2.38.0"), \
                 patch.object(update_build, "prepare_dependencies", return_value=(root / "e.zip", root / "sha.txt", {})), \
                 patch.object(update_build.subprocess, "run", side_effect=failing_run):
                with self.assertRaisesRegex(RuntimeError, "Renderer is not compatible with the Chinese UI"):
                    update_build.update_build(source, root / "cache", root / "staged", zh=False, ssh=False)


class CliInPlaceUpdateTest(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "POSIX fixture")
    def test_install_cli_update_dir_updates_portable_and_standard_installs(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "official-agy"
            source.write_text("#!/bin/sh\nprintf '1.5.16\\n'\n", encoding="utf-8")
            source.chmod(0o755)
            portable_dir = root / "portable"
            subprocess.run(
                [sys.executable, str(PROJECT_ROOT / "scripts" / "install_cli.py"),
                 "--source", str(source), "--output", str(portable_dir)],
                check=True, capture_output=True,
            )
            (portable_dir / "keep.txt").write_text("user-data", encoding="utf-8")
            before = json.loads((portable_dir / "install.json").read_text(encoding="utf-8"))
            self.assertTrue(before["portable"])
            self.assertTrue(before.get("labVersion"))

            subprocess.run(
                [sys.executable, str(PROJECT_ROOT / "scripts" / "install_cli.py"),
                 "--source", str(source), "--update-dir", str(portable_dir)],
                check=True, capture_output=True,
            )
            self.assertEqual((portable_dir / "keep.txt").read_text(encoding="utf-8"), "user-data")
            after = json.loads((portable_dir / "install.json").read_text(encoding="utf-8"))
            self.assertEqual(after["labVersion"], before["labVersion"])


if __name__ == "__main__":
    unittest.main()
