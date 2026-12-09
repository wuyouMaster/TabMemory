# TabMemory

[简体中文](README.md) · **English**

A translucent desktop orb that helps you spot Chrome tabs whose memory keeps growing.

The orb shows the total memory attributed to measured tabs. Small silver and lilac bubbles rise from its sides and top, then disperse. Click the orb to open a neutral, translucent panel with per-tab readings and 15-minute trends. Light dividers and blue-gray trend lines separate the readings, with a faint pearlescent tint at the edges.

![TabMemory v0.5.0 orb and expanded panel showing sample tabs, memory usage and trends](docs/images/tabmemory.webp)

*v0.5.0 interface with example data.*

<details>
<summary>View memory and resource diagnostics for a single tab</summary>

![TabMemory v0.5.0 sample diagnostic with heap usage, DOM counts and resource types ranked by body size](docs/images/tabmemory-diagnostics.webp)

</details>

<details>
<summary>Preview the bubble animation</summary>

![Clusters of fine bubbles rise and fade around the orb, with synthetic demonstration readings](docs/images/orb-foam.gif)

</details>

## Features

- **Find high-memory tabs**: sort by current usage or 15-minute change, inspect trends, and count shared processes only once.
- **Inspect a single page** with on-demand diagnostics in v0.5.0. Click a tab title, then choose **采样** (Sample) under **内存与资源** (Memory and resources) to see JS heap usage, DOM node and event listener counts, and resource types ranked by response-body size. [Sampling guide in Chinese](docs/usage.md#查看单页的内存与资源)
- **Watch sustained growth**: compare low memory readings across three consecutive five-minute periods, with configurable alert thresholds.
- **Keep it on your desktop**: starts in the bottom-right corner, with a hover hint for clicking to expand or dragging to move. Hide from the tray and adjust panel transparency. System Reduce Motion preferences are respected.
- **Process data locally**: built with Tauri 2 and a bundled Chrome extension. Samples, titles, and trends stay on your computer; trend history is cleared when the app quits.

## Quick start

Requires **Google Chrome 120+**. The interface is in Simplified Chinese. Choose the installer for your operating system and processor. [v0.5.0 release](https://github.com/wuyouMaster/TabMemory/releases/tag/v0.5.0)

| System | Installer |
| --- | --- |
| macOS 13+ · Apple Silicon | [TabMemory-0.5.0-macOS-arm64.zip](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-macOS-arm64.zip) |
| macOS 13+ · Intel | [TabMemory-0.5.0-macOS-x86_64.zip](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-macOS-x86_64.zip) |
| Windows 10/11 · x64 | [TabMemory-0.5.0-Windows-x86_64-setup.exe](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Windows-x86_64-setup.exe) |
| Ubuntu 24.04 Desktop · x86_64 | [TabMemory-0.5.0-Linux-amd64.deb](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Linux-amd64.deb) |
| Ubuntu 24.04 Desktop · ARM64 | [TabMemory-0.5.0-Linux-arm64.deb](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Linux-arm64.deb) |

The release also includes SHA-256 checksums, the source commit and the build runs behind each file. [SHA256SUMS.txt](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/SHA256SUMS.txt) · [provenance.json](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/provenance.json)

1. **Install and launch**: on macOS, unzip and move the app to Applications. On Windows, run the installer. On Ubuntu, run `sudo apt install "./TabMemory-0.5.0-Linux-$(dpkg --print-architecture).deb"` from the download directory. macOS builds use an ad-hoc signature without Apple notarization; Windows installers are unsigned and require the [WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/).
2. **Load the Chrome extension**: click the orb to open connection setup, then select **打开扩展文件夹** (Open extension folder). Go to `chrome://extensions/`, enable **Developer mode**, choose **Load unpacked**, and select that folder. When upgrading to the bundled extension 0.2.0, reload it in each monitored profile and accept Chrome’s debugger permission. Default paths are listed below.
3. **Start monitoring**: open a regular web page and wait for the panel to show **Chrome 已连接** (Chrome connected) and the tab list. Select **15 分钟增量** (15-minute change) to inspect growth. Load the extension separately in each Chrome profile you want to monitor.

| System | Default extension folder |
| --- | --- |
| macOS | `~/Library/Application Support/TabMemory/extension` |
| Windows | `%LOCALAPPDATA%\TabMemory\extension` |
| Linux | `~/.local/share/TabMemory/extension`, or `$XDG_DATA_HOME/TabMemory/extension` when set |

In the expanded panel, **收成精灵球** collapses it back to the orb. **更多选项** (More options) contains **背景透明度** (Background transparency, 0–90%), **增长提醒设置** (Growth alert settings), and **扩展连接设置** (Extension setup). The default alert requires a rise of at least **100 MB and 20%** across the three periods. New or reset histories need about 15 minutes of continuous samples.

If the app remains disconnected, confirm that the extension is enabled in the current profile and click its toolbar icon to reconnect. If the app was moved, reopen it from the new location. Linux positioning, always-on-top behavior, and tray support depend on the desktop environment; sandboxed browser packages may need additional native-host integration.

## Understanding the readings

The orb and panel total include **exclusive and shared memory attributed to measured tabs**. Browser, GPU, and other unattributed processes appear separately under **其他 Chrome 进程** (Other Chrome processes). macOS reports physical footprint, Windows reports Private Bytes, and Linux reports RSS; absolute values are not directly comparable across platforms.

A sustained-growth alert identifies a page worth investigating; it does not establish a memory leak. Use Chrome DevTools’ Memory panel to find the objects retaining memory. The [architecture guide (Chinese)](docs/architecture.md) explains attribution, sampling, and privacy in detail.

## Documentation

Both READMEs provide an introduction and quick start. The detailed guides below are currently in **Simplified Chinese**.

| Goal | Guide |
| --- | --- |
| Install, connect Chrome, adjust the window and alerts | [Usage](docs/usage.md) |
| Resolve connection, reading, or display issues | [Troubleshooting](docs/troubleshooting.md) |
| Understand data flow, metrics, and local storage | [Architecture and privacy](docs/architecture.md) |
| Build from source, test, maintain versions and CI | [Development](docs/development.md) |
| Modify the orb, foam animation, and glass panel | [UI and animation](docs/ui.md) |

[Documentation index](docs/README.md) · [Development builds on GitHub Actions](https://github.com/wuyouMaster/TabMemory/actions)

The Geist font and translucent orb artwork ship with the app for offline use. [Font source and license](ui/assets/fonts/SOURCES.txt) · [Artwork notes (Chinese)](docs/ui.md)
