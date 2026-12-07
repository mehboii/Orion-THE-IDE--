const assert = require('assert/strict');
const path = require('path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const paneSelector = index => `.terminal-pane[data-pane-id="pane-${index}"]`;
const handleSelector = (index, axis) => `${paneSelector(index)} .pane-resize-${axis}`;

async function snapshot(page) {
  return page.evaluate(() => [...grid.panes.values()].map(pane => {
    const rect = pane.container.getBoundingClientRect();
    return { x: rect.x + grid.container.scrollLeft, y: rect.y + grid.container.scrollTop,
      width: rect.width, height: rect.height, ...pane.getDimensions() };
  }));
}

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function drag(page, selector, dx, dy) {
  await page.locator(selector).scrollIntoViewIfNeeded();
  const rect = await page.locator(selector).boundingBox();
  const corner = selector.endsWith('-xy');
  const x = rect.x + rect.width * (corner ? 0.8 : dx ? 0.5 : 0.25);
  const y = rect.y + rect.height * (corner ? 0.8 : dy ? 0.5 : 0.25);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
  await page.mouse.up();
  await settle(page);
}

function unchangedOthers(before, after, changedIndex) {
  before.forEach((bounds, index) => {
    if (index !== changedIndex) assert.deepEqual(after[index], bounds, `terminal ${index} must not move or resize`);
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<main id="grid" class="grid-container grid-layout-2x3" style="width:100vw;height:100vh;flex:none"></main>');
    await page.addStyleTag({ path: path.join(root, 'renderer/styles.css') });
    await page.addStyleTag({ path: require.resolve('@xterm/xterm/css/xterm.css') });
    await page.addScriptTag({ path: require.resolve('@xterm/xterm') });
    await page.addScriptTag({ path: require.resolve('@xterm/addon-fit') });
    await page.addScriptTag({ path: path.join(root, 'renderer/pane.js') });
    await page.addScriptTag({ path: path.join(root, 'renderer/grid.js') });
    await page.evaluate(async () => {
      window.resizeCalls = [];
      window.electronAPI = {
        resizePty: (id, cols, rows) => resizeCalls.push({ id, cols, rows }),
        writePty: () => {}
      };
      window.grid = new GridManager(document.getElementById('grid'));
      for (let i = 0; i < 6; i++) {
        const pane = new TerminalPane({ id: `pane-${i}`, cwd: '/tmp' });
        grid.addPaneToGrid(pane);
        await pane.init([{ id: 'shell', name: 'Shell' }]);
      }
    });
    await page.waitForFunction(() => resizeCalls.length >= 6);
    assert.equal(await page.locator('.grid-divider').count(), 0, 'shared dividers are removed');

    for (const preset of ['2x3', '3x2']) {
      for (let index = 0; index < 6; index++) {
        await page.evaluate(preset => grid.setPreset(preset), preset);
        await settle(page);
        const before = await snapshot(page);
        await drag(page, handleSelector(index, 'x'), 60, 0);
        const wider = await snapshot(page);
        assert(Math.abs(wider[index].width - before[index].width - 60) < 2, 'width follows pointer');
        assert(wider[index].cols > before[index].cols, 'xterm columns refit');
        unchangedOthers(before, wider, index);
        await drag(page, handleSelector(index, 'y'), 0, 40);
        const taller = await snapshot(page);
        assert(Math.abs(taller[index].height - wider[index].height - 40) < 2, 'height follows pointer');
        assert(taller[index].rows > wider[index].rows, 'xterm rows refit');
        unchangedOthers(before, taller, index);
        await drag(page, handleSelector(index, 'xy'), 30, 25);
        const larger = await snapshot(page);
        assert(Math.abs(larger[index].width - taller[index].width - 30) < 2,
          `${preset} pane ${index}: corner changes width (${taller[index].width} -> ${larger[index].width})`);
        assert(Math.abs(larger[index].height - taller[index].height - 25) < 2, 'corner changes height');
        unchangedOthers(before, larger, index);
      }
      console.log(`PASS ${preset}: all six terminals resize independently at either edge and corner; other positions and xterm dimensions stay unchanged`);
    }

    await page.evaluate(() => grid.setPreset('2x3'));
    await settle(page);
    const beforeKeys = await snapshot(page);
    await page.locator(handleSelector(0, 'xy')).focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');
    await settle(page);
    const afterKeys = await snapshot(page);
    assert(Math.abs(afterKeys[0].width - beforeKeys[0].width - 10) < 2);
    assert(Math.abs(afterKeys[0].height - beforeKeys[0].height - 50) < 2);
    unchangedOthers(beforeKeys, afterKeys, 0);
    await page.locator(handleSelector(0, 'xy')).dblclick({ position: { x: 12, y: 12 } });
    await settle(page);
    assert.deepEqual(await snapshot(page), beforeKeys, 'double-click resets only this pane');
    console.log('PASS keyboard resizing, larger Shift steps and individual reset');

    // An unrelated pointer must not interrupt an active resize.
    const rect = await page.locator(handleSelector(0, 'x')).boundingBox();
    await page.locator(handleSelector(0, 'x')).evaluate(el => {
      el.addEventListener('pointerdown', event => { window.dragPointerId = event.pointerId; }, { once: true });
    });
    await page.mouse.move(rect.x + rect.width / 2, rect.y + 40);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: dragPointerId + 1 })));
    assert.equal(await page.locator('.pane-resize-handle.dragging').count(), 1);
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: dragPointerId })));
    const canceled = await snapshot(page);
    await page.mouse.move(rect.x + 75, rect.y + 40);
    await page.mouse.up();
    await settle(page);
    assert.equal(await page.locator('.pane-resize-handle.dragging').count(), 0);
    assert.deepEqual(await snapshot(page), canceled, 'cancellation removes resize listeners');
    console.log('PASS pointer cancellation and unrelated touch handling');

    const beforeMinimum = await snapshot(page);
    await drag(page, handleSelector(0, 'xy'), -1500, -1500);
    const minimum = await snapshot(page);
    assert.equal(minimum[0].width, 120);
    assert.equal(minimum[0].height, 80);
    unchangedOthers(beforeMinimum, minimum, 0);
    const expand = page.locator(`${paneSelector(0)} .btn-expand-pane`);
    await expand.click();
    await settle(page);
    assert.equal(await page.locator('.terminal-pane:visible').count(), 1);
    assert((await snapshot(page))[0].width > 1190);
    const hidden = await page.evaluate(() => grid.panes.get('pane-1').getDimensions());
    await page.evaluate(() => grid.reflowAll());
    await settle(page);
    assert.deepEqual(await page.evaluate(() => grid.panes.get('pane-1').getDimensions()), hidden);
    await expand.click();
    await settle(page);
    assert.deepEqual(await snapshot(page), minimum, 'Restore preserves every individual size');
    console.log('PASS minimum sizes and Expand/Restore preserve all independent dimensions');

    await page.evaluate(() => grid.setPreset('2x3'));
    await settle(page);
    const beforeMove = await snapshot(page);
    const header = await page.locator(`${paneSelector(0)} .pane-header`).boundingBox();
    // The 5px header padding is a draggable area outside interactive controls.
    await page.mouse.move(header.x + 2, header.y + header.height / 2);
    await page.mouse.down();
    await page.mouse.move(header.x + 52, header.y + header.height / 2 + 65, { steps: 6 });
    await page.mouse.up();
    await settle(page);
    const moved = await snapshot(page);
    assert(Math.abs(moved[0].x - beforeMove[0].x - 50) < 2);
    assert(Math.abs(moved[0].y - beforeMove[0].y - 65) < 2);
    assert.equal(moved[0].cols, beforeMove[0].cols);
    assert.equal(moved[0].rows, beforeMove[0].rows);
    unchangedOthers(beforeMove, moved, 0);
    console.log('PASS header dragging moves only the selected terminal');

    await drag(page, handleSelector(0, 'xy'), 1100, 700);
    const oversized = await snapshot(page);
    unchangedOthers(moved, oversized, 0);
    assert(await page.evaluate(() => grid.container.scrollWidth > grid.container.clientWidth && grid.container.scrollHeight > grid.container.clientHeight));
    await page.setViewportSize({ width: 1000, height: 650 });
    await settle(page);
    assert.deepEqual((await snapshot(page))[0], oversized[0], 'custom sizes survive window resizing');
    await page.evaluate(() => grid.setMaximizedPane('pane-0'));
    await page.evaluate(() => grid.removePaneFromGrid('pane-0'));
    await settle(page);
    assert.equal(await page.locator('.terminal-pane:visible').count(), 5);
    assert.equal(await page.evaluate(() => grid.layouts.has('pane-0')), false);
    assert.deepEqual(errors, [], 'no browser errors');
    assert(await page.evaluate(() => resizeCalls.every(call => call.cols > 1 && call.rows > 1)));
    console.log('PASS workspace scrolling, custom sizes after window resize, PTY dimensions and expanded-pane removal');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
