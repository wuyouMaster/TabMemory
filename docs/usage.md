# 使用指南

[项目首页](../README.md) · [文档导航](README.md) · [问题排查](troubleshooting.md)

本页按首次安装到日常使用的顺序说明操作。应用界面目前为简体中文。

## 安装应用

需要 **Google Chrome 120 或更新版本**。当前打包目标为 macOS 13+（Apple Silicon / Intel）、Windows 10/11 x64，以及 Ubuntu 24.04 桌面版（x86_64 / ARM64）。其他 Linux 发行版可参考[开发指南](development.md)从源码构建，运行库与桌面行为需在目标环境验证。

### 下载

从 [TabMemory v0.5.0 发布页](https://github.com/wuyouMaster/TabMemory/releases/tag/v0.5.0)的 **Assets** 选择与系统和处理器架构匹配的安装包，也可以使用下表的直接下载链接。

| 系统 | 安装包 |
| --- | --- |
| macOS 13+ · Apple Silicon | [TabMemory-0.5.0-macOS-arm64.zip](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-macOS-arm64.zip) |
| macOS 13+ · Intel | [TabMemory-0.5.0-macOS-x86_64.zip](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-macOS-x86_64.zip) |
| Windows 10/11 · x64 | [TabMemory-0.5.0-Windows-x86_64-setup.exe](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Windows-x86_64-setup.exe) |
| Ubuntu 24.04 桌面版 · x86_64 | [TabMemory-0.5.0-Linux-amd64.deb](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Linux-amd64.deb) |
| Ubuntu 24.04 桌面版 · ARM64 | [TabMemory-0.5.0-Linux-arm64.deb](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Linux-arm64.deb) |

发布页同时提供安装包的 SHA-256 校验值和对应的源提交、构建运行记录。[SHA256SUMS.txt](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/SHA256SUMS.txt) · [provenance.json](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/provenance.json)

需要测试尚在开发的提交时，可以从对应的工作流下载构建产物。[开发构建（GitHub Actions）](https://github.com/wuyouMaster/TabMemory/actions)

### 安装与启动

| 系统 | 操作 |
| --- | --- |
| macOS | 解压后将 `TabMemory.app` 移到「应用程序」再打开。构建使用 ad-hoc 签名，未经 Apple 公证；如系统拦截，按[问题排查](troubleshooting.md)处理。 |
| Windows | 运行安装包，默认安装到 `%LOCALAPPDATA%\Programs\TabMemory`，然后从开始菜单启动。安装包未签名，程序需要 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)。 |
| Ubuntu | 在下载目录执行下方命令，再从应用菜单启动。包安装到 `/opt/tabmemory`。 |

```sh
sudo apt install "./TabMemory-0.5.0-Linux-$(dpkg --print-architecture).deb"
```

Linux 推荐使用常规桌面版 Google Chrome。Snap、Flatpak 等隔离封装对 Native Messaging 的支持取决于其配置；Wayland 下窗口位置、置顶和托盘行为取决于桌面环境。

## 连接 Chrome

1. 启动 TabMemory，点击显示「待连接」的精灵球，进入连接设置。以后也可从「更多选项 → 扩展连接设置」进入。
2. 在要监测的 Chrome 配置中打开 `chrome://extensions/`，开启「开发者模式」。
3. 在应用里点「打开扩展文件夹」，然后回到 Chrome，点「加载已解压的扩展程序」，选择该文件夹。也可直接输入应用显示的路径。
4. 打开一个普通网页，等待面板显示「Chrome 已连接」。多 Chrome 配置需分别加载一次扩展。

| 系统 | 默认扩展目录 |
| --- | --- |
| macOS | `~/Library/Application Support/TabMemory/extension` |
| Windows | `%LOCALAPPDATA%\TabMemory\extension` |
| Linux | `~/.local/share/TabMemory/extension`；设置了 `XDG_DATA_HOME` 时为 `$XDG_DATA_HOME/TabMemory/extension`。 |

首次启动后应用会准备扩展文件。请加载应用提供的目录，便于后续升级同步。扩展不监测无痕标签页。

## 精灵球与窗口

| 操作或状态 | 效果 |
| --- | --- |
| 启动应用 | 默认出现在主屏幕可用工作区的右下角，避开菜单栏、Dock 或任务栏占用的区域。 |
| 悬停在球体上，或用键盘聚焦 | 显示「点击展开标签页 / 拖动调整位置」提示；移开、开始拖动或按 Esc 后隐藏。 |
| 点击球体 | 展开标签页列表；首次连接前打开连接设置。 |
| 拖动球体或面板顶栏 | 移动窗口；展开后也可拖动边缘调整面板大小。 |
| 面板右上角「收成精灵球」 | 收起为球体，继续监测。 |
| 「更多选项 → 隐藏悬浮窗」 | 隐藏窗口，后台采集继续；从菜单栏或系统托盘的 TabMemory 菜单重新显示。 |
| 「退出应用」 | 结束监测并清除本次趋势历史。 |
| 薄荷色光晕 | 正常监测，球心显示已测标签页的合计。 |
| 琥珀色光晕与增长项数 | 有页面或共享组触发持续增长提醒。 |
| 灰蓝色与「待连接」「待更新」 | 等待连接或新采样。持续不恢复时查看[问题排查](troubleshooting.md)。 |

精灵球直径为 **116 逻辑像素**，位于 **160 × 192** 的透明窗口中，上方和两侧为泡沫留出空间。银白、淡紫色的小气泡成簇上浮、散开并消失。点击展开后，球体与泡沫退出显示，面板直接呈现读数。

## 查看内存与趋势

1. **找高占用**：列表默认按「当前占用」排序。点击页面标题，查看趋势详情和图中高低值。
2. **找持续增长**：切换到「15 分钟增量」。积累不足时显示已观察时长，约 15 分钟连续采样后才有完整增量。
3. **查看共享归属**：共享进程按关联页面分组，展开成员列表查看相关标签页，不会给每个成员重复计入整个进程。

球心和面板合计只包含已测标签页的独占与共享读数。列表下方另有「休眠标签页」「暂无单独读数」和「其他 Chrome 进程」。缺失值不代表 0，只有共享进程的标签页也可能没有独占读数。

macOS 的口径是 physical footprint，Windows 是 Private Bytes，Linux 是 RSS。标签页导航、更换渲染进程或采样中断会重新累计对应趋势。详细规则见[架构与隐私](architecture.md)。

## 查看单页的内存与资源

v0.5.0 支持对普通 HTTP 或 HTTPS 页面做一次诊断。首次使用时启动新版桌面应用，在目标 Chrome 配置的 `chrome://extensions/` 重新加载 TabMemory，确认扩展版本为 **0.2.0**，并按 Chrome 提示接受新增的调试权限。

1. 点击精灵球，再点击目标**标签页的标题**，展开趋势。在下方「内存与资源」点「采样」。详情顶部和底部都有「收起详情」，点击后回到对应标签页。仅有关联共享进程的页面也可从「暂无单独读数」打开自己的条目。
2. 等待本次采样。Chrome 会在采样期间短暂显示调试提示条，结束后扩展断开调试连接。如果该页已在 DevTools 或其他调试器中打开，先结束该调试会话，再点「重新采样」。
3. 记下采样时间。想比较滚动、打开弹窗等操作的影响，可以操作一次，再点「重新采样」。导航到新文档后需为新页面采样。

| 显示项 | 怎样读 |
| --- | --- |
| JS 堆已用、已分配 | 都以字节计量。已分配空间包含已使用的部分。Chrome 能提供数据时，还会显示浏览器 GC 堆（Blink）及缓冲区与外部字符串的用量。 |
| DOM 节点、事件监听器、文档 | 显示对象个数，可对照同一页面上重复操作前后的变化。 |
| 资源体积 | 图片、脚本、样式表、字体、音视频、文档及其他资源，按取得大小的响应体体积排序。每类列出数量、已测体积及最大单项。Chrome 可能从缓存提供资源，也可能省略大小。 |

堆和计数来自主页面运行环境，可能含同进程共享开销。跨进程 iframe 和 Worker 的内存未纳入本次诊断。资源表告诉你哪类文件体积大，图片解码后的内存、纹理和 GPU 分配需要其他测量方式。进程总量仍取自操作系统，资源体积不计入这个总量。[测量范围与隐私](architecture.md#单页诊断怎样工作)

## 调整透明度与动效

展开面板后，打开「更多选项 → 背景透明度」：范围为 **0–90%**，每次调整 5%，默认 60%；数值越高，背景越透明。设置在本机保存，重新启动会保留。文字保持清晰显示，实际观感也会受桌面壁纸影响。

开启系统「减少动态效果」后，气泡、浮动和呼吸动画会停用，监测继续。系统 WebView 报告「减少透明度」偏好时，应用会加强背景并禁用透明度滑杆，显示「系统已减少透明度」。

## 配置增长提醒

在「更多选项 → 增长提醒设置」调整两项阈值，保存后从下一次采样生效。默认同时满足：

- 最近 15 分钟分成三个连续 5 分钟时段，每段的内存低位依次升高；
- 最后一段的低位比第一段至少增加 **100 MB**；
- 同时至少增加 **20%**。

低位取每段读数的第 20 百分位，用于减少短时尖峰的影响。该提醒表示值得进一步观察，并不证明内存泄露；正常加载和缓存增长也可能触发。确认具体保留对象需在 Chrome DevTools 的 Memory 面板中分析。

## 升级

从 [GitHub Releases](https://github.com/wuyouMaster/TabMemory/releases/latest) 下载适合本机的安装包，退出当前应用，安装后从最终安装位置打开。应用会同步随包扩展并刷新 Chrome 本机通信注册。如果本次更新包含扩展变更，在各 Chrome 配置的 `chrome://extensions/` 中点扩展的重新加载按钮。

应用版本与扩展版本独立维护，不要求版本号一致。透明度、排序和增长阈值保留；趋势仅在运行内存中保存，重启后重新累计。

下一步：[按症状排查](troubleshooting.md) · [了解测量原理与隐私](architecture.md)
