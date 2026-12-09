# 架构与隐私

[文档导航](README.md) · [使用指南](usage.md) · [问题排查](troubleshooting.md)

## 数据如何到达桌面

```mermaid
flowchart LR
  E[Chrome 扩展] -->|活动文档与进程映射| B[Native Messaging 通信桥]
  B -->|浏览器身份与快照| C[本机采集器]
  OS[操作系统进程计数器] -->|内存读数| C
  C -->|归属与趋势| T[Tauri 桌面端]
  T --> O[精灵球与展开面板]
  T --> S[系统托盘提醒]
```

| 环节 | 输入与输出 |
| --- | --- |
| Chrome 扩展 | 在当前配置中查询普通标签页，只取活动框架。快照包含配置 UUID、标签页 ID、标题、休眠状态、主文档 ID、去重后的渲染进程编号和映射完整性。标签页或导航变化会触发更新，连接期间也会每 10 秒发送完整快照。 |
| Native Messaging 通信桥 | Chrome 启动随包的 `tabmemory-bridge`。桥沿父进程链找到所属浏览器，将浏览器 PID 加入快照并转交本机采集器。不同浏览器实例可重复使用同一个渲染进程编号，这一步限定了编号的查找范围。 |
| 本机采集器 | `tabmemory-collector` 约每 5 秒检查相应浏览器的进程树，把框架的进程编号与渲染进程的 `--renderer-client-id` 匹配，再读取操作系统的内存计数器。进程身份包含启动时间，以区分重用的 PID。一个配置的快照超过约 35 秒没有更新便会过期。 |
| Tauri 桌面端 | 桌面程序管理采集器，约每 2 秒读取最新结果并更新托盘提醒。可见的悬浮窗约每 3 秒刷新。隐藏窗口后，后台采集继续。 |

各环节的实现见[扩展](../extension/background.js)、[macOS 通信桥](../native/bridge.swift)、[Windows 和 Linux 本机服务](../native/portable/src/service.rs)、[桌面程序](../src-tauri/src/main.rs)和[界面刷新逻辑](../ui/app.js)。

## 数字代表什么

球心和面板顶栏显示**已测标签页占用**，即所有有独占读数的页面加上所有共享组。读数取自宿主进程，包含页面运行时、缓存等开销。Chrome 主进程、GPU 和其他未归属进程单独列出。定位具体由哪些 JavaScript 对象持有内存，可对可疑页面使用 Chrome DevTools 的 Memory 面板。

| 系统 | 每个进程的计量口径 | 解读 |
| --- | --- | --- |
| macOS | `proc_pid_rusage` 的 `ri_phys_footprint` | 系统归属于该进程的物理内存占用。 |
| Windows | `K32GetProcessMemoryInfo` 的 `PrivateUsage` | 进程的专用提交内存，包括已换出的部分。 |
| Linux | `/proc/<pid>/stat` 的 RSS 页数 × 系统页大小 | 当前驻留的物理内存。多个进程映射同一物理页时，各自的 RSS 都可能包含它。 |

比较一页的历史变化时应使用同一平台的读数。具体计数器见[macOS 采集器](../native/collector.swift)、[Windows 进程采样](../native/portable/src/windows.rs)和[Linux 进程采样](../native/portable/src/procfs.rs)。

## 进程怎样归属

页面获得独占读数需要主文档已识别、活动框架映射完整，且每个渲染进程编号都唯一对应到一个实测进程。归属范围限于同一浏览器实例中**已连接配置的可见活动框架**。无痕标签页不提供映射，未加载扩展的配置也不提供映射。

| 面板显示 | 归属与计数 |
| --- | --- |
| 独占、独占部分 | 将仅关联该页的进程相加。如果该页还有共享进程，其独占行仅计入独占部分。 |
| 多个标签共享 | 按相同的关联页集合合并进程，展开可看成员。两个页面共用一个 300 MB 渲染进程时，合计只增加 300 MB。 |
| 休眠标签页、暂无单独读数 | 已休眠、映射不完整或匹配有歧义时，页面读数留空。仅使用共享进程的活动页面也会出现在「暂无单独读数」，其已测占用可在共享组查看。 |
| 其他 Chrome 进程 | 主进程、GPU、浏览器服务、未归属的渲染进程等按类别合计。仅关联到一个映射不完整页面的渲染进程也列在这里。 |

归属和去重逻辑见[macOS 采集器](../native/collector.swift)和[Windows、Linux 归属模型](../native/portable/src/model.rs)。

## 15 分钟增量与持续增长提醒

**15 分钟增量**是当前读数减去约 15 分钟前的一个实测值。历史积累期间，界面会显示已观察的时长。页面导航更换主文档、相关进程或独占进程集合变化、读数缺失，都会让受影响的行重新累计。采样间隔超过 12 秒也会重算历史，例如系统从长时间睡眠中恢复时。

