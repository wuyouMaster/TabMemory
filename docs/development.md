# 开发与维护

以下命令从项目根目录运行。首次连接和日常操作见[使用说明](../README.md)，进程归属和数据流见[架构说明](architecture.md)。

## 在 Windows 上构建

使用 Windows x64、PowerShell 7.4+、Rust stable 的 `x86_64-pc-windows-msvc` 工具链、Visual Studio C++ 桌面构建工具及 Windows SDK。安装 Inno Setup 6.3+ 以生成当前用户的安装包。桌面程序依赖 WebView2 Runtime。[Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

```powershell
pwsh -File scripts/build-windows.ps1
```

输出为 `build/TabMemory-Windows-x86_64-setup.exe`。默认安装到 `%LOCALAPPDATA%\Programs\TabMemory`，可从开始菜单启动。首次启动时桌面程序将 Native Messaging 清单注册到当前用户的 HKCU，扩展文件保存在 `%LOCALAPPDATA%\TabMemory\extension`。

## 在 Linux 上构建

Ubuntu 24.04 上需要 Rust stable 和以下原生编译依赖。在 x86_64 或 arm64 的 Debian 系系统上用本机架构构建，生成的包依赖构建主机的 WebKitGTK、GTK 和 AppIndicator 运行库。GitHub 的 Linux 作业在 Ubuntu 24.04 的 x86_64 和 arm64 运行器上分别构建。

```sh
sudo apt update
sudo apt install build-essential pkg-config dpkg-dev python3 libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev
bash scripts/build-linux.sh
sudo apt install "./build/TabMemory-Linux-$(dpkg --print-architecture).deb"
```

从桌面应用菜单启动 TabMemory，或运行 `/opt/tabmemory/tab-memory`。默认扩展目录是 `~/.local/share/TabMemory/extension`，设置过 XDG 目录时可在悬浮窗的「扩展连接设置」中查看实际路径。常规桌面版 Google Chrome 读取用户级宿主清单。Snap、Flatpak 等隔离浏览器的宿主发现机制与权限取决于封装方式。Wayland 桌面的置顶、托盘与定位也取决于合成器。

## 在 macOS 上构建

需要 Rust stable（Cargo）和 Xcode Command Line Tools（Swift、macOS SDK 及签名工具）。首次构建需联网获取 Cargo.lock 锁定的依赖。Tauri 2 直接将 `ui/` 的 HTML、CSS、JavaScript 和资源嵌入主程序，前端无需安装 npm 包。可用 `xcode-select -p`、`xcrun --find swiftc` 检查 Apple 工具链，缺少时先运行 `xcode-select --install`。

```sh
bash scripts/build-macos.sh
```

如果本机没有 Cargo，可改用 `bash scripts/build-macos.sh --bootstrap`，脚本从 Rust 官方下载安装最小 stable 工具链，放在 `~/Library/Caches/TabMemory-build/`。默认的 Rust 编译缓存位于该目录的 `target/`，可通过 `CARGO_TARGET_DIR` 指定其他位置。

构建生成 `build/TabMemory.app` 和 `build/TabMemory-macOS.zip`。主程序和两个 Swift 辅助程序都使用构建主机的架构，最低部署目标为 macOS 13。脚本运行采集器自测，并对最终应用做 ad-hoc 签名和校验。可在本地核对交付物。

```sh
app="$PWD/build/TabMemory.app"
bin="$app/Contents/Resources/bin"
for exe in "$app/Contents/MacOS/TabMemory" "$bin/tabmemory-bridge" "$bin/tabmemory-collector"; do
  lipo -archs "$exe"
done
codesign --verify --strict --deep "$app"
unzip -tq build/TabMemory-macOS.zip
```

macOS 构建会从 `ui/index.html` 的 `#prism-mark` 生成应用图标、菜单栏单色模板、Windows 多尺寸 ICO 和 Chrome 扩展 PNG。Windows 与 Linux 打包时直接使用仓库中的图标。更新面板标志后，应在 macOS 运行一次构建，并提交生成的图标。若需保持工作目录原样，可在临时副本中构建，图标、应用和编译产物都会写入临时目录。

```sh
scratch="$(mktemp -d /tmp/tabmemory-build.XXXXXX)"
mkdir "$scratch/src"
rsync -a --exclude='/.git' --exclude='/build/' --exclude='/src-tauri/target/' --exclude='/src-tauri/gen/' --exclude='/native/portable/target/' ./ "$scratch/src/"
(cd "$scratch/src" && CARGO_TARGET_DIR="$scratch/target" bash scripts/build-macos.sh --bootstrap)
```

## 按改动选择测试

### 采集逻辑自测

Windows 和 Linux 的构建脚本会运行 Rust 单元测试和打包后的采集器自测。开发时可在这两个系统上单独运行下面的命令。

```sh
cargo test --locked --manifest-path native/portable/Cargo.toml
```

macOS 只需要编译好的 Swift 采集器。在合成样本上验证独占与共享归属、跨进程合计、休眠与缺失状态、15 分钟趋势、阈值变更和历史重置。构建时会自动执行，也可单独重跑。

```sh
collector="$PWD/build/TabMemory.app/Contents/Resources/bin/tabmemory-collector"
"$collector" --self-test
```

### 用普通 Google Chrome 检查进程读数

同一 macOS 用户需已启动正式版 Google Chrome，并打开至少一个普通网页。需要 Python 3。测试从实际存在的渲染进程选择一个编号，用合成标签名和临时 Unix socket 验证采集器权限、单实例和实际内存读数。无需安装或启用扩展，也无需打开 TabMemory.app。

```sh
python3 native/tests/collector_smoke.py build/TabMemory.app/Contents/Resources/bin/tabmemory-collector
```

#### Chrome 更新后的进程路径

macOS 上运行中的正式版 Chrome 可能在自动更新后从 `…/com.google.Chrome.code_sign_clone/…/Google Chrome.app.bundle/Contents/MacOS/Google Chrome` 执行，渲染进程仍在原始应用包内。通信桥识别这种路径，采集器通过系统登记的应用包定位它的子进程。若更新后没有读数，先运行上面的真实浏览器测试，它会直接验证当前正式版的进程归属。

### 用 Chrome for Testing 验证扩展到采集器的完整链路

三端共用 `scripts/smoke-chrome.mjs`，需要 Node.js 20+、Playwright Core 和能加载扩展的完整 Chrome for Testing 或 Chromium。测试在临时浏览器配置中使用本地示例网页。Windows 和 Linux 需先启动待测安装目录的 TabMemory。测试加载桌面程序实际注册的通信桥和复制的扩展，读取同一个采集器的结果。Linux 和 macOS 会把注册清单复制给临时的浏览器配置，Windows 直接检查当前用户的注册表。

macOS 还需要图形桌面。脚本使用当前用户的 TabMemory socket，可能启动传入的应用并更新宿主注册。如果当前账户已运行 TabMemory，请传入当前应用包路径。测试另一份应用时可用独立 macOS 用户或测试机，以免切换日常使用的宿主。

以下示例将 Playwright Core 和配套测试浏览器放在临时目录。已有两者时，可直接将 `PLAYWRIGHT_CORE_PATH` 指向包目录、`CHROME_BINARY` 指向应用包内的可执行文件，再运行最后一行。

```sh
qa_dir="$(mktemp -d /tmp/tabmemory-browser.XXXXXX)"
npm install --prefix "$qa_dir" --no-save --package-lock=false playwright-core@1.62.1
export PLAYWRIGHT_CORE_PATH="$qa_dir/node_modules/playwright-core"
export PLAYWRIGHT_BROWSERS_PATH="$qa_dir/browsers"
node "$PLAYWRIGHT_CORE_PATH/cli.js" install --no-shell chromium
export CHROME_BINARY="$(node -p 'require(process.env.PLAYWRIGHT_CORE_PATH).chromium.executablePath()')"
node scripts/smoke-chrome.mjs "$PWD/build/TabMemory.app"
```

Linux 使用相同的 Playwright 初始化命令，把最后一条命令的应用路径替换为 `/opt/tabmemory`。Windows 可从 PowerShell 在仓库根目录执行下列命令。

```powershell
$qa = Join-Path $env:TEMP ("tabmemory-qa-" + [guid]::NewGuid())
npm install --prefix $qa --no-save --package-lock=false playwright-core@1.62.1
$env:PLAYWRIGHT_CORE_PATH = "$qa/node_modules/playwright-core"
$env:PLAYWRIGHT_BROWSERS_PATH = "$qa/browsers"
node "$env:PLAYWRIGHT_CORE_PATH/cli.js" install --no-shell chromium
node scripts/smoke-chrome.mjs "$env:LOCALAPPDATA/Programs/TabMemory"
```

脚本验证扩展传输得到确认、独立标签有读数、跨站 iframe 的内存分配计入其所属标签，以及导航和关闭时正确重置或移除记录。同站弹窗实际共用渲染进程时，还会验证共享内存只计一次。如果浏览器分配了两个进程，该分支输出 `SKIP`。普通 Google Chrome 用于上一项测试，本脚本要求指定测试版或 Chromium，以便通过启动参数加载包内的扩展。

## 版本与 GitHub 构建

| 变更 | 同步位置 |
| --- | --- |
| 桌面应用版本 | `src-tauri/Cargo.toml` 的 `package.version`、`src-tauri/Cargo.lock` 中 `tab-memory` 的版本、`src-tauri/tauri.conf.json` 的 `version`、`scripts/Info.plist` 的 `CFBundleShortVersionString`。递增 `CFBundleVersion` 作为构建号。 |
| Chrome 扩展版本 | `extension/manifest.json` 的 `version` 独立维护。更新扩展后，启动新构建的应用以同步扩展文件，再在对应配置的 `chrome://extensions` 重新加载并核对版本。保留 manifest 的 `key` 以维持现有扩展 ID 和宿主注册。 |

首次上传时，将本项目内容放在仓库根目录，确保 `.github/workflows/` 与 `README.md` 都从根目录可达。若当前仓库还包含其他项目，可以先克隆新的空仓库，再把本项目内容连同隐藏的 `.github/`、`.gitignore` 复制过去。跳过 `.git/`、`build/`、`src-tauri/target/`、`src-tauri/gen/` 与 `native/portable/target/`。

提交前检查 `git rev-parse --show-toplevel` 指向该项目，使用 `git diff --check` 和 `git diff --cached --stat` 核对待上传内容。提交源码、Cargo.lock、必要的图标与字体授权文件。除 Git 忽略的构建目录外，检查暂存区中是否误含应用包、ZIP、带有真实标签标题的快照或个人浏览器配置。

两个工作流都支持推送、PR 和 GitHub **Actions → Run workflow** 手动触发。

| 工作流 | 构建与验证 |
| --- | --- |
| [macOS CI](../.github/workflows/macos-ci.yml) | Apple Silicon 和 Intel 分别构建。解包后验证可执行文件架构、签名和采集器自测，分别上传对应 ZIP。 |
| [Windows and Linux CI](../.github/workflows/desktop-ci.yml) | Windows x64 生成当前用户的安装程序，Ubuntu 24.04 分别生成 amd64 和 arm64 的 Debian 包。作业安装实际产物，启动桌面程序检查 Chrome 宿主注册，再用测试浏览器验证扩展到采集器的数据链路。 |

各平台的作业成功后，可在该次运行的 **Artifacts** 下载对应文件，保留 14 天。GitHub Release 由维护者另行发布。

## 界面素材

英文与内存读数使用 Geist Sans 1.800 的 Latin 可变字体，字重范围为 100–900。中文沿用系统字体。Geist 随应用离线提供，采用 SIL Open Font License 1.1。三个平台的打包脚本均会收录字体许可证。[字体来源、哈希与许可证](../ui/assets/fonts/SOURCES.txt)

玻璃环插画由 ImageGen 生成，随应用提供 560 × 560 的 WebP 文件。概览右侧呈现青色与淡紫色折射的透明环体。[查看插画](../ui/assets/prism.webp)

<details>
<summary>玻璃环插画的生成记录</summary>

> Square 1:1. A single ethereal, sculptural loop of optically clear dichroic glass, like one wide liquid ribbon that sweeps around a large elliptical opening, folds once on itself and curls up. Suspended in deep black space. The loop is tilted in a three-quarter view, rising diagonally from lower-left toward upper-right. An asymmetric torus knot with graceful thin beveled edges, one broad near edge and a clearly visible through-hole. Precision 3D ray-traced product photography, exquisite optical refraction and restrained caustics inside the material, polished like a futuristic optical instrument. A vivid icy mint/cyan leading rim, pale glacial white speculars, luminous lavender and a small rose glint on the far fold; rich blue-violet internal shadows. Large simple silhouette, legible at 160px. Center the entire object, filling about 84% of the square's width, completely inside the frame. All four margins remain solid near-black RGB 2,4,10. No floor, no shadow on a plane, no horizon, no background gradients, no stars, no particles, no graphics, no text, no frame, no logo, no UI. Mood: buoyant, weightless, optically sophisticated.

</details>
