# TabMemory 如何测量标签页内存

TabMemory 在本机把 Chrome 的活动文档与渲染进程对应起来。一条进程读数包含页面、运行时和缓存等开销。若要定位持续占用内存的 JavaScript 对象，可在网页的 DevTools Memory 面板继续分析。

| 系统 | 每个进程的读数 | 含义 |
| --- | --- | --- |
| macOS | `proc_pid_rusage` 的 `ri_phys_footprint` | macOS 归属于进程的物理内存占用。 |
| Windows | `GetProcessMemoryInfo` 的 `PrivateUsage` | 进程独占的已提交虚拟内存，可包含已换出的页。 |
| Linux | `/proc/<pid>/stat` 第 24 项 × 系统页大小 | 当前驻留物理内存的大小（RSS）。共享页可同时计入多个进程。 |

三个平台都按各自的同一口径计算 15 分钟增长。跨平台对比绝对值时，需考虑上表中的差异。[Windows 内存计数器](https://learn.microsoft.com/en-us/windows/win32/api/psapi/ns-psapi-process_memory_counters_ex) · [Linux procfs](https://docs.kernel.org/filesystems/proc.html)

## 从标签页到悬浮窗

1. Chrome 扩展在标签页创建、关闭、导航后刷新映射，连接期间约每 10 秒发送一次完整快照。它枚举普通标签页的活动框架，记录标签 ID、标题、休眠状态、主文档 ID、去重后的渲染进程编号及映射完整性。每个安装扩展的 Chrome 配置用一个随机 UUID 区分。[扩展采集逻辑](../extension/background.js)
2. Chrome 通过 Native Messaging 启动通信桥。桥沿父进程链找到启动它的浏览器，把浏览器 PID 与扩展快照一起传给采集器。macOS 使用 Unix 套接字，Windows 和 Linux 使用认证的本机回环连接。这个步骤能区分内部编号相同的不同 Chrome 实例。[macOS 通信桥](../native/bridge.swift) · [Windows 和 Linux 通信桥与采集服务](../native/portable/src/service.rs)
3. 采集器约每 5 秒扫描对应 Chrome 实例的进程树，将扩展报告的编号与 `--renderer-client-id` 匹配。进程启动时间用于识别 PID 复用。某个配置连续约 35 秒未更新时，其快照会过期。编号取自 Chromium 的内部接口，升级浏览器后可运行真实浏览器回归测试核验。[macOS 采集器](../native/collector.swift) · [Windows 和 Linux 进程映射](../native/portable/src/process.rs) · [浏览器回归测试](../scripts/smoke-chrome.mjs)
4. Tauri 桌面程序管理采集器，每两秒读取最新结果。悬浮窗可见时约每三秒刷新。隐藏窗口后，采集会继续运行。打开系统托盘或菜单栏的 TabMemory 菜单即可重新显示窗口。Linux 的托盘和窗口置顶行为取决于桌面环境。[桌面程序](../src-tauri/src/main.rs) · [界面逻辑](../ui/app.js)

## 一个进程只计一次

| 窗口读数 | 归属规则 |
| --- | --- |
| 独占 | 活动框架映射完整、每个编号都能唯一匹配到进程时，合计其中仅与该标签页关联的进程。这里的“独占”限于已连接配置中可见的活动框架。 |
| 共享 | 同一进程关联多个标签页时，按相同的关联页集合汇总，可展开查看成员。只有共享进程的页面没有独占数值。 |
| 休眠或未测 | 已休眠、活动框架信息缺失或编号无法唯一匹配的页面显示状态，缺失值保留为空。 |
| 其他 Chrome 进程 | 浏览器主进程、GPU、浏览器服务、未匹配的渲染进程，以及仅关联到一个映射不完整页面的进程，按类别列出。 |

顶栏合计为独占与共享之和。例如两个标签页都使用同一个 300 MB 渲染进程，这 300 MB 只在共享组出现一次。无法按页拆分的工作线程或其他内容可能与页面共用进程。无痕标签页和未连接的 Chrome 配置不提供页面映射，同一浏览器实例中相应进程仍可能出现在未归属汇总中。

## 怎样判定持续增长

采集器保留最近约 15 分钟的原始样本。15 分钟增量用当前值减去约 15 分钟前的读数。积累期间界面显示已观察时长。图表从真实样本中抽取点绘制。主文档、关联的渲染进程或独占进程集合变化，读数缺失，或采样间隔超过 12 秒，都会重新累计相应历史。[macOS 趋势计算](../native/collector.swift) · [Windows 和 Linux 趋势计算](../native/portable/src/model.rs)

持续增长提醒只针对有独占读数的页面，以及所有成员映射完整的共享组。采集器把近 15 分钟分为三个 5 分钟窗口，每段至少需要 48 个样本。各取第 20 百分位作为该段低位，三个低位须依次升高，且末段相对首段同时增加至少 **100 MB 和 20%** 才会触发默认提醒。设置中可修改两项阈值，下一次采样使用现有历史重新判定。这个提醒能找出值得检查的增长趋势，正常加载或缓存增长也可能触发。

## 权限和本机存储

扩展的 `tabs` 和 `webNavigation` 权限用于获取标题与活动框架，`nativeMessaging` 用于本机通信，`storage` 保存配置 UUID，`alarms` 用于重试连接。扩展禁用无痕模式。发出的快照省略 URL 字段，也不含正文或 Cookie。标题会去掉常见协议的网址并截短，仍可能包含文档名、搜索词等个人信息。标题会在本机悬浮窗显示，持续增长时也可能出现在系统托盘或菜单栏提示中。[扩展权限](../extension/manifest.json) · [标题处理](../extension/background.js)

| 位置或介质 | 保存内容与用途 |
| --- | --- |
| 应用数据目录 | macOS 为 `~/Library/Application Support/TabMemory`，Windows 为 `%LOCALAPPDATA%\TabMemory`，Linux 为 `$XDG_DATA_HOME/TabMemory`（默认 `~/.local/share/TabMemory`）。启动时同步 `extension/`，用户修改的增长阈值保存在 `alert-settings.json`。 |
| 采集器连接 | macOS 使用权限为 `0600` 的 `monitor.sock` 并校验用户身份。Windows 和 Linux 绑定 `127.0.0.1` 的随机端口，每次启动生成随机令牌，保存在用户数据目录的 `monitor-endpoint.json`。Linux 目录为 `0700`、令牌文件为 `0600`，Windows 使用当前用户数据目录的访问控制。 |
| Chrome 的宿主注册 | macOS 和 Linux 在 Chrome 用户数据目录的 `NativeMessagingHosts/` 写入清单。Windows 在应用数据目录写入清单，在 `HKCU\Software\Google\Chrome\NativeMessagingHosts\local.tabmemory.monitor` 注册其路径。三端的清单只允许随包扩展的固定 ID。 |
| 扩展及界面的本地存储 | Chrome 扩展的 `storage.local` 保存随机配置 UUID。悬浮窗的 `localStorage` 保存排序方式和背景透明度。 |
| 运行内存 | TabMemory 仅在内存中保留标签标题、文档与进程映射、采样历史以及列表展开状态。退出应用会清除这段历史，下次启动重新累计。 |

运行时的采集与显示只使用本机通信。同一系统用户下，能够访问套接字或读取连接令牌的其他进程也可以读取当前快照。[macOS 套接字](../native/collector.swift) · [Windows 和 Linux 本机通信](../native/portable/src/lib.rs) · [各平台宿主注册](../src-tauri/src/platform.rs)