**持续增长提醒**使用三个连续的 5 分钟窗口，每窗至少 48 个样本。采集器取每窗的第 20 百分位作为低位值，要求三个低位依次升高，且最后一个相对第一个同时上升至少 **100 MB 和 20%**。只有有独占读数的页面和成员映射均完整的共享组参与提醒。在「增长提醒设置」中更改阈值，下一次采样会用已有历史重新判定。正常加载和缓存积累也可能触发提醒。[macOS 趋势计算](../native/collector.swift) · [Windows、Linux 趋势计算](../native/portable/src/model.rs)

## 单页诊断怎样工作

点击「采样」后，桌面端将选中的页面行与主文档 ID 交给采集器。采集器按浏览器 PID 与启动时间、Chrome 配置 UUID、标签页 ID、主文档 ID 绑定请求，通过该配置下一次快照的回执派发采样。扩展在采样前后核对主文档，完成后返回聚合值。UI 用请求 ID 查询结果。导航、关闭标签页或浏览器重启会使旧结果失效。请求最长等候 45 秒，采集器在内存中缓存完成结果最多 120 秒。[扩展路由](../extension/background.js) · [macOS 采集器](../native/collector.swift) · [Windows 与 Linux 请求队列](../native/portable/src/detail.rs)

扩展临时连接主页面的调试目标，从 `Performance.getMetrics` 读取 JS 堆与 DOM 计数，并尝试从 `Runtime.getHeapUsage` 获取 Blink GC 堆、缓冲区与外部字符串的字节数。浏览器省略或限制的字段显示为不可用。主目标可能与其他页面共享运行环境，结果也不覆盖独立进程的子框架与 Worker。这里的计数和堆读数无法将操作系统进程占用完整拆分成各部分。

扩展从 `Page.getResourceTree` 取得资源清单，在浏览器内按资源类型和 URL 去重，只返回类型、数量、可测数量、响应体字节合计及最大单项。对扫描上限截断的清单会标明覆盖范围。诊断结果不含 URL、网页正文、脚本内容或 JavaScript 对象值。[诊断实现](../extension/diagnostics.js) · [指标与资源表](../ui/diagnostics.js)

## 扩展权限与数据位置

扩展使用 `tabs` 获取标题与休眠状态，`webNavigation` 获取活动框架，`nativeMessaging` 联系通信桥，`storage` 保存配置 UUID，`alarms` 定时重试连接。扩展禁用无痕模式。快照省略 URL、网页正文和 Cookie。标题会去掉带常见协议前缀的网址并截短到 200 个 UTF-16 代码单元，剩余文字仍可能透露文档名或搜索词。标题会出现在本机面板，增长提醒也可能在托盘提示中显示标题。[扩展权限](../extension/manifest.json) · [快照和标题处理](../extension/background.js)

扩展 0.2.0 将 `debugger` 声明为必需权限。Chrome 将它列在不能声明为可选的权限中，重载升级后的扩展时可能要求重新授权。只有用户点击「采样」才会附加调试器。Chrome 在附加期间显示提示条，遇到已被 DevTools 等占用的目标时扩展会返回状态，采样完成或失败后释放自己的调试会话。[Chrome 权限规则](https://developer.chrome.com/docs/extensions/reference/api/permissions) · [Chrome 调试接口](https://developer.chrome.com/docs/extensions/reference/api/debugger)

| 位置 | 内容与生命周期 |
| --- | --- |
| 采集器和桌面进程内存 | 标签页快照、标题、进程映射和趋势样本。退出 TabMemory 后，下次启动重新累计历史。 |
| Chrome 与悬浮窗的本地存储 | 扩展的 `storage.local` 保存随机配置 UUID。悬浮窗的 `localStorage` 保存排序方式和背景透明度。 |
| TabMemory 应用数据目录 | 应用启动时同步 `extension/`。自定义增长阈值保存在 `alert-settings.json`。默认目录在 macOS 为 `~/Library/Application Support/TabMemory`，Windows 为 `%LOCALAPPDATA%\TabMemory`，Linux 为 `$XDG_DATA_HOME/TabMemory` 或 `~/.local/share/TabMemory`。 |
| Chrome 的宿主注册 | 启动桌面端时，macOS、Linux 在 Chrome 用户数据目录的 `NativeMessagingHosts/` 写入宿主清单。Windows 把清单放在应用数据目录，并由 `HKCU\Software\Google\Chrome\NativeMessagingHosts\local.tabmemory.monitor` 指向它。清单指定通信桥的路径，只允许随包扩展的固定 ID。 |

采集和显示均通过本机通信。macOS 使用仅供当前用户读写的 `monitor.sock`，并校验对端用户身份。Windows 和 Linux 使用 `127.0.0.1` 的随机端口，凭据位于用户数据目录的 `monitor-endpoint.json`。桥在发送标题前验证服务端身份，服务端也校验请求令牌。同一系统用户下，能访问套接字或读取凭据的其他程序也可读取当前快照。[宿主注册](../src-tauri/src/platform.rs) · [macOS 套接字](../native/collector.swift) · [Windows、Linux 通信认证](../native/portable/src/lib.rs)

[文档导航](README.md) · [开发与维护](development.md) · [问题排查](troubleshooting.md)
