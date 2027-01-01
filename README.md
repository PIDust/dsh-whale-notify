# dsh-whale-notify — DSH 鲸鸣通知插件

**功能**：当任务请求权限授权或任务完成时，先检测 DSH 是否处于前台；**仅当 DSH 不在前台**（未激活 / 最小化 / 被其他窗口遮挡均视为不在前台）时，在屏幕右下角弹出非阻塞对话框，并同时播放一声鲸鱼叫声。DSH 在前台时两种场景均静默。

## 工作原理

```
┌────────────────────────────────────────────────────────────┐
│ DSH 桌面宿主（Electron 主进程）                            │
│   └─ spawn 纯 Node 子进程（ELECTRON_RUN_AS_NODE=1）        │
│        └─ cordis 插件（本插件运行在这里）                   │
│             ├─ 监听 approval/request（权限请求 waterfall）│
│             ├─ 监听 agent/status（任务完成 running→idle）  │
│             └─ spawn PowerShell 辅助进程                   │
│                  ├─ Win32 前台检测（GetForegroundWindow）   │
│                  ├─ WPF 右下角对话框                       │
│                  └─ SoundPlayer 播放鲸鱼叫声               │
└────────────────────────────────────────────────────────────┘
插件与辅助进程通过 stdin/stdout 的 JSON 行协议通信。
```

**为什么需要辅助进程**：DSH 宿主把 cordis 插件运行在纯 Node 子进程里（`ELECTRON_RUN_AS_NODE=1`），插件无法直接使用 Electron API；而宿主 Electron 可执行文件在 GUI 模式下强制加载自己的应用（单实例锁），也无法承载自定义 GUI。因此用 Windows 必然存在的 PowerShell + WPF 实现窗口功能。

## 文件结构

```
dsh-whale-notify/
├── package.json            # bundle 声明（dsh.bundle.patch）
├── cordis.patch.yml        # 组合树插入行 + 配置项
├── plugin.mjs              # 插件主入口（事件监听 + 队列 + 前台检测调度）
├── lib/
│   ├── desktop-bridge.mjs  # 与辅助进程的桥（spawn + JSON 行协议）
│   └── whale-sound.mjs     # 鲸鱼叫声资源解析（缺失时自动合成兜底）
├── helper/
│   └── helper.ps1          # 辅助进程：前台检测 + WPF 对话框 + 鲸鱼叫声
├── assets/
│   └── whale.wav           # 鲸鱼叫声资源（随包发布）
├── locale/zh.json          # 插件元信息（中文）
├── tests/test-core.mjs     # 纯逻辑单元测试
└── scripts/gen-whale.mjs   # 鲸鱼叫声资源生成脚本
```

## 配置项（cordis.patch.yml）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 弹窗总开关；`false` 时完全静默（行为与「DSH 在前台」一致） |
| `soundEnabled` | `true` | 鲸鱼叫声开关 |
| `debounceMs` | `800` | 任务完成事件合并窗口（多个会话同时完成时合并为一个弹窗） |
| `queueSize` | `5` | 对话框排队上限；超出时丢弃最旧的并记录警告（避免重复弹窗） |

## 对话框内容

- **权限请求**：显示索要权限的主要原因（`reason` / `displayReason`）与所需权限名（`toolName`），提供「同意」「取消」「关闭对话框」三个按钮。
  - 「同意」→ 任务流程收到 `allowed-once`
  - 「取消」→ 任务流程收到 `rejected`
  - 「关闭对话框」（或点窗口 X）→ 按「取消」处理（`cancelled`），**绝不自动放行**
- **任务完成**：显示任务完成报告（会话标题 + 完成时间），「知道了」按钮关闭。

## 边界条件处理

- **DSH 最小化 / 被遮挡 / 未激活**：前台窗口属于其他进程 → 视为不在前台 → 弹窗。
- **重复弹窗**：同一时刻只有一个对话框；后续通知进入队列（上限 `queueSize`），逐个展示。
- **前台检测失败**：记录错误并按默认策略处理——**按「DSH 在前台」对待（不弹窗）**，绝不误打扰。
- **鲸鱼叫声资源缺失**：`whale-sound.mjs` 现场合成一段等效鲸鸣 WAV 并写回；合成也失败时静默降级，弹窗功能不受影响。
- **辅助进程不可用**（如非 Windows）：弹窗静默跳过，任务主流程不受影响。

## 安装（桌面端 profile）

```powershell
# 打包（已附带 tgz 时可跳过）
cd "E:\deepseek work\dsh-notify-plugin"
tar -czf "E:\deepseek work\dsh-plugins\dsh-whale-notify-1.0.0.tgz" package
# 或直接把源目录打成 tgz 后：
& 'D:\TOOL\DSH\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add "file:E:/deepseek work/dsh-plugins/dsh-whale-notify-1.0.0.tgz"
```

安装后**需重启 DSH 桌面客户端**生效。

## 测试

```powershell
# 纯逻辑单元测试（WAV 合成、协议编解码、插件注册）
node tests/test-core.mjs

# 端到端冒烟（真实 spawn 辅助进程：ping / foreground-check / notify / quit）
# 冒烟脚本位于开发目录 dsh-notify-probe/smoke-helper.mjs（使用 DSH_NOTIFY_AUTO_DECISION 自动决策钩子）
```

## 已知限制

- 任务完成报告为「会话标题 + 完成时间」的摘要（宿主未暴露独立的任务报告服务）；完整报告请回到 DSH 查看。
- 鲸鱼叫声由算法合成（180→75Hz 低沉下滑长鸣 + 失谐双声部拍频 + 慢颤音，单声约 4.2 秒），为等效鲸鸣而非真实录音；如需替换，把任意 WAV 放到 `assets/whale.wav` 即可（辅助进程每次弹窗时重读文件，替换后无需重启即生效；缺失时自动合成兜底）。
- 辅助进程为 PowerShell + WPF，依赖 Windows（桌面端 profile 即 Windows）。
