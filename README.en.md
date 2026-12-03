# TabMemory

[简体中文](README.md) · **English**

TabMemory is a desktop app for macOS, Windows, and Linux that shows how much memory Chrome tabs use and how that changes over the last 15 minutes. Sort by current usage to find the largest tabs, or sort by growth and click a tab title to see whether a spike subsides or keeps climbing.

![TabMemory’s floating window and a tab’s memory history, shown with sample data](docs/images/tabmemory.webp)

## Install

You need **Google Chrome 120 or later**. Sign in to GitHub, open **Actions** in this repository, and select the workflow for your platform. Download the file from **Artifacts** on a successful run. Builds are available for 14 days. [GitHub’s download guide](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

| Desktop | Workflow and download | Installation |
| --- | --- | --- |
| macOS 13+, Apple Silicon or Intel | **macOS CI** · `TabMemory-macOS-arm64.zip` or `TabMemory-macOS-x86_64.zip` | Unzip, move `TabMemory.app` to Applications, and open it. Downloaded builds use an ad-hoc signature and have no Apple notarization, so macOS may block the first launch. |
| Windows 10/11, x64 | **Windows and Linux CI** · `TabMemory-Windows-x86_64-setup.exe` | Run the unsigned per-user installer and open TabMemory from Start. Requires the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/). |
| Linux, Ubuntu 24.04 Desktop, x86_64 or ARM64 | **Windows and Linux CI** · `TabMemory-Linux-amd64.deb` or `TabMemory-Linux-arm64.deb` | Run `sudo apt install "./TabMemory-Linux-$(dpkg --print-architecture).deb"` in the download directory, then open TabMemory from the applications menu. |

To build from source, run the appropriate command from the repository root. macOS requires the Xcode Command Line Tools. Windows needs Rust (MSVC), Visual Studio C++ Build Tools, the Windows SDK, PowerShell 7.4+, and Inno Setup 6.3+. Linux needs Rust and the GTK/WebKitGTK development packages. The [development guide (in Chinese)](docs/development.md) lists the package names and output paths.

| macOS | Windows (PowerShell) | Linux |
| --- | --- | --- |
| `bash scripts/build-macos.sh --bootstrap` | `pwsh -File scripts/build-windows.ps1` | `bash scripts/build-linux.sh` |

## Connect Chrome

The app interface is in Simplified Chinese. The steps below include the labels you’ll see.

1. Open TabMemory. In the Chrome profile you want to monitor, go to `chrome://extensions/` and turn on **Developer mode**.
2. Open **扩展连接设置** (extension setup) in TabMemory to see the extension path, or click **打开扩展文件夹** (open extension folder). In Chrome, click **Load unpacked** and select that folder. These are the default locations.

   | System | Extension folder |
   | --- | --- |
   | macOS | `~/Library/Application Support/TabMemory/extension` |
   | Windows | `%LOCALAPPDATA%\TabMemory\extension` |
   | Linux | `~/.local/share/TabMemory/extension`, or `$XDG_DATA_HOME/TabMemory/extension` when set |

3. Open a regular web page. When the floating window shows **Chrome 已连接** (Chrome connected), you can view its readings. Repeat the extension setup for each Chrome profile you want to monitor.

## Read the floating window

| What do you want to know? | Where to look |
| --- | --- |
| Which tab uses the most memory? | The top bar shows the total for measured tabs. The list starts out sorted by current usage (当前占用). A renderer shared by several tabs counts once. Expand its group to see which tabs use it. |
| Which tab keeps growing? | Select **15 分钟增量** (15-minute change) and click a tab title to see its trend and the highest value plotted. A new tab shows how long it has been observed until it has about 15 minutes of continuous samples. |
| When do I get an alert? | TabMemory compares the 20th-percentile memory reading in three consecutive five-minute windows. If it rises in each window and the third exceeds the first by at least **100 MB** and **20%**, a sustained-growth alert appears. Change either threshold under **更多选项 → 增长提醒设置** (More options → Growth alert settings). |
| How do I tuck the window into a corner? | Drag the top bar to move the window. Click the arrow to collapse it into a mini window, or use the TabMemory menu in the menu bar or system tray to hide or show it. In the expanded window, open **更多选项** (More options) to adjust background transparency. On Linux, the desktop environment controls positioning and always-on-top behavior. |

macOS reports each process’s **physical footprint**, Windows reports **Private Bytes** (private committed memory), and Linux reports **resident set size (RSS)**. Compare trends on the same platform. On Linux, the same physical memory page can contribute to more than one process’s RSS. A sustained-growth alert helps you choose a page to investigate. To find out which JavaScript objects retain memory, open the **Memory** panel in Chrome DevTools for that page. Tab titles and samples are processed on your computer. Quitting TabMemory clears the trend history.

## Troubleshooting

- **The window still says 等待 Chrome 扩展 (Waiting for Chrome extension).** Check that TabMemory is running and the extension is enabled in the current Chrome profile. Click the extension icon to reconnect. If you moved the app, reopen it from its new location so Chrome can find the native messaging host. If the connection stopped working after a Chrome update on macOS, see the [process path troubleshooting notes (in Chinese)](docs/development.md#chrome-更新后的进程路径).
- **A tab has no individual reading.** Check **休眠标签页** (discarded tabs), **暂无单独读数** (no individual reading), and the member lists in shared renderer groups. The browser and GPU processes appear under **其他 Chrome 进程** (other Chrome processes). [How TabMemory attributes memory to tabs (in Chinese)](docs/architecture.md)

## Development

- The [development guide (in Chinese)](docs/development.md) covers local builds, three ways to test, versioning, and the first push to GitHub.
- The [architecture and privacy guide (in Chinese)](docs/architecture.md) traces data from the Chrome extension through Native Messaging and the platform’s collector to the Tauri window.
- The [macOS](.github/workflows/macos-ci.yml) and [Windows and Linux](.github/workflows/desktop-ci.yml) workflows build and check the packages on pushes, pull requests, and manual runs.
- The glass-loop artwork and Geist variable font ship with the app for offline use. Geist renders Latin text and numeric readings. Chinese text uses the system font. [Font source and license](ui/assets/fonts/SOURCES.txt) · [Artwork notes (in Chinese)](docs/development.md#界面素材)
