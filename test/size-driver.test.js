'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SizeDriver, clientEnv, ensureSpawnHelper } = require('../lib/size-driver');

// Fake pty + fake clock: no real herdr, no waiting.
function setup({ spawnThrows = false } = {}) {
  const h = { time: 0, procs: [], timers: [], spawns: 0, resizes: [] };
  const ptyModule = {
    spawn() {
      h.spawns++;
      if (spawnThrows) throw new Error('posix_spawnp failed.');
      const p = {
        pid: h.spawns,
        onData() {},
        onExit(fn) { p.exit = (exitCode = 1) => fn({ exitCode }); },
        resize(cols, rows) { h.resizes.push([cols, rows]); },
        kill() {},
      };
      h.procs.push(p);
      return p;
    },
  };
  const setTimer = (fn, ms) => { h.timers.push({ fn, ms }); return h.timers.length; };
  h.driver = new SizeDriver({ ptyModule, now: () => h.time, setTimer });
  h.exitAfter = (ms) => { h.time += ms; h.procs.at(-1).exit(); };
  h.runTimer = () => { const t = h.timers.shift(); h.time += t.ms; t.fn(); return t.ms; };
  return h;
}

test('a client that keeps dying is retried with backoff, then left alone', () => {
  const h = setup();
  h.driver.setPaneSize(60, 30);
  const delays = [];
  for (;;) {
    h.exitAfter(100);
    if (!h.timers.length) break;
    delays.push(h.runTimer());
    assert.ok(delays.length < 50, 'never gave up');
  }
  assert.deepStrictEqual(delays, [2000, 4000, 8000, 16000]);
  assert.strictEqual(h.spawns, 5);

  h.driver.setPaneSize(70, 40); // another browser visit
  assert.strictEqual(h.spawns, 5);
});

test('a spawn that throws counts toward the same limit', () => {
  const h = setup({ spawnThrows: true });
  h.driver.setPaneSize(60, 30);
  while (h.timers.length && h.spawns < 50) h.runTimer();
  for (let i = 0; i < 20; i++) h.driver.setPaneSize(50 + i, 30);
  assert.strictEqual(h.spawns, 5);
});

test('a resize during the wait does not skip the backoff', () => {
  const h = setup();
  h.driver.setPaneSize(60, 30);
  h.exitAfter(100);
  h.driver.setPaneSize(70, 40);
  assert.strictEqual(h.spawns, 1);
  h.runTimer();
  assert.strictEqual(h.spawns, 2);
  assert.strictEqual(h.driver.cols, 71);
});

test('a client that ran for a while is always restarted', () => {
  const h = setup();
  h.driver.setPaneSize(60, 30);
  for (let i = 0; i < 20; i++) {
    h.exitAfter(60000);
    assert.strictEqual(h.runTimer(), 2000);
  }
  assert.strictEqual(h.spawns, 21);
});

test('the client does not inherit the pane it was started from', () => {
  const env = clientEnv({
    PATH: '/bin', HERDR_SOCKET_PATH: '/s', TERM: 'dumb',
    HERDR_ENV: '1', HERDR_PANE_ID: 'p', HERDR_TAB_ID: 't', HERDR_WORKSPACE_ID: 'w', HERDR_PLUGIN_ROOT: '/x',
  });
  assert.deepStrictEqual(env, { PATH: '/bin', HERDR_SOCKET_PATH: '/s', TERM: 'xterm-256color' });
});

test('spawn-helper gets its execute bit on macOS', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-web-'));
  try {
    const dir = path.join(root, 'prebuilds', `darwin-${process.arch}`);
    fs.mkdirSync(dir, { recursive: true });
    const helper = path.join(dir, 'spawn-helper');
    fs.writeFileSync(helper, '', { mode: 0o644 });
    ensureSpawnHelper('linux', root);
    assert.strictEqual(fs.statSync(helper).mode & 0o111, 0);
    ensureSpawnHelper('darwin', root);
    assert.strictEqual(fs.statSync(helper).mode & 0o111, 0o111);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
