class GridManager {
  constructor(containerElement) {
    this.container = containerElement;
    this.preset = '2x3';
    this.panes = new Map();
    this.layouts = new Map();
    this._layoutAnchorId = null;
    this.maximizedPaneId = null;
    this._reflowTimer = null;
    this._windowMinimized = false;
    this._initResizeObserver();
  }

  setPreset(preset) {
    if (!['2x3', '3x2'].includes(preset)) return;
    this.setMaximizedPane(null);
    this.preset = preset;
    this._layoutAnchorId = null;
    this.container.className = `grid-container grid-layout-${preset}`;
    this.container.scrollTo(0, 0);
    let slot = 0;
    for (const id of this.panes.keys()) {
      this.layouts.set(id, { slot: slot++, custom: false });
    }
    this._applyLayouts();
    this.reflowAll();
  }

  addPaneToGrid(pane) {
    this.panes.set(pane.id, pane);
    pane.canFit = () => this._canLayout()
      && (this.maximizedPaneId === null || this.maximizedPaneId === pane.id);
    const usedSlots = new Set([...this.layouts.values()].map(layout => layout.slot));
    let slot = 0;
    while (usedSlots.has(slot)) slot++;
    this.layouts.set(pane.id, { slot, custom: false });

    const expandButton = document.createElement('button');
    expandButton.className = 'pane-action-btn btn-expand-pane';
    expandButton.type = 'button';
    expandButton.textContent = 'Expand';
    expandButton.title = 'Expand terminal to fill workspace';
    expandButton.setAttribute('aria-label', expandButton.title);
    expandButton.setAttribute('aria-pressed', 'false');
    expandButton.addEventListener('mousedown', event => event.stopPropagation());
    expandButton.addEventListener('click', event => {
      event.stopPropagation();
      this.setMaximizedPane(this.maximizedPaneId === pane.id ? null : pane.id);
      pane.onFocus?.(pane.id);
    });
    pane.container.querySelector('.pane-header-right').prepend(expandButton);
    pane.container.addEventListener('pointerdown', () => this.bringPaneToFront(pane.id), true);
    this._installPaneControls(pane);
    this.container.appendChild(pane.container);
    this._applyLayouts();
    requestAnimationFrame(() => pane.fit());
  }

  removePaneFromGrid(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    this._stopDrag?.();
    pane.destroy();
    this.panes.delete(paneId);
    this.layouts.delete(paneId);
    if (this._layoutAnchorId === paneId) this._layoutAnchorId = null;
    if (this.maximizedPaneId === paneId) this.setMaximizedPane(null);
    else this._applyLayouts();
  }

  bringPaneToFront(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    const stack = [...this.panes.values()].filter(other => other !== pane)
      .sort((a, b) => (Number(a.container.style.zIndex) || 0) - (Number(b.container.style.zIndex) || 0));
    stack.push(pane);
    stack.forEach((item, index) => { item.container.style.zIndex = String(index + 1); });
  }

  setMaximizedPane(paneId) {
    if (paneId !== null && !this.panes.has(paneId)) return;
    this._stopDrag?.();
    if (paneId !== null && this.maximizedPaneId === null) {
      this._savedScroll = { left: this.container.scrollLeft, top: this.container.scrollTop };
      this.container.scrollTo(0, 0);
    }
    this.maximizedPaneId = paneId;
    this.container.classList.toggle('grid-maximized', paneId !== null);
    for (const [id, pane] of this.panes) {
      const expanded = id === paneId;
      pane.container.classList.toggle('pane-maximized', expanded);
      const button = pane.container.querySelector('.btn-expand-pane');
      button.textContent = expanded ? 'Restore' : 'Expand';
      button.title = expanded ? 'Restore terminal size' : 'Expand terminal to fill workspace';
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', String(expanded));
    }
    this._applyLayouts();
    if (paneId === null && this._savedScroll) {
      this.container.scrollTo(this._savedScroll.left, this._savedScroll.top);
      this._savedScroll = null;
    }
    this.reflowAll();
  }

  reflowAll() {
    if (this._reflowTimer) cancelAnimationFrame(this._reflowTimer);
    this._reflowTimer = null;
    if (!this._canLayout()) return;
    this._reflowTimer = requestAnimationFrame(() => {
      this._reflowTimer = null;
      if (!this._canLayout()) return;
      this._applyLayouts();
      for (const pane of this.panes.values()) pane.fit();
    });
  }

