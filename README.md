# AGY Pulse

**AGY Pulse** 是一款面向 Google Antigravity 的零依赖实时观测插件，集成了 **Aux Pane 侧栏监控面板**、**零 Token 阈值提醒 Hook**、**终端 CLI** 与 **`context-doctor` 诊断技能**，帮助你随时掌握当前会话的上下文构成、Token 消耗与订阅额度池变化。

> 纯 Token 与订阅额度观测：聚焦真实的上下文水位、缓存命中率、单步与会话级额度消耗以及重置倒计时，不虚构任何美元计费估算。

---

## 核心特性

- **Aux Pane 实时侧栏面板**：
  - 动态标签页角标（如 `🟢 Ctx 4.6% · 额 98.6%`），自动随水位与额度切换绿/橙/红状态。
  - **实时上下文**：模型驱动的真实上下文窗口（如 Gemini 4 `1.05M`、Claude 5.5 `1.00M`、传统模型 `200k`）+ `200k` 黄金注意力区标记、Claude `/context` 风格百格构成图、Top 8 占用源（点击文件路径直达编辑器）、逐轮上下文瀑布图（标注 `/compact` 释放）以及空闲状态安全一键 `/compact`。
  - **额度与 Token**：订阅层级与分组额度池（Gemini 池 / Claude 池等）精确剩余百分比、本地重置时间与实时倒计时、单步/本会话消耗增量 `Δ%`、燃烧速率与重置前续航预测、会话 Token 账本、缓存命中率及子智能体（Subagents）汇总树。
  - **全局统计**：覆盖 Desktop (`antigravity`)、CLI (`antigravity-cli`)、IDE (`antigravity-ide`) 的 5 小时滚动窗口、今日累计、近 7 天柱状趋势与高消耗会话排行。
- **零 Token 阈值守卫 Hook (`agy-pulse-guard`)**：
  - 挂载于 `PostInvocation`，使用 `systemMessage: ""` + `metadata.user_markdown` 仅向用户渲染内联提示，**模型不可见、消耗 0 Token**。
  - 自动去重（持久化状态文件），同一水位绝不刷屏；`/compact` 降回低水位或额度刷新后自动重置提醒状态。
- **终端 CLI (`bin/agy-pulse.mjs`)**：
  - 零外部依赖的彩色终端仪表盘，支持 `--json`、`--session <id>`、`--today`、`--blocks`。
- **诊断技能 (`context-doctor`)**：
  - 教导 Agent 调用 `agy-pulse.mjs --json` 定位上下文膨胀元凶、低缓存命中原因与子智能体消耗，并给出可执行优化建议。

---

## 安装

运行仓库根目录下的安装脚本，将插件软链至 `~/.gemini/config/plugins/agy-pulse`：

```bash
./install.sh
```

脚本不会修改 `~/.gemini/config/config.json`，也不会覆盖已存在的非软链目录。安装完成后：

- Antigravity 会在下一次会话或刷新时自动发现该插件。
- 可在 Antigravity 的 **Customizations** 页面管理启用/禁用状态（`customization://agy-pulse`）。

---

## Aux Pane 侧栏使用

安装并启用后，在 Antigravity 侧栏打开 **AGY Pulse** 即可查看三个视图：

1. **实时上下文**：查看当前活跃模型、窗口占用进度条、百格分类占比（系统与规则 / 文件读取 / 终端命令 / 搜索与 MCP / 对话与编辑）、Top 8 上下文元凶与逐轮趋势图。
   - 点击文件类占用源可直接在 Aux Pane 打开对应文件。
   - 当会话处于 `Idle` 状态时，可通过底部按钮一键确认触发 `/compact`。
2. **额度与 Token**：查看实时订阅额度池进度、重置倒计时、变化曲线、缓存命中率与子智能体树（点击子智能体可直接跳转对话）。
3. **全局统计**：查看跨端近 5 小时滚动窗口、今日用量、近 7 天分布及 Top 10 高消耗会话。

面板会自动同步 Antigravity 的浅色/深色主题变量，并按会话运行状态自适应轮询频率（运行中 `1.2s`、空闲 `3s`、后台隐藏 `15s`）。

---

## CLI 使用

```bash
# 查看完整仪表盘（实时额度池 + 最近活跃会话 + 跨端 5h / 今日 / 7天汇总）
node ~/.gemini/config/plugins/agy-pulse/bin/agy-pulse.mjs

# 指定会话 ID
node ~/.gemini/config/plugins/agy-pulse/bin/agy-pulse.mjs --session <conversation-id>

# 聚焦今日跨端消耗
node ~/.gemini/config/plugins/agy-pulse/bin/agy-pulse.mjs --today

# 聚焦实时额度池、5 小时滚动窗口与近 7 天区块
node ~/.gemini/config/plugins/agy-pulse/bin/agy-pulse.mjs --blocks

# 输出结构化 JSON（供脚本或 context-doctor 技能消费）
node ~/.gemini/config/plugins/agy-pulse/bin/agy-pulse.mjs --json
```

> 在 Antigravity 运行环境外执行 CLI 时，若未设置 `ANTIGRAVITY_LS_ADDRESS`，将自动优雅跳过实时额度查询，仍完整展示本地会话与跨端 Token 统计。

---

## 阈值守卫 Hook 策略

`hooks/context_guard.mjs` 在每次 `PostInvocation` 后以极低开销检查两类水位：

| 维度 | 触发阈值 | 自动重置条件 |
| :--- | :--- | :--- |
| 上下文黄金区（1M+ 模型） | `>= 200k` tokens（提示一次） | `/compact` 后降至 `< 150k` 且 `< 60%` |
| 上下文高水位 | `>= 75%`（警告）、`>= 90%`（临界） | `/compact` 后降至 `< 60%` |
| 当前模型订阅额度池 | `<= 20%`（警告）、`<= 5%`（临界） | 额度重置恢复至 `> 50%` |

状态保存在 `${PLUGIN_DATA:-$TMPDIR}/agy_pulse_alert_state.json`，确保同级别预警不重复打扰，且 Hook 永不抛出未捕获异常阻塞 Agent 执行循环。

---

## 架构概览

```text
agy-pulse/
├── plugin.json                    # Antigravity 插件清单
├── hooks.json                     # PostInvocation 守卫注册
├── install.sh                     # 安全软链安装与发现校验脚本
├── package.json                   # Node.js ESM 包定义（零运行时依赖）
├── assets/
│   └── logo.png                   # 插件透明底图标
├── src/                           # 零依赖核心分析与额度引擎
│   ├── models.mjs                 # 模型驱动窗口规格与额度池分组
│   ├── analyzer.mjs               # 增量 JSONL 尾读、乱序 step_index 关联与精确增量归因
│   ├── quota_tracker.mjs          # GetUserStatus 抓取、7 位精度增量追踪与续航预测
│   └── global_scanner.mjs         # 跨端（Desktop/CLI/IDE）mtime 缓存扫描器
├── sidecars/pulse/                # Aux Pane Web UI Sidecar
│   ├── sidecar.json
│   ├── main.mjs
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── hooks/
│   └── context_guard.mjs          # 零 Token user_markdown 阈值预警 Hook
├── bin/
│   └── agy-pulse.mjs              # 零依赖 ANSI / JSON 终端 CLI
├── skills/context-doctor/
│   └── SKILL.md                   # 上下文与额度诊断技能
└── tests/
    └── pulse.test.mjs             # 单元与契约测试套件 (node --test)
```

---

## 测试

```bash
npm test
# 或直接运行
node --test tests/pulse.test.mjs
```
