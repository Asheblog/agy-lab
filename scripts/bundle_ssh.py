"""Point the original app's SSH remote at Lab's own server and directories.

The host runs Lab's patched Linux server, always uploaded from this computer
(never the original release from the public bucket), installed under its own
root with its data in ~/.agy-lab/gemini. The original app's SSH install and
~/.gemini (and the account signed in there) on the same host stay untouched.
With third-party connections, the host's server reaches this computer's model
proxy through an authenticated ssh -R forward (lab/ssh-proxy.cjs).
"""

from bundle_base import AUTH_SUCCESS_APP, replace_once, update_file

SSH = "require('../lab/ssh.cjs')"
SSH_PROXY = "require('../lab/ssh-proxy.cjs')"


def patch_remote_types(remote):
    def transform(source):
        return replace_once(
            source,
            "exports.REMOTE_INSTALL_ROOT = '.antigravity-hub-server';",
            f"exports.REMOTE_INSTALL_ROOT = {SSH}.INSTALL_ROOT;",
            "SSH install root",
        )

    update_file(remote / "types.js", transform)


def patch_server_artifacts(remote):
    def transform(source):
        # The version and remote-path overrides would run another server.
        source = replace_once(
            source,
            "    const env = opts.env ?? process.env;",
            "    const env = {};",
            "SSH server overrides",
        )
        return replace_once(
            source,
            "    const artifacts = serverArtifactsWithoutLookup(opts);\n    if (artifacts.remotePath) {",
            "    const artifacts = serverArtifactsWithoutLookup(opts);\n"
            f"    return {{ artifacts: {SSH}.artifacts(artifacts.version) }};\n"
            "    if (artifacts.remotePath) {",
            "SSH server artifact lookup",
        )

    update_file(remote / "serverArtifacts.js", transform)


def patch_ssh_args(remote):
    def transform(source):
        source = replace_once(
            source,
            "batchMode = true, connectTimeout = true, configFile, }) {",
            "batchMode = true, connectTimeout = true, configFile, labRemoteForward, }) {",
            "SSH argument options",
        )
        return replace_once(
            source,
            "        '-D',\n        `127.0.0.1:${socksPort}`,\n",
            "        '-D',\n        `127.0.0.1:${socksPort}`,\n"
            "        ...(labRemoteForward ? ['-R', labRemoteForward] : []),\n",
            "SSH SOCKS forward",
        )

    update_file(remote / "sshArgs.js", transform)


def patch_remote_manager(remote):
    def transform(source):
        anchor = "            createTransport: (socksPort) => (0, transport_1.openTransport)(entry.hostId, socksPort),"
        source = replace_once(source, anchor, "            labHostId: entry.hostId,\n" + anchor, "SSH connection options")
        # Use the callback server's built-in success page instead of Google's desktop handoff.
        source = replace_once(
            source,
            "            signInSuccessUrl: (0, signInReturn_1.authSuccessUrl)((0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName())),",
            "            signInSuccessUrl: undefined,",
            "SSH sign-in success redirect",
        )
        registered = "            (0, remoteWindowSecurity_1.hardenRemoteWindow)(created);\n"
        source = replace_once(
            source, registered,
            registered + "            require('../lab/ssh-usage-display.cjs').registerMeter(created.webContents, hostId, allowedOrigin);\n",
            "SSH usage display on the registered remote window",
        )
        ready = "            this.onConnected(entry, sshSession);\n"
        return replace_once(
            source, ready,
            ready + "            require('../lab/error-backends.cjs').setSshErrorBackend(entry.hostId, conn, sshSession.discovery);\n",
            "SSH error monitoring lifecycle",
        )

    update_file(remote / "remoteManager.js", transform)


