<p align="center">
  <img src="./assets/banner.png" alt="Alignly Banner" width="100%">
</p>

<p align="center">
  <img src="./icons/icon128.png" alt="Alignly Logo" width="96" height="96">
</p>

<h1 align="center">Alignly 📐</h1>

<p align="center">
  <strong>Smart Alignment for Excalidraw</strong><br>
  Figma-style guides, snaps and spacing. Right in your browser.
</p>

<p align="center">

[![License: Custom Source-Available](https://img.shields.io/badge/License-Source--Available-red.svg)](LICENSE)
[![Platform: Chrome Extension Manifest V3](https://img.shields.io/badge/Platform-Chrome%20Extension%20(MV3)-blue.svg)](manifest.json)
[![Tech: Pure JS & SVG](https://img.shields.io/badge/Tech-Vanilla%20JS%20%26%20SVG-orange.svg)](#tech-stack)

</p>

---

**Alignly** is a high-performance Chrome Extension that brings Figma-style smart alignment guidelines, snap coordinates, and precise spacing labels to [Excalidraw](https://excalidraw.com). It runs directly in the browser with zero layout lag, matching your moves in real-time.

---

## Key Features

- 🔴 **Edge-to-Edge Alignment Guidelines** — Dashed red lines appear instantly when element boundaries align horizontally or vertically.
- 🔵 **Center-to-Center Alignment Guidelines** — Dashed blue lines indicate when the horizontal or vertical center axes of multiple shapes are aligned.
- 🟢 **Dynamic Spacing Labels** — Displays precise real-time pixel distances between aligned shapes.
- 🔀 **Multi-Select Snapping** — Snap and align multiple elements at once; the bounding box of your selection is calculated and snapped as a group.
- ⌨️ **Tactical Keyboard Nudging** — Moving shapes with arrow keys displays visual guidelines without locking them physically, allowing for fine-grained manual adjustments.
- ⚙️ **Integrated Customization Popup** — Adjust snap threshold sensitivity (3px to 16px), line width, line paddings, and toggle guide types on the fly.
- 🌗 **Theme-Aware Styling** — Colors automatically adjust for vivid contrast in both Light and Dark modes.

---

## Tech Stack

Alignly is engineered for zero-latency canvas overlays and low memory usage:

* **Core Language:** Pure Vanilla ES6+ JavaScript.
* **Rendering Engine:** Web-native SVG Overlay. It uses a single-path command accumulator (`d` attribute commands) rather than creating/destroying individual line nodes. This achieves a constant $O(1)$ DOM footprint during dragging.
* **State Hook:** Direct React Fiber node traversal (`__reactFiber*` nodes) on the Excalidraw canvas to fetch live element states and coordinates.
* **Extension API:** Chrome Extension APIs (Manifest V3) using `chrome.storage.sync` for settings serialization.

---

## Installation & Local Setup

### 📋 Prerequisites

* Google Chrome, Brave, Edge, or any Chromium-based browser.
* Git installed locally.

### 🍏 On macOS

1. Open your terminal and clone the repository:

```bash
git clone https://github.com/your-username/alignly.git
cd alignly
```

2. Open Chrome and navigate to `chrome://extensions/`.
3. In the top-right corner, toggle **Developer mode** to **ON**.
4. Click **Load unpacked** in the top-left.
5. In the file dialog, navigate to the cloned `alignly` directory and click **Select**.

### 🪟 Windows

1. Open Command Prompt or Git Bash and clone the repository:

```cmd
git clone https://github.com/your-username/alignly.git
cd alignly
```

2. Open Chrome and navigate to `chrome://extensions/`.
3. In the top-right corner, toggle **Developer mode** to **ON**.
4. Click **Load unpacked** in the top-left.
5. Navigate to the `alignly` directory and click **Select Folder**.

> [!IMPORTANT]
> **After Loading the Extension:**
>
> - Navigate to [excalidraw.com](https://excalidraw.com).
> - Refresh the tab if it was already open.
> - Look for the **Alignly Active** status badge in the bottom-middle of the screen indicating successful initialization.

---

## Project Structure

```text
alignly/
├── LICENSE             Custom source-available license
├── README.md           Project overview and documentation
├── manifest.json       Chrome Extension manifest configurations (V3)
├── popup.html          Settings popup user interface
├── popup.js            Popup settings controller
├── icons/              Extension icon assets (16px, 48px, 128px)
└── src/
    ├── content.js      Lightweight settings bridge (runs in Isolated World)
    ├── injected.js     Core engine: React Fiber scan, snap math, and SVG render (runs in Page context)
    └── overlay.css     Stylesheet for the guidelines SVG overlay
```

---

## Crucial Architecture Details

Alignly uses a unique two-stage script architecture to achieve zero lag:

```mermaid
sequenceDiagram
    participant Chrome Extension
    participant content.js (Isolated)
    participant injected.js (Page Context)
    participant Excalidraw React Component

    Note over content.js,injected.js: Init Phase
    content.js->>injected.js: Inject script file into page context
    injected.js->>Excalidraw React Component: Traverse fiber tree & query API ref

    Note over injected.js,Excalidraw React Component: Drag Phase (Synchronous)
    injected.js->>injected.js: Intercept pointermove
    injected.js->>Excalidraw React Component: Get current coordinates
    injected.js->>injected.js: Perform viewport-pruning & snap calculations
    injected.js->>Excalidraw React Component: Commit snapping coordinates (updateScene)
    injected.js->>injected.js: Render guidelines on SVG overlay in requestAnimationFrame
```

### Direct DOM Snapping & Bypassing the Message Bridge

Standard Chrome Extensions calculate coordinates in `injected.js`, send messages to `content.js` via `postMessage`, and draw in `content.js`. This creates a frame lag. Alignly bypasses this entirely:

1. `content.js` creates the overlay element `#excalidraw-gl-overlay` on load.
2. `injected.js` performs the calculations and **directly updates** the attributes of the overlay inside the shared DOM tree.
3. This guarantees that snap calculations and line drawing occur in the same paint cycle, giving you **0ms delay**.

---

## Contributing

We welcome contributions to help improve Alignly! If you'd like to contribute:

1. Fork the repository.
2. Create your feature branch (`git checkout -b feature/amazing-feature`).
3. Commit your changes (`git commit -m 'Add some amazing-feature'`).
4. Push to the branch (`git push origin feature/amazing-feature`).
5. Open a Pull Request.

> [!TIP]
> **Local Debugging Tips:**
>
> - To debug the core engine (`injected.js`), use the standard **Chrome DevTools** on the Excalidraw webpage (`Right-click -> Inspect`). Console logs labeled `[Alignly]` will show registration details.
> - To debug the configuration popup, right-click the extension icon in the toolbar and select **Inspect Popup**.

---

## License

This project is open-source under a **Custom Source-Available License**.

* **You are free to:** Download, inspect, modify, and run this extension locally.
* **You are encouraged to:** Contribute improvements, bug fixes, and features back to this official repository.
* **You are NOT allowed to:** Copy, republish, distribute, or host this extension (or modified versions of it) on any public marketplaces (like the Chrome Web Store) or competitive platforms without express written consent.

See the [LICENSE](LICENSE) file for the full legal terms.
