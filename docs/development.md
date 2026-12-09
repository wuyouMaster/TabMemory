# 开发与维护

[文档导航](README.md) · [架构与隐私](architecture.md) · [界面与动效](ui.md)

所有命令从仓库根目录运行。只构建本机版本时，直接选择对应平台的脚本即可。Tauri 将 `ui/` 嵌入可执行文件，前端没有 npm 安装或编译步骤。完整链路测试另用 Node.js 和测试浏览器。

## 工程结构

| 路径 | 改动入口 |
| --- | --- |
| `extension/` | Chrome 扩展清单与后台脚本，负责关联标签页和渲染进程并发送快照。 |
| `native/` | macOS 的 Swift 通信桥与采集器。`native/portable/` 是 Windows 和 Linux 共用的 Rust 工程。 |
| `src-tauri/` | 桌面窗口、托盘、本机宿主注册、扩展同步，以及前端可调用的命令。 |
| `ui/` | 精灵球、展开面板、趋势图和离线素材。[界面维护与回归检查](ui.md) |
| `scripts/`、`.github/workflows/` | 平台打包、图标生成、浏览器集成测试和 CI。最终安装包写入 `build/`。 |

## 按平台构建

### macOS

目标为 macOS 13 及以上，使用当前主机架构。在 Apple Silicon 或 Intel Mac 上安装 Xcode Command Line Tools，确认 `xcrun --find swiftc` 能找到 Swift。

```sh
bash scripts/build-macos.sh --bootstrap
```

脚本优先使用现有 Cargo。缺少时，`--bootstrap` 将 Rust stable 安装到 `~/Library/Caches/TabMemory-build/`。已有 Rust 时也可直接运行 `bash scripts/build-macos.sh`。默认使用该缓存目录下的 `target/` 编译，可设置 `CARGO_TARGET_DIR` 更改位置。

产物为 `build/TabMemory.app` 和 `build/TabMemory-macOS.zip`。脚本会重新生成图标、运行采集器自测，并为应用与辅助程序做 ad-hoc 签名。发布前可在本机检查交付物。

```sh
app="$PWD/build/TabMemory.app"
bin="$app/Contents/Resources/bin"
for exe in "$app/Contents/MacOS/TabMemory" "$bin/tabmemory-bridge" "$bin/tabmemory-collector"; do
  lipo -archs "$exe"
done
codesign --verify --strict --deep "$app"
unzip -tq build/TabMemory-macOS.zip
```

### Windows

在 Windows x64 安装 Rust stable 的 `x86_64-pc-windows-msvc` 工具链、Visual Studio C++ Build Tools、Windows SDK、PowerShell 7.4+ 和 Inno Setup 6.3+。运行桌面应用还需要 Microsoft Edge WebView2 Runtime。

```powershell
pwsh -File scripts/build-windows.ps1
```

脚本运行 Rust 单元测试、构建桌面和辅助程序，再执行采集器自测并调用 Inno Setup。产物 `build/TabMemory-Windows-x86_64-setup.exe` 按当前用户安装。默认安装目录为 `%LOCALAPPDATA%\Programs\TabMemory`。[Windows 构建脚本](../scripts/build-windows.ps1)

### Linux

在 Ubuntu 24.04 的 x86_64 或 ARM64 主机上准备 Rust stable 和以下软件包。脚本按本机架构生成 Debian 包，并从打包的 ELF 文件计算运行库依赖。

```sh
sudo apt update
sudo apt install build-essential pkg-config dpkg-dev python3 libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev
bash scripts/build-linux.sh
sudo apt install "./build/TabMemory-Linux-$(dpkg --print-architecture).deb"
```

产物分别为 `build/TabMemory-Linux-amd64.deb` 或 `build/TabMemory-Linux-arm64.deb`。安装后从应用菜单启动，或运行 `/opt/tabmemory/tab-memory`。[Linux 构建脚本](../scripts/build-linux.sh)

## 按改动选择验证

