# Remote Workspaces (WSL / SSH)

[← Back to README](../../README.en.md) | [简体中文](../remote.md)

## Windows WSL 2 Workspaces (Experimental)

- **Support**: Official Windows x64 `2.36.0`–`2.40.0` or `2.41.1` and Windows ARM64 `2.39.0`–`2.40.0` or `2.41.1`. Use the **Desktop Standard** or **Google Import** installer (Lite is for local workspaces). Local builds require the official Linux language server matching the desktop version and the WSL distribution’s architecture: `--linux-server` for x64 or `--linux-server-arm64` for ARM64 (see the [Local Build Guide](build.md#official-linux-assets)). ARM64 WSL awaits real-device verification.
- **Connection & NAT Relay**: When opening a WSL workspace, Lab probes the Windows model proxy via the distro's `bash`. If unreachable (e.g., default **Windows 10 NAT networking**), Lab launches a local helper via the distro's `python3` (3.7+) to forward model requests and desktop callbacks over `wsl.exe`—no changes to WSL networking or internet proxies needed. If the helper fails to start, the session uses official Google models only (verify Python version and reopen).
- **Isolation & Status**: Uses separate `~/.agy-lab-server` and `~/.agy-lab` inside the distro and links global rules and Skills to the distro's `~/.gemini`; conversation, project, and global MCP sync follow desktop Lab's settings (requires Python 3.7+ in the distro). Version 2.36.0 verified language server launch on Windows + Ubuntu, and the NAT relay was tested with local streams, concurrency, cancellation, and callbacks; real Windows 10 sign-in and handoff remain unverified.

---

## SSH Remote Hosts (Experimental)

> [!NOTE]
> **Not yet verified against a real host or real account.** The host runs Lab's patched language server in isolated Lab directories without touching the original app.

### Host Requirements

- Linux x64 or ARM64 with POSIX `sh` and `gzip` (Windows hosts are not supported).
- Antigravity `2.36.0`–`2.40.0` or `2.41.1` for Linux x64; `2.39.0`–`2.40.0` or `2.41.1` for Linux ARM64.
- For third-party models, host `sshd` must allow TCP forwarding (`AllowTcpForwarding`) and have `curl` or `wget`.

### Packages and Build Flags

- **Standard / Google Import**: Can bundle version-matched Linux x64 and ARM64 language servers; the remote host's architecture selects the appropriate server. If an architecture is missing or the version differs, supply the official file with `--linux-server` / `--linux-server-arm64` when building. Linux desktop includes its own architecture's server and needs a companion server for hosts of the other architecture.
- **Lite / `--no-ssh`**: Lite disables SSH/WSL by default; pass `--no-ssh` with any package on any platform to refuse all SSH connections (new, `--ssh-host`, restored windows, auto-reconnects) at step one with an explanation—no forward is opened and no token is created (the language server's built-in UI entry still renders). On macOS these server flags cannot be combined with `--no-ssh`; on Windows they can still support WSL. Manual builds lacking the remote architecture's server fail at the upload step.
- **Updates**: Older updaters may reuse a cached x64 server. If a server for the other architecture is missing after an update, rebuild with a Standard or Google Import package that includes the matching server before connecting to that host.

### How It Works

- **Directories**: Installs to `~/.agy-lab-hub-server`, stores data in `~/.agy-lab/gemini`, and isolates credentials—leaving `~/.antigravity-hub-server`, `~/.gemini`, and original sign-ins untouched. Global rules and Skills symlink to the host's original `~/.gemini`.
- **Token**: Because other users on the host can reach the forwarded port, each host gets a random token stored only in the remote language server's `HTTP_PROXY` env var (readable only by you and root, never in CLI args) and encrypted locally in `ssh-forwards.json`. Only Cloud Code requests with a valid token are accepted locally.
- **Health Check**: Before launching a remote language server, the host runs a one-time `curl`/`wget` check verifying the port reaches this computer before enabling forwarding.

### SSH usage

With Powertools enabled, Lab reads usage reported by the remote language server over the existing SSH connection. No additional sign-in, remote script or model forwarding is required. Collection stops on disconnect and resumes on reconnect.

- Open **Powertools → Overview** on the local desktop. Once remote records are available, the device filter offers all devices, this computer and SSH. SSH combines all remote hosts. In the SSH view, weekly usage defaults to all models over the last seven days, independent of local quota resets. Select all accounts to include remote requests, which are not attributed to the local Google login.
- Click the speed or usage button beside the SSH composer to see input and output tokens, cache hits and speed for the current conversation. The button appears when the remote service reports usage. Lab reads long conversations in batches and resumes incomplete reads on updates or reconnection. Disable **Speed & statistics** to hide the button.
- Lab keeps about 20,000 records from the last 30 days on this computer and prioritizes up to 4,096 recent conversations per host per batch. The usage store excludes raw conversation identifiers, message text, credentials and request headers. Unreported usage cannot be reconstructed.

### Known Limitations

- **~225 MB initial upload**: Lab always uploads its patched language server from your computer (never downloads the original on the host); subsequent connections reuse the same patch version.
- **Third-party models require this computer**: Once any third-party connection is configured, **all** SSH hosts route all model requests (including Google's) through this computer—there is no per-host opt-out, and background agents cannot call models after disconnecting. Without third-party connections, hosts talk to Google directly.
- **Already-running servers keep their route**: A remote server started before adding third-party connections stays direct to Google; use **Stop Server** and reconnect.
- **Aliases to older servers**: If a server lacks the forwarding marker, Lab warns it cannot confirm the forward. Connect once via the original address so aliases can share it, or stop the remote server and reconnect.
- **Port conflicts**: If held by a pre-sleep session, the new server uses Google models only until restarted after the old session ends. If held by another user's process, Lab assigns a new port and token and warns you; running servers cannot call models until restarted.
- **Agent commands inherit `HTTP_PROXY`**: `curl`, `wget`, and `apt` ignore uppercase `HTTP_PROXY`, while Go and Python requests to external plain `http://` URLs are refused (`https://` and localhost work)—unset `HTTP_PROXY` when needed. Such commands already run as your user and can read the token.
- **Other**: `ANTIGRAVITY_SSH_LS_VERSION` and `ANTIGRAVITY_SSH_LS_REMOTE_PATH` are ignored; remote windows may not show the Chinese UI.
