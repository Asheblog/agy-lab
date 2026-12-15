# Local Build, Packaging, and FAQ

[← Back to README](../../README.en.md) | [简体中文](../build.md)

## Prerequisites

Requires **Python 3.9+**, **Node.js 22.12+**, and `@electron/asar`:

1. Run `npm ci` at the repository root (or use a globally installed `asar` on `PATH`).
2. Download the platform Electron ZIP and `SHASUMS256.txt` from the [official Electron 44.9.1 release page](https://github.com/electron/electron/releases/tag/v44.9.1) into `build/source/`, renaming the manifest to `electron-44.9.1-SHASUMS256.txt`.
3. Run your platform's build command below. Existing outputs are never overwritten; pass `--output` under `dist/` to build side-by-side. For UI extension flags (`--zh` / `--powertools`), see [UI Modes and Optional Extensions](desktop.md#ui-modes-and-optional-extensions).

---

## Official Linux Assets

The following x64 assets are used for Windows WSL 2, SSH remote hosts, or Linux x64 desktop builds:

| Version | Linux x64 Language Server (WSL / SSH) | Linux x64 Desktop Archive |
| --- | --- | --- |
| `2.41.1` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/linux-x64/Antigravity.tar.gz) |
| `2.40.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/linux-x64/Antigravity.tar.gz) |
| `2.39.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/linux-x64/Antigravity.tar.gz) |
| `2.38.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/linux-x64/Antigravity.tar.gz) |
| `2.37.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/linux-x64/Antigravity.tar.gz) |
| `2.36.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/linux-x64/Antigravity.tar.gz) |

ARM64 `2.41.1`: [Linux ARM64 language server](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/unsigned/language_server-linux-arm64) · [Linux ARM64 desktop archive](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/linux-arm/Antigravity.tar.gz).

ARM64 `2.40.0`: [Linux ARM64 language server](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/unsigned/language_server-linux-arm64) · [Linux ARM64 desktop archive](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/linux-arm/Antigravity.tar.gz).

ARM64 `2.39.0`: [Linux ARM64 language server](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-arm64) · [Linux ARM64 desktop archive](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/linux-arm/Antigravity.tar.gz).

---

## Platform Builds

### macOS

Requires Antigravity with a valid Google signature (Apple Silicon defaults to `/Applications/Antigravity.app`):

```sh
# Standard build (outputs to dist/Antigravity Lab.app)
python3 scripts/build_app.py --source /Applications/Antigravity.app

# With x64 and ARM64 SSH servers (matching the original version)
python3 scripts/build_app.py --source /Applications/Antigravity.app --linux-server /path/to/language_server-linux-x64 --linux-server-arm64 /path/to/language_server-linux-arm64
```

Verifies the original signature and Electron archive, then locally signs the launcher and language server. For Intel builds, point `--source` to `Antigravity.app` from the official Intel dmg and put `electron-v44.9.1-darwin-x64.zip` in `build/source/` (architecture is detected automatically; Apple Silicon and Intel can cross-build each other).

### Windows x64 / ARM64

Requires an original Windows Antigravity installation directory of the target architecture. ARM64 supports `2.39.0`, `2.40.0`, and `2.41.1`. Outputs a portable `dist\Antigravity Lab\` folder:

```powershell
# Standard build
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity"

# With WSL / SSH support
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server C:\path\to\language_server-linux-x64

# ARM64 WSL / SSH (also pass --linux-server for x64 SSH hosts)
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server-arm64 C:\path\to\language_server-linux-arm64

# Optional: verify official NSIS installer Google LLC signature & version match
python scripts\build_app.py --source C:\path\to\antigravity --installer C:\path\to\Antigravity-x64.exe
```

- **Verification**: Installed `Antigravity.exe` and `language_server.exe` are `NotSigned` (only the NSIS installer carries a Google LLC signature). The build verifies `resources\app.asar`, `resources\bin\language_server.exe`, and a deterministic tree hash of `resources\app.asar.unpacked` against registered version hashes, checks ASAR version/patch anchors, and aborts if unregistered `.exe`, `.cmd`, `.bat`, `.ps1`, or `.js` files exist in `resources\bin\`. `--installer` is checked only when explicitly passed.
- **Certificates & Isolation**: If a trailing PE certificate block becomes invalid after patching, the build strips it and zeroes the PE checksum. Outputs include isolated data storage, Windows credential isolation, `agy-lab://` callback, system tray entry, and `com.local.agy-lab` AppUserModelID.
- **Cross-Build**: Uses only Python and `asar`, so you can run the same command (without `--installer`) on macOS against an original Windows directory with identical input hashes.

### Linux x64 / ARM64 (Experimental)

Does not require installing or running the original app. Place the downloaded `Antigravity.tar.gz`, the matching `electron-v44.9.1-linux-{x64,arm64}.zip`, and renamed checksum manifest in `build/source/`, then extract and build. The desktop includes its own architecture's server; add `--linux-server` (x64) or `--linux-server-arm64` for SSH hosts of the other architecture. Outputs portable `dist/Antigravity Lab/`, no `.deb`/`.rpm`/AppImage:

