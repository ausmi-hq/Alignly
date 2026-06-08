document.addEventListener("DOMContentLoaded", () => {
  const mainToggle        = document.getElementById("mainToggle");
  const edgeToggle        = document.getElementById("edgeToggle");
  const centerToggle      = document.getElementById("centerToggle");
  const spacingToggle     = document.getElementById("spacingToggle");
  const threshSlider      = document.getElementById("threshSlider");
  const threshVal         = document.getElementById("threshVal");
  const lineWidthSlider   = document.getElementById("lineWidthSlider");
  const lineWidthVal      = document.getElementById("lineWidthVal");
  const linePaddingSlider = document.getElementById("linePaddingSlider");
  const linePaddingVal    = document.getElementById("linePaddingVal");
  const statusDot         = document.getElementById("statusDot");
  const statusText        = document.getElementById("statusText");

  // ── Load saved settings ────────────────────────────────────────────────
  chrome.storage.sync.get(
    ["enabled", "edgeGuides", "centerGuides", "spacingLabels", "threshold", "lineWidth", "linePadding"],
    (res) => {
      mainToggle.checked    = res.enabled       !== false;
      edgeToggle.checked    = res.edgeGuides    !== false;
      centerToggle.checked  = res.centerGuides  !== false;
      spacingToggle.checked = res.spacingLabels !== false;

      const thresh = typeof res.threshold === "number" ? res.threshold : 8;
      threshSlider.value    = thresh;
      threshVal.textContent = `${thresh}px`;

      const width = typeof res.lineWidth === "number" ? res.lineWidth : 1.5;
      lineWidthSlider.value = width;
      lineWidthVal.textContent = `${width.toFixed(1)}px`;

      const padding = typeof res.linePadding === "number" ? res.linePadding : 0;
      linePaddingSlider.value = padding;
      linePaddingVal.textContent = `${padding}px`;

      updateStatus(mainToggle.checked);
    }
  );

  // ── Helpers ────────────────────────────────────────────────────────────
  function currentSettings() {
    return {
      enabled:       mainToggle.checked,
      edgeGuides:    edgeToggle.checked,
      centerGuides:  centerToggle.checked,
      spacingLabels: spacingToggle.checked,
      threshold:     parseInt(threshSlider.value, 10),
      lineWidth:     parseFloat(lineWidthSlider.value),
      linePadding:   parseInt(linePaddingSlider.value, 10),
    };
  }

  function saveAndSend(extra) {
    const s = currentSettings();
    chrome.storage.sync.set(s);
    sendToContent({ type: "SETTINGS", ...s, ...extra });
    updateStatus(s.enabled);
  }

  function updateStatus(enabled) {
    if (enabled) {
      statusDot.className  = "status-indicator";
      statusText.textContent = "Active on Excalidraw";
    } else {
      statusDot.className  = "status-indicator off";
      statusText.textContent = "Guidelines disabled";
    }
  }

  function sendToContent(message) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        // Use TOGGLE type for the master on/off so content.js handles it correctly
        chrome.tabs.sendMessage(tabs[0].id, message).catch(() => {});
      }
    });
  }

  // ── Event listeners ────────────────────────────────────────────────────
  mainToggle.addEventListener("change", () => {
    const enabled = mainToggle.checked;
    chrome.storage.sync.set({ enabled });
    // Send both TOGGLE (so content.js clears guides) and SETTINGS (full state)
    sendToContent({ type: "TOGGLE", enabled });
    sendToContent({ type: "SETTINGS", ...currentSettings() });
    updateStatus(enabled);
  });

  edgeToggle.addEventListener("change",    () => saveAndSend());
  centerToggle.addEventListener("change",  () => saveAndSend());
  spacingToggle.addEventListener("change", () => saveAndSend());

  threshSlider.addEventListener("input", () => {
    const val = parseInt(threshSlider.value, 10);
    threshVal.textContent = `${val}px`;
    saveAndSend({ threshold: val });
  });

  lineWidthSlider.addEventListener("input", () => {
    const val = parseFloat(lineWidthSlider.value);
    lineWidthVal.textContent = `${val.toFixed(1)}px`;
    saveAndSend({ lineWidth: val });
  });

  linePaddingSlider.addEventListener("input", () => {
    const val = parseInt(linePaddingSlider.value, 10);
    linePaddingVal.textContent = `${val}px`;
    saveAndSend({ linePadding: val });
  });
});
