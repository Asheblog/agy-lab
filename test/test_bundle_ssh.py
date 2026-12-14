import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_ssh import (  # noqa: E402
    BOOTSTRAP_EDITS,
    patch_bootstrap,
    patch_connection,
    patch_disabled,
    patch_remote_manager,
)

# The two RemoteManager methods every SSH connection goes through, as 2.36.0 has them.
REMOTE_MANAGER = """const types_1 = { RemoteError: class extends Error {
    constructor(code, message, options) { super(message); this.code = code; this.options = options; } } };
class RemoteManager {
    async connectAndOpenWindow(input, { onStatus, configFile, promptParent } = {}) {
        return 'window';
    }
    async connectOnce(entry, attachOnly, promptParents, displace) {
        return 'session';
    }
}
module.exports = { RemoteManager };
"""

CALL = """const { RemoteManager } = require(process.argv[1]);
const manager = new RemoteManager();
Promise.allSettled([manager.connectAndOpenWindow('host'), manager.connectOnce({}, false)]).then(results =>
  console.log(JSON.stringify(results.map(r => r.status === 'rejected'
    ? { code: r.reason.code, message: r.reason.message, explains: r.reason.options.explainsItself }
    : r.value))));
"""


@unittest.skipUnless(shutil.which("node"), "needs node")
class DisabledSshTest(unittest.TestCase):
    def test_every_connection_is_refused_with_an_explanation(self):
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            (remote / "remoteManager.js").write_text(REMOTE_MANAGER, encoding="utf-8")
            patch_disabled(remote)
            output = subprocess.run(
                ["node", "-e", CALL, str(remote / "remoteManager.js")],
                check=True, capture_output=True, text=True,
            ).stdout
        results = json.loads(output)
        self.assertEqual(len(results), 2)
        for result in results:
            self.assertEqual(result["code"], "UNKNOWN")
            self.assertTrue(result["explains"])
            self.assertIn("--no-ssh", result["message"])


class SshBootstrapArchitectureTest(unittest.TestCase):
    def test_install_tag_uses_the_detected_remote_architecture(self):
        replacement = next(replacement for _, replacement, description in BOOTSTRAP_EDITS
                           if description == "SSH install directory")
        self.assertIn("case $agy_arch in arm64)", replacement)
        self.assertIn(".serverTag('arm64')", replacement)
        self.assertIn(".serverTag('x64')", replacement)
        self.assertIn("agy_bindir=$agy_root/bin/$agy_iver-$agy_arch", replacement)


class SshSignInPatchTest(unittest.TestCase):
    def test_manager_uses_builtin_callback_success_page(self):
        native = """            createTransport: (socksPort) => (0, transport_1.openTransport)(entry.hostId, socksPort),
            signInSuccessUrl: (0, signInReturn_1.authSuccessUrl)((0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName())),
            this.onConnected(entry, sshSession);
            (0, remoteWindowSecurity_1.hardenRemoteWindow)(created);
"""
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            manager = remote / "remoteManager.js"
            manager.write_text(native, encoding="utf-8")
            patch_remote_manager(remote)
            patched = manager.read_text(encoding="utf-8")
        self.assertIn("signInSuccessUrl: undefined,", patched)
        self.assertNotIn("signInReturn_1.authSuccessUrl", patched)
        self.assertIn("labHostId: entry.hostId,", patched)
        self.assertIn("setSshErrorBackend(entry.hostId, conn, sshSession.discovery)", patched)
        self.assertIn("registerMeter(created.webContents, hostId, allowedOrigin)", patched)

    def test_remote_server_exports_no_deep_link_success_app(self):
        native = "\n".join(
            "    ANTIGRAVITY_VSCODE_HOST=1\n    export ANTIGRAVITY_VSCODE_HOST"
            if description == "SSH auth success app" else expected
            for expected, _, description in BOOTSTRAP_EDITS
        )
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            bootstrap = remote / "bootstrapScript.js"
            bootstrap.write_text(native, encoding="utf-8")
            patch_bootstrap(remote)
            patched = bootstrap.read_text(encoding="utf-8")
        self.assertIn(
            "    ANTIGRAVITY_AUTH_SUCCESS_APP=antigravity-cli\n"
            "    ANTIGRAVITY_VSCODE_HOST=1\n"
            "    export ANTIGRAVITY_AUTH_SUCCESS_APP ANTIGRAVITY_VSCODE_HOST",
            patched,
        )