```sh
tar -xzf build/source/Antigravity.tar.gz -C build/source
python3 scripts/build_app.py --source build/source/Antigravity-x64
"dist/Antigravity Lab/Antigravity Lab"
```

For ARM64, point `--source` to the extracted `Antigravity-arm64` directory. The same entry point can cross-build on macOS with a separate output:

```sh
python3 scripts/build_app.py --source build/source/Antigravity-arm64 --output "dist/linux-arm64/Antigravity Lab"
```

- **Launcher, Data & Uninstall**: First launch updates `~/.local/share/applications/com.local.agy-lab.desktop` (or `$XDG_DATA_HOME/applications/`) and registers `agy-lab://` via `xdg-mime` without modifying the original launcher or `antigravity://` (displays a generic icon; re-run once after moving the folder). Right-click the launcher for **Accounts & Model Connections…**, **Show Cloud Request Inventory**, or **Export Error Information…**. Data defaults to `~/.config/AGY Lab/` (or `$XDG_CONFIG_HOME/AGY Lab/`). Uninstall by deleting the output directory, `com.local.agy-lab.desktop`, and optionally the data directory.
- **Chromium Sandbox (AppArmor) on Ubuntu 24.04+**: If startup fails with `No usable sandbox` or `Operation not permitted`, check kernel logs for AppArmor denials and `sysctl kernel.apparmor_restrict_unprivileged_userns`. The build keeps standard executable permissions on `chrome-sandbox` without elevating privileges or setting SUID; **do not use `--no-sandbox` or disable restrictions globally**. Administrators can follow [Chromium's documentation](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md) to add an AppArmor profile with `userns,` specifically for the absolute path of a trusted Lab executable not writable by regular users, or—in a root-managed, non-user-writable directory—verify `chrome-sandbox` came from the verified Electron ZIP and set it to `root:root` mode `4755` (never set SUID in a writable portable directory).

---

## Packaging One-Click Installers (Maintainers)

Run from the repository root:

```sh
python3 scripts/package_installer.py --output dist/installers/Antigravity-Lab-Installer.zip
python3 scripts/package_installer.py --google-import --output dist/installers/Antigravity-Lab-Installer-Google-Import.zip
python3 scripts/package_installer.py --no-ssh --output dist/installers/Antigravity-Lab-Installer-Lite.zip
python3 scripts/package_cli_installer.py --output dist/installers/Antigravity-Lab-CLI-Installer.zip
```

- **Chinese UI & Powertools Assets**: Embedded by default from `agy汉化补丁` next to the repo (or `AGY_LAB_ZH_PROJECT` / `--zh-project`) and `build/source/agy-powertools` (or `agy-powertools` next to the repo, `AGY_LAB_POWERTOOLS_PROJECT` / `--powertools-project`; pass `--no-powertools` to omit). Release packages accept only Powertools sources with a registered digest, and desktop packages in the same release must all include or all omit Powertools; local `--powertools <dir>` builds may still use any checkout. Pass verified host versions to `--zh-compatible` when packaging a release (shared by installer and update manifest).
- **SSH Language Server**: Standard and Google Import require `build/source/linux-server-2.41.1/language_server-linux-x64` (or `AGY_LAB_LINUX_SERVER` / `--linux-server`). A matching `language_server-linux-arm64` is also embedded when available; use `AGY_LAB_LINUX_SERVER_ARM64` / `--linux-server-arm64` to specify it. Each is checked against its registered hash. Pass `--no-ssh` for Lite.
- **Google RT / JSON Import Config**: Disabled in default builds (the UI hides import). To enable, place an authorized Google **installed** client JSON matching the RT issuer and native renewal at `build/source/google-oauth-client.json` (or point `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE` to it) and pass `--google-import`.

---

## Running Tests

```sh
npm test                                    # Automated tests (requires 127.0.0.1; no app bundle or accounts needed)
python -m unittest discover -s test -v      # Python unit tests (PE/ELF patching & input checks; no installer or PowerShell)
```

Real sign-in, UI behavior, and Orchestrator handoff require manual verification.

---

## FAQ

- **Build fails after upgrading the original app**: This project validates supported versions, input hashes, and patch anchors and does not guarantee compatibility with newer releases. Use a supported version or wait for updates rather than bypassing checks.
- **macOS reports the app cannot be verified**: Lab is locally built and ad-hoc signed rather than Google-signed or Apple-notarized. Confirm you trust the source files and build process, then follow the macOS prompts without disabling system-wide security checks.
- **Cannot switch back to a saved Google account**: Never use the main window's built-in sign-out button, as Google immediately invalidates the credentials. Always use **Add Google Account** and **Switch** in **Accounts & Models**.
