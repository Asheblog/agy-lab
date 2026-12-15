#!/usr/bin/env python3
"""Shared steps for building the isolated AGY Lab app."""

import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import zipfile
from pathlib import Path

from bundle_binary import sha256_file


PROJECT_ROOT = Path(__file__).resolve().parent.parent
INSTALLER_OAUTH_CONFIG = Path("build/source/google-oauth-client.json")
DEFAULT_CHECKSUMS = PROJECT_ROOT / "build" / "source" / "electron-44.9.1-SHASUMS256.txt"
ANTIGRAVITY_2360_ASAR_SHA256 = "d2bc25eab00f2ff6f14395e45f13347eef605af5a63f28db7edbfd2ab42a7571"
ANTIGRAVITY_2370_ASAR_SHA256 = "7781b2aa00300902a2a3e2e5f6722eedc32216c290f426b47b767c7ce8c08e5f"
ANTIGRAVITY_2380_ASAR_SHA256 = "2c503f76478789fdb3eb6d50fbcaa679ce3ad953fe7ac2c08a93d368981ef192"
ANTIGRAVITY_2390_ASAR_SHA256 = "5648860bfb7c4ed5fca02c94a1f5bc3b373efd906c9b91f11eeab5b605610677"
ANTIGRAVITY_2400_ASAR_SHA256 = "2b9919d7afadf9209fecbdff9ec967cd601a68fc562a14521ad866a99270e396"
ANTIGRAVITY_2411_ASAR_SHA256 = "e9b27e4583b0809d7a9b209b09553bb65b31beb0e8b9ebc1857ca0a85fe1f123"
ANTIGRAVITY_UNPACKED_TREE_SHA256 = "6e7ec1d5d3ec795c1690199398b7f8f54527939fe96966de786fc54628f88ecb"
ANTIGRAVITY_2390_UNPACKED_TREE_SHA256 = "0c0da4f744eac2a9fa844fd0515382d325f276d5186c4e12b243de85f6b9df89"
# Visible name only: the profile, keychain entries and URL scheme keep the "AGY Lab" identity.
DISPLAY_NAME = "Antigravity Lab"
BUNDLE_ID = "com.local.agy-lab"
# Google's success page falls back to antigravity://oauth-success for unknown apps
# (including agy-lab); antigravity-cli keeps the page open without starting the original app.
AUTH_SUCCESS_APP = "antigravity-cli"
OFFICIAL_REQUIREMENT = (
    '=identifier "com.google.antigravity" and anchor apple generic '
    'and certificate 1[field.1.2.840.113635.100.6.2.6] '
    'and certificate leaf[field.1.2.840.113635.100.6.1.13] '
    'and certificate leaf[subject.OU] = EQHXZ8M8AV'
)
WSL_HELPER_FILES = ("wsl-nat.cjs", "wsl-http-peer.py", "wsl-history.py", "wsl-mcp.py")
# Same pattern as install_cli.REQUIRE; the CLI installer ships without this module.
REQUIRE = re.compile(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""")
# Written by later build steps when bundling optional servers or build metadata.
GENERATED_LAB_FILES = ("linux-server.json", "build-info.json")
TEAM_BOUND_ENTITLEMENTS = {
    "application-identifier",
    "com.apple.application-identifier",
    "com.apple.developer.team-identifier",
    "com.apple.security.application-groups",
    "keychain-access-groups",
}


def run(*args):
    subprocess.run([str(value) for value in args], check=True)


def tree_sha256(root):
    digest = hashlib.sha256()
    files = sorted(
        (path for path in root.rglob("*") if path.is_file()),
        key=lambda path: [part.lower() for part in path.relative_to(root).parts],
    )
    for path in files:
        digest.update(path.relative_to(root).as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def extract_zip_safely(archive, destination, *, preserve_unix_modes=False):
    destination = destination.resolve()
    with zipfile.ZipFile(archive) as zip_file:
        for member in zip_file.infolist():
            target = (destination / member.filename).resolve()
            if not target.is_relative_to(destination):
                raise RuntimeError(f"Electron archive contains an unsafe path: {member.filename!r}")
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zip_file.open(member) as source, target.open("wb") as output:
                shutil.copyfileobj(source, output)
            if preserve_unix_modes and member.create_system == 3:
                target.chmod((member.external_attr >> 16) & 0o777)


def verified_electron_archive(archive, checksums):
    matches = []
    for line in checksums.read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if len(fields) == 2 and fields[1].lstrip("*") == archive.name:
            matches.append(fields[0])
    if len(matches) != 1:
        raise RuntimeError("Electron checksum manifest has no unique entry for the archive")
    if sha256_file(archive) != matches[0].lower():
        raise RuntimeError("Electron archive checksum does not match the official manifest")


def assert_ui_exclusive(zh, powertools):
    if zh and powertools:
        raise RuntimeError("不能同时启用中文界面（--zh）和 Agy Powertools（--powertools），请二选一。")


def find_node():
    # Use shutil.which so Windows .cmd/.bat shims and prepended portable Node directories resolve reliably.
    node = shutil.which("node")
    if not node:
        raise RuntimeError("需要 Node.js 才能打包界面资源，请先安装 Node.js 或通过安装脚本运行。")
    return node


def bundle_chinese(project, renderer_source, scratch, app_root, *, server):
    renderer = scratch / "renderer-main.js"
    renderer.write_text(renderer_source, encoding="utf-8")
    output = app_root / "dist" / "lab" / "zh-runtime.js"
    args = [find_node(), PROJECT_ROOT / "scripts" / "zh_bundle.mjs", project, renderer, output]
    if "chrome.i18n.getMessage(" in renderer_source:
        from renderer_patch import read_renderer_catalog
        catalog = scratch / "renderer-en.json"
        catalog.write_bytes(read_renderer_catalog(server))
        args.append(catalog)
    run(*args)
    if not output.is_file():
        raise RuntimeError(f"中文界面打包未生成预期产物：{output}")


def bundle_powertools(project, renderer_source, scratch, app_root):
    renderer = scratch / "renderer-main.js"
    renderer.write_text(renderer_source, encoding="utf-8")
    output_dir = app_root / "dist" / "lab" / "powertools"
    run(find_node(), PROJECT_ROOT / "scripts" / "powertools_bundle.mjs", project, renderer, output_dir)
    if not (output_dir / "declared-names.json").is_file():
        raise RuntimeError(f"Agy Powertools 打包未生成预期产物：{output_dir / 'declared-names.json'}")


LAB_PRELOAD_MARKER = "// AGY Lab native UI IPC bridge (top-level loopback Hub only)."
LAB_PRELOAD_SNIPPET = f"""
{LAB_PRELOAD_MARKER}
(() => {{
    const {{ contextBridge, ipcRenderer }} = require('electron');
    if (typeof window === 'undefined' || window !== window.top) return;
    const isLoopbackHttps = () => ['http:', 'https:'].includes(location.protocol)
        && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
    const COMMANDS = new Set([
        'google-accounts', 'google-switch', 'google-add', 'google-backup-preview',
        'google-backup-import', 'google-remove', 'storage-warning',
        'siwc-accounts', 'siwc-add', 'siwc-signin', 'siwc-activate', 'siwc-remove',
        'siwc-cancel-signin', 'siwc-quota', 'siwc-quota-authorize', 'siwc-quota-disconnect', 'siwc-set-codex-bridge', 'siwc-open-usage',
        'list', 'discover', 'save-discovered', 'test', 'remove', 'gemini-external-models',
        'set-context', 'set-orchestrator-context', 'set-efforts', 'set-wire-api', 'set-orchestrator-only', 'set-image-support',
        'set-subscription-speed', 'history-mode', 'set-history-mode',
        'proxy-state', 'set-proxy', 'refresh-proxy',
        'mcp-sync-mode', 'set-mcp-sync-mode', 'mcp-import-preview', 'mcp-import-apply',
        'open-lab-config-dir', 'show-cloud-inventory', 'export-errors', 'check-for-updates',
    ]);
    const EVENTS = new Set(['google-renewal-changed', 'siwc-quota-changed', 'open-panel']);
    contextBridge.exposeInMainWorld('__agyLabBridge', {{
        invoke(command, ...args) {{
            if (!isLoopbackHttps() || !COMMANDS.has(command)) {{
                return Promise.reject(new Error('此操作仅限 AGY Lab 本地主窗口。'));
            }}
            return ipcRenderer.invoke('agy-lab:' + command, ...args);
        }},
        on(eventName, listener) {{
            if (!isLoopbackHttps() || !EVENTS.has(eventName) || typeof listener !== 'function') {{
                return () => {{}};
            }}
            const channel = 'agy-lab:' + eventName;
            const wrapped = (_event, payload) => listener(payload);
            ipcRenderer.on(channel, wrapped);
            return () => ipcRenderer.removeListener(channel, wrapped);
        }},
    }});
}})();
"""


def patch_preload_lab(app_root):
    path = app_root / "dist" / "preload.js"

    def transform(source):
        if LAB_PRELOAD_MARKER in source:
            return source
        return source.rstrip() + "\n" + LAB_PRELOAD_SNIPPET

    update_file(path, transform)


POWERTOOLS_PRELOAD_MARKER = "// AGY Lab Powertools IPC bridge (no CDP port)."
POWERTOOLS_PRELOAD_SNIPPET = f"""
{POWERTOOLS_PRELOAD_MARKER}
(() => {{
    const {{ contextBridge, ipcRenderer }} = require('electron');
    if (typeof window === 'undefined' || window !== window.top) return;
    const isLoopbackHttps = () => ['http:', 'https:'].includes(location.protocol)
        && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
    contextBridge.exposeInMainWorld('__agyPowertoolsHost', (payload) => {{
        if (typeof payload === 'string' && isLoopbackHttps()) {{
            ipcRenderer.send('agy-lab:powertools-host', payload);
        }}
    }});
    contextBridge.exposeInMainWorld('__agyPowertoolsPasteHost', (payload) => {{
        if (typeof payload === 'string' && isLoopbackHttps()) {{
            ipcRenderer.send('agy-lab:powertools-paste-host', payload);
        }}
    }});
}})();
"""


def patch_preload_powertools(app_root):
    path = app_root / "dist" / "preload.js"

    def transform(source):
        if POWERTOOLS_PRELOAD_MARKER in source:
            return source
        return source.rstrip() + "\n" + POWERTOOLS_PRELOAD_SNIPPET

    update_file(path, transform)


def find_asar(search_path=None, environment=None):
    env = environment if environment is not None else os.environ
    override = env.get("AGY_LAB_ASAR_MJS")
    if override and Path(override).is_file():
        node = shutil.which("node", path=search_path)
        if node:
            return [node, str(Path(override))]
    local_mjs = PROJECT_ROOT / "node_modules" / "@electron" / "asar" / "bin" / "asar.mjs"
    if local_mjs.is_file():
        node = shutil.which("node", path=search_path)
        if node:
            return [node, str(local_mjs)]
    local_bin = PROJECT_ROOT / "node_modules" / ".bin" / "asar"
    if local_bin.is_file():
        return [str(local_bin)]
    executable = shutil.which("asar", path=search_path)
    if executable:
        return [executable]
    raise RuntimeError(
        "The @electron/asar command is required to build the app. "
        "Run 'npm install' or install '@electron/asar' globally."
    )


def replace_once(text, expected, replacement, description):
    count = text.count(expected)
    if count != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {count}")
    return text.replace(expected, replacement, 1)


def replace_variant(text, variants, description):
    """Apply the one (expected, replacement) pair whose anchor this runtime version has."""
    present = [variant for variant in variants if variant[0] in text]
    if len(present) != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {len(present)} variants")
    return replace_once(text, *present[0], description)


def update_file(path, transform):
    original = path.read_text(encoding="utf-8")
    path.write_text(transform(original), encoding="utf-8")


def patch_main(app_root, *, linux_desktop=False):
    path = app_root / "dist" / "main.js"
    bootstrap = '''"use strict";
{
    const app = require("electron").app;
    if (process.platform === "win32") app.setAppUserModelId("com.local.agy-lab");
    const path = require("node:path");
    const fs = require("node:fs");
    const profile = path.join(app.getPath("appData"), "AGY Lab");
    const session = path.join(profile, "Session Data");
    const logs = path.join(profile, "logs");
    for (const dir of [profile, session, logs]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    app.setName("AGY Lab");
    app.setPath("userData", profile);
    app.setPath("sessionData", session);
    app.setPath("logs", logs);
}
'''
    def transform(source):
        source = replace_once(source, '"use strict";\n', bootstrap, "main strict directive")
        lock_guard = '''if (!gotTheLock) {
    electron_1.app.quit();
    process.exit(0);
}'''
        source = replace_once(
            source,
            lock_guard,
            lock_guard + '''
try {
    require("./lab/main.cjs");
} catch (error) {
    console.error('[agy-lab] startup failed:', error);
    electron_1.app.once('ready', () => {
        try {
            electron_1.dialog.showErrorBox('AGY Lab 无法启动', error.message);
        } finally {
            electron_1.app.exit(1);
        }
    });
    return;
}''',
            "Lab initialization after single-instance lock",
        )
        source = replace_once(
            source,
            "        await (0, ideInstall_1.maybeShowIdeInstallWizard)(storageManager);",
            "        // The independent copy has no IDE data migration.",
            "IDE migration wizard",
        )
        source = replace_once(
            source,
            "const PROTOCOL = (0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName());",
            "const PROTOCOL = 'agy-lab';",
            "protocol selection",
        )
        startup_failure = "        const msg = err.message;\n        if (HEADLESS) {\n            console.error('Startup failed:', msg);"
        # Older hosts can still recover through HTTPS_PROXY and the original startup prompt.
        if source.count(startup_failure) == 1:
            source = source.replace(startup_failure, """        if (!HEADLESS && err.code === 'AGY_LAB_PROXY_ROUTE_CONFLICT') {
            hasStartedMainApplication = true;
            await require('./lab/main.cjs').openProxyRecovery(err.message);
            return;
        }
""" + startup_failure, 1)
        tray_setup = """        if (process.platform === "win32") require('./lab/main.cjs').addTrayMenu(tray_1.insertTrayMenuItem);"""
        if linux_desktop:
            tray_setup = """        const lab = require('./lab/main.cjs');
        lab.addTrayMenu(tray_1.insertTrayMenuItem);
        lab.linuxDesktopAction.ready();"""
            source = replace_once(
                source,
                """if (!electron_1.app.isDefaultProtocolClient(PROTOCOL, ...protocolClientArgs)) {
    electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);
}""",
                """if (!HEADLESS) require('./lab/main.cjs').registerLinuxDesktop();""",
                "Linux protocol registration",
            )
            anchor = '    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`));'
            source = replace_once(
                source,
                anchor,
                anchor + "\n    if (!url && !HEADLESS && require('./lab/main.cjs').linuxDesktopAction.handle(commandLine)) return;",
                "Linux second-instance arguments",
            )
        tray_call = "require('./lab/main.cjs').addTrayMenu(tray_1.insertTrayMenuItem);"
        if not linux_desktop:
            tray_call = 'if (process.platform === "win32") ' + tray_call
        tray_comment = "// The app menu bar isn't reachable on Windows (hidden title bar), so"
        dynamic_tray = f"                }});\n                {tray_comment}"
        if linux_desktop and dynamic_tray in source:
            # 2.41 also refreshes the tray on computer activity. Only the initial
            # refresh marks startup complete, even when the tray stays hidden.
            initial_syncs = (
                "        if (!traySettingChangedDuringInit) {\n            syncTray(initialRunInBackground);\n        }",
                "        computerTrayActive = (0, computer_1.isComputerTrayActive)();\n        refreshTray();",
            )
            source = replace_variant(
                source, [(sync, sync + "\n        require('./lab/main.cjs').linuxDesktopAction.ready();")
                         for sync in initial_syncs],
                "Linux desktop action readiness after tray initialization",
            )
        return replace_variant(source, (
            (f"        }});\n        {tray_comment}", f"        }});\n{tray_setup}\n        {tray_comment}"),
            (dynamic_tray, f"                }});\n                {tray_call}\n                {tray_comment}"),
        ), "tray insertion point")

    update_file(path, transform)


def patch_paths(app_root):
    path = app_root / "dist" / "paths.js"

    def transform(source):
        source = replace_once(
            source,
            """function getAppDataDirName() {
    if (!electron_1.app.isPackaged) {
        return 'antigravity-dev';
    }
    return electron_1.app.getName().toLowerCase().replace(/\\s+/g, '');
}""",
            "function getAppDataDirName() {\n    return 'agy-lab';\n}",
            "application data directory",
        )
        source = replace_once(
            source,
            "return path_1.default.join(os_1.default.homedir(), '.gemini', getAppDataDirName());",
            "return path_1.default.join(electron_1.app.getPath('userData'), 'gemini', getAppDataDirName());",
            "application data path",
        )
        return replace_once(
            source,
            "return path_1.default.join(os_1.default.homedir(), '.gemini', 'config', 'config.json');",
            "return path_1.default.join(electron_1.app.getPath('userData'), 'gemini', 'config', 'config.json');",
            "settings path",
        )

    update_file(path, transform)


def patch_language_server(app_root, *, wsl_nat=False):
    path = app_root / "dist" / "languageServer.js"
    wsl_options = ", { hostBridgeUrl }" if wsl_nat else ""

    def transform(source):
        source = replace_once(
            source,
            "            '--enable_sidecars',",
            """            '--gemini_dir',
            labWsl ? labWsl.geminiDir : require("path").join(require("electron").app.getPath("userData"), "gemini"),
            '--config_dir',
            'config',
            '--enable_sidecars',""",
            "language-server argument list",
        )
        lab_startup = f"""
    const labCloudEndpoint = await require('./lab/cloud-desktop.cjs').cloudEndpoint(lsDefaults_1.LS_CLOUD_CODE_ENDPOINT);
    const labWsl = wsl ? await require('./lab/wsl.cjs').prepareServer(wsl.distro, labCloudEndpoint, lsDefaults_1.LS_CLOUD_CODE_ENDPOINT{wsl_options}) : null;
    const labLaunchEnv = wsl ? null : {{ ...process.env, ...loginShellEnv }};
    if (labLaunchEnv) {{
        const labProxy = require('./lab/proxy-desktop.cjs');
        const descriptor = await labProxy.languageServerProxyEnv({{ env: labLaunchEnv, cloudEndpoint: labCloudEndpoint, trackMainServer: true }});
        labProxy.applyEnv(labLaunchEnv, descriptor);
        Object.assign(labLaunchEnv, require('./lab/cloud-desktop.cjs').geminiEnvironment(labCloudEndpoint));
    }}"""
        startup_anchors = (
            "    const loginShellEnv = await shellEnvReads.take();",
            # 2.38.0 reads the login shell and the WSL server environment together.
            "            : Promise.resolve(''),\n    ]);",
        )
        source = replace_variant(
            source,
            [(anchor, anchor + lab_startup) for anchor in startup_anchors],
            "language-server startup",
        )
        source = replace_once(
            source,
            "            '--enable_sidecars',\n        ];",
            """            '--enable_sidecars',
        ];
        const labCloudFlag = args.indexOf('--cloud_code_endpoint');
        if (labCloudFlag < 0) throw new Error('Language server arguments have no Cloud Code endpoint');
        args[labCloudFlag + 1] = labWsl ? labWsl.cloudEndpoint : labCloudEndpoint;""",
            "language-server cloud endpoint",
        )
        source = replace_once(
            source,
            "        const env = { ...process.env, ...loginShellEnv };",
            f"""        const env = labLaunchEnv ?? {{ ...process.env, ...loginShellEnv }};
        env['ANTIGRAVITY_AUTH_SUCCESS_APP'] = '{AUTH_SUCCESS_APP}';""",
            "language-server environment",
        )
        source = replace_once(
            source,
            "            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);",
            """            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);
            require('./lab/wsl.cjs').forwardEnv(env);""",
            "WSL environment forwarding",
        )
        source = patch_wsl_auth_app(source)
        if wsl_nat:
            source = patch_wsl_language_server_lifetime(source)
        return replace_once(
            source,
            "        const isSelfRestart = code === LS_RESTART_EXIT_CODE && !signal;",
            "        const isSelfRestart = (code === LS_RESTART_EXIT_CODE && !signal) || await require('./lab/ls-restart.cjs').beforeRestart();",
            "language-server restart request",
        )

    update_file(path, transform)


def patch_wsl_auth_app(source):
    # Select the no-deep-link success page after any distro exports, without relying on WSLENV.
    wsl_exec = 'ANTIGRAVITY_VSCODE_HOST=1 exec "${wsl.binaryPath}" "$@"'
    expected = 2 if "WSL_ENV_EXPORTS_VAR" in source else 1
    count = source.count(wsl_exec)
    if count != expected:
        raise RuntimeError(f"Unsupported runtime: expected {expected} WSL language-server exec hooks, found {count}")
    return source.replace(wsl_exec, f"ANTIGRAVITY_AUTH_SUCCESS_APP={AUTH_SUCCESS_APP} " + wsl_exec)


def patch_wsl_language_server_lifetime(source):
    source = replace_once(
        source,
        "        throw new Error('Language server startup aborted during shutdown');",
        "        labWsl?.close?.();\n        throw new Error('Language server startup aborted during shutdown');",
        "WSL relay shutdown during startup",
    )
    source = replace_once(
        source,
        '            args.push(`--host_bridge_url=${hostBridgeUrl}`,',
        '            args.push(`--host_bridge_url=${labWsl?.hostBridgeUrl ?? hostBridgeUrl}`,',
        "WSL host bridge endpoint",
    )
    source = replace_once(
        source,
        """                resolved = true;
                reject(new Error(`Timeout: language server did not report its port""",
        """                resolved = true;
                if (labWsl?.close) proc.stdin?.end();
                reject(new Error(`Timeout: language server did not report its port""",
        "WSL relay startup timeout",
    )
    source = replace_once(
        source,
        """        const proc = _lsProcess;
        const exitPromise""",
        """        const proc = _lsProcess;
        if (labWsl?.close) {
            proc.once('error', (error) => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timer);
                rl.close();
                if (_lsProcess === proc) clearLsProcess();
                reject(error);
            });
        }
        const exitPromise""",
        "WSL relay process startup failure",
    )
    source = replace_once(
        source,
        """            proc.on('exit', (code, signal) => {
                if (_lsProcess === proc) {""",
        """            proc.on('exit', (code, signal) => {
                labWsl?.close?.();
                if (_lsProcess === proc) {""",
        "WSL relay process exit",
    )
    return replace_once(
        source,
        """        });
    });
}
/** Sets whether the termination was intentional""",
        """        });
        labWsl?.onDisconnect?.(() => proc.stdin?.end());
    }).catch((error) => {
        labWsl?.close?.();
        throw error;
    });
}
/** Sets whether the termination was intentional""",
        "WSL relay startup cleanup",
    )


def patch_error_backend(app_root):
    path = app_root / "dist" / "authBootstrap.js"

    def transform(source):
        anchor = "        _activeLsCsrfToken = params.csrfToken;\n    }\n}"
        return replace_once(
            source, anchor,
            "        _activeLsCsrfToken = params.csrfToken;\n    }\n"
            "    require('./lab/error-backends.cjs').setLocalErrorBackend(_activeLsPort, _activeLsCsrfToken, constants_1.WINDOW_ORIGIN);\n}",
            "language server error monitoring lifecycle",
        )

    update_file(path, transform)


def patch_wsl(app_root):
    path = app_root / "dist" / "wsl.js"

    def transform(source):
        source = replace_once(
            source,
            "    return `$HOME/.antigravity-server/bin/${version}`;",
            "    return `$HOME/.agy-lab-server/bin/${version}`;",
            "WSL server install directory",
        )
        source = replace_once(
            source,
            "    return process.platform === 'win32' && fs.existsSync(exports.WSL_EXE);",
            "    return process.platform === 'win32' && fs.existsSync(exports.WSL_EXE)\n"
            "        && require('./lab/wsl.cjs').hasBundledServer();",
            "WSL server availability",
        )
        # Keep the native checksum check and atomic move, using the selected bundle's digest.
        source = replace_once(
            source,
            "async function installServerBinary(distro, version, data) {",
            "async function installServerBinary(distro, version, data, sha256) {",
            "WSL binary install function",
        )
        source = replace_once(source, "    const sha256 = crypto.hash('sha256', data, 'hex');\n", "", "WSL checksum source")
        source = replace_once(source, 'const crypto = __importStar(require("crypto"));\n', "", "WSL checksum import")
        find = (
            r"    if \(!\(await isServerInstalled\(distro, (?P<version>validatedVersion|version)\)\)\) \{\n"
            r"        onStatus\?\.\('Downloading the Antigravity binary\\u2026'\);\n"
            r"        const data = await resolveServerBinarySource\((?P=version), isInsiders(?:, fetchImpl)?\);\n"
            r"        onStatus\?\.\(`Installing into \$\{distro\}\\u2026`\);\n"
            r"        await installServerBinary\(distro, (?P=version), data\);\n"
            r"    \}\n"
            r"    return serverBinaryPath\((?P=version)\);"
        )
        replacement = (
            "    const { path: serverPath, sha256, installVersion } = await require('./lab/wsl.cjs')\n"
            r"        .resolveDistroServer(distro, \g<version>, execWsl);" "\n"
            "    if (!(await isServerInstalled(distro, installVersion))) {\n"
            r"        onStatus?.(`Installing into ${distro}\\u2026`);" "\n"
            "        await installServerBinary(distro, installVersion, await fs.promises.readFile(serverPath), sha256);\n"
            "    }\n"
            "    return serverBinaryPath(installVersion);"
        )
        source, count = re.subn(find, replacement, source)
        if count != 1:
            raise RuntimeError(f"Unsupported runtime: expected one WSL server provisioning hook, found {count}")
        source, count = re.subn(
            r"/\*\*\n \* Returns the Linux LS binary[^\n]*\n[^\n]*\n \*/\n"
            r"async function resolveServerBinarySource\([^\n]*\) \{\n[\s\S]*?\n\}\n",
            "", source,
        )
        if count != 1:
            raise RuntimeError(f"Unsupported runtime: expected one WSL binary download function, found {count}")
        source = replace_once(source, "exports.resolveServerBinarySource = resolveServerBinarySource;\n", "", "WSL binary download export")
        return source

    update_file(path, transform)


