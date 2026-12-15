# Event Recorder Viewer

在 VS Code 中查看嵌入式固件记录的 CMSIS Event Recorder 事件。扩展从当前调试会话获取 ELF 路径和 OpenOCD 端口，通过 `EventRecorderInfo` 只读访问目标内存。更换芯片或工程时无需配置缓冲区地址、容量或时钟频率。

## 适用条件

- VS Code 1.85 或更高版本，在受信任的工作区使用 Cortex-Debug 和本机 OpenOCD，启用 Tcl 端口。
- 固件使用 CMSIS Event Recorder 的 32 位 DAP 协议 v1.1。调试配置中的 `executable` 应指向与目标固件匹配、保留 `EventRecorderInfo` 符号的小端 ELF32 文件。
- 调试器能读取记录器所在的内存。运行中无法读取时，可暂停目标后点击 **Refresh**。

扩展优先使用 `PATH` 中的 `arm-none-eabi-nm` 查找 `EventRecorderInfo`。工具不可用、执行失败或未找到符号时，扩展会自动改用内置 ELF 解析器。SCVD 字符串地址始终由内置解析器根据 ELF 加载段解析。

## 快速开始

1. 在扩展视图的 **…** 菜单中选择 **Install from VSIX...**，安装插件。使用源码时先[打包](#打包与安装)。
2. 打开固件工程，选择使用 OpenOCD 的 Cortex-Debug 调试配置，按 **F5** 启动。
3. 如果程序停在 `main()` 入口，继续运行至 `EventRecorderInitialize()` 执行完毕。
4. 点击调试工具栏的脉冲图标，或按 **Ctrl+Shift+P** 执行 **Event Recorder: Open Viewer**。
5. 在底部面板点击 **Refresh**，或勾选 **Live** 自动刷新。没有 SCVD 文件时也能查看事件 ID 和原始参数。

## Events

| 控件 | 用途 |
| --- | --- |
| All components | 按组件筛选 |
| Filter | 搜索事件名、ID、参数或来源，例如 `0x2001`、`IRQ` |
| Hex | 用十六进制显示原始参数，SCVD 指定的格式保持不变 |
| Live | 面板可见时约每 500 ms 读取一次缓冲区 |
| SCVD | 选择一个或多个事件定义文件，清空选择可查看原始参数 |
| Refresh | 重新加载事件定义并读取一次缓冲区 |

普通事件的 `Time (µs)` 从初始化事件开始计时。若首次读取时初始化记录已被覆盖，或缺少计时频率，时间可能显示为 `—`。悬停在事件行上可查看时间差、原始 ticks、事件 ID、IRQ 或 Thread 来源及原始参数。

缓冲区容量由固件的 `EVENT_RECORD_COUNT` 决定。**Live** 只读取当前快照，刷新间隔内被覆盖的记录无法找回。悬停在底部状态栏可查看缓冲区地址、写入数、丢弃数和时间戳频率。

## Start/Stop 耗时

```c
EventStartA(0);
process_data();
EventStopA(0);
```

**Events** 按记录顺序分别显示 `StartA(0)` 和 `StopA(0)`，各自保留时间戳和源码位置，中间的其他事件也保留原来的顺序。悬停时的 `Δt` 是与上一条记录的时间差。查看同一槽位的执行耗时请切换到 **Statistics**。

支持 A–D 组及带参数的宏。每个槽位以最近一次 Start 为准，同时计时的操作应使用不同槽位。Stop(15) 结束同组所有计时，在 Events 中仍然只占一行。

## Statistics

每个计时槽位只占一行。例如 `EventStartA(0)` 和 `EventStopA(0)` 对应 `A(0)`。`Count` 为有效样本数，`Min`、`Avg`、`Max` 分别为最小、平均和最大耗时，单位均为微秒。悬停可查看最近一次的 Start 和 Stop 位置或参数、累计耗时 `Total` 和最近耗时 `Last`。

- 首次读取从缓冲区内最近一次初始化后的可用记录开始。两页共用 **Live** 和 **Refresh**，切换页面或筛选 Events 不影响统计。只有插件读取到的新记录会计入，旧样本移出环形缓冲区后仍保留累计值。
- **Reset** 从上次读取的位置清零统计和待配对的 Start，保留 Events 和目标板缓冲区。切换调试会话或检测到记录器重新初始化时自动清零。
- `Earlier records unavailable` 表示首次读取时已有历史记录不可用。`missed` 表示刷新之间出现序号缺口，`dropped by target` 表示固件报告丢弃记录。跨缺口的配对和无法确定耗时的记录不计入统计。计数只反映成功采集的样本。

## 自定义事件

在已集成 CMSIS Event Recorder 的工程中，包含 `EventRecorder.h` 并在初始化时记录一条测试事件。若固件已初始化记录器，只需调用 `EventRecord2()`。

```c
EventRecorderInitialize(EventRecordAll, 1U);
EventRecord2(EventID(EventLevelOp, 0x20U, 1U), 123U, 456U);
```

组件号 `0x20` 和消息号 `0x01` 组成 SCVD 事件 ID `0x2001`。在固件工作区创建 `app.scvd`，填入下面的完整定义。

```xml
<?xml version="1.0" encoding="utf-8"?>
<component_viewer schemaVersion="1.0.0">
  <component name="Application" version="1.0.0"/>
  <events>
    <group name="Application">
      <component name="Application" brief="App" no="0x20"/>
    </group>
    <event id="0x2001" level="Op" property="TestEvent"
           value="Value 1 = %d[val1], Value 2 = %d[val2]"/>
  </events>
</component_viewer>
```

在 **SCVD** 中勾选 `app.scvd`。示例事件应显示为 `App` / `TestEvent` / `Value 1 = 123, Value 2 = 456`。已命名的事件若省略 `value`，参数列留空。

扩展在当前调试会话的工作区文件夹中查找 `.scvd`，跳过 `build`、`node_modules` 和 `.git`。首次默认不选中示例和测试目录中的文件。手动选择会按工作区文件夹保存，修改已选文件后自动刷新。相同 ID 的项目定义优先于 `CMSIS-View` 内置定义。

## 打包与安装

在插件源码目录打开 PowerShell。打包需要 Node.js 和 npm，生成的 VSIX 可以直接复制到其他开发环境安装。

```powershell
New-Item -ItemType Directory -Force -Path .\build | Out-Null
npx.cmd --yes "@vscode/vsce@3.7.1" package --no-dependencies --skip-license --allow-missing-repository --out .\build
code.cmd --install-extension ".\build\event-recorder-viewer-$((Get-Content .\package.json -Raw | ConvertFrom-Json).version).vsix"
```

更新后若仍显示旧界面，执行 **Developer: Reload Window**。SCVD 文件由各固件工程维护，无需重新打包插件。
