# TabMemory

**简体中文** · [English](README.en.md)

TabMemory 在 macOS、Windows 和 Linux 桌面上显示一颗透明精灵球。球体直径为 116 像素，160 × 192 像素的透明窗口为上浮气泡留出空间。球心显示已测 Chrome 标签页的内存总占用。点击球体即可展开列表，查看各标签页的读数和近 15 分钟的趋势。

![TabMemory 的透明悬浮球与展开后的标签页内存面板，使用同一组合成读数](docs/images/tabmemory.webp)

## 安装

需要 **Google Chrome 120 或更高版本**。在 GitHub 登录后，打开本仓库的 **Actions**，选择下表中的工作流，在成功运行的 **Artifacts** 中下载对应文件。构建产物保留 14 天。 [GitHub 下载说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

| 桌面系统 | 工作流和下载文件 | 安装方法 |
| --- | --- | --- |
| macOS 13+，Apple Silicon 或 Intel | **macOS CI** · `TabMemory-macOS-arm64.zip` 或 `TabMemory-macOS-x86_64.zip` | 解压，把 `TabMemory.app` 移到「应用程序」再打开。下载的构建使用 ad-hoc 签名，未经 Apple 公证，首次启动可能被拦截。 |
| Windows 10/11，x64 | **Windows and Linux CI** · `TabMemory-Windows-x86_64-setup.exe` | 这是当前用户的未签名安装包。安装完成后，在开始菜单打开 TabMemory。需要 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)。 |
| Linux，Ubuntu 24.04 桌面版，x86_64 或 ARM64 | **Windows and Linux CI** · `TabMemory-Linux-amd64.deb` 或 `TabMemory-Linux-arm64.deb` | 在下载目录执行 `sudo apt install "./TabMemory-Linux-$(dpkg --print-architecture).deb"`，然后从应用菜单打开 TabMemory。 |

从源码构建时，在仓库根目录执行对应命令。构建前的依赖安装步骤见[开发指南](docs/development.md)。

| macOS | Windows（PowerShell） | Linux |
| --- | --- | --- |
| `bash scripts/build-macos.sh --bootstrap` | `pwsh -File scripts/build-windows.ps1` | `bash scripts/build-linux.sh` |

## 连接 Chrome

1. 启动 TabMemory。在需要监测的 Chrome 配置中打开 `chrome://extensions/`，开启「开发者模式」。
2. 首次连接时，点击显示「待连接」的精灵球，进入「扩展连接设置」。在这里查看本机扩展路径，或点「打开扩展文件夹」。回到 Chrome，点「加载已解压的扩展程序」并选择这个文件夹。默认路径如下。

   | 系统 | 扩展文件夹 |
   | --- | --- |
   | macOS | `~/Library/Application Support/TabMemory/extension` |
   | Windows | `%LOCALAPPDATA%\TabMemory\extension` |
   | Linux | `~/.local/share/TabMemory/extension`（设置了 `XDG_DATA_HOME` 时位于该目录的 `TabMemory/extension` 下） |

3. 打开一个普通网页。悬浮窗显示「Chrome 已连接」后即可查看读数。使用多个 Chrome 配置时，在每个需要监测的配置里各加载一次。

## 读懂悬浮窗

| 你想知道什么 | 在哪里看 |
| --- | --- |
| 精灵球的颜色代表什么？ | 薄荷色表示正在监测。出现持续增长提醒时，光晕变为琥珀色，球下显示增长项数。灰蓝色与「待连接」或「待更新」表示正在等待连接或新采样。 |
| 可以减少精灵球的动效吗？ | 精灵球周围的小气泡会轻轻上浮、消散。开启系统的「减少动态效果」后，气泡、浮动和呼吸动画都会停用，内存监测照常运行。 |
| 哪个页面占用最多？ | 顶栏显示已测标签页合计，列表默认按当前占用排序。共享进程单独计一次，展开可查看关联页面。 |
| 哪个页面一直在涨？ | 切换到「15 分钟增量」，点页面名查看趋势和图中峰值。新打开的页面先显示观察时长，连续采样约 15 分钟后出现增量。 |
| 什么情况会提醒？ | 连续三个 5 分钟时段的内存低位值依次升高，且首尾增长同时达到默认的 **100 MB** 和 **20%** 时，显示「持续增长」。阈值可在「更多选项 → 增长提醒设置」中修改。 |
| 如何放在桌面角落？ | 拖动精灵球即可定位。点击球体展开，点击面板右上角的「收成精灵球」即可收起。面板展开时也可拖动顶栏。可通过菜单栏或系统托盘的 TabMemory 菜单隐藏或显示窗口。展开后的「更多选项」可调背景透明度。在 Linux 上，置顶和定位取决于桌面环境。 |

macOS 显示进程的 **physical footprint**，Windows 显示**专用提交内存（Private Bytes）**，Linux 显示**驻留内存（RSS）**。比较增长时应使用同一平台的历史读数。Linux 的不同进程可以各自计入同一物理内存页。增长提醒适合筛选值得排查的页面。要定位网页中具体由哪些对象持有内存，可继续用 Chrome DevTools 的 Memory 面板分析。采样和标签页标题都在本机处理，退出应用会清除趋势记录。

## 排查连接问题

- 如果**一直显示「等待 Chrome 扩展」**，确认扩展已在当前 Chrome 配置中启用，TabMemory 正在运行。点击扩展图标可重连。如果移动过应用，从新位置重新打开一次，让 Chrome 找到通信程序。在 macOS 上，正式版 Chrome 更新后若仍连不上，可查阅开发指南中的[进程路径排查](docs/development.md#chrome-更新后的进程路径)。
- 如果**有些页面没有读数**，查看「休眠标签页」「暂无单独读数」以及共享进程的关联页。浏览器主进程和 GPU 等列在「其他 Chrome 进程」。完整归属规则见[架构与隐私说明](docs/architecture.md)。

## 开发与维护

- [开发指南](docs/development.md)涵盖本地构建、三种测试方式、版本维护和 GitHub 首次上传。
- [架构与隐私说明](docs/architecture.md)介绍 Chrome 扩展、Native Messaging、各平台的采集器与 Tauri 悬浮窗之间的数据流。
- [macOS CI](.github/workflows/macos-ci.yml) 和 [Windows 与 Linux CI](.github/workflows/desktop-ci.yml) 在推送、拉取请求或手动触发时构建并检查各平台的安装包。
- 界面内置 Geist 可变字体和透明精灵球插画，可离线显示。英文与读数使用 Geist，中文使用系统字体。[字体来源与授权](ui/assets/fonts/SOURCES.txt) · [插画生成记录](docs/development.md#界面素材)