def patch_menu(app_root):
    path = app_root / "dist" / "menu.js"

    def transform(source):
        start = '    // Add "Check for Updates" to the application menu on macOS.\n'
        end = '    // Adds Docs to the Help menu.\n'
        if source.count(start) != 1 or source.count(end) != 1:
            raise RuntimeError("Unsupported runtime: updater menu is unrecognized")
        before, remainder = source.split(start, 1)
        _, after = remainder.split(end, 1)
        source = before + end + after
        marker = "    electron_1.Menu.setApplicationMenu(menu);"
        if source.count(marker) != 2:
            raise RuntimeError("Unsupported runtime: expected two application menu hooks")
        return source.replace(
            marker,
            "    require('./lab/main.cjs').addModelMenu(menu);\n" + marker,
        )

    update_file(path, transform)


def patch_updater(app_root):
    path = app_root / "dist" / "updater.js"
    functions = {
        "function initAutoUpdater(isHeadless, settingsService) {": (
            "return require('./lab/updater-desktop.cjs').initAutoUpdater("
            "isHeadless, settingsService, { broadcastState, getLastState });"
        ),
        "function checkForUpdates(isManual = false) {": (
            "return require('./lab/updater-desktop.cjs').checkForUpdates(isManual);"
        ),
        "async function quitAndInstall(isSilent = false) {": (
            "return require('./lab/updater-desktop.cjs').quitAndInstall(isSilent);"
        ),
        "function getHostUpdateStatus() {": (
            "return require('./lab/updater-desktop.cjs').getHostUpdateStatus();"
        ),
        "function applyHostUpdate() {": (
            "return require('./lab/updater-desktop.cjs').applyHostUpdate();"
        ),
        "function headlessQuitAndInstall(downloadedFilePath) {": (
            "return; // This independent copy does not self-replace in headless mode."
        ),
    }

    def transform(source):
        for signature, guard in functions.items():
            source = replace_once(
                source,
                signature,
                signature + "\n    " + guard,
                "updater " + signature,
            )
        return source

    update_file(path, transform)