def patch_connection(remote):
    def transform(source):
        source = replace_once(
            source,
            "        this.socksPort = await getFreeLoopbackPort();\n",
            "        this.socksPort = await getFreeLoopbackPort();\n"
            "        let labRemote;\n",
            "SSH connection attempt",
        )
        source = replace_once(
            source,
            "        const script = (0, bootstrapScript_1.buildBootstrapScript)({",
            "        const buildLabScript = () => (0, bootstrapScript_1.buildBootstrapScript)({",
            "SSH delayed bootstrap",
        )
        source = replace_once(
            source,
            "                            (0, sshArgs_1.usesProxy)(dump),\n",
            "                            (0, sshArgs_1.usesProxy)(dump),\n"
            "                        labRoute: code === 0 && dump.length <= MAX_CONFIG_DUMP_CHARS ? require('../lab/ssh-forward-store.cjs').routeFromConfig(dump) : undefined,\n",
            "SSH effective route",
        )
        source = replace_once(
            source,
            "        const { proxied } = await this.checkConfig(sshBin, argsFor(true));\n",
            "        const { proxied, labRoute } = await this.checkConfig(sshBin, argsFor(true));\n"
            f"        labRemote = await {SSH_PROXY}.prepare(this.opts.labHostId, labRoute, this.labExistingForward);\n"
            "        if (labRemote) {\n"
            "            if (labRemote.token) this.secrets.add(labRemote.token);\n"
            "            this.exitOnForwardFailure = false;\n"
            "        }\n"
            "        const script = buildLabScript();\n",
            "SSH forward after route resolution",
        )
        source = replace_once(
            source,
            "            serverPath: artifacts.remotePath,\n",
            "            serverPath: artifacts.remotePath,\n            labProxy: labRemote,\n",
            "SSH bootstrap parameters",
        )
        source = replace_once(
            source,
            "            exitOnForwardFailure: this.exitOnForwardFailure,\n",
            "            exitOnForwardFailure: this.exitOnForwardFailure,\n"
            "            labRemoteForward: labRemote?.forward,\n",
            "SSH arguments",
        )
        source = replace_once(
            source,
            "                if (open) {\n                    firstLineTimer?.pause();\n                }\n",
            "                if (open) {\n                    this.labPrompted = true;\n                    firstLineTimer?.pause();\n                }\n",
            "SSH askpass prompt tracking",
        )
        source = replace_once(
            source,
            "                        const text = describeStatus(ev.text, this.label);\n",
            f"                        const labStatus = {SSH_PROXY}.statusLine(this.opts.labHostId, ev.text, labRemote, labRoute);\n"
            "                        if (labStatus) {\n"
            "                            if (!readySeen && labStatus.retry === 'forward') {\n"
            "                                this.labForwardRetry = true;\n"
            "                                signalChild(child, 'SIGTERM');\n"
            "                            } else if (!readySeen && labStatus.port && labStatus.marker) {\n"
            "                                if (this.labAliasRetried) {\n"
            "                                    fail(new types_1.RemoteError('CONNECTION_FAILED', 'SSH 转发多次变化，请重新连接。', { explainsItself: true }));\n"
            "                                } else {\n"
            "                                    this.labAliasRetry = labStatus;\n"
            "                                    signalChild(child, 'SIGTERM');\n"
            "                                }\n"
            "                            }\n"
            "                            break;\n"
            "                        }\n"
            "                        const text = describeStatus(ev.text, this.label);\n",
            "SSH bootstrap status",
        )
        source = replace_once(
            source,
            "                const ev = (0, bootstrapProtocol_1.parseBootstrapLine)(line, marker);\n",
            "                if (this.labAliasRetry || this.labForwardRetry) return;\n"
            "                const ev = (0, bootstrapProtocol_1.parseBootstrapLine)(line, marker);\n",
            "SSH retry event guard",
        )
        return replace_once(
            source,
            "    async attemptWithForwardRetry() {\n"
            "        try {\n"
            "            return await this.attempt();\n"
            "        }\n"
            "        catch (err) {\n"
            "            if (!this.retryForwardFailure()) {\n"
            "                throw err;\n"
            "            }\n"
            "            return this.attempt();\n"
            "        }\n"
            "    }\n",
            "    async attemptWithForwardRetry() {\n"
            f"        const sshProxy = {SSH_PROXY};\n"
            "        let labForwardRetries = 0;\n"
            "        const resetForRetry = () => {\n"
            "            this.stopReading?.();\n"
            "            this.stopReading = undefined;\n"
            "            this.sessionStarted = false;\n"
            "            this.stderrTail = '';\n"
            "            this.stderrPartial = '';\n"
            "            this.stderrLinesLogged = 0;\n"
            "            this.stderrLinesNotLogged = 0;\n"
            "            this.serverFeatures = [];\n"
            "        };\n"
            "        for (;;) {\n"
            "            try {\n"
            "                return await this.attempt();\n"
            "            }\n"
            "            catch (err) {\n"
            "                if (this.fatal || this.finished) {\n"
            "                    throw err;\n"
            "                }\n"
            "                if (this.labAliasRetry && !this.labAliasRetried) {\n"
            "                    this.labExistingForward = this.labAliasRetry;\n"
            "                    this.labAliasRetry = false;\n"
            "                    this.labAliasRetried = true;\n"
            "                    this.labForwardRetry = false;\n"
            "                    resetForRetry();\n"
            "                    continue;\n"
            "                }\n"
            "                if (!this.labForwardRetry && !this.retryForwardFailure()) {\n"
            "                    throw err;\n"
            "                }\n"
            "                if (!this.labForwardRetry) {\n"
            "                    resetForRetry();\n"
            "                    continue;\n"
            "                }\n"
            "                this.labForwardRetry = false;\n"
            "                const delay = !this.opts.attachOnly && !this.labPrompted\n"
            "                    ? sshProxy.forwardRetryDelay(labForwardRetries, this.opts.testOverrides)\n"
            "                    : undefined;\n"
            "                if (delay === undefined || this.deadline - Date.now() <= delay) {\n"
            "                    throw new types_1.RemoteError('CONNECTION_FAILED', sshProxy.FORWARD_UNAVAILABLE_MESSAGE, { retryable: true, explainsItself: true });\n"
            "                }\n"
            "                labForwardRetries++;\n"
            "                this.status(`Waiting for the model forward on ${this.label}…`);\n"
            "                await this.untilClosed(delay);\n"
            "                this.throwIfCancelled();\n"
            "                resetForRetry();\n"
            "            }\n"
            "        }\n"
            "    }\n",
            "SSH forward and alias reconnect",
        )

    update_file(remote / "sshConnection.js", transform)


