/**
 * content.js — Isolated world content script
 *
 * Responsibilities:
 *  1. Inject src/injected.js into the page's real JS context
 *  2. Listen for settings changes (storage, popup, other tabs)
 *  3. Send settings updates to injected.js
 *  4. Render DOM skeleton overlay and status badge
 */
(function () {
  'use strict';

  const POST_ID = 'excalidraw-gl-page'; // must match injected.js
  const PAGE_ID = 'excalidraw-gl-content';

  function postToPage(data) {
    window.postMessage({ _gl: PAGE_ID, ...data }, '*');
  }

  // ── Settings (updated by popup messages + storage) ───────────────────────
  const SETTINGS = {
    enabled:       true,
    edgeGuides:    true,
    centerGuides:  true,
    spacingLabels: true,
    threshold:     8,
    lineWidth:     1.5,
    linePadding:   0,
  };

  // ── Runtime state ────────────────────────────────────────────────────────
  let overlayEl    = null;
  let svgEl        = null;
  let badgeEl      = null;
  let initRetries  = 0;
  let isApiReady   = false;

  // ── Load and initialize saved settings ───────────────────────────────────
  chrome.storage.sync.get(['defaults_initialized_v2'], (initRes) => {
    if (!initRes.defaults_initialized_v2) {
      // First run: write standard defaults
      const defaults = {
        enabled:       true,
        edgeGuides:    true,
        centerGuides:  true,
        spacingLabels: true,
        threshold:     8,
        lineWidth:     1.5,
        linePadding:   0,
        defaults_initialized_v2: true
      };
      chrome.storage.sync.set(defaults);
      Object.assign(SETTINGS, defaults);
      updateBadgeState(SETTINGS.enabled);
      postToPage({ type: 'UPDATE_SETTINGS', settings: SETTINGS });
    } else {
      // Load user preferences
      chrome.storage.sync.get(
        ['enabled', 'edgeGuides', 'centerGuides', 'spacingLabels', 'threshold', 'lineWidth', 'linePadding'],
        (res) => {
          if (res.enabled       === false) SETTINGS.enabled       = false;
          if (res.edgeGuides    === false) SETTINGS.edgeGuides    = false;
          if (res.centerGuides  === false) SETTINGS.centerGuides  = false;
          if (res.spacingLabels === false) SETTINGS.spacingLabels = false;
          if (typeof res.threshold === 'number') SETTINGS.threshold = res.threshold;
          if (typeof res.lineWidth === 'number') SETTINGS.lineWidth = res.lineWidth;
          if (typeof res.linePadding === 'number') SETTINGS.linePadding = res.linePadding;
          updateBadgeState(SETTINGS.enabled);
          postToPage({ type: 'UPDATE_SETTINGS', settings: SETTINGS });
        }
      );
    }
  });

  // ── Sync settings changes from other tabs / storage modifications ────────
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    let updated = false;
    for (const [key, change] of Object.entries(changes)) {
      if (key in SETTINGS) {
        SETTINGS[key] = change.newValue;
        updated = true;
      }
    }
    if (updated) {
      updateBadgeState(SETTINGS.enabled);
      postToPage({ type: 'UPDATE_SETTINGS', settings: SETTINGS });
    }
  });

  // ── Popup message handler ────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'TOGGLE') {
      SETTINGS.enabled = msg.enabled;
      updateBadgeState(SETTINGS.enabled);
      if (SETTINGS.enabled) showBadge('✓ Alignly Active', 3000);
      postToPage({ type: 'UPDATE_SETTINGS', settings: SETTINGS });
    }
    if (msg.type === 'SETTINGS') {
      if (typeof msg.enabled        === 'boolean') SETTINGS.enabled        = msg.enabled;
      if (typeof msg.edgeGuides    === 'boolean') SETTINGS.edgeGuides    = msg.edgeGuides;
      if (typeof msg.centerGuides  === 'boolean') SETTINGS.centerGuides  = msg.centerGuides;
      if (typeof msg.spacingLabels === 'boolean') SETTINGS.spacingLabels = msg.spacingLabels;
      if (typeof msg.threshold     === 'number')  SETTINGS.threshold     = msg.threshold;
      if (typeof msg.lineWidth     === 'number')  SETTINGS.lineWidth     = msg.lineWidth;
      if (typeof msg.linePadding   === 'number')  SETTINGS.linePadding   = msg.linePadding;
      updateBadgeState(SETTINGS.enabled);
      postToPage({ type: 'UPDATE_SETTINGS', settings: SETTINGS });
    }
  });

  // ── Bridge: receive data from injected.js ────────────────────────────────
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg._gl !== POST_ID) return;

    if (msg.type === 'API_READY') {
      isApiReady = true;
      if (badgeEl) showBadge('✓ Alignly Active', 3000);
      postToPage({ type: 'UPDATE_SETTINGS', settings: SETTINGS });
    }
  });

  // ── Inject page-context script ───────────────────────────────────────────
  function injectPageScript() {
    if (document.getElementById('excalidraw-gl-injected')) return;
    const script = document.createElement('script');
    script.id  = 'excalidraw-gl-injected';
    const version = chrome.runtime.getManifest().version;
    script.src = chrome.runtime.getURL('src/injected.js') + '?v=' + version;
    (document.head || document.documentElement).prepend(script);
    script.onload = () => script.remove();
  }

  // ── Bootstrap ────────────────────────────────────────────────────────────
  function init() {
    injectPageScript();

    const canvas  = document.querySelector('canvas.excalidraw__canvas, canvas');
    const appRoot = document.querySelector('.excalidraw, #root');

    if (!canvas || !appRoot) {
      if (initRetries++ < 25) setTimeout(init, 700);
      return;
    }

    injectOverlay();
    injectBadge();
  }

  // ── Overlay DOM ──────────────────────────────────────────────────────────
  function injectOverlay() {
    if (document.getElementById('excalidraw-gl-overlay')) return;

    overlayEl = document.createElement('div');
    overlayEl.id = 'excalidraw-gl-overlay';

    svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    overlayEl.appendChild(svgEl);
    document.body.appendChild(overlayEl);
  }

  function injectBadge() {
    if (document.getElementById('excalidraw-gl-badge')) return;
    badgeEl = document.createElement('div');
    badgeEl.id = 'excalidraw-gl-badge';
    badgeEl.innerHTML = '<span class="dot"></span>Alignly';
    document.body.appendChild(badgeEl);
    updateBadgeState(SETTINGS.enabled);
    if (isApiReady && SETTINGS.enabled) {
      showBadge('✓ Alignly Active', 3000);
    }
  }

  function updateBadgeState(enabled) {
    if (!badgeEl) return;
    if (enabled) {
      badgeEl.classList.remove('disabled');
    } else {
      badgeEl.classList.remove('visible');
      badgeEl.classList.add('disabled');
    }
  }

  function showBadge(text, duration = 2500) {
    if (!badgeEl) return;
    if (!SETTINGS.enabled) return;
    badgeEl.innerHTML = `<span class="dot"></span>${text}`;
    badgeEl.classList.add('visible');
    setTimeout(() => badgeEl.classList.remove('visible'), duration);
  }

  // ── Start ────────────────────────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    setTimeout(init, 300);
  }

})();