# Minimal SshConnection fixture matching the exact upstream 2.36–2.39 patch anchors.
SSH_CONNECTION_FIXTURE = """const { EventEmitter } = require('events');
const types_1 = {
    RemoteError: class RemoteError extends Error {
        constructor(code, message, options = {}) {
            super(message);
            this.code = code;
            this.retryable = options.retryable ?? false;
            this.explainsItself = options.explainsItself ?? false;
        }
    },
};
const bootstrapScript_1 = {
    buildBootstrapScript(p) {
        return p;
    },
};
const bootstrapProtocol_1 = {
    parseBootstrapLine(line) {
        return line;
    },
};
const sshArgs_1 = {
    usesProxy() { return false; },
    buildControlSshArgs(args) { return args; },
};
const MAX_CONFIG_DUMP_CHARS = 1024;
function getFreeLoopbackPort() { return Promise.resolve(41000); }
function signalChild(child, sig) { child.kill(sig); }
function describeStatus(text) { return text; }

class SshConnection extends EventEmitter {
    constructor(opts) {
        super();
        this.opts = opts;
        this.label = opts.label || 'host';
        this.secrets = new Set();
        this.exitOnForwardFailure = true;
        this.sessionStarted = false;
        this.stderrTail = '';
        this.stderrPartial = '';
        this.stderrLinesLogged = 0;
        this.stderrLinesNotLogged = 0;
        this.serverFeatures = [];
        this.disposed = false;
        this.aborted = false;
        this.deadline = Date.now() + (opts.connectTimeoutMs ?? 60000);
        this.closing = new AbortController();
        this.attempts = [];
        this.statuses = [];
        this.sleeps = [];
        this.retryForwardCalls = 0;
    }
    get finished() { return this.disposed || this.aborted; }
    status(text) { this.statuses.push(text); }
    throwIfCancelled() {
        if (this.finished) throw new types_1.RemoteError('CANCELLED', 'Connection cancelled.');
    }
    untilClosed(ms) {
        this.sleeps.push(ms);
        const { signal } = this.closing;
        return new Promise((resolve) => {
            const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
            const timer = setTimeout(done, ms);
            if (signal.aborted) done();
            else signal.addEventListener('abort', done, { once: true });
        });
    }
    dispose() {
        this.disposed = true;
        this.closing.abort();
    }
    async checkConfig() {
        const code = 0;
        const dump = '';
        return {
            proxied: code === 0 && dump.length <= MAX_CONFIG_DUMP_CHARS &&
                            (0, sshArgs_1.usesProxy)(dump),
        };
    }
    retryForwardFailure() {
        if (!this.exitOnForwardFailure || this.sessionStarted || this.fatal || this.finished) {
            return false;
        }
        if (this.opts.failOtherForward && this.retryForwardCalls === 0) {
            this.retryForwardCalls++;
            this.exitOnForwardFailure = false;
            this.stderrTail = '';
            return true;
        }
        return false;
    }
    async attempt() {
        this.socksPort = await getFreeLoopbackPort();
        const script = (0, bootstrapScript_1.buildBootstrapScript)({
            serverPath: artifacts.remotePath,
        });
        const argsFor = () => (0, sshArgs_1.buildControlSshArgs)({
            exitOnForwardFailure: this.exitOnForwardFailure,
        });
        const sshBin = 'ssh';
        const { proxied } = await this.checkConfig(sshBin, argsFor(true));
        void proxied;
        const args = argsFor(true);
        const runIndex = this.attempts.length;
        const marker = 'm';
        this.attempts.push({
            labRemote,
            args,
            script,
            stderrPartialAtStart: this.stderrPartial,
            serverFeaturesAtStart: [...this.serverFeatures],
        });
        const step = this.opts.steps[runIndex];
        return await new Promise((resolve, reject) => {
            let settled = false;
            let readySeen = false;
            const settleReject = (err) => { if (!settled) { settled = true; reject(err); } };
            const fail = (err) => { this.fatal ?? (this.fatal = err); settleReject(this.fatal); };
            const firstLineTimer = { pause() {}, resume() {} };
            const child = {
                killed: null,
                kill(sig) { this.killed = sig; },
            };
            const onPrompt = (open) => {
                if (open) {
                    firstLineTimer?.pause();
                }
            };
            if (step.prompt) onPrompt(true);
            if (step.stderrPartial) this.stderrPartial = step.stderrPartial;
            let stopped = false;
            this.stopReading = () => { stopped = true; };
            const feed = (line) => {
                if (stopped) return;
                const ev = (0, bootstrapProtocol_1.parseBootstrapLine)(line, marker);
                if (!ev) return;
                this.sessionStarted = true;
                switch (ev.type) {
                    case 'status': {
                        if (settled) break;
                        const text = describeStatus(ev.text, this.label);
                        if (text) this.status(text);
                        break;
                    }
                    case 'features': {
                        if (!readySeen) this.serverFeatures = ev.features;
                        break;
                    }
                    case 'ready': {
                        readySeen = true;
                        if (step.asyncReady) {
                            setTimeout(() => {
                                if (!settled) {
                                    settled = true;
                                    resolve({ ok: true, attempt: runIndex, labRemote });
                                }
                            }, 5);
                            break;
                        }
                        settled = true;
                        resolve({ ok: true, attempt: runIndex, labRemote });
                        break;
                    }
                }
            };
            for (const ev of step.events || []) {
                feed(ev);
                if (child.killed && !step.continueAfterKill) break;
            }
            if (!settled && !(readySeen && step.asyncReady)) {
                settleReject(this.fatal ?? new types_1.RemoteError('CONNECTION_CLOSED', 'ssh exited'));
            }
        });
    }
    async attemptWithForwardRetry() {
        try {
            return await this.attempt();
        }
        catch (err) {
            if (!this.retryForwardFailure()) {
                throw err;
            }
            return this.attempt();
        }
    }
}
const artifacts = { remotePath: '/srv' };
module.exports = { SshConnection, types_1 };
"""

