const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright');

if (process.platform !== 'linux') {
  console.log('SKIP native window-state checks require a Linux desktop session and tmux');
  process.exit(0);
}

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-window-states-'));
const tmuxDir = path.join(profile, 'tmux');
fs.mkdirSync(tmuxDir, { mode: 0o700 });
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, 'default');
const env = { ...process.env, IDE_TEST_MODE: '1', IDE_TEST_USER_DATA: profile,
  TMUX_TMPDIR: tmuxDir, TMUX: '', ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out: ${label}`);
}

function clients() {
  const output = execFileSync('tmux', ['-S', socket, 'list-clients', '-F',
    '#{session_name} #{client_pid} #{client_width} #{client_height}'], { env, encoding: 'utf8' }).trim();
  return output ? output.split('\n').sort().map(line => {
    const [session, pid, cols, rows] = line.split(' ');
    return { session, pid: Number(pid), cols: Number(cols), rows: Number(rows) };
  }) : [];
}

async function view(page) {
  return page.evaluate(() => {
    const grid = appInstance.gridManager;
    const rect = grid.container.getBoundingClientRect();
    return { width: grid.container.clientWidth, height: grid.container.clientHeight,
      outerWidth: rect.width, outerHeight: rect.height, heightLimit: grid._workspaceHeight(),
      viewport: [innerWidth, innerHeight],
      minimized: grid._windowMinimized, hidden: document.hidden,
      panes: [...appInstance.panes.values()].map(pane => {
        const bounds = pane.container.getBoundingClientRect();
        const layout = grid.layouts.get(pane.id);
        return { id: pane.id, visible: bounds.width > 0 && bounds.height > 0,
          custom: layout.custom,
          expectedDimensions: pane.fitAddon.proposeDimensions() || null,
          expectedHeight: grid.maximizedPaneId === pane.id ? grid.container.clientHeight
            : layout.custom ? Math.min(layout.preferredHeight ?? layout.height, grid._workspaceHeight()) : null,
          x: bounds.left - rect.left + grid.container.scrollLeft,
          y: bounds.top - rect.top + grid.container.scrollTop,
          width: bounds.width, height: bounds.height, ...pane.getDimensions() };
      }) };
  });
}

function valid(state, backend) {
  const panes = state.panes.filter(pane => pane.visible);
  return !state.hidden && !state.minimized && panes.length > 0
    && panes.every(pane => pane.y >= -1 && pane.y + pane.height <= state.height + 1
      && (pane.expectedHeight === null || Math.abs(pane.height - pane.expectedHeight) < 1)
      && pane.expectedDimensions?.cols === pane.cols && pane.expectedDimensions?.rows === pane.rows
      && backend.some(client => client.session === `ide-${pane.id}` && client.cols === pane.cols && client.rows === pane.rows))
    && panes.every((a, index) => panes.slice(index + 1).every(b =>
      a.x + a.width + 9 <= b.x || b.x + b.width + 9 <= a.x
      || a.y + a.height + 9 <= b.y || b.y + b.height + 9 <= a.y));
}

async function settled(app, page, original) {
  let previous;
  await until(async () => {
    const state = await view(page);
    const content = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
    if (state.viewport.some((size, index) => Math.abs(size - content[index]) > 1)) return false;
    if (original && (Math.abs(state.outerWidth - original.outerWidth) > 1 || Math.abs(state.outerHeight - original.outerHeight) > 1)) return false;
    const current = JSON.stringify(state);
    const ready = current === previous && valid(state, clients());
    previous = current;
    return ready;
  }, 'visible panes and native PTYs to settle');
  return view(page);
}

function restoredGeometry(before, after, message) {
  // Scrollbar changes may alter the usable content height slightly on
  // restore. Automatic panes follow that height; chosen sizes remain intact.
  for (const pane of before.panes.filter(pane => pane.custom && pane.visible)) {
    const restored = after.panes.find(candidate => candidate.id === pane.id);
    assert.equal(restored.width, pane.width, message);
    assert.equal(restored.height, Math.min(pane.height, after.heightLimit), message);
  }
  if (before.width === after.width && before.height === after.height) {
    assert.deepEqual(after, before, message);
  }
}

async function action(app, method) {
  await app.evaluate(({ BrowserWindow }, method) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (method === 'enter') window.setFullScreen(true);
    else if (method === 'leave') window.setFullScreen(false);
    else window[method]();
    if (method === 'restore') window.focus();
  }, method);
  await until(() => app.evaluate(({ BrowserWindow }, method) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (method === 'enter' || method === 'leave') return window.isFullScreen() === (method === 'enter');
    if (method === 'maximize' || method === 'unmaximize') return window.isMaximized() === (method === 'maximize');
    return window.isMinimized() === (method === 'minimize');
  }, method), method);
}

(async () => {
  let app;
  try {
    app = await electron.launch({ executablePath: process.env.ORION_BINARY || undefined,
      args: process.env.ORION_BINARY ? [] : [root], env });
    assert.equal(await app.evaluate(({ app }) => app.getVersion()), require('../package.json').version);
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await until(() => page.evaluate(() => window.appInstance?.panes.size === 4
      && [...appInstance.panes.values()].every(p => p.status === 'running')), 'startup');
    await page.evaluate(async () => {
      document.getElementById('modal-orphans').classList.add('hidden');
      await appInstance.createPane({ id: 'pane-5' });
      await appInstance.createPane({ id: 'pane-6' });
    });
    await settled(app, page); // No forced fit: startup itself must size the PTYs.
    const pids = clients().map(client => client.pid);
    const originalBounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());

    async function minimizeRestore() {
      const before = await settled(app, page);
      const backend = clients();
      await action(app, 'minimize');
      await until(() => page.evaluate(() => appInstance.gridManager._windowMinimized === true), 'renderer minimize notification');
      await sleep(200);
      assert.deepEqual(clients(), backend, 'minimizing must not resize or restart terminal processes');
      await action(app, 'restore');
      restoredGeometry(before, await settled(app, page, before), 'restoring must recover chosen pane geometry');
    }

    for (const preset of ['2x3', '3x2']) {
      await page.evaluate(preset => {
        appInstance.setGridPreset(preset);
        const grid = appInstance.gridManager;
        const pane = grid.panes.get('pane-1');
        const before = { ...grid.layouts.get(pane.id) };
        grid._resizePane(pane, before, 'xy', 90, grid._workspaceHeight() - 25 - before.height);
        appInstance.focusPane(pane.id);
      }, preset);
      const normal = await settled(app, page);
      await minimizeRestore();
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600));
      await settled(app, page);
      await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), originalBounds);
      const recovered = await settled(app, page, normal);
      restoredGeometry(normal, recovered, 'shrinking then restoring the window must recover chosen heights');
      await action(app, 'maximize');
      await settled(app, page);
      await action(app, 'unmaximize');
      restoredGeometry(normal, await settled(app, page, normal), 'maximize/unmaximize preserves chosen pane sizes');

      await action(app, 'enter');
      await settled(app, page);
      await page.evaluate(() => {
        const grid = appInstance.gridManager;
        const pane = grid.panes.get('pane-1');
        const before = { ...grid.layouts.get(pane.id) };
        grid._resizePane(pane, before, 'y', 0, grid._workspaceHeight() - 20 - before.height);
      });
      const fullscreen = await settled(app, page);
      await action(app, 'leave');
      await settled(app, page);
      await action(app, 'enter');
      restoredGeometry(fullscreen, await settled(app, page, fullscreen), 'fullscreen sizes survive leaving and reentering fullscreen');
      await action(app, 'leave');
      await settled(app, page);

      await page.evaluate(() => { appInstance.focusPane('pane-2'); appInstance.gridManager.setMaximizedPane('pane-2'); });
      await settled(app, page);
      await minimizeRestore();
      await action(app, 'enter');
      await settled(app, page);
      await action(app, 'leave');
      await settled(app, page);
      await page.evaluate(() => appInstance.gridManager.setMaximizedPane(null));
      await settled(app, page);
      assert.deepEqual(clients().map(client => client.pid), pids, 'window changes keep the same six terminal processes');
      console.log(`PASS ${preset}: real minimize/restore, maximize, fullscreen, expanded panes, saved geometry and native PTY fitting`);
    }
    assert.deepEqual(errors, []);
  } finally {
    // Close this test's server first: tmux inherits Electron's output handles.
    try { execFileSync('tmux', ['-S', socket, 'kill-server'], { env, stdio: 'ignore' }); } catch {}
    if (app) await app.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