| 改动 | 先检查什么 |
| --- | --- |
| 球体、面板、透明度、交互 | 在桌面上测试真实窗口，查看[界面回归检查](ui.md#回归检查)。 |
| 内存归属、趋势、提醒阈值 | 运行采集器自测。涉及正式版 Chrome 的 macOS 进程识别时，再运行下方的进程读数测试。 |
| 扩展、通信桥、宿主注册 | 用已构建的应用和隔离的 Chrome for Testing 或 Chromium 配置运行完整链路测试。 |
| 「内存与资源」指标、适配的 CDP 方法或资源分类 | 运行下方的诊断单元测试与真实 Chrome 测试，核对诊断作用域、会话释放及返回字段。 |
| 打包、依赖、安装位置 | 打包并运行该平台的产物，检查能否注册宿主、启动采集器，核对相应 CI 作业。 |

### 采集器与真实 Chrome 进程

Windows 和 Linux 的打包脚本会运行以下 Rust 测试，并对编译好的采集器执行 `--self-test`。

```sh
cargo test --locked --manifest-path native/portable/Cargo.toml
```

macOS 的合成数据自测覆盖共享归属、休眠状态、趋势和提醒阈值。第二条测试命令还会读取真实 Chrome 进程。先在同一用户下启动正式版 Google Chrome 并打开一个普通网页，准备好 Python 3 即可，无需加载扩展。

```sh
collector="$PWD/build/TabMemory.app/Contents/Resources/bin/tabmemory-collector"
"$collector" --self-test
python3 native/tests/collector_smoke.py "$collector"
```

### 单页内存与资源诊断

在仓库根目录运行。第一条使用模拟 Chrome API 核验指标、资源去重、缺失大小、导航与调试器占用。第二条使用 Node.js 和完整的、可加载扩展的 Chrome for Testing，`CHROME_BINARY` 指向实际可执行文件。这个测试创建隔离配置和本机测试网页，直接加载同一份诊断模块，无需启动桌面应用、安装 Playwright 或打开远程调试端口。

```sh
node --test scripts/tests/diagnostics.test.mjs scripts/tests/ui-diagnostics.test.mjs
CHROME_BINARY="/path/to/Google Chrome for Testing" node scripts/smoke-diagnostics.mjs
```

真实浏览器用例检查 JS 堆与 DOM 计数、预设大脚本和图片的资源分类、调试会话释放、跨文档结果失效，以及输出中没有网页 URL。要验证从 Tauri 到采集器的请求，可在待测桌面构建上选一个普通标签页，运行一次「内存与资源」采样，再导航并重新采样。[诊断单元测试](../scripts/tests/diagnostics.test.mjs) · [真实 Chrome 诊断测试](../scripts/smoke-diagnostics.mjs) · [通信协议与数据范围](architecture.md#单页诊断怎样工作)

### 扩展到采集器的完整链路

使用 Node.js 20+、Playwright Core 和可加载扩展的完整 Chromium 或 Chrome for Testing。脚本创建临时浏览器配置，访问本机测试页，核对扩展传输、独占读数、跨站 iframe 内存归属，以及导航和关页后的记录。同站弹窗实际共用渲染进程时还会核对去重。若浏览器分配了两个进程，该项会报告 `SKIP`。[测试脚本](../scripts/smoke-chrome.mjs)

先启动待测应用，使它完成本机宿主注册。macOS 脚本也可在 socket 尚未就绪时打开指定应用包。如果此账户正运行另一份 TabMemory，请传入正在使用的应用包路径，或在独立 macOS 用户下测试另一份构建。

macOS 和 Linux 在图形桌面运行以下命令。已有测试浏览器时，`CHROME_BINARY` 可指向其可执行文件。

```sh
qa_dir="$(mktemp -d /tmp/tabmemory-browser.XXXXXX)"
npm install --prefix "$qa_dir" --no-save --package-lock=false playwright-core@1.62.1
export PLAYWRIGHT_CORE_PATH="$qa_dir/node_modules/playwright-core"
export PLAYWRIGHT_BROWSERS_PATH="$qa_dir/browsers"
node "$PLAYWRIGHT_CORE_PATH/cli.js" install --no-shell chromium
```

在本机平台运行相应的一条命令。

```sh
# macOS，若当前运行应用位于其他目录，请替换路径
node scripts/smoke-chrome.mjs "$PWD/build/TabMemory.app"
# Linux，先安装 DEB 并运行 /opt/tabmemory/tab-memory
node scripts/smoke-chrome.mjs /opt/tabmemory
```

Windows 安装并启动待测应用后，在 PowerShell 中运行以下命令。

```powershell
$qa = Join-Path $env:TEMP ("tabmemory-qa-" + [guid]::NewGuid())
npm install --prefix $qa --no-save --package-lock=false playwright-core@1.62.1
$env:PLAYWRIGHT_CORE_PATH = "$qa/node_modules/playwright-core"
$env:PLAYWRIGHT_BROWSERS_PATH = "$qa/browsers"
node "$env:PLAYWRIGHT_CORE_PATH/cli.js" install --no-shell chromium
node scripts/smoke-chrome.mjs "$env:LOCALAPPDATA/Programs/TabMemory"
```

## 更新 README 截图

运行文档预览服务器，使用当前 `ui/` 代码及合成数据制作截图，不读取真实 Chrome 标签页，也不调用本机宿主。

```sh
node scripts/preview-ui.mjs
```

- 打开 `http://127.0.0.1:4178/`，点击右侧精灵球展开列表。左侧保留球体与泡沫，截取 1040 × 660 的画板，更新 `docs/images/tabmemory.webp`。
- 打开 `http://127.0.0.1:4178/diagnostics`，展开面板，点击「设计画布 · 工作空间」和「采样」。在列表内向下滚动，让「内存与资源」、堆用量、对象计数和资源表同时可见。截取 1040 × 850 的画板，更新 `docs/images/tabmemory-diagnostics.webp`。

预览使用默认 60% 背景透明度，与已安装应用的设置分开保存。详情窗口被拉高以便展示结果，其余界面样式直接来自正式前端。两份 README 共用图片；若后续修改球体动画，再同步更新 `docs/images/orb-foam.gif`。完成后停止预览服务器。需要换端口时设置 `PORT`。

## 版本与 GitHub Actions

桌面版本同时更新 `src-tauri/Cargo.toml` 的 `package.version`、`src-tauri/Cargo.lock` 的 `tab-memory` 条目、`src-tauri/tauri.conf.json` 的 `version` 和 `scripts/Info.plist` 的 `CFBundleShortVersionString`。macOS 的 `CFBundleVersion` 单独递增。

扩展版本独立维护。修改扩展后更新 `extension/manifest.json` 的 `version`，保留 `key` 以维持已安装的扩展 ID。启动新构建以同步扩展文件，在对应配置的 `chrome://extensions/` 重新加载并核对版本。

两个工作流都响应推送、拉取请求和手动触发。可在提交对应的运行页面查看各架构的实际结果。

| 工作流 | 验证内容 | 上传的产物 |
| --- | --- | --- |
| [macOS CI](../.github/workflows/macos-ci.yml) | Apple Silicon 与 Intel 各自构建，从 ZIP 解包后核对架构、签名与采集器自测。 | `TabMemory-macOS-arm64.zip`、`TabMemory-macOS-x86_64.zip` |
| [Windows and Linux CI](../.github/workflows/desktop-ci.yml) | Windows x64 安装 EXE，检查宿主注册并做浏览器集成测试。Ubuntu 24.04 的两个架构分别安装 DEB，在虚拟桌面检查窗口可见且位于屏幕内，再做浏览器集成测试。 | `TabMemory-Windows-x86_64-setup.exe`、`TabMemory-Linux-amd64.deb`、`TabMemory-Linux-arm64.deb` |

各作业验证成功后将文件上传到该次运行的 **Artifacts**，保留 14 天。

### 准备 GitHub Release

1. 同步桌面版本，完成验证，并在 `docs/releases/v<版本>.md` 写好中英文发行说明。
2. 将代码推送到默认分支后，为待发布的提交创建 `v<版本>` 标签并推送。标签会触发上面的两套 CI，构建五个平台的安装包。
3. [Release 工作流](../.github/workflows/release.yml)在构建完成后检查同一标签、同一提交的两套 CI。全部成功后，汇总带版本号的五个安装包、`SHA256SUMS.txt` 和 `provenance.json`，保存到 GitHub Release **草稿**。
4. 在 Releases 中检查发行说明和附件，再由维护者公开发布。工作流不会自动公开草稿，也不会覆盖已发布版本。

如需重新汇总已有成功构建，可在 **Actions → Prepare release draft → Run workflow** 输入标签。对应产物必须尚未过期。草稿汇总逻辑见[准备脚本](../scripts/prepare-release.py)，[0.4.14 发行说明](releases/v0.4.14.md)可作为后续版本的参考。

[文档导航](README.md) · [界面与动效](ui.md) · [问题排查](troubleshooting.md)