  _initResizeObserver() {
    const onWindowChange = (cancelDrag = true) => {
      if (cancelDrag) this._stopDrag?.();
      // A restored/background window may still have animation frames
      // throttled. Refresh now, then repeat after the final resize settles.
      if (this._canLayout()) {
        this._applyLayouts();
        for (const pane of this.panes.values()) pane.fit();
      }
      this.reflowAll();
    };
    window.addEventListener('resize', onWindowChange);
    window.addEventListener('focus', () => onWindowChange(false));
    document.addEventListener('visibilitychange', onWindowChange);
    window.electronAPI?.onWindowStateChanged?.(state => {
      const changed = this._windowState && ['minimized', 'maximized', 'fullscreen']
        .some(key => this._windowState[key] !== state[key]);
      this._windowState = state;
      this._windowMinimized = state.minimized;
      onWindowChange(Boolean(changed));
    });
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => {
        this._applyLayouts();
        this.reflowAll();
      });
      this._resizeObserver.observe(this.container);
    }
  }

  _canLayout() {
    return !this._windowMinimized && !document.hidden
      && this.container.clientWidth > 0 && this.container.clientHeight > 16;
  }

  _defaultBounds(slot) {
    const columns = this.preset === '2x3' ? 3 : 2;
    const rows = this.preset === '2x3' ? 2 : 3;
    const rect = this.container.getBoundingClientRect();
    // Reserve room for scrollbars so resizing one pane cannot change the
    // default dimensions of other panes when the workspace starts scrolling.
    const width = Math.max(120, (rect.width - 16 - 10 * (columns - 1)) / columns);
    const height = Math.max(80, (rect.height - 16 - 10 * (rows - 1)) / rows);
    return { x: (slot % columns) * (width + 10), y: Math.floor(slot / columns) * (height + 10), width, height };
  }

  _workspaceHeight() {
    // Reserve the horizontal scrollbar even before it appears, so making
    // room beside a terminal cannot push its bottom handle out of view.
    return Math.max(1, Math.min(this.container.clientHeight,
      this.container.getBoundingClientRect().height - 16));
  }

  _applyLayouts() {
    if (!this._canLayout()) return;
    this._resolveLayoutCollisions();
    for (const [id, pane] of this.panes) {
      const layout = this.layouts.get(id);
      const bounds = id === this.maximizedPaneId
        ? { x: 0, y: 0, width: this.container.clientWidth, height: this.container.clientHeight }
        : layout;
      Object.assign(pane.container.style, {
        left: `${bounds.x}px`, top: `${bounds.y}px`,
        width: `${bounds.width}px`, height: `${bounds.height}px`
      });
      for (const axis of ['x', 'y']) {
        const handle = pane.container.querySelector(`.pane-resize-${axis}`);
        handle.setAttribute('aria-valuenow', String(Math.round(axis === 'x' ? bounds.width : bounds.height)));
        if (axis === 'y') {
          const maximum = Math.max(bounds.height, this._workspaceHeight() - bounds.y);
          handle.setAttribute('aria-valuemin', String(Math.min(80, Math.round(maximum))));
          handle.setAttribute('aria-valuemax', String(Math.round(maximum)));
        }
      }
    }
  }

  _resolveLayoutCollisions() {
    const gap = 10;
    const heightLimit = this._workspaceHeight();
    const requested = [...this.layouts.entries()].map(([id, layout]) => {
      if (!layout.custom) Object.assign(layout, this._defaultBounds(layout.slot));
      // Fitting a smaller window is temporary. Keep the user's chosen height
      // so returning from minimization or fullscreen restores the layout.
      if (layout.custom && layout.preferredHeight == null) layout.preferredHeight = layout.height;
      layout.height = Math.max(Math.min(80, heightLimit), Math.min(layout.preferredHeight ?? layout.height, heightLimit));
      return { id, layout, x: layout.preferredX ?? layout.x,
        y: Math.max(0, Math.min(layout.preferredY ?? layout.y, heightLimit - layout.height)) };
    });
    // Keep the terminal under the pointer anchored. Place the remaining panes
    // near their requested positions, keeping their own widths and heights.
    requested.sort((a, b) => Number(b.id === this._layoutAnchorId) - Number(a.id === this._layoutAnchorId)
      || a.y - b.y || a.x - b.x || a.layout.slot - b.layout.slot);
    const placed = [];
    const isFree = (x, y, width, height) => placed.every(other =>
      x + width + gap <= other.x + 0.01 || other.x + other.width + gap <= x + 0.01
      || y + height + gap <= other.y + 0.01 || other.y + other.height + gap <= y + 0.01);
    for (const { layout, x, y } of requested) {
      let position = { x, y };
      if (!isFree(x, y, layout.width, layout.height)) {
        const xs = new Set([x, ...placed.map(other => Math.max(x, other.x + other.width + gap))]);
        const ys = new Set([y, 0, ...placed.flatMap(other =>
          [other.y - layout.height - gap, other.y + other.height + gap])]
          .filter(nextY => nextY >= 0 && nextY + layout.height <= heightLimit));
        const candidates = [];
        for (const nextX of xs) for (const nextY of ys) {
          if (isFree(nextX, nextY, layout.width, layout.height)) {
            candidates.push({ x: nextX, y: nextY, distance: (nextX - x) ** 2 + (nextY - y) ** 2 });
          }
        }
        candidates.sort((a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x);
        position = candidates[0];
      }
      Object.assign(layout, { x: position.x, y: position.y });
      placed.push({ x: layout.x, y: layout.y, width: layout.width, height: layout.height });
    }
  }

  _resizePane(pane, before, axis, dx, dy) {
    if (!this._canLayout()) return;
    const layout = this.layouts.get(pane.id);
    this._layoutAnchorId = pane.id;
    layout.preferredX = before.x;
    const heightLimit = this._workspaceHeight();
    layout.preferredY = Math.max(0, Math.min(before.y, heightLimit - Math.min(80, heightLimit)));
    layout.custom = true;
    if (axis.includes('x')) layout.width = Math.max(120, before.width + dx);
    if (axis.includes('y')) {
      const maximum = heightLimit - layout.preferredY;
      const nextHeight = Math.max(Math.min(80, maximum), Math.min(maximum, before.height + dy));
      if (nextHeight !== before.height || layout.preferredHeight == null) layout.preferredHeight = nextHeight;
      layout.height = nextHeight;
    }
    this._applyLayouts();
    // Only this terminal's PTY needs new dimensions.
    pane.fit();
  }

  _startDrag(pane, axis, event) {
    if (event.button !== 0 || this.maximizedPaneId !== null || !this._canLayout()) return;
    this._stopDrag?.();
    event.preventDefault();
    event.stopPropagation();
    pane.onFocus?.(pane.id);
    const handle = event.currentTarget;
    const before = { ...this.layouts.get(pane.id) };
    const startX = event.clientX;
    const startY = event.clientY;
    const scrollX = this.container.scrollLeft;
    const scrollY = this.container.scrollTop;
    handle.classList.add('dragging');
    handle.setPointerCapture(event.pointerId);
    if (axis !== 'move') handle.focus({ preventScroll: true });
    const onMove = move => {
      if (move.pointerId !== event.pointerId) return;
      const dx = move.clientX - startX + this.container.scrollLeft - scrollX;
      const dy = move.clientY - startY + this.container.scrollTop - scrollY;
      if (axis === 'move') {
        this._layoutAnchorId = pane.id;
        Object.assign(this.layouts.get(pane.id), {
          preferredX: Math.max(0, before.x + dx),
          preferredY: Math.max(0, Math.min(before.y + dy, this._workspaceHeight() - before.height)), custom: true
        });
        this._applyLayouts();
      } else {
        this._resizePane(pane, before, axis, dx, dy);
      }
    };
    const onEnd = endEvent => {
      if (endEvent?.pointerId != null && endEvent.pointerId !== event.pointerId) return;
      handle.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      window.removeEventListener('blur', onEnd);
      handle.removeEventListener('lostpointercapture', onEnd);
      this._stopDrag = null;
      try { handle.releasePointerCapture(event.pointerId); } catch (_) {}
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    window.addEventListener('blur', onEnd);
    handle.addEventListener('lostpointercapture', onEnd);
    this._stopDrag = onEnd;
  }

  _installPaneControls(pane) {
    for (const axis of ['x', 'y', 'xy']) {
      const handle = document.createElement('div');
      handle.className = `pane-resize-handle pane-resize-${axis}`;
      const dimension = axis === 'x' ? 'width' : axis === 'y' ? 'height' : 'width and height';
      handle.setAttribute('role', axis === 'xy' ? 'button' : 'separator');
      handle.setAttribute('aria-label', `Resize terminal ${dimension}`);
      if (axis !== 'xy') {
        handle.setAttribute('aria-orientation', axis === 'x' ? 'vertical' : 'horizontal');
        handle.setAttribute('aria-valuemin', axis === 'x' ? '120' : '80');
      }
      handle.title = `Drag to resize only this terminal's ${dimension}. Arrow keys resize; Shift uses larger steps. Double-click to reset size.`;
      handle.tabIndex = 0;
      handle.addEventListener('pointerdown', event => this._startDrag(pane, axis, event));
      handle.addEventListener('mousedown', event => event.stopPropagation());
      handle.addEventListener('click', event => event.stopPropagation());
      handle.addEventListener('dblclick', event => {
        event.stopPropagation();
        if (this.maximizedPaneId !== null) return;
        const layout = this.layouts.get(pane.id);
        const defaults = this._defaultBounds(layout.slot);
        this._resizePane(pane, layout, axis, defaults.width - layout.width, defaults.height - layout.height);
      });
      handle.addEventListener('keydown', event => {
        if (this.maximizedPaneId !== null) return;
        const step = event.shiftKey ? 50 : 10;
        const dx = axis.includes('x') ? ({ ArrowLeft: -step, ArrowRight: step }[event.key] || 0) : 0;
        const dy = axis.includes('y') ? ({ ArrowUp: -step, ArrowDown: step }[event.key] || 0) : 0;
        if (!dx && !dy) return;
        event.preventDefault();
        event.stopPropagation();
        this._resizePane(pane, this.layouts.get(pane.id), axis, dx, dy);
      });
      pane.container.appendChild(handle);
    }
    const header = pane.container.querySelector('.pane-header');
    header.title = 'Drag the header to move this terminal';
    header.addEventListener('pointerdown', event => {
      if (event.target.closest('button, input, select, textarea, label, a')) return;
      this._startDrag(pane, 'move', event);
    });
  }

  getPaneCount() {
    return this.panes.size;
  }

  clearAll() {
    this.setMaximizedPane(null);
    for (const pane of this.panes.values()) pane.destroy();
    this.panes.clear();
    this.layouts.clear();
    this._layoutAnchorId = null;
  }
}

window.GridManager = GridManager;