CONNECTION_TEST_RUNNER = r"""
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const patchedPath = process.argv[1];
const repoRoot = process.argv[2];
const { ForwardStore } = require(path.join(repoRoot, 'lab', 'ssh-forward-store.cjs'));
const sshProxyMod = require(path.join(repoRoot, 'lab', 'ssh-proxy.cjs'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conn-test-'));
const encryption = {
    isAvailable: () => true,
    encrypt: s => Buffer.from(s),
    decrypt: b => b.toString(),
};
const store = new ForwardStore({ file: path.join(tmp, 'ssh-forwards.json'), encryption });
const gate = {
    port: async () => 45000,
    expectCheck: () => ({ path: '/agy-lab-ssh-check/test', value: 'ok' }),
};
const proxy = sshProxyMod.createSshProxy({
    store,
    gate,
    hasConnections: () => true,
    log: () => {},
});

const stubProxy = {
    ...sshProxyMod,
    prepare: (...a) => proxy.prepare(...a),
    statusLine: (...a) => proxy.statusLine(...a),
};
const stubStore = { routeFromConfig: () => 'route-1' };

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === '../lab/ssh-proxy.cjs') return stubProxy;
    if (request === '../lab/ssh-forward-store.cjs') return stubStore;
    return origLoad.call(this, request, parent, isMain);
};

const { SshConnection } = require(patchedPath);

(async () => {
    try {
        // 1. Auto-reconnect (attachOnly: true) fails immediately as retryable even with overrides, ignoring trailing READY.
        const autoConn = new SshConnection({
            labHostId: 'host-auto',
            attachOnly: true,
            testOverrides: { labForwardRetryDelaysMs: [10, 20] },
            steps: [{
                continueAfterKill: true,
                events: [
                    { type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS },
                    { type: 'ready' },
                ],
            }],
        });
        await assert.rejects(() => autoConn.attemptWithForwardRetry(), err => {
            assert.equal(err.code, 'CONNECTION_FAILED');
            assert.equal(err.retryable, true);
            assert.equal(err.explainsItself, true);
            assert.equal(err.message, sshProxyMod.FORWARD_UNAVAILABLE_MESSAGE);
            return true;
        });
        assert.equal(autoConn.attempts.length, 1);
        assert.deepEqual(autoConn.sleeps, []);

        // 2. Manual reconnect (attachOnly: false) retries with backoff until port is released.
        const manualConn = new SshConnection({
            labHostId: 'host-manual',
            attachOnly: false,
            testOverrides: { labForwardRetryDelaysMs: [10, 20, 40] },
            steps: [
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
                { events: [{ type: 'ready' }] },
            ],
        });
        const recovered = await manualConn.attemptWithForwardRetry();
        assert.equal(recovered.ok, true);
        assert.equal(recovered.attempt, 2);
        assert.deepEqual(manualConn.sleeps, [10, 20]);
        assert.ok(manualConn.statuses.some(s => s.includes('Waiting for the model forward')));

        // 3. Exhausted retries on manual reconnect reject with retryable, self-explaining error.
        const exhausted = new SshConnection({
            labHostId: 'host-exhausted',
            attachOnly: false,
            testOverrides: { labForwardRetryDelaysMs: [5, 10] },
            steps: [
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
            ],
        });
        await assert.rejects(() => exhausted.attemptWithForwardRetry(), err => {
            assert.equal(err.code, 'CONNECTION_FAILED');
            assert.equal(err.retryable, true);
            assert.equal(err.explainsItself, true);
            return true;
        });
        assert.equal(exhausted.attempts.length, 3);
        assert.deepEqual(exhausted.sleeps, [5, 10]);

        // 4. Interactive askpass prompt suppresses silent retry loop to avoid repeated password/2FA prompts.
        const prompted = new SshConnection({
            labHostId: 'host-prompted',
            attachOnly: false,
            testOverrides: { labForwardRetryDelaysMs: [5, 10] },
            steps: [
                { prompt: true, events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
            ],
        });
        await assert.rejects(() => prompted.attemptWithForwardRetry(), err => {
            assert.equal(err.code, 'CONNECTION_FAILED');
            assert.equal(err.retryable, true);
            assert.equal(err.explainsItself, true);
            return true;
        });
        assert.equal(prompted.attempts.length, 1);
        assert.deepEqual(prompted.sleeps, []);

        // 5. Cancellation during backoff wait aborts immediately without another attempt.
        const cancelled = new SshConnection({
            labHostId: 'host-cancel',
            attachOnly: false,
            testOverrides: { labForwardRetryDelaysMs: [5000] },
            steps: [
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
            ],
        });
        const cancelPromise = cancelled.attemptWithForwardRetry();
        setTimeout(() => cancelled.dispose(), 20);
        await assert.rejects(() => cancelPromise, err => err.code === 'CANCELLED');
        assert.equal(cancelled.attempts.length, 1);

        // 6. Alias reconnect followed by transient forward unavailability preserves labExistingForward.
        const orig = await proxy.prepare('alias-origin', 'route-orig');
        const aliasConn = new SshConnection({
            labHostId: 'alias-second',
            attachOnly: false,
            testOverrides: { labForwardRetryDelaysMs: [10, 20] },
            steps: [
                { events: [{ type: 'status', text: `${sshProxyMod.ALIAS_STATUS}${orig.port}:${orig.marker}` }] },
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
                { events: [{ type: 'ready' }] },
            ],
        });
        const aliasResult = await aliasConn.attemptWithForwardRetry();
        assert.equal(aliasResult.ok, true);
        assert.equal(aliasResult.attempt, 2);
        assert.equal(aliasConn.attempts[1].labRemote.port, orig.port);
        assert.equal(aliasConn.attempts[2].labRemote.port, orig.port);
        assert.equal(aliasConn.attempts[2].labRemote.offer, false);
        assert.deepEqual(aliasConn.sleeps, [10]);

        // 7. Non-Lab otherForwardFailed still retries once via upstream retryForwardFailure() and resets attempt state.
        const otherForward = new SshConnection({
            failOtherForward: true,
            steps: [
                { stderrPartial: 'partial-line', events: [] },
                { events: [{ type: 'ready' }] },
            ],
        });
        const otherResult = await otherForward.attemptWithForwardRetry();
        assert.equal(otherResult.ok, true);
        assert.equal(otherForward.attempts.length, 2);
        assert.equal(otherForward.attempts[1].stderrPartialAtStart, '');
        assert.deepEqual(otherForward.attempts[1].serverFeaturesAtStart, []);
        assert.equal(otherForward.exitOnForwardFailure, false);

        // 8. Deadline cutoff (remaining <= delay) fails immediately without sleeping past connectTimeoutMs.
        const deadlineConn = new SshConnection({
            labHostId: 'host-deadline',
            attachOnly: false,
            connectTimeoutMs: 5,
            testOverrides: { labForwardRetryDelaysMs: [500] },
            steps: [
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
            ],
        });
        await assert.rejects(() => deadlineConn.attemptWithForwardRetry(), err => {
            assert.equal(err.code, 'CONNECTION_FAILED');
            assert.equal(err.retryable, true);
            assert.equal(err.message, sshProxyMod.FORWARD_UNAVAILABLE_MESSAGE);
            return true;
        });
        assert.equal(deadlineConn.attempts.length, 1);
        assert.deepEqual(deadlineConn.sleeps, []);

        // 9. Second alias change after a forward retry triggers the repeated-alias-change error cleanly,
        // and resetForRetry clears leaked features / partial stderr between attempts.
        const orig2 = await proxy.prepare('alias-origin-2', 'route-orig-2');
        const doubleAlias = new SshConnection({
            labHostId: 'alias-third',
            attachOnly: false,
            testOverrides: { labForwardRetryDelaysMs: [5] },
            steps: [
                {
                    stderrPartial: 'leaked',
                    events: [
                        { type: 'features', features: ['ui-bootstrap'] },
                        { type: 'status', text: `${sshProxyMod.ALIAS_STATUS}${orig.port}:${orig.marker}` },
                    ],
                },
                { events: [{ type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS }] },
                { events: [{ type: 'status', text: `${sshProxyMod.ALIAS_STATUS}${orig2.port}:${orig2.marker}` }] },
            ],
        });
        await assert.rejects(() => doubleAlias.attemptWithForwardRetry(), err => {
            assert.equal(err.code, 'CONNECTION_FAILED');
            assert.match(err.message, /SSH 转发多次变化/);
            return true;
        });
        assert.equal(doubleAlias.attempts[1].stderrPartialAtStart, '');
        assert.deepEqual(doubleAlias.attempts[1].serverFeaturesAtStart, []);

        // 10. UNAVAILABLE_STATUS arriving after readySeen (while onReady is in flight) is ignored.
        const lateUnavailable = new SshConnection({
            labHostId: 'host-late',
            attachOnly: true,
            steps: [{
                asyncReady: true,
                events: [
                    { type: 'ready' },
                    { type: 'status', text: sshProxyMod.UNAVAILABLE_STATUS },
                ],
            }],
        });
        const lateResult = await lateUnavailable.attemptWithForwardRetry();
        assert.equal(lateResult.ok, true);

        console.log('OK');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})();
"""


@unittest.skipUnless(shutil.which("node"), "needs node")
class SshConnectionForwardRetryPatchTest(unittest.TestCase):
    def test_patched_connection_retries_unavailable_forward_safely(self):
        repo_root = Path(__file__).resolve().parent.parent
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            conn_file = remote / "sshConnection.js"
            conn_file.write_text(SSH_CONNECTION_FIXTURE, encoding="utf-8")
            patch_connection(remote)
            result = subprocess.run(
                ["node", "-e", CONNECTION_TEST_RUNNER, str(conn_file), str(repo_root)],
                check=True,
                capture_output=True,
                text=True,
            )
        self.assertEqual(result.stdout.strip(), "OK")


if __name__ == "__main__":
    unittest.main()
