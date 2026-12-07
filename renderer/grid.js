class GridManager {
  constructor(containerElement) {
    this.container = containerElement;
    this.preset = '2x3';
    this.panes = new Map();
    this.layouts = new Map();
    this.maximizedPaneId = null;
    this._reflowTimer = null;
    this._initResizeObserver();
  }

  setPreset(preset) {
    if (!['2x3', '3x2'].includes(preset)) return;
    this.setMaximizedPane(null);
    this.preset = preset;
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
    if (this.maximizedPaneId === paneId) this.setMaximizedPane(null);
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
    this._reflowTimer = requestAnimationFrame(() => {
      this._reflowTimer = null;
      for (const pane of this.panes.values()) pane.fit();
    });
  }

  _initResizeObserver() {
    const onResize = () => {
      this._applyLayouts();
      this.reflowAll();
    };
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', onResize);
    } else {
      this._resizeObserver = new ResizeObserver(onResize);
      this._resizeObserver.observe(this.container);
    }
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

  _applyLayouts() {
    for (const [id, pane] of this.panes) {
      const layout = this.layouts.get(id);
      if (!layout.custom) Object.assign(layout, this._defaultBounds(layout.slot));
      const bounds = id === this.maximizedPaneId
        ? { x: 0, y: 0, width: this.container.clientWidth, height: this.container.clientHeight }
        : layout;
      Object.assign(pane.container.style, {
        left: `${bounds.x}px`, top: `${bounds.y}px`,
        width: `${bounds.width}px`, height: `${bounds.height}px`
      });
      for (const axis of ['x', 'y']) {
        pane.container.querySelector(`.pane-resize-${axis}`).setAttribute('aria-valuenow',
          String(Math.round(axis === 'x' ? bounds.width : bounds.height)));
      }
    }
  }

  _resizePane(pane, before, axis, dx, dy) {
    const layout = this.layouts.get(pane.id);
    layout.custom = true;
    if (axis.includes('x')) layout.width = Math.max(120, before.width + dx);
    if (axis.includes('y')) layout.height = Math.max(80, before.height + dy);
    this._applyLayouts();
    // Only this terminal's PTY needs new dimensions.
    pane.fit();
  }

  _startDrag(pane, axis, event) {
    if (event.button !== 0 || this.maximizedPaneId !== null) return;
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
        Object.assign(this.layouts.get(pane.id), {
          x: Math.max(0, before.x + dx), y: Math.max(0, before.y + dy), custom: true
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
  }
}

window.GridManager = GridManager;