def patch_upload(remote):
    def transform(source):
        return replace_once(
            source,
            """        try {
            if (!url) {
                throw new Error('no download URL');
            }
            // No redirects: the host's own download allows none off https.
            const res = await this.opts.fetch(url, { signal, redirect: 'error' });
            if (!res.ok || !res.body) {
                await res.body?.cancel().catch(() => { });
                throw new Error(`HTTP ${res.status}`);
            }
            const body = stream_1.Readable.fromWeb(res.body);""",
            f"""        const labSource = {SSH}.uploadSource(url);
        if (labSource.error) {{
            throw new types_1.RemoteError('INSTALL_FAILED', labSource.error, {{ explainsItself: true }});
        }}
        try {{
            const body = labSource.stream();""",
            "SSH server upload",
        )

    update_file(remote / "sshConnection.js", transform)


BOOTSTRAP_EDITS = (
    (
        "  agy_bindir=$agy_root/bin/$agy_version-$agy_arch",
        f"  case $agy_arch in arm64) agy_tag=${{{SSH}.serverTag('arm64')}} ;; "
        f"*) agy_tag=${{{SSH}.serverTag('x64')}} ;; esac\n"
        "  agy_iver=$agy_version-$agy_tag\n"
        "  agy_bindir=$agy_root/bin/$agy_iver-$agy_arch",
        "SSH install directory",
    ),
    (
        "  agy_log=$agy_datadir/ls-$agy_version.log",
        "  agy_log=$agy_datadir/ls-$agy_iver.log",
        "SSH server log",
    ),
    (
        "  agy_daemon=$HOME/.gemini/$agy_appdir/daemon",
        f"  agy_daemon=$HOME/${{{SSH}.GEMINI_DIR}}/$agy_appdir/daemon",
        "SSH discovery directory",
    ),
    (
        '  for agy_f in "$HOME"/.gemini/*/daemon/ls_*.json; do',
        f'  for agy_f in "$HOME"/${{{SSH}.GEMINI_DIR}}/*/daemon/ls_*.json; do',
        "SSH prune discovery scan",
    ),
    (
        '    case $agy_n in "$agy_version-$agy_arch"|"$agy_k1"|"$agy_k2") continue ;; esac',
        '    case $agy_n in "$agy_iver-$agy_arch"|"$agy_k1"|"$agy_k2") continue ;; esac',
        "SSH prune kept install",
    ),
    (
        "  agy_run\n}\n",
        f"${{{SSH}.bootstrapVars(p.labProxy)}}\n  agy_run\n}}\n",
        "SSH bootstrap variables",
    ),
    (
        "\nagy_paths() {\n",
        f"\n${{{SSH}.FORWARD_FUNCTIONS}}\nagy_paths() {{\n",
        "SSH forward check functions",
    ),
    (
        "  agy_check_paths\n  # A replace decides under the lock",
        "  agy_check_paths\n  agy_lab_forward\n  # A replace decides under the lock",
        "SSH forward check",
    ),
    (
        "agy_attached() {\n  agy_emit STATUS attached",
        "agy_attached() {\n  agy_lab_attached\n  agy_emit STATUS attached",
        "SSH existing server forward",
    ),
    (
        '  agy_record_host "$agy_lspid"\n  [ "$agy_tokvia" != env ]',
        '  agy_record_host "$agy_lspid"\n  agy_lab_mark\n  [ "$agy_tokvia" != env ]',
        "SSH running-server forward marker",
    ),
    (
        "  agy_download || agy_upload",
        "  agy_why='AGY Lab uploads its own server'\n  agy_upload",
        "SSH server download",
    ),
    (
        "  set --${lsArgs}",
        f'  set --${{lsArgs}} --gemini_dir "$HOME/${{{SSH}.GEMINI_DIR}}" --config_dir config\n'
        f"${{{SSH}.EXEC_PROXY}}",
        "SSH server arguments",
    ),
    (
        "    ANTIGRAVITY_VSCODE_HOST=1\n    export ANTIGRAVITY_VSCODE_HOST",
        f"    ANTIGRAVITY_AUTH_SUCCESS_APP={AUTH_SUCCESS_APP}\n"
        "    ANTIGRAVITY_VSCODE_HOST=1\n"
        "    export ANTIGRAVITY_AUTH_SUCCESS_APP ANTIGRAVITY_VSCODE_HOST",
        "SSH auth success app",
    ),
    (
        '    mkdir -p "$agy_root/bin" "$agy_datadir" 2>/dev/null ||',
        f"${{{SSH}.SHARE_SCRIPT}}\n"
        '    mkdir -p "$agy_root/bin" "$agy_datadir" 2>/dev/null ||',
        "SSH server start",
    ),
)


