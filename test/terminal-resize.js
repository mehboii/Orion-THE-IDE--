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

function unchangedOtherSizes(before, after, changedIndex) {
  before.forEach((bounds, index) => {
    if (index !== changedIndex) {
      for (const dimension of ['width', 'height', 'cols', 'rows']) {
        assert.equal(after[index][dimension], bounds[dimension], `terminal ${index} must retain its ${dimension}`);
      }
    }
  });
}

function noOverlap(bounds) {
  for (let a = 0; a < bounds.length; a++) for (let b = a + 1; b < bounds.length; b++) {
    const first = bounds[a], second = bounds[b];
    assert(first.x + first.width + 9 <= second.x || second.x + second.width + 9 <= first.x
      || first.y + first.height + 9 <= second.y || second.y + second.height + 9 <= first.y,
    `terminals ${a} and ${b} must have space between them`);
  }
}

function staysAnchored(before, after, index) {
  assert.equal(after[index].x, before[index].x, 'resized terminal stays anchored horizontally');
  assert.equal(after[index].y, before[index].y, 'resized terminal stays anchored vertically');
}

async function withinVerticalBounds(page) {
  const overflow = await page.evaluate(() => {
    const area = grid.container.getBoundingClientRect();
    return [...grid.panes.values()].map(pane => {
      const rect = pane.container.getBoundingClientRect();
      return { id: pane.id, top: rect.top, bottom: rect.bottom };
    }).filter(rect => rect.top < area.top - 1 || rect.bottom > area.top + grid.container.clientHeight + 1);
  });
  assert.deepEqual(overflow, [], 'all terminal headers and bottom resize edges must remain inside the workspace');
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
      await page.evaluate(preset => grid.setPreset(preset), preset);
      await settle(page);
      await page.evaluate(() => {
        const pane = grid.panes.get('pane-0');
        const before = { ...grid.layouts.get(pane.id) };
        grid._resizePane(pane, before, 'xy', 80, 700 - before.height);
      });
      await settle(page);
      const normal = await snapshot(page);
      await page.setViewportSize({ width: 1000, height: 450 });
      await settle(page);
      await withinVerticalBounds(page);
      noOverlap(await snapshot(page));
      await page.locator(handleSelector(0, 'x')).focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowLeft');
      await settle(page);
      await page.setViewportSize({ width: 1200, height: 800 });
      await settle(page);
      assert.deepEqual(await snapshot(page), normal, 'returning to the original window restores chosen terminal sizes and positions');

      const calls = await page.evaluate(() => resizeCalls.length);
      await page.evaluate(() => { grid.container.style.display = 'none'; grid.reflowAll(); });
      await settle(page);
      assert.equal(await page.evaluate(() => resizeCalls.length), calls, 'a hidden workspace must not resize PTYs');
      await page.evaluate(() => { grid.container.style.display = 'block'; });
      await settle(page);
      assert.deepEqual(await snapshot(page), normal, 'a hidden and restored workspace retains its geometry');

      await page.setViewportSize({ width: 1600, height: 1100 });
      await settle(page);
      await page.evaluate(() => {
        const pane = grid.panes.get('pane-0');
        const before = { ...grid.layouts.get(pane.id) };
        grid._resizePane(pane, before, 'y', 0, 950 - before.height);
      });
      await settle(page);
      const fullscreen = await snapshot(page);
      await page.setViewportSize({ width: 1200, height: 800 });
      await settle(page);
      await withinVerticalBounds(page);
      await page.locator(handleSelector(0, 'y')).focus();
      await page.keyboard.press('Shift+ArrowDown');
      await settle(page);
      await page.setViewportSize({ width: 1600, height: 1100 });
      await settle(page);
      assert.deepEqual(await snapshot(page), fullscreen, 'fullscreen pane sizes survive leaving and reentering fullscreen');
      await page.setViewportSize({ width: 1200, height: 800 });
      await settle(page);
    }
    console.log('PASS smaller windows, hidden workspaces and fullscreen round trips preserve chosen pane geometry');

    for (const preset of ['2x3', '3x2']) {
      for (const index of [0, 5]) {
        await page.evaluate(preset => grid.setPreset(preset), preset);
        await settle(page);
        const before = await snapshot(page);
        await drag(page, handleSelector(index, 'y'), 0, 2000);
        const capped = await snapshot(page);
        await withinVerticalBounds(page);
        unchangedOtherSizes(before, capped, index);
        noOverlap(capped);
        await page.locator(handleSelector(index, 'y')).focus();
        for (let step = 0; step < 5; step++) await page.keyboard.press('Shift+ArrowDown');
        await settle(page);
        assert.equal((await snapshot(page))[index].height, capped[index].height, 'keyboard resizing also stops at the bottom boundary');
        await drag(page, handleSelector(index, 'y'), 0, -60);
        assert(Math.abs((await snapshot(page))[index].height - capped[index].height + 60) < 2, 'terminal can shrink again after reaching the boundary');
        await withinVerticalBounds(page);
        await drag(page, handleSelector(index, 'xy'), 20, 2000);
        await withinVerticalBounds(page);
        noOverlap(await snapshot(page));
      }
    }
    console.log('PASS vertical resizing stops inside the application in both layouts, including bottom-row terminals and keyboard resizing');

    for (const preset of ['2x3', '3x2']) {
      for (let index = 0; index < 6; index++) {
        await page.evaluate(preset => grid.setPreset(preset), preset);
        await settle(page);
        const before = await snapshot(page);
        await drag(page, handleSelector(index, 'x'), 60, 0);
        const wider = await snapshot(page);
        assert(Math.abs(wider[index].width - before[index].width - 60) < 2, 'width follows pointer');
        assert(wider[index].cols > before[index].cols, 'xterm columns refit');
        unchangedOtherSizes(before, wider, index);
        staysAnchored(before, wider, index);
        noOverlap(wider);
        await drag(page, handleSelector(index, 'y'), 0, 40);
        const taller = await snapshot(page);
        const heightGrowth = taller[index].height - wider[index].height;
        assert(heightGrowth >= -1 && heightGrowth <= 41, 'height follows pointer until reaching the workspace boundary');
        if (heightGrowth > 20) assert(taller[index].rows > wider[index].rows, 'xterm rows refit');
        unchangedOtherSizes(before, taller, index);
        staysAnchored(before, taller, index);
        noOverlap(taller);
        await withinVerticalBounds(page);
        await drag(page, handleSelector(index, 'xy'), 30, 25);
        const larger = await snapshot(page);
        assert(Math.abs(larger[index].width - taller[index].width - 30) < 2,
          `${preset} pane ${index}: corner changes width (${taller[index].width} -> ${larger[index].width})`);
        assert(larger[index].height >= taller[index].height - 1 && larger[index].height <= taller[index].height + 26,
          'corner changes height within the workspace boundary');
        unchangedOtherSizes(before, larger, index);
        staysAnchored(before, larger, index);
        noOverlap(larger);
        await withinVerticalBounds(page);
      }
      console.log(`PASS ${preset}: all six terminals resize without overlap; neighbors move aside and retain their sizes and xterm dimensions`);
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
    unchangedOtherSizes(beforeKeys, afterKeys, 0);
    noOverlap(afterKeys);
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
    await page.mouse.move(rect.x + rect.width / 2, rect.y + 40);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    assert.equal(await page.locator('.pane-resize-handle.dragging').count(), 0, 'window changes cancel the old resize gesture');
    await page.mouse.move(rect.x + 75, rect.y + 40);
    await page.mouse.up();
    await settle(page);
    assert.deepEqual(await snapshot(page), canceled, 'an old pointer movement cannot resize panes after a window transition');
    await page.mouse.move(rect.x + rect.width / 2, rect.y + 40);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.equal(await page.locator('.pane-resize-handle.dragging').count(), 1, 'focusing the app does not cancel a new resize gesture');
    await page.mouse.move(rect.x + rect.width / 2 + 30, rect.y + 40);
    await page.mouse.up();
    await settle(page);
    assert(Math.abs((await snapshot(page))[0].width - canceled[0].width - 30) < 2, 'the first resize after focusing works');
    await page.locator(handleSelector(0, 'x')).dblclick();
    await settle(page);
    console.log('PASS pointer cancellation and unrelated touch handling');

    const beforeMinimum = await snapshot(page);
    await drag(page, handleSelector(0, 'xy'), -1500, -1500);
    const minimum = await snapshot(page);
    assert.equal(minimum[0].width, 120);
    assert.equal(minimum[0].height, 80);
    unchangedOtherSizes(beforeMinimum, minimum, 0);
    noOverlap(minimum);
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
    unchangedOtherSizes(beforeMove, moved, 0);
    noOverlap(moved);
    console.log('PASS header dragging moves neighbors out of the way without resizing them');
    await withinVerticalBounds(page);

    const moveRect = await page.locator(`${paneSelector(0)} .pane-header`).boundingBox();
    await page.mouse.move(moveRect.x + 2, moveRect.y + moveRect.height / 2);
    await page.mouse.down();
    await page.mouse.move(moveRect.x + 2, moveRect.y + 2000, { steps: 6 });
    await page.mouse.up();
    await settle(page);
    await withinVerticalBounds(page);
    noOverlap(await snapshot(page));
    const atBottom = await snapshot(page);

    await drag(page, handleSelector(0, 'xy'), 1100, 700);
    const oversized = await snapshot(page);
    unchangedOtherSizes(atBottom, oversized, 0);
    staysAnchored(atBottom, oversized, 0);
    noOverlap(oversized);
    await withinVerticalBounds(page);
    assert(await page.evaluate(() => grid.container.scrollWidth > grid.container.clientWidth
      && grid.container.scrollHeight <= grid.container.clientHeight), 'workspace scrolls horizontally while terminals remain within its height');
    await page.setViewportSize({ width: 1000, height: 650 });
    await settle(page);
    assert.equal((await snapshot(page))[0].width, oversized[0].width, 'custom width survives window resizing');
    await withinVerticalBounds(page);
    noOverlap(await snapshot(page));
    await page.evaluate(() => grid.setMaximizedPane('pane-0'));
    await page.evaluate(() => grid.removePaneFromGrid('pane-0'));
    await settle(page);
    assert.equal(await page.locator('.terminal-pane:visible').count(), 5);
    assert.equal(await page.evaluate(() => grid.layouts.has('pane-0')), false);
    noOverlap(await snapshot(page));
    for (const preset of ['2x3', '3x2']) {
      await page.evaluate(preset => grid.setPreset(preset), preset);
      await settle(page);
      for (let step = 0; step < 20; step++) {
        const index = step % 5;
        const before = await snapshot(page);
        await page.evaluate(({ index, step }) => {
          const pane = [...grid.panes.values()][index];
          const layout = { ...grid.layouts.get(pane.id) };
          grid._resizePane(pane, layout, 'xy', 200 + step % 4 * 125 - layout.width,
            100 + step % 3 * 90 - layout.height);
        }, { index, step });
        await settle(page);
        const after = await snapshot(page);
        unchangedOtherSizes(before, after, index);
        staysAnchored(before, after, index);
        noOverlap(after);
        await withinVerticalBounds(page);
        await page.evaluate(() => grid._applyLayouts());
        assert.deepEqual(await snapshot(page), after, 'reapplying layouts must not move panes again');
      }
    }
    console.log('PASS repeated mixed-size growth and shrinkage remain stable without overlap or layout drift');
    await page.setViewportSize({ width: 1000, height: 90 });
    await settle(page);
    await withinVerticalBounds(page);
    noOverlap(await snapshot(page));
    console.log('PASS moving, corner resizing and shrinking the application keep all terminal edges inside the visible height');
    assert.deepEqual(errors, [], 'no browser errors');
    assert(await page.evaluate(() => resizeCalls.every(call => call.cols > 1 && call.rows > 1)));
    console.log('PASS horizontal workspace scrolling, height limits after window resize, PTY dimensions and expanded-pane removal');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
