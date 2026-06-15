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
      spacing:     '#E01E5A', // Rich pink-red for spacing measurement lines
      labelBg:     'rgba(255,255,255,0.94)',
      labelBorder: '#FF3B30', // Matches edge guide color
      labelText:   '#111111',
    },
    dark: {
      edge:        '#FF453A', // Vivid glowing Red for dark mode corner/edge guides
      center:      '#0A84FF', // Vivid glowing Blue for dark mode center axis guides
      spacing:     '#FF375F', // Vivid pink-red for dark mode spacing measurement lines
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
  function rotatePoint(px, py, cx, cy, angle) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const dx = px - cx;
    const dy = py - cy;
    return {
      x: cx + dx * cos - dy * sin,
      y: cy + dx * sin + dy * cos,
    };
  }

  function getElementBBox(el) {
    let lx, ly, rx, ry;
    if (el.points && el.points.length > 1) {
      const xs = el.points.map(p => (el.x || 0) + p[0]);
      const ys = el.points.map(p => (el.y || 0) + p[1]);
      lx = Math.min(...xs);
      ly = Math.min(...ys);
      rx = Math.max(...xs);
      ry = Math.max(...ys);
    } else {
      lx = el.x || 0;
      ly = el.y || 0;
      rx = lx + (el.width || 0);
      ry = ly + (el.height || 0);
    }

    const w = rx - lx;
    const h = ry - ly;

    if (el.angle && el.angle !== 0) {
      const cx = lx + w / 2;
      const cy = ly + h / 2;
      const corners = [
        rotatePoint(lx, ly, cx, cy, el.angle),
        rotatePoint(rx, ly, cx, cy, el.angle),
        rotatePoint(rx, ry, cx, cy, el.angle),
        rotatePoint(lx, ry, cx, cy, el.angle),
      ];
      const xs = corners.map(p => p.x);
      const ys = corners.map(p => p.y);
      return {
        x: Math.min(...xs),
        y: Math.min(...ys),
        w: Math.max(...xs) - Math.min(...xs),
        h: Math.max(...ys) - Math.min(...ys),
      };
    }
    return { x: lx, y: ly, w, h };
  }

  function getBBox(els) {
    if (els.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    els.forEach(el => {
      const box = getElementBBox(el);
      x0 = Math.min(x0, box.x);
      y0 = Math.min(y0, box.y);
      x1 = Math.max(x1, box.x + box.w);
      y1 = Math.max(y1, box.y + box.h);
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function isVisible(el) {
    if (el.type === 'selection') return false;
    if (el.points) return el.points.length >= 2;
    return (el.width > 0 || el.height > 0);
  }

  class SpatialHashGrid {
    constructor(cellSize = 500) {
      this.cellSize = cellSize;
      this.grid = new Map();
    }

    clear() {
      this.grid.clear();
    }

    _getCellKeys(bbox) {
      const xStart = Math.floor(bbox.x / this.cellSize);
      const xEnd = Math.floor((bbox.x + bbox.w) / this.cellSize);
      const yStart = Math.floor(bbox.y / this.cellSize);
      const yEnd = Math.floor((bbox.y + bbox.h) / this.cellSize);

      const keys = [];
      for (let x = xStart; x <= xEnd; x++) {
        for (let y = yStart; y <= yEnd; y++) {
          keys.push(`${x},${y}`);
        }
      }
      return keys;
    }

    insert(element, bbox) {
      const keys = this._getCellKeys(bbox);
      keys.forEach(key => {
        if (!this.grid.has(key)) {
          this.grid.set(key, new Set());
        }
        this.grid.get(key).add(element);
      });
    }

    query(bbox) {
      const keys = this._getCellKeys(bbox);
      const results = new Set();
      keys.forEach(key => {
        const cell = this.grid.get(key);
        if (cell) {
          cell.forEach(el => results.add(el));
        }
      });
      return Array.from(results);
    }
  }

  let spatialGrid = null;

  function buildSpatialGrid(elements, selectedIds) {
    spatialGrid = new SpatialHashGrid(500);
    const activeIds = new Set(selectedIds);
    elements.forEach(el => {
      if (activeIds.has(el.id) || !isVisible(el)) return;
      const bbox = getElementBBox(el);
      spatialGrid.insert(el, bbox);
    });
  }

  function deduplicateGuides(guides) {
    const seen = new Set();
    return guides.filter(g => {
      if (g.type === 'spacing') return true;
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

    const paths = ['gl-edge-lines', 'gl-edge-dots', 'gl-center-lines', 'gl-center-dots', 'gl-spacing-lines'];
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

    for (let i = 0; i < 8; i++) {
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

    const paths = ['gl-edge-lines', 'gl-edge-dots', 'gl-center-lines', 'gl-center-dots', 'gl-spacing-lines'];
    paths.forEach(id => {
      const path = svg.querySelector(`#${id}`);
      if (path) path.setAttribute('d', '');
    });

    for (let i = 0; i < 8; i++) {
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

    // Viewport-based target selection via Spatial Hashing
    const viewWidth = window.innerWidth;
    const viewHeight = window.innerHeight;
    const margin = 100;

    if (!spatialGrid) {
      buildSpatialGrid(elements, selectedIds);
    }

    const sceneViewport = {
      x: (-margin - cRect.left) / zoom - scrollX,
      y: (-margin - cRect.top) / zoom - scrollY,
      w: (viewWidth + 2 * margin) / zoom,
      h: (viewHeight + 2 * margin) / zoom
    };

    const others = spatialGrid.query(sceneViewport);

    if (others.length === 0) {
      clearSVG();
      return;
    }

    // ── Snap Calculation (Scene Space) ─────────────────────────────────────
    const snapThresholdScene = SETTINGS.threshold / zoom;
    const snapThresholdSceneCenter = (SETTINGS.threshold + 2) / zoom;

    let correctionX = null;
    let correctionY = null;

    const dsScene = {
      left:   activeBox.x,
      top:    activeBox.y,
      right:  activeBox.x + activeBox.w,
      bottom: activeBox.y + activeBox.h,
      cx:     activeBox.x + activeBox.w / 2,
      cy:     activeBox.y + activeBox.h / 2,
    };

    function getDistance2D(boxA, boxB) {
      const dx = Math.max(0, boxA.x - (boxB.x + boxB.w), boxB.x - (boxA.x + boxA.w));
      const dy = Math.max(0, boxA.y - (boxB.y + boxB.h), boxB.y - (boxA.y + boxA.h));
      return Math.sqrt(dx * dx + dy * dy);
    }

    const candidatesX = [];
    const candidatesY = [];

    // Smart Spacing state
    let spacingSnapX = null;
    let spacingSnapY = null;

    if (SETTINGS.spacingLabels) {
      const lefts = [];
      const rights = [];
      const tops = [];
      const bottoms = [];

      others.forEach(other => {
        const ob = getElementBBox(other);
        
        // Vertical overlap for horizontal spacing
        const yOverlap = (ob.y < activeBox.y + activeBox.h && ob.y + ob.h > activeBox.y);
        if (yOverlap) {
          if (ob.x + ob.w <= activeBox.x + 5) {
            lefts.push({ el: other, box: ob });
          } else if (ob.x >= activeBox.x + activeBox.w - 5) {
            rights.push({ el: other, box: ob });
          }
        }

        // Horizontal overlap for vertical spacing
        const xOverlap = (ob.x < activeBox.x + activeBox.w && ob.x + ob.w > activeBox.x);
        if (xOverlap) {
          if (ob.y + ob.h <= activeBox.y + 5) {
            tops.push({ el: other, box: ob });
          } else if (ob.y >= activeBox.y + activeBox.h - 5) {
            bottoms.push({ el: other, box: ob });
          }
        }
      });

      let minSpacingDistX = Infinity;
      lefts.forEach(L => {
        rights.forEach(R => {
          const idealX = (R.box.x + (L.box.x + L.box.w) - activeBox.w) / 2;
          const diff = idealX - activeBox.x;
          if (Math.abs(diff) <= snapThresholdScene) {
            const dist = getDistance2D(activeBox, L.box) + getDistance2D(activeBox, R.box);
            if (dist < minSpacingDistX) {
              minSpacingDistX = dist;
              spacingSnapX = { diff, L: L.box, R: R.box };
            }
          }
        });
      });

      let minSpacingDistY = Infinity;
      tops.forEach(T => {
        bottoms.forEach(B => {
          const idealY = (B.box.y + (T.box.y + T.box.h) - activeBox.h) / 2;
          const diff = idealY - activeBox.y;
          if (Math.abs(diff) <= snapThresholdScene) {
            const dist = getDistance2D(activeBox, T.box) + getDistance2D(activeBox, B.box);
            if (dist < minSpacingDistY) {
              minSpacingDistY = dist;
              spacingSnapY = { diff, T: T.box, B: B.box };
            }
          }
        });
      });
    }

    others.forEach(other => {
      const ob = getElementBBox(other);
      const dist = getDistance2D(activeBox, ob);

      // X-axis alignment
      if (SETTINGS.edgeGuides) {
        [
          [dsScene.left,   ob.x],
          [dsScene.right,  ob.x + ob.w],
          [dsScene.left,   ob.x + ob.w],
          [dsScene.right,  ob.x],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdScene) {
            candidatesX.push({ diff, dist, type: 'edge' });
          }
        });
      }

      if (SETTINGS.centerGuides) {
        [
          [dsScene.cx, ob.x + ob.w / 2],
          [dsScene.cx, ob.x],
          [dsScene.cx, ob.x + ob.w],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdSceneCenter) {
            candidatesX.push({ diff, dist, type: 'center' });
          }
        });
      }

      // Y-axis alignment
      if (SETTINGS.edgeGuides) {
        [
          [dsScene.top,    ob.y],
          [dsScene.bottom, ob.y + ob.h],
          [dsScene.top,    ob.y + ob.h],
          [dsScene.bottom, ob.y],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdScene) {
            candidatesY.push({ diff, dist, type: 'edge' });
          }
        });
      }

      if (SETTINGS.centerGuides) {
        [
          [dsScene.cy, ob.y + ob.h / 2],
          [dsScene.cy, ob.y],
          [dsScene.cy, ob.y + ob.h],
        ].forEach(([da, db]) => {
          const diff = db - da;
          if (Math.abs(diff) <= snapThresholdSceneCenter) {
            candidatesY.push({ diff, dist, type: 'center' });
          }
        });
      }
    });

    // Sort candidates by 2D proximity
    candidatesX.sort((a, b) => {
      if (Math.abs(a.dist - b.dist) > 0.01) return a.dist - b.dist;
      return Math.abs(a.diff) - Math.abs(b.diff);
    });
    candidatesY.sort((a, b) => {
      if (Math.abs(a.dist - b.dist) > 0.01) return a.dist - b.dist;
      return Math.abs(a.diff) - Math.abs(b.diff);
    });

    if (candidatesX.length > 0) {
      correctionX = candidatesX[0].diff;
    } else if (spacingSnapX) {
      correctionX = spacingSnapX.diff;
    }

    if (candidatesY.length > 0) {
      correctionY = candidatesY[0].diff;
    } else if (spacingSnapY) {
      correctionY = spacingSnapY.diff;
    }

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
      const ob = getElementBBox(other);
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

    // Add smart spacing guides if spacingSnapX was active
    if (spacingSnapX) {
      const leftGapVal = Math.round(activeBox.x - (spacingSnapX.L.x + spacingSnapX.L.w));
      const rightGapVal = Math.round(spacingSnapX.R.x - (activeBox.x + activeBox.w));
      if (Math.abs(leftGapVal - rightGapVal) <= 1 && leftGapVal > 0) {
        const screenL1 = toScreen(spacingSnapX.L.x + spacingSnapX.L.w, activeBox.y + activeBox.h / 2);
        const screenL2 = toScreen(activeBox.x, activeBox.y + activeBox.h / 2);
        const screenR1 = toScreen(activeBox.x + activeBox.w, activeBox.y + activeBox.h / 2);
        const screenR2 = toScreen(spacingSnapX.R.x, activeBox.y + activeBox.h / 2);

        guides.push({
          type: 'spacing',
          axis: 'h',
          x1: screenL1.x,
          x2: screenL2.x,
          y: screenL1.y,
          gapValue: leftGapVal
        });
        guides.push({
          type: 'spacing',
          axis: 'h',
          x1: screenR1.x,
          x2: screenR2.x,
          y: screenR1.y,
          gapValue: rightGapVal
        });
      }
    }

    // Add smart spacing guides if spacingSnapY was active
    if (spacingSnapY) {
      const topGapVal = Math.round(activeBox.y - (spacingSnapY.T.y + spacingSnapY.T.h));
      const bottomGapVal = Math.round(spacingSnapY.B.y - (activeBox.y + activeBox.h));
      if (Math.abs(topGapVal - bottomGapVal) <= 1 && topGapVal > 0) {
        const screenT1 = toScreen(activeBox.x + activeBox.w / 2, spacingSnapY.T.y + spacingSnapY.T.h);
        const screenT2 = toScreen(activeBox.x + activeBox.w / 2, activeBox.y);
        const screenB1 = toScreen(activeBox.x + activeBox.w / 2, activeBox.y + activeBox.h);
        const screenB2 = toScreen(activeBox.x + activeBox.w / 2, spacingSnapY.B.y);

        guides.push({
          type: 'spacing',
          axis: 'v',
          y1: screenT1.y,
          y2: screenT2.y,
          x: screenT1.x,
          gapValue: topGapVal
        });
        guides.push({
          type: 'spacing',
          axis: 'v',
          y1: screenB1.y,
          y2: screenB2.y,
          x: screenB1.x,
          gapValue: bottomGapVal
        });
      }
    }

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
    let spacingLinesD = '';

    const radiusEdge = 2 + SETTINGS.lineWidth / 2;
    const radiusCenter = 3 + SETTINGS.lineWidth / 2;

    guides.forEach(g => {
      if (g.type === 'spacing') {
        if (g.axis === 'h') {
          // Horizontal line
          spacingLinesD += `M ${g.x1} ${g.y} L ${g.x2} ${g.y} `;
          // Ticks at ends
          spacingLinesD += `M ${g.x1} ${g.y - 4} L ${g.x1} ${g.y + 4} `;
          spacingLinesD += `M ${g.x2} ${g.y - 4} L ${g.x2} ${g.y + 4} `;
        } else {
          // Vertical line
          spacingLinesD += `M ${g.x} ${g.y1} L ${g.x} ${g.y2} `;
          // Ticks at ends
          spacingLinesD += `M ${g.x - 4} ${g.y1} L ${g.x + 4} ${g.y1} `;
          spacingLinesD += `M ${g.x - 4} ${g.y2} L ${g.x + 4} ${g.y2} `;
        }
      } else if (g.axis === 'h') {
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
    const elSpacingLines = svg.getElementById('gl-spacing-lines');

    if (elEdgeLines) {
      elEdgeLines.setAttribute('d', edgeLinesD);
      elEdgeLines.setAttribute('stroke', C.edge);
      elEdgeLines.setAttribute('stroke-width', SETTINGS.lineWidth);
      elEdgeLines.setAttribute('stroke-dasharray', '5 4');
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
      elCenterLines.setAttribute('stroke-dasharray', '8 5');
    }
    if (elCenterDots) {
      elCenterDots.setAttribute('d', centerDotsD);
      elCenterDots.setAttribute('stroke', C.center);
      elCenterDots.setAttribute('stroke-width', radiusCenter * 2);
    }
    if (elSpacingLines) {
      elSpacingLines.setAttribute('d', spacingLinesD);
      elSpacingLines.setAttribute('stroke', C.spacing);
      elSpacingLines.setAttribute('stroke-width', SETTINGS.lineWidth);
    }

    // Distance Spacing Labels calculation
    const labelData = [];

    // Push spacing labels first
    guides.forEach(g => {
      if (g.type === 'spacing') {
        labelData.push({
          x: g.axis === 'h' ? (g.x1 + g.x2) / 2 : g.x,
          y: g.axis === 'h' ? g.y : (g.y1 + g.y2) / 2,
          text: `${g.gapValue}px`,
          isSpacing: true
        });
      }
    });

    // Fallback to normal spacing labels if spacingLabels is enabled and no smart spacing is shown
    if (SETTINGS.spacingLabels && labelData.length === 0) {
      const hY = [...new Set(guides.filter(g => g.axis === 'h').map(g => g.y))].sort((a, b) => a - b);
      const vX = [...new Set(guides.filter(g => g.axis === 'v').map(g => g.x))].sort((a, b) => a - b);

      if (hY.length >= 2) {
        labelData.push({
          x: ds.cx + 38,
          y: (hY[0] + hY[1]) / 2,
          text: `${Math.round(Math.abs(hY[1] - hY[0]))}px`,
          isSpacing: false
        });
      }
      if (vX.length >= 2) {
        labelData.push({
          x: (vX[0] + vX[1]) / 2,
          y: ds.cy - 22,
          text: `${Math.round(Math.abs(vX[1] - vX[0]))}px`,
          isSpacing: false
        });
      }
    }

    // Toggle and position labels (max 8 labels)
    for (let i = 0; i < 8; i++) {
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
          rectEl.setAttribute('stroke', data.isSpacing ? C.spacing : C.labelBorder);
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
    spatialGrid = null; // Reset spatial hash grid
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
    spatialGrid = null; // Clear spatial hash grid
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
      post({ type: 'API_READY' });
      return;
    }

    const scene = readScene();
    if (scene !== null) {
      post({ type: 'API_READY' });

      if (attempt < 120) {
        setTimeout(() => tryInit(attempt + 1), 250);
      }
      return;
    }

    if (attempt < 120) {
      setTimeout(() => tryInit(attempt + 1), 250);
    } else {
      post({ type: 'API_READY' });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => tryInit(0));
  } else {
    tryInit(0);
  }

})();