def patch_bootstrap(remote):
    def transform(source):
        for expected, replacement, description in BOOTSTRAP_EDITS:
            source = replace_once(source, expected, replacement, description)
        return source

    update_file(remote / "bootstrapScript.js", transform)


SSH_DISABLED_GUARD = (
    "        throw new types_1.RemoteError('UNKNOWN', "
    "'此 Lab 构建未启用 SSH 远程主机（构建时使用了 --no-ssh）。', { explainsItself: true });\n"
)


def patch_disabled(remote):
    """Refuses every SSH connection (new, command-line, restored or reconnecting) up front."""

    def transform(source):
        for signature, description in (
            ("    async connectAndOpenWindow(input, { onStatus, configFile, promptParent } = {}) {\n",
             "SSH window connection"),
            ("    async connectOnce(entry, attachOnly, promptParents, displace) {\n", "SSH connection"),
        ):
            source = replace_once(source, signature, signature + SSH_DISABLED_GUARD, description)
        return source

    update_file(remote / "remoteManager.js", transform)


def patch_ssh(app_root, *, enabled=True):
    remote = app_root / "dist" / "remote"
    # Applied either way: a disabled build still never runs the original server.
    patch_remote_types(remote)
    patch_server_artifacts(remote)
    patch_upload(remote)
    patch_ssh_args(remote)
    patch_remote_manager(remote)
    patch_connection(remote)
    patch_bootstrap(remote)
    if not enabled:
        patch_disabled(remote)
