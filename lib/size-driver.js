// Drives the herdr runtime size. The JSON socket API cannot resize the
// headless runtime (fixed 80x24) — but the runtime follows the foreground
// attached client's terminal size. So we keep a real `herdr` TUI client
// alive inside a node-pty and resize that pty to what the web UI wants.
// Calibration (herdr 0.7.5, sidebar hidden): pane = (cols-1) x (rows-2).
'use strict';

const fs = require('fs');
const path = require('path');

// node-pty is optional (native build): without it the herdr runtime stays at
// its 80x24 headless default instead of following the phone's viewport.
let pty = null;
try { pty = require('node-pty'); } catch (e) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', module: 'size-driver', event: 'node-pty-unavailable', detail: 'runtime size fixed at 80x24', error: e.message }));
}

const CHROME_COLS = 1;
const CHROME_ROWS = 2;

// A client that dies this soon after starting never really worked.
const FAST_EXIT_MS = 10000;
const RESPAWN_MS = 2000;       // doubles after every failed start in a row
const MAX_FAILED_STARTS = 5;   // then stop: every start can leak ptys on macOS

// Set by herdr inside its own panes. When this server was started from one,
// passing them on makes the client refuse to run ("nested herdr is disabled").
const PANE_ENV = ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID'];

function clientEnv(env = process.env) {
  const out = { ...env, TERM: 'xterm-256color' };
  for (const key of Object.keys(out)) {
    if (PANE_ENV.includes(key) || key.startsWith('HERDR_PLUGIN_')) delete out[key];
  }
  return out;
}

function jlog(level, event, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, module: 'size-driver', event, ...extra }));
}

// node-pty 1.1.0's npm package ships the macOS spawn-helper without its execute
// bit, so every spawn fails with "posix_spawnp failed" (node-pty #850).
function ensureSpawnHelper(platform = process.platform, root = null) {
  if (platform !== 'darwin') return;
  try {
    const dir = root || path.dirname(require.resolve('node-pty/package.json'));
    const helper = path.join(dir, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
    if (!fs.existsSync(helper)) return;
    const mode = fs.statSync(helper).mode;
    if ((mode & 0o111) !== 0o111) fs.chmodSync(helper, mode | 0o111);
  } catch (e) {
    jlog('warn', 'spawn-helper-chmod-failed', { error: e.message });
  }
}
if (pty) ensureSpawnHelper();

class SizeDriver {
  // The options exist for the tests.
  constructor({ ptyModule = pty, now = Date.now, setTimer = setTimeout } = {}) {
    this.pty = ptyModule;
    this.now = now;
    this.setTimer = setTimer;
    this.failedStarts = 0;     // in a row
    this.gaveUp = false;       // until the server restarts
    this.proc = null;
    this.cols = 0;
    this.rows = 0;
    this.stopped = false;
  }

  // Desired PANE size; chrome offsets are added here.
  setPaneSize(paneCols, paneRows) {
    if (!this.pty) return;
    const cols = Math.max(40, Math.min(140, paneCols + CHROME_COLS));
    const rows = Math.max(15, Math.min(70, paneRows + CHROME_ROWS));
    if (cols === this.cols && rows === this.rows && this.proc) return;
    this.cols = cols;
    this.rows = rows;
    if (!this.proc) {
      // A pending respawn picks up the new size; don't jump its delay.
      if (!this._respawnTimer) this._spawn();
    } else {
      try { this.proc.resize(cols, rows); jlog('info', 'resized', { cols, rows }); }
      catch (e) { jlog('error', 'resize-failed', { error: e.message }); this._respawn(); }
    }
  }

  _spawn() {
    if (this.stopped || this.gaveUp || !this.cols) return;
    const startedAt = this.now();
    try {
      this.proc = this.pty.spawn('herdr', [], {
        name: 'xterm-256color', cols: this.cols, rows: this.rows,
        env: clientEnv(),
      });
    } catch (e) {
      jlog('error', 'spawn-failed', { error: e.message });
      this.proc = null;
      this._startFailed();
      return;
    }
    jlog('info', 'spawned', { cols: this.cols, rows: this.rows, pid: this.proc.pid });
    this.proc.onData(() => {}); // discard rendered frames
    this.proc.onExit(({ exitCode }) => {
      const ranMs = this.now() - startedAt;
      jlog('warn', 'client-exited', { exitCode, ranMs });
      this.proc = null;
      if (this.stopped) return;
      if (ranMs < FAST_EXIT_MS) return this._startFailed();
      this.failedStarts = 0;
      this._respawn();
    });
  }

  _startFailed() {
    this.failedStarts++;
    if (this.failedStarts >= MAX_FAILED_STARTS) {
      this.gaveUp = true;
      jlog('error', 'giving-up', { failedStarts: this.failedStarts, detail: 'terminal size no longer follows the browser; fix the cause and restart herdr-web' });
      return;
    }
    this._respawn(RESPAWN_MS * 2 ** (this.failedStarts - 1));
  }

  _respawn(delayMs = RESPAWN_MS) {
    if (this.stopped || this._respawnTimer) return;
    this._respawnTimer = this.setTimer(() => {
      this._respawnTimer = null;
      if (!this.proc) this._spawn();
    }, delayMs);
  }

  stop() {
    this.stopped = true;
    if (this._respawnTimer) clearTimeout(this._respawnTimer);
    this.proc?.kill();
    this.proc = null;
  }
}

module.exports = { SizeDriver, clientEnv, ensureSpawnHelper };