def patch_lab_pick_retention(app_root):
    # The Lab-only retention decision must see the latest committed window's choices.
    anchor = "            for (const [key, value] of Object.entries(changes)) {"
    hook = "            changes = require('./lab/orchestrator-retention.cjs').retainPicks(currentItems, changes);"

    def transform(source):
        if "currentItems" not in source.partition(anchor)[0] or hook in source:
            raise RuntimeError("Unsupported runtime: missing or already patched storage snapshot for Lab picks")
        return replace_once(source, anchor, hook + "\n" + anchor, "Lab pick retention")

    update_file(app_root / "dist" / "storage.js", transform)


def patch_ipc_updater(app_root):
    path = app_root / "dist" / "ipcHandlers.js"
    variants = (
        (
            "    localOnly('updater:apply', async () => {\n"
            "        (0, updater_1.broadcastState)({ type: types_1.UpdateState.Ready });\n"
            "    });",
            "    localOnly('updater:apply', async () => {\n"
            "        await require('./lab/updater-desktop.cjs').applyUpdate();\n"
            "    });",
        ),
        (
            "    electron_1.ipcMain.handle('updater:apply', async () => {\n"
            "        (0, updater_1.broadcastState)({ type: types_1.UpdateState.Ready });\n"
            "    });",
            "    electron_1.ipcMain.handle('updater:apply', async () => {\n"
            "        await require('./lab/updater-desktop.cjs').applyUpdate();\n"
            "    });",
        ),
    )
    update_file(path, lambda source: replace_variant(source, variants, "updater apply handler"))


