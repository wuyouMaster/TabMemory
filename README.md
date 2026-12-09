# TabMemory

**简体中文** · [English](README.en.md)

一颗住在桌面上的透明精灵球，帮你发现 Chrome 中持续占用内存的标签页。

球心显示已测标签页的内存合计，银白、淡紫色的细泡从两侧与上方涌出、散开。点击球体可展开中性半透明面板，查看各页占用和最近 15 分钟的趋势。淡色分隔线和灰蓝曲线区分各项读数，面板边缘保留轻微珠光。

![TabMemory v0.5.0 精灵球和展开面板，显示示例标签页的内存占用与趋势](docs/images/tabmemory.webp)

*v0.5.0 界面，使用示例数据。*

<details>
<summary>查看单页「内存与资源」诊断</summary>

![TabMemory v0.5.0 单页诊断示例，展示堆用量、DOM 计数和按体积排序的资源类型](docs/images/tabmemory-diagnostics.webp)

</details>

<details>
<summary>查看精灵球气泡动效</summary>

![精灵球周围的细泡成簇上浮并逐渐消散，使用合成演示读数](docs/images/orb-foam.gif)

</details>

## 能做什么

- **快速找出高占用页面**：按当前内存或 15 分钟增量排序，展开查看趋势；共享进程只计一次。
- **查看单页内存与资源**　v0.5.0 新增按需诊断。点页面标题，在趋势下方的「内存与资源」点「采样」，即可查看 JS 堆、DOM 节点和事件监听器，并按响应体大小比较图片、脚本等资源。[读数与扩展授权](docs/usage.md#查看单页的内存与资源)
- **留意持续增长**：比较连续三个 5 分钟时段的内存低位，达到可配置阈值时提醒。
- **轻量桌面陪伴**：默认显示在右下角，悬停提示点击展开与拖动定位；支持托盘隐藏、背景透明度调节和系统减少动态效果。
- **本机处理**：基于 Tauri 2，连接随应用提供的 Chrome 扩展。采样、标题和趋势在本机处理，退出后清除趋势历史。

## 快速上手

需要 **Google Chrome 120+**，应用界面为简体中文。请按系统和处理器架构选择下表中的正式安装包。[v0.5.0 发布页](https://github.com/wuyouMaster/TabMemory/releases/tag/v0.5.0)

| 系统 | 安装包 |
| --- | --- |
| macOS 13+ · Apple Silicon | [TabMemory-0.5.0-macOS-arm64.zip](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-macOS-arm64.zip) |
| macOS 13+ · Intel | [TabMemory-0.5.0-macOS-x86_64.zip](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-macOS-x86_64.zip) |
| Windows 10/11 · x64 | [TabMemory-0.5.0-Windows-x86_64-setup.exe](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Windows-x86_64-setup.exe) |
| Ubuntu 24.04 桌面版 · x86_64 | [TabMemory-0.5.0-Linux-amd64.deb](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Linux-amd64.deb) |
| Ubuntu 24.04 桌面版 · ARM64 | [TabMemory-0.5.0-Linux-arm64.deb](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/TabMemory-0.5.0-Linux-arm64.deb) |

发布页同时提供安装包的 SHA-256 校验值和对应的源提交、构建运行记录。[SHA256SUMS.txt](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/SHA256SUMS.txt) · [provenance.json](https://github.com/wuyouMaster/TabMemory/releases/download/v0.5.0/provenance.json)

1. **安装并打开应用**：macOS 解压后将应用移入「应用程序」；Windows 运行安装包；Ubuntu 在下载目录执行 `sudo apt install "./TabMemory-0.5.0-Linux-$(dpkg --print-architecture).deb"`。macOS 构建未经公证，Windows 安装包未签名且需要 WebView2 Runtime；详见[安装说明](docs/usage.md#安装应用)。
2. **加载 Chrome 扩展**：点击精灵球进入连接设置，点「打开扩展文件夹」。在 `chrome://extensions/` 开启「开发者模式」，用「加载已解压的扩展程序」选择该文件夹。升级到随包扩展 0.2.0 时，请在每个监测配置中重新加载，并接受 Chrome 的调试权限。
3. **开始观察**：打开普通网页，等待面板显示「Chrome 已连接」及标签页列表。选择「15 分钟增量」观察长期变化。多 Chrome 配置需分别加载扩展。

更多操作见[使用指南](docs/usage.md)；一直待连接或有页面缺少读数时，查看[问题排查](docs/troubleshooting.md)。

## 如何理解读数

球心和面板合计是**已测标签页的独占与共享内存之和**，不包含列在「其他 Chrome 进程」中的浏览器主进程、GPU 等。macOS 使用 physical footprint，Windows 使用 Private Bytes，Linux 使用 RSS；三者的绝对值不宜直接比较。

持续增长提醒用于筛选值得检查的页面，不能单独证明内存泄露。定位具体对象仍需 Chrome DevTools 的 Memory 面板。完整的归属规则、采样方法与隐私边界见[架构说明](docs/architecture.md)。

## 文档导航

| 我想…… | 文档 |
| --- | --- |
| 安装、连接 Chrome、调整窗口和提醒 | [使用指南](docs/usage.md) |
| 解决连接、读数或显示问题 | [问题排查](docs/troubleshooting.md) |
| 理解数据流、内存口径与本机存储 | [架构与隐私](docs/architecture.md) |
| 从源码构建、测试、维护版本和 CI | [开发与维护](docs/development.md) |
| 修改精灵球、泡沫动画与透明面板 | [界面与动效](docs/ui.md) |

[完整文档目录](docs/README.md) · [开发构建（GitHub Actions）](https://github.com/wuyouMaster/TabMemory/actions)

界面内置 Geist 字体与透明精灵球插画，离线可用。[字体来源与授权](ui/assets/fonts/SOURCES.txt) · [界面素材说明](docs/ui.md)
