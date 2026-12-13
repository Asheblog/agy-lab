# Standalone CLI: agy-lab

[← Back to README](../../README.en.md) | [简体中文](../cli.md)

## Installation and Updates

Prepare [Google's official agy](https://github.com/google-antigravity/antigravity-cli/releases) (`1.5.25`–`1.5.30` or `1.5.16`), Python 3.9+, and Node.js 22+. Extract the entire [Standalone CLI Installer](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip) and run inside the folder containing `INSTALL-CLI.txt`:

| System | Install Command |
| --- | --- |
| **macOS / Linux** | `python3 scripts/install_cli.py` |
| **Windows** | `py -3 scripts/install_cli.py` |

- **Custom Source**: Pass `--source <executable>` if official `agy` is not on `PATH` or is named `antigravity` (`antigravity.exe` on Windows).
- **Portable Install**: Pass `--output <empty-dir>` to build a portable copy and run `agy-lab` (`agy-lab.cmd` on Windows) from that directory. You can move it to another same-platform machine with Node.js 22+, or cross-build a portable copy for Windows or Linux using the official x64 or ARM64 executable. Choose glibc for Linux x64 and glibc or musl for Linux ARM64. In-place updates preserve the installed architecture.
- **Updates**: Run `agy-lab update --check` to check for updates or `agy-lab update` to install them.

Configuration, conversations, and tool state live under `~/.agy-lab-cli/` (override with `AGY_LAB_CLI_HOME`). Model and subscription requests use `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`, ignoring desktop Lab settings.

---

## Quick Start and Model Config

1. Run `agy-lab init` to create a sample config and print its path (if `agy-lab` is not on `PATH`, use the full path printed by the installer). The default `local` mode uses Lab models and requires no Google sign-in.
2. Edit `connections.json` with your provider's `baseUrl`, `model`, and API key env var name `apiKeyEnv` (omit for keyless local services). Each connection has a unique ID and optional fields:
   - `wireApi`: `chat` or `responses`
   - `contextTokens`: context window size
   - `effortOverride`: reasoning effort override
   - `supportsImages: true` (in Google mode, set only for models that accept images)
3. Common commands:

```sh
agy-lab models                                                      # List available models
agy-lab models --refresh                                            # Refresh reasoning levels & unset context sizes
agy-lab discover <connection ID>                                    # List provider models & reasoning levels
agy-lab discover <connection ID> --add <model>...                   # Save new connections sharing URL & key
agy-lab --model MODEL_ID                                            # Start a session
agy-lab --continue --model MODEL_ID -p "Continue the previous task" # Resume a session
```

Both `local` and `google` modes send a per-conversation cache routing ID (reused on resume) and share desktop Lab's plan-mode caching behavior. Multiple terminals can safely share a configuration directory while preserving their own tool-call reasoning state.

---

## ChatGPT Subscriptions and Speed Variants

- **Account Management**:
  - `agy-lab chatgpt login`: Authorize in browser (repeat to add multiple accounts)
  - `agy-lab chatgpt`: List saved accounts
  - `agy-lab chatgpt use <number>`: Switch active account
  - `agy-lab chatgpt logout <number>`: Remove account
- **Models & Quota**: Run `agy-lab discover chatgpt --add <model>` (or add `{"id": "...", "auth": "chatgpt", "model": "..."}` manually). Run `agy-lab chatgpt quota` to view remaining 5-hour and weekly quota plus local usage (queries matching local Codex CLI accounts unless `--local` is passed). Credentials are stored encrypted with the key in the system keychain (macOS Keychain, Windows DPAPI, Linux `secret-tool`), separate from desktop Lab.
- **Speed Variants**: Toggle or probe independently with `agy-lab fast <model ID> on|off|test` and `agy-lab ultra-fast <model ID> on|off|test` (omit action to view current setting; `test` sends one quota-consuming request and prints `service_tier`). For a connection named `luna`, the three High variants are `agy-ext-luna-high`, `agy-ext-luna-fast-high`, and `agy-ext-luna-ultrafast-high`, usable in `local`, `google`, and both Orchestrator roles.

---

## Google Sign-In Mode and Remote Control

AGY runs **WebSearch** when it offers the tool for the current session. Run `agy-lab mode google`, restart the session and sign in to Google. You can still select GPT or another third-party model. The `local` mode excludes native WebSearch and leaves separately configured MCP search tools available.

- **Switching Modes**: Run `agy-lab mode google` (switch back with `agy-lab mode local`). Google and Lab models share the same session through a local split proxy, forwarding Google traffic byte for byte.
- **Isolation & Support**: Sign in to Google once inside the terminal; tokens live under `~/.agy-lab-cli/gemini/` without reading or writing original CLI or desktop logins. Supports official agy `1.5.16` and `1.5.25`–`1.5.30` on Apple Silicon Macs, Windows x64/ARM64 (unsigned local copy), Linux x64 (glibc), and Linux ARM64 (glibc or musl). Windows and Linux ARM64 cross-builds have been verified. Live Google sign-in on those platforms is pending verification. Linux x64 musl supports `local` mode only. Enterprise (GCP) accounts are not supported yet.
- **Orchestrator**: Both planner and executor offer the account's regular chat models plus added Lab models (Gemini planning + third-party execution verified). The CLI offers five reasoning levels: `low`, `medium`, `high`, `xhigh`, and `max`.
- **Remote Control**: In `google` mode after signing in, run `agy-lab --remote-control` (optionally with `--model MODEL_ID`), open the printed link with the same Google account, and select your computer. Keep the computer online and terminal open; enter `/remote-control off` to disconnect and stay local. Browser **Remote Conversations** are Google-hosted cloud sessions where Lab models are unavailable, and `agy-lab` rejects `--remote-agent`. See the [Official Remote Control guide](https://antigravity.google/docs/remote-control/).

---

## Exporting Request Inventories and Errors

```sh
# Export cloud request inventory (works in both local and google modes; run in another terminal)
agy-lab requests                                        # Export most recently updated run to JSON
agy-lab requests --list                                 # List run IDs and modes
agy-lab requests <run-ID>                               # Export a specific run
agy-lab requests --all --output requests.json           # Export all retained runs

# Export redacted conversation errors (past 7 days, up to 500 errors; requires Node.js 22.13+ built-in SQLite)
agy-lab errors                                          # Export most recent errored conversation (with children)
agy-lab errors --list                                   # List conversations with errors
agy-lab errors <conversation-ID>                        # Export a specific conversation
agy-lab errors --all --output errors.txt                # Export all errored conversations
```

- `request-inventories/` retains all active runs plus the 10 most recently finished runs with requests, recording paths, model/tool names, statuses, cache stats, and external calls without conversation text, configs, or credentials. Earlier Google inventories can also be exported.
- Error export reads saved CLI conversations using Node's built-in [SQLite module](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html).