def read_lab_version():
    package = json.loads((PROJECT_ROOT / "package.json").read_text(encoding="utf-8"))
    version = package.get("version")
    if not isinstance(version, str) or not version.strip():
        raise RuntimeError("package.json is missing a valid Lab version")
    return version.strip()


def write_build_info(
    app_root, *, antigravity_version, platform_name, arch, electron_version, zh, ssh, wsl, google_import,
    powertools=False,
):
    assert_ui_exclusive(zh, powertools)
    info = {
        "labVersion": read_lab_version(),
        "antigravityVersion": antigravity_version,
        "platform": platform_name,
        "arch": arch,
        "electronVersion": electron_version,
        "zh": bool(zh),
        "powertools": bool(powertools),
        "ssh": bool(ssh),
        "wsl": bool(wsl),
        "googleImport": bool(google_import),
    }
    target = app_root / "dist" / "lab" / "build-info.json"
    target.write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")


def read_google_oauth_client():
    config_file = os.environ.get("AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE")
    if config_file is None:
        config_file = PROJECT_ROOT / INSTALLER_OAUTH_CONFIG
        if not config_file.exists():
            return None
    try:
        config = json.loads(Path(config_file).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        raise RuntimeError("Could not read the Google OAuth client configuration") from None

    installed = config.get("installed") if isinstance(config, dict) and "web" not in config else None
    if not isinstance(installed, dict):
        raise RuntimeError("Google OAuth configuration must contain an installed client")
    client_id = installed.get("client_id")
    client_secret = installed.get("client_secret")
    if not isinstance(client_id, str) or not client_id.strip():
        raise RuntimeError("Google OAuth configuration has an invalid client ID")
    if "client_secret" in installed and (not isinstance(client_secret, str) or not client_secret.strip()):
        raise RuntimeError("Google OAuth configuration has an invalid client secret")

    client = {"client_id": client_id}
    if client_secret is not None:
        client["client_secret"] = client_secret
    return client


def bundle_google_oauth_client(lab_root):
    client = read_google_oauth_client()
    if client is not None:
        (lab_root / "google-oauth-client.json").write_text(json.dumps(client), encoding="utf-8")


def check_lab_requires(lab_root, optional):
    """Refuse a desktop lab whose modules require a sibling that was not copied."""
    missing = set()
    for module in (path for path in lab_root.iterdir() if path.suffix in (".cjs", ".js")):
        for dependency in REQUIRE.findall(module.read_text(encoding="utf-8")):
            if not dependency.startswith("./"):
                continue
            name = dependency[2:]
            if name not in optional and not (lab_root / name).is_file():
                missing.add(f"{module.name} -> {name}")
    if missing:
        raise RuntimeError("桌面 lab 缺少模块：" + "，".join(sorted(missing)))


def copy_lab(lab_dir, target, *, wsl_nat):
    ignored = ("google-oauth-client.json", "cli-*.cjs", "__pycache__", "*.pyc")
    if not wsl_nat:
        ignored += WSL_HELPER_FILES
    shutil.copytree(lab_dir, target, symlinks=False, ignore=shutil.ignore_patterns(*ignored))
    # wsl.cjs loads the WSL helpers only in builds that ship them.
    check_lab_requires(target, GENERATED_LAB_FILES + (() if wsl_nat else WSL_HELPER_FILES))


def install_lab(app_root, lab_dir, *, linux_desktop=False, ssh=True, wsl_nat=False):
    from bundle_ssh import patch_ssh  # bundle_ssh builds on this module's helpers

    if not (lab_dir / "main.cjs").is_file():
        raise RuntimeError("Missing lab/main.cjs")
    # Lite source archives can still be built with a manually supplied WSL server.
    wsl_nat = wsl_nat and all((lab_dir / name).is_file() for name in WSL_HELPER_FILES)
    copy_lab(lab_dir, app_root / "dist" / "lab", wsl_nat=wsl_nat)
    bundle_google_oauth_client(app_root / "dist" / "lab")
    patch_main(app_root, linux_desktop=linux_desktop)
    patch_preload_lab(app_root)
    patch_paths(app_root)
    patch_language_server(app_root, wsl_nat=wsl_nat)
    patch_error_backend(app_root)
    patch_wsl(app_root)
    patch_ssh(app_root, enabled=ssh)
    patch_menu(app_root)
    patch_updater(app_root)
    patch_ipc_updater(app_root)
    patch_lab_pick_retention(app_root)


def sign_item(original, target, entitlement_file):
    entitlements = subprocess.run(
        ["codesign", "-d", "--entitlements", "-", "--xml", str(original)],
        capture_output=True,
    )
    metadata = subprocess.run(
        ["codesign", "-d", "--verbose=2", str(original)],
        capture_output=True,
        text=True,
    )
    arguments = ["codesign", "--force", "--sign", "-", "--timestamp=none"]
    flags = re.search(r"flags=0x([0-9a-fA-F]+)", metadata.stderr)
    if flags and int(flags.group(1), 16) & 0x10000:
        arguments.extend(["--options", "runtime"])
    if entitlements.returncode == 0 and entitlements.stdout.lstrip().startswith(b"<"):
        values = plistlib.loads(entitlements.stdout)
        for key in TEAM_BOUND_ENTITLEMENTS:
            values.pop(key, None)
        entitlement_file.write_bytes(plistlib.dumps(values))
        arguments.extend(["--entitlements", entitlement_file])
    run(*arguments, target)
