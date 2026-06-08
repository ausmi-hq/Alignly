/**
 * injected.js — Runs in PAGE context (not isolated world)
 *
 * Strategy:
 * 1. Find the Excalidraw API in real-time by traversing UP the React Fiber tree
 *    starting from the <canvas> element.
 * 2. Maintain settings synced from content.js.
 * 3. Perform snapping calculations and SVG guideline rendering completely in-context,
 *    running inside the browser's requestAnimationFrame paint loop.
 * 4. Filter objects to only target elements inside the active viewport.
 * 5. Handle drawing, nudging (suppress physical snaps but keep guides), and automatic timeouts.
 */
(function () {
  'use strict';

  // Guard against double-injection
  if (window.__excalidraw_gl_injected__) return;
  window.__excalidraw_gl_injected__ = true;

  const POST_ID = 'excalidraw-gl-page';
  const PAGE_ID = 'excalidraw-gl-content';
  const LS_ELEMENTS = 'excalidraw';
  const LS_STATE    = 'excalidraw-state';

  let api = null;
  let isPointerDown = false;
  let hasDragged = false;
  let rafId = null;
  let clearTimer = null;
  let nextShouldSnap = true;

  // ── Settings (synced from content.js) ────────────────────────────────────
  const SETTINGS = {
    enabled:       true,
    edgeGuides:    true,
    centerGuides:  true,
    spacingLabels: true,
    threshold:     8,
    lineWidth:     1.5,
    linePadding:   0,
  };

  // ── Theme color palettes ─────────────────────────────────────────────────
  const COLORS = {
    light: {
      edge:        '#FF3B30', // Vibrant Red for light mode corner/edge guides
      center:      '#007AFF', // Vibrant Blue for light mode center axis guides
      labelBg:     'rgba(255,255,255,0.94)',
      labelBorder: '#FF3B30', // Matches edge guide color
      labelText:   '#111111',
    },
    dark: {
      edge:        '#FF453A', // Vivid glowing Red for dark mode corner/edge guides
      center:      '#0A84FF', // Vivid glowing Blue for dark mode center axis guides
      labelBg:     'rgba(14,14,20,0.92)',
      labelBorder: '#FF453A', // Matches edge guide color
      labelText:   '#ffffff',
    },
  };

  // Listen for settings updates from content.js
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg._gl !== PAGE_ID) return;

    if (msg.type === 'UPDATE_SETTINGS') {
      if (msg.settings) {
        Object.assign(SETTINGS, msg.settings);
        if (!SETTINGS.enabled) {
          clearSVG();
        }
      }
    }
  });

  function post(data) {
    window.postMessage({ _gl: POST_ID, ...data }, '*');
  }

  // ── Excalidraw API discovery ─────────────────────────────────────────────
  function getApiFromObject(obj) {
    if (!obj) return null;
    if (typeof obj.getSceneElements === 'function' && typeof obj.getAppState === 'function') {
      return obj;
    }
    if (obj.current && typeof obj.current.getSceneElements === 'function' && typeof obj.current.getAppState === 'function') {
      return obj.current;
    }
    return null;
  }

  function scanFiberNode(fiber) {
    if (!fiber) return null;

    let found = getApiFromObject(fiber.stateNode);
    if (found) return found;

    if (fiber.memoizedProps) {
      found = getApiFromObject(fiber.memoizedProps.excalidrawAPI);
      if (found) return found;
      for (const key in fiber.memoizedProps) {
        found = getApiFromObject(fiber.memoizedProps[key]);
        if (found) return found;
      }
    }

    if (fiber.memoizedState) {
      found = getApiFromObject(fiber.memoizedState);
      if (found) return found;

      let curr = fiber.memoizedState;
      while (curr) {
        found = getApiFromObject(curr.memoizedState);
        if (found) return found;
        curr = curr.next;
      }
    }

    return null;
  }

  function findExcalidrawAPI() {
    if (window.__EXCALIDRAW_APP__?.getSceneElements) return window.__EXCALIDRAW_APP__;
    if (window.excalidrawAPI?.getSceneElements)      return window.excalidrawAPI;

    const canvas = document.querySelector('canvas.excalidraw__canvas, canvas');
    if (!canvas) return null;

    const fiberKey = Object.keys(canvas).find(
      k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
    );
    if (!fiberKey) return null;

    let current = canvas[fiberKey];
    while (current) {
      const found = scanFiberNode(current);
      if (found) return found;
      current = current.return;
    }

    const roots = [
      document.querySelector('.excalidraw'),
      document.querySelector('[class*="excalidraw"]'),
      document.getElementById('root'),
    ].filter(Boolean);

    for (const root of roots) {
      const key = Object.keys(root).find(
        k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
      );
      if (!key) continue;
      const found = scanFiberTree(root[key], 0);
      if (found) return found;
    }

    return null;
  }

  function scanFiberTree(node, depth) {
    if (!node || depth > 80) return null;
    const found = scanFiberNode(node);
    if (found) return found;
    return scanFiberTree(node.child, depth + 1) || scanFiberTree(node.sibling, depth + 1);
  }

  // ── Bounding Box & Visibility helpers ────────────────────────────────────
  function getBBox(els) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    els.forEach(el => {
      let lx, ly, rx, ry;
      if (el.points && el.points.length > 1) {
        const xs = el.points.map(p => (el.x || 0) + p[0]);
        const ys = el.points.map(p => (el.y || 0) + p[1]);
        lx = Math.min(...xs); ly = Math.min(...ys);
        rx = Math.max(...xs); ry = Math.max(...ys);
      } else {
        lx = el.x || 0;  ly = el.y || 0;
        rx = lx + (el.width  || 0);
        ry = ly + (el.height || 0);
      }
      x0 = Math.min(x0, lx); y0 = Math.min(y0, ly);
      x1 = Math.max(x1, rx); y1 = Math.max(y1, ry);
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function isVisible(el) {
    if (el.type === 'selection') return false;
    if (el.points) return el.points.length >= 2;
    return (el.width > 0 || el.height > 0);
  }

  function deduplicateGuides(guides) {
    const seen = new Set();
    return guides.filter(g => {
      const key = g.axis === 'h'
        ? `h${Math.round(g.y)}${g.type}`
        : `v${Math.round(g.x)}${g.type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ── High Performance SVG DOM Pool management ─────────────────────────────
  function ensureSvgStructure() {
    const overlay = document.getElementById('excalidraw-gl-overlay');
    if (!overlay) return null;

    let svg = overlay.querySelector('svg');
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      overlay.appendChild(svg);
    }

    const paths = ['gl-edge-lines', 'gl-edge-dots', 'gl-center-lines', 'gl-center-dots'];
    paths.forEach(id => {
      let path = svg.querySelector(`#${id}`);
      if (!path) {
        path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.id = id;
        if (id.includes('lines')) {
          path.setAttribute('fill', 'none');
        } else {
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('fill', 'none');
        }
        svg.appendChild(path);
      }
    });

    for (let i = 0; i < 4; i++) {
      const labelId = `gl-label-${i}`;
      let g = svg.querySelector(`#${labelId}`);
      if (!g) {
        g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.id = labelId;
        g.style.display = 'none';

        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('rx', '3');
        rect.setAttribute('opacity', '0.93');
        rect.setAttribute('stroke-width', '0.8');

        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('font-family', "'SF Mono','Fira Code',monospace");
        text.setAttribute('font-size', '9.5');
        text.setAttribute('opacity', '0.96');

        g.appendChild(rect);
        g.appendChild(text);
        svg.appendChild(g);
      }
    }

    return svg;
  }

  function clearSVG() {
    const overlay = document.getElementById('excalidraw-gl-overlay');
    if (!overlay) return;
    const svg = overlay.querySelector('svg');
    if (!svg) return;

    const paths = ['gl-edge-lines', 'gl-edge-dots', 'gl-center-lines', 'gl-center-dots'];
    paths.forEach(id => {
      const path = svg.querySelector(`#${id}`);
      if (path) path.setAttribute('d', '');
    });

    for (let i = 0; i < 4; i++) {
      const g = svg.querySelector(`#gl-label-${i}`);
      if (g) g.style.display = 'none';
    }
  }

  function scheduleClear(ms) {
    if (clearTimer) clearTimeout(clearTimer);
    clearTimer = setTimeout(clearSVG, ms);
  }

  function cancelClear() {
    if (clearTimer) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  }

  // ── Scene reader ─────────────────────────────────────────────────────────
  function readScene() {
    if (api) {
      try {
        const elements = api.getSceneElements().filter(e => !e.isDeleted);
        const appState = api.getAppState();
        return { elements, appState };
      } catch (_) {
        api = null;
      }
    }

    try {
      const rawEls = localStorage.getItem(LS_ELEMENTS);
      if (!rawEls) return null;
      const elements = JSON.parse(rawEls).filter(e => !e.isDeleted);
      const appState = JSON.parse(localStorage.getItem(LS_STATE) || '{}');
      return { elements, appState };
    } catch (_) {
      return null;
    }
  }

  // ── Math & Direct Render Pipeline ────────────────────────────────────────
  function processAndRender(shouldSnap) {
    if (!SETTINGS.enabled) return;

    const scene = readScene();
    if (!scene) {
      clearSVG();
      return;
    }

    const { elements, appState } = scene;
    const zoom = appState.zoom?.value || 1;
    const scrollX = appState.scrollX ?? 0;
    const scrollY = appState.scrollY ?? 0;

    // Determine selection state
    const selectedIds = Object.keys(appState.selectedElementIds || {})
      .filter(id => appState.selectedElementIds[id]);

    const toolType = appState.activeTool?.type ?? appState.activeTool ?? 'selection';
    const isMoving = toolType === 'selection' && 
                     selectedIds.length > 0 && 
                     !appState.resizingElement;

    // Guard: only show lines and snap when actively moving items
    if (!isMoving) {
      clearSVG();
      return;
    }

    const activeEls = elements.filter(e => selectedIds.includes(e.id));
    if (activeEls.length === 0) {
      clearSVG();
      return;
    }

    const activeIds = new Set(activeEls.map(e => e.id));
    const activeBox = getBBox(activeEls);

    const canvas = document.querySelector('canvas.excalidraw__canvas, canvas');
    const cRect = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0 };

    function toScreen(sx, sy) {
      return {
        x: (sx + scrollX) * zoom + cRect.left,
        y: (sy + scrollY) * zoom + cRect.top,
      };
    }

    // Viewport-based target selection
    const viewWidth = window.innerWidth;
    const viewHeight = window.innerHeight;
    const margin = 100;

    const others = elements.filter(e => {
      if (activeIds.has(e.id) || !isVisible(e)) return false;
      const ob = getBBox([e]);
      const otl = toScreen(ob.x, ob.y);
      const obr = toScreen(ob.x + ob.w, ob.y + ob.h);
      return (
        obr.x >= -margin &&
        otl.x <= viewWidth + margin &&
        obr.y >= -margin &&
        otl.y <= viewHeight + margin
      );
    });

    if (others.length === 0) {
      clearSVG();
      return;
    }

    // ── Snap Calculation (Scene Space) ─────────────────────────────────────
    const snapThresholdScene = SETTINGS.threshold / zoom;
    const snapThresholdSceneCenter = (SETTINGS.threshold + 2) / zoom;

    let correctionX = null;
    let correctionY = null;
    let minDiffX = Infinity;
    let minDiffY = Infinity;

    const dsScene = {
      left:   activeBox.x,
      top:    activeBox.y,
      right:  activeBox.x + activeBox.w,
      bottom: activeBox.y + activeBox.h,
      cx:     activeBox.x + activeBox.w / 2,
      cy:     activeBox.y + activeBox.h / 2,
    };

    others.forEach(other => {
      const ob = getBBox([other]);
      const os = {
        left:   ob.x,
        top:    ob.y,
        right:  ob.x + ob.w,
        bottom: ob.y + ob.h,
        cx:     ob.x + ob.w / 2,
        cy:     ob.y + ob.h / 2,
      };

      // X-axis alignment
      if (SETTINGS.edgeGuides) {
        [
          [dsScene.left,   os.left  ],
          [dsScene.right,  os.right ],
          [dsScene.left,   os.right ],
          [dsScene.right,  os.left  ],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdScene && Math.abs(diff) < minDiffX) {
            minDiffX = Math.abs(diff);
            correctionX = diff;
          }
        });
      }

      if (SETTINGS.centerGuides) {
        [
          [dsScene.cx, os.cx   ],
          [dsScene.cx, os.left ],
          [dsScene.cx, os.right],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdSceneCenter && Math.abs(diff) < minDiffX) {
            minDiffX = Math.abs(diff);
            correctionX = diff;
          }
        });
      }

      // Y-axis alignment
      if (SETTINGS.edgeGuides) {
        [
          [dsScene.top,    os.top   ],
          [dsScene.bottom, os.bottom],
          [dsScene.top,    os.bottom],
          [dsScene.bottom, os.top   ],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdScene && Math.abs(diff) < minDiffY) {
            minDiffY = Math.abs(diff);
            correctionY = diff;
          }
        });
      }

      if (SETTINGS.centerGuides) {
        [
          [dsScene.cy, os.cy    ],
          [dsScene.cy, os.top   ],
          [dsScene.cy, os.bottom],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdSceneCenter && Math.abs(diff) < minDiffY) {
            minDiffY = Math.abs(diff);
            correctionY = diff;
          }
        });
      }
    });

    // Apply snap to scene (only during manual drag gestures, not key nudges)
    let dx = 0;
    let dy = 0;
    if (shouldSnap && api) {
      if (correctionX !== null) dx = correctionX;
      if (correctionY !== null) dy = correctionY;

      if (dx !== 0 || dy !== 0) {
        const snappedElements = elements.map(el => {
          if (activeIds.has(el.id)) {
            return {
              ...el,
              x: el.x + dx,
              y: el.y + dy,
            };
          }
          return el;
        });

        try {
          api.updateScene({ elements: snappedElements });
          activeBox.x += dx;
          activeBox.y += dy;
        } catch (_) {}
      }
    }

    // ── Translate Snapped Coordinates to Screen space ───────────────────────
    const tlScreen = toScreen(activeBox.x, activeBox.y);
    const brScreen = toScreen(activeBox.x + activeBox.w, activeBox.y + activeBox.h);
    const ds = {
      left:   tlScreen.x,
      top:    tlScreen.y,
      right:  brScreen.x,
      bottom: brScreen.y,
      cx:     (tlScreen.x + brScreen.x) / 2,
      cy:     (tlScreen.y + brScreen.y) / 2,
    };

    // ── Generate Guidelines (Screen Space) ─────────────────────────────────
    const T = SETTINGS.threshold;
    const CT = T + 2;
    const guides = [];

    others.forEach(other => {
      const ob = getBBox([other]);
      const otl = toScreen(ob.x, ob.y);
      const obr = toScreen(ob.x + ob.w, ob.y + ob.h);
      const os = {
        left:   otl.x,
        top:    otl.y,
        right:  obr.x,
        bottom: obr.y,
        cx:     (otl.x + obr.x) / 2,
        cy:     (otl.y + obr.y) / 2,
      };

      // Y-axis alignment guidelines
      if (SETTINGS.edgeGuides) {
        [
          [ds.top,    os.top   ],
          [ds.bottom, os.bottom],
          [ds.top,    os.bottom],
          [ds.bottom, os.top   ],
        ].forEach(([da, db]) => {
          if (Math.abs(da - db) <= T) {
            guides.push({
              axis: 'h', type: 'edge', y: db,
              x1: Math.min(ds.left, os.left),
              x2: Math.max(ds.right, os.right),
            });
          }
        });
      }

      if (SETTINGS.centerGuides) {
        [
          [ds.cy, os.cy    ],
          [ds.cy, os.top   ],
          [ds.cy, os.bottom],
        ].forEach(([da, db]) => {
          if (Math.abs(da - db) <= CT) {
            guides.push({
              axis: 'h', type: 'center', y: db,
              x1: Math.min(ds.left, os.left),
              x2: Math.max(ds.right, os.right),
            });
          }
        });
      }

      // X-axis alignment guidelines
      if (SETTINGS.edgeGuides) {
        [
          [ds.left,  os.left ],
          [ds.right, os.right],
          [ds.left,  os.right],
          [ds.right, os.left ],
        ].forEach(([da, db]) => {
          if (Math.abs(da - db) <= T) {
            guides.push({
              axis: 'v', type: 'edge', x: db,
              y1: Math.min(ds.top, os.top),
              y2: Math.max(ds.bottom, os.bottom),
            });
          }
        });
      }

      if (SETTINGS.centerGuides) {
        [
          [ds.cx, os.cx   ],
          [ds.cx, os.left ],
          [ds.cx, os.right],
        ].forEach(([da, db]) => {
          if (Math.abs(da - db) <= CT) {
            guides.push({
              axis: 'v', type: 'center', x: db,
              y1: Math.min(ds.top, os.top),
              y2: Math.max(ds.bottom, os.bottom),
            });
          }
        });
      }
    });

    const finalGuides = deduplicateGuides(guides);
    drawGuides(finalGuides, ds);
  }

  // ── SVG Drawing Implementation ───────────────────────────────────────────
  function drawGuides(guides, ds) {
    const svg = ensureSvgStructure();
    if (!svg) return;

    if (guides.length === 0) {
      clearSVG();
      return;
    }

    const currentTheme = (api?.getAppState()?.theme === 'dark') ? 'dark' : 'light';
    const C = COLORS[currentTheme] || COLORS.light;

    let edgeLinesD = '';
    let edgeDotsD = '';
    let centerLinesD = '';
    let centerDotsD = '';

    const radiusEdge = 2 + SETTINGS.lineWidth / 2;
    const radiusCenter = 3 + SETTINGS.lineWidth / 2;

    guides.forEach(g => {
      if (g.axis === 'h') {
        if (g.type === 'center') {
          centerLinesD += `M ${g.x1} ${g.y} L ${g.x2} ${g.y} `;
          centerDotsD += `M ${g.x1} ${g.y} l 0.01 0 M ${g.x2} ${g.y} l 0.01 0 M ${ds.cx} ${g.y} l 0.01 0 `;
        } else {
          edgeLinesD += `M ${g.x1} ${g.y} L ${g.x2} ${g.y} `;
          edgeDotsD += `M ${g.x1} ${g.y} l 0.01 0 M ${g.x2} ${g.y} l 0.01 0 M ${ds.cx} ${g.y} l 0.01 0 `;
        }
      } else {
        if (g.type === 'center') {
          centerLinesD += `M ${g.x} ${g.y1} L ${g.x} ${g.y2} `;
          centerDotsD += `M ${g.x} ${g.y1} l 0.01 0 M ${g.x} ${g.y2} l 0.01 0 M ${g.x} ${ds.cy} l 0.01 0 `;
        } else {
          edgeLinesD += `M ${g.x} ${g.y1} L ${g.x} ${g.y2} `;
          edgeDotsD += `M ${g.x} ${g.y1} l 0.01 0 M ${g.x} ${g.y2} l 0.01 0 M ${g.x} ${ds.cy} l 0.01 0 `;
        }
      }
    });

    const elEdgeLines = svg.getElementById('gl-edge-lines');
    const elEdgeDots = svg.getElementById('gl-edge-dots');
    const elCenterLines = svg.getElementById('gl-center-lines');
    const elCenterDots = svg.getElementById('gl-center-dots');

    if (elEdgeLines) {
      elEdgeLines.setAttribute('d', edgeLinesD);
      elEdgeLines.setAttribute('stroke', C.edge);
      elEdgeLines.setAttribute('stroke-width', SETTINGS.lineWidth);
    }
    if (elEdgeDots) {
      elEdgeDots.setAttribute('d', edgeDotsD);
      elEdgeDots.setAttribute('stroke', C.edge);
      elEdgeDots.setAttribute('stroke-width', radiusEdge * 2);
    }
    if (elCenterLines) {
      elCenterLines.setAttribute('d', centerLinesD);
      elCenterLines.setAttribute('stroke', C.center);
      elCenterLines.setAttribute('stroke-width', SETTINGS.lineWidth);
    }
    if (elCenterDots) {
      elCenterDots.setAttribute('d', centerDotsD);
      elCenterDots.setAttribute('stroke', C.center);
      elCenterDots.setAttribute('stroke-width', radiusCenter * 2);
    }

    // Distance Spacing Labels calculation
    const labelData = [];
    if (SETTINGS.spacingLabels) {
      const hY = [...new Set(guides.filter(g => g.axis === 'h').map(g => g.y))].sort((a, b) => a - b);
      const vX = [...new Set(guides.filter(g => g.axis === 'v').map(g => g.x))].sort((a, b) => a - b);

      if (hY.length >= 2) {
        labelData.push({
          x: ds.cx + 38,
          y: (hY[0] + hY[1]) / 2,
          text: `${Math.round(Math.abs(hY[1] - hY[0]))}px`
        });
      }
      if (vX.length >= 2) {
        labelData.push({
          x: (vX[0] + vX[1]) / 2,
          y: ds.cy - 22,
          text: `${Math.round(Math.abs(vX[1] - vX[0]))}px`
        });
      }
    }

    // Toggle and position labels
    for (let i = 0; i < 4; i++) {
      const g = svg.getElementById(`gl-label-${i}`);
      if (!g) continue;

      if (i < labelData.length) {
        const data = labelData[i];
        const textEl = g.querySelector('text');
        const rectEl = g.querySelector('rect');

        g.style.display = 'block';
        if (textEl && rectEl) {
          textEl.textContent = data.text;
          textEl.setAttribute('x', data.x);
          textEl.setAttribute('y', data.y + 4.5);
          textEl.setAttribute('fill', C.labelText);

          const W = data.text.length * 6.5 + 12;
          const H = 17;
          rectEl.setAttribute('x', data.x - W / 2);
          rectEl.setAttribute('y', data.y - H / 2);
          rectEl.setAttribute('width', W);
          rectEl.setAttribute('height', H);
          rectEl.setAttribute('fill', C.labelBg);
          rectEl.setAttribute('stroke', C.labelBorder);
        }
      } else {
        g.style.display = 'none';
      }
    }
  }

  // ── Event scheduler ──────────────────────────────────────────────────────
  function scheduleBroadcast(shouldSnap) {
    nextShouldSnap = shouldSnap;
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      processAndRender(nextShouldSnap);
    });
  }

  // ── DOM Event Listeners ──────────────────────────────────────────────────
  document.addEventListener('pointerdown', () => {
    isPointerDown = true;
    hasDragged = false;
    cancelClear();
    if (!api) {
      api = findExcalidrawAPI();
    }
  }, true);

  document.addEventListener('pointermove', () => {
    if (!isPointerDown) return;
    hasDragged = true;
    cancelClear();
    scheduleBroadcast(true);
  }, true);

  document.addEventListener('pointerup', () => {
    isPointerDown = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    if (hasDragged) {
      // Re-run final snap & render guides
      processAndRender(true);
      scheduleClear(700);
    } else {
      clearSVG();
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    const ARROWS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
    if (!ARROWS.has(e.key)) return;

    if (!api) {
      api = findExcalidrawAPI();
    }

    cancelClear();

    // Small delay to let Excalidraw update position first
    setTimeout(() => {
      processAndRender(false); // Do not physically snap on nudges
      scheduleClear(1200);
    }, 50);
  }, true);

  // ── Initialization ───────────────────────────────────────────────────────
  function tryInit(attempt) {
    api = findExcalidrawAPI();
    if (api) {
      console.log('[Alignly] Excalidraw API discovered and initialized.');
      post({ type: 'API_READY' });
      return;
    }

    const scene = readScene();
    if (scene !== null) {
      console.log('[Alignly] Excalidraw scene found (localStorage fallback).');
      post({ type: 'API_READY' });

      if (attempt < 30) {
        setTimeout(() => tryInit(attempt + 1), 1000);
      }
      return;
    }

    if (attempt < 30) {
      setTimeout(() => tryInit(attempt + 1), 600);
    } else {
      console.warn('[Alignly] Init timeout. Ready to initialize on first interaction.');
      post({ type: 'API_READY' });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => tryInit(0));
  } else {
    tryInit(0);
  }

})();
