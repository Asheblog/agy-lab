# AGY Lab

[简体中文](README.md) | English

AGY Lab provides a standalone **Antigravity Desktop** edition and a standalone **`agy-lab` CLI**, letting you use third-party models in the native model picker and Orchestrator, and save and switch between multiple Google and ChatGPT accounts.

- **Native Third-Party Models**: Connect OpenAI-compatible APIs and ChatGPT subscriptions (experimental) alongside official models in the same session, with reasoning levels, Fast / Ultra Fast speed variants, and per-conversation Orchestrator picks.
- **Multi-Account & Quotas**: Save and manually switch between multiple Google and ChatGPT accounts, with quota views in settings and the native indicator.
- **Isolated by Default, Optional Sync**: Desktop Lab uses its own app ID (`com.local.agy-lab`), data directory, and `agy-lab://` callback; the CLI keeps its own config and sessions. Global rules and Skills are shared automatically, while conversations, projects, and global MCP can be synced optionally.

> [!IMPORTANT]
> **Third-party models added in Lab are unavailable in Antigravity cloud sessions.** [Remote Agents](https://antigravity.google/docs/remote-agents/) run on Google's servers and cannot access local model connections.

> [!WARNING]
> **Unofficial project.** Not affiliated with Google, Antigravity, or OpenAI. Build your copy locally from an official Antigravity desktop app or `agy` CLI you legitimately obtained, and verify applicable licenses, terms of service, and account risks yourself.

---

## Downloads

| Installer | When to Choose It |
| --- | --- |
| [Desktop Lite](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Lite.zip) | **Recommended for local workspaces.** Google sign-in, ChatGPT subscriptions, and third-party APIs; excludes SSH, WSL, and RT import. |
| [Desktop Standard](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer.zip) | For **WSL 2** or **SSH remote hosts** (bundles a matching Linux language server). |
| [Desktop Google Import](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Google-Import.zip) | Standard + Google account import from Refresh Tokens or JSON backups. |
| [Standalone CLI](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip) | Standalone `agy-lab` CLI; requires official agy `1.5.25`–`1.5.31` or `1.5.16`. |

---

## Quick Start

### One-Click Desktop Installation

Start with a supported official Antigravity version, **extract the entire desktop ZIP** to a writable folder, and launch the installer:

| System | Launch Installer | Default Install Location |
| --- | --- | --- |
| **macOS** | Double-click `Install.command` (requires Python 3.9+) | `~/Applications/Antigravity Lab.app` |
| **Windows x64 / ARM64** | Double-click `Install.cmd` | `%LOCALAPPDATA%\Programs\Antigravity Lab` |
| **Linux x64 / ARM64** | Run `sh Install.command` in extracted folder | `~/.local/opt/Antigravity Lab` |

- Choose a UI mode during install: **English (default)**, **Standalone Chinese (`antigravity-zh`)**, or **Agy Powertools (includes Chinese localization)**.
- Settings entry: Sidebar **AGY Lab → Accounts & Models / Environment & Tools** (in Powertools: **Powertools → Accounts & Models / Settings → AGY Lab**).
- Updates: Use **Diagnostics & Updates → Check for updates…** (preserves your UI mode).
- To switch Google accounts, always use **Add Google Account** / **Switch** in settings—**never use the main window's built-in sign-out button**.

### Standalone CLI (`agy-lab`)

Prepare [Google's official agy CLI](https://github.com/google-antigravity/antigravity-cli/releases), Python 3.9+, and Node.js 22+. Extract the CLI ZIP and run inside the folder containing `INSTALL-CLI.txt`:

```sh
# macOS / Linux (on Windows run: py -3 scripts/install_cli.py)
python3 scripts/install_cli.py

agy-lab init                      # Create sample ~/.agy-lab-cli/connections.json
agy-lab models                    # List available models
agy-lab --model MODEL_ID          # Start a session (default local mode needs no Google sign-in)
agy-lab mode google               # Switch to Google sign-in mode (use mode local to switch back)
```

Update with `agy-lab update --check` / `agy-lab update`. For ChatGPT subscriptions, speed variants, portable installs, remote control, and exports, see the [CLI Guide](docs/en/cli.md).

---

## Compatibility

| Platform / Target | Supported Official Versions | Status |
| --- | --- | --- |
| **macOS Apple Silicon** | `2.35.1`–`2.40.0`, `2.41.1` | Verified on real hardware |
| **macOS Intel** | `2.36.0`–`2.40.0`, `2.41.1` | Build & Rosetta launch verified; post-login unverified |
| **Windows x64** | `2.35.1`–`2.40.0`, `2.41.1` | Build & signed-out launch verified; post-login unverified |
| **Windows ARM64** | `2.39.0`–`2.40.0`, `2.41.1` | Experimental (real-device verification pending) |
| **Windows WSL 2** | x64: `2.36.0`–`2.40.0`, `2.41.1`; ARM64: `2.39.0`–`2.40.0`, `2.41.1` | Experimental (Standard / Google Import; ARM64 unverified on real hardware) |
| **Linux x64** | `2.36.0`–`2.40.0`, `2.41.1` | Experimental (build & Xvfb launch verified) |
| **Linux ARM64** | `2.39.0`–`2.40.0`, `2.41.1` | Experimental (real-device verification pending) |
| **SSH Remote Hosts** | Linux x64: `2.36.0`–`2.40.0`, `2.41.1`; ARM64: `2.39.0`–`2.40.0`, `2.41.1` | Experimental (unverified on real hosts) |
| **Standalone CLI (`agy-lab`)** | `1.5.16`, `1.5.25`–`1.5.31` | `local` everywhere; `google` mode on macOS ARM64, Windows x64/ARM64, Linux x64 (glibc) and ARM64 (glibc/musl) |

The existing hardware and launch verification in the status column applies to `2.39.0` or earlier. Builds for `2.40.0` and `2.41.1` have been verified on all six targets. Real accounts, UI and device-specific behavior still need testing. The installer does not support `2.40.1` or `2.41.0`.

---

## Documentation

| Guide | Topics Covered |
| --- | --- |
| [Desktop Guide & Sync](docs/en/desktop.md) | Third-party APIs & ChatGPT subscriptions, speed/reasoning tiers, Orchestrator, multi-account, proxy, caching & diagnostics, sync, Powertools & plugins |
| [Standalone CLI (`agy-lab`)](docs/en/cli.md) | Portable install, `connections.json`, ChatGPT subscriptions & quotas, Google mode, remote control, request inventory & error export |
| [Remote Workspaces (WSL / SSH)](docs/en/remote.md) | WSL 2 NAT relay, SSH host requirements, build flags, architecture & known limitations |
| [Local Build, Packaging & FAQ](docs/en/build.md) | macOS / Windows / Linux builds, AppArmor sandbox, maintainer packaging, tests & FAQ |
| [Security](SECURITY.md) | Credential storage boundaries and vulnerability reporting |

---

## Community and License

- **Community**: Join [LINUX DO](https://linux.do) to discuss usage, report issues, and share configurations.
- **License**: This project's own source code is licensed under the [MIT License](LICENSE). Antigravity, Electron, `antigravity-zh`, `agy-powertools`, and `agy-context-speed` remain subject to their respective license terms.
