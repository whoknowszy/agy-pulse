---
name: context-doctor
description: >-
  Diagnose Antigravity session context bloat, inspect top token offenders,
  check prompt cache hit rate and subagent token burn, and review live
  subscription quota pools. Use when the user asks to analyze context usage,
  diagnose slow or bloated sessions, check 5-hour quota consumption, or optimize
  token efficiency.
---

# Context Doctor (AGY Pulse)

Use this skill to run an evidence-based diagnostic on the active (or specified)
Antigravity session, its context window composition, cache efficiency, subagent
burn, and live subscription quota pools — then give concrete, actionable
recommendations.

## Step 1: Collect Telemetry via `agy-pulse` CLI

Run the bundled `agy-pulse.mjs` CLI in `--json` mode. Prefer the installed
plugin path first, falling back to the repository path if needed:

```bash
PLUGIN_CLI="${HOME}/.gemini/config/plugins/agy-pulse/bin/agy-pulse.mjs"
node "$PLUGIN_CLI" --json --session "<conversationId>"
```

- Replace `<conversationId>` with the current conversation ID if known (omit
  `--session` to automatically inspect the most recently active session).
- If the user specifically asks about recent quota burn or cross-surface usage
  (`Desktop` / `CLI` / `IDE`), inspect the `quota` and `global` sections of the
  same JSON output (or run `node "$PLUGIN_CLI" --blocks` / `--today` for human
  summaries).
- If the user asks about subagents in this conversation, check the session's
  `topOffenders` for `invoke_subagent` calls and inspect child sessions listed
  in `global.topSessions` or via the Aux Pane.

## Step 2: Analyze Key Diagnostic Signals

Evaluate the returned JSON across five dimensions (report **pure tokens and
subscription quota percentages only** — never fabricate dollar cost estimates):

1. **Context Window & Sweet-Spot Pressure** (`session.currentContext`, `session.activeModel`)
   - Compare `currentContext.totalTokens` against both `activeModel.contextWindow`
     and `activeModel.sweetSpotTokens` (typically `200k` on 1M-window models,
     `150k` on 200k models).
   - Note any prior `/compact` events (`session.compactions`) and how much
     context they reclaimed.
2. **Category Attribution & Top Offenders** (`session.breakdown`, `session.topOffenders`)
   - `system`: Base system prompt, always-on rules (`AGENTS.md` / `GEMINI.md`),
     and MCP tool schemas. High baseline (`>35k–50k` tokens) suggests trimming
     always-on rules or disabling unused MCP servers/plugins.
   - `file_read`: Large whole-file reads (`read_file` / `view_file`). Identify
     exact `filePath` offenders and recommend line-ranged reads (`StartLine` /
     `EndLine`) or `grep_search`.
   - `command`: Verbose terminal outputs (`run_command`). Recommend filtering
     logs (`tail`, `head`, `--quiet`, targeted test filters).
   - `search_mcp`: Web searches, MCP responses, or large subagent outputs.
     Recommend offloading heavy exploration to focused subagents that return
     concise summaries.
   - `conversation`: Long multi-turn dialogue or accumulated edits. Recommend
     running `/compact` once the current milestone is wrapped up.
3. **Prompt Cache Efficiency** (`session.totals.cacheHitRate`)
   - Healthy multi-turn sessions typically achieve `>= 75%` cache hit rate.
   - Low cache hit rate (`< 50%` after 3+ turns) often indicates frequent
     mid-session model switching, volatile system prefixes, or long idle gaps
     exceeding cache TTL.
4. **Subscription Quota Pools** (`quota`)
   - Inspect each pool's `remainingPercent`, `resetTime` / `resetInSeconds`,
     and active pool pressure.
   - If the active model's pool is low (`<= 20%`), recommend either pacing
     heavy tool loops until reset or switching to another model family whose
     pool still has ample headroom (e.g., Gemini pool vs. Claude pool).
5. **Cross-Surface Usage** (`global.rolling5h`, `global.today`, `global.topSessions`)
   - Highlight total tokens consumed in the rolling 5-hour window and today
     across `antigravity`, `antigravity-cli`, and `antigravity-ide`, calling out
     the top 3 heaviest sessions or subagent trees.

## Step 3: Deliver a Concise Action Plan

Present findings in Chinese (unless the user asked in English) with:

1. **核心健康概览**：当前模型与窗口占用（如 `48.2k / 1.05M · 4.6%`）、缓存命中率、当前额度池剩余比例与重置倒计时。
2. **上下文膨胀元凶（Top Offenders）**：列出占比最高的 3–5 个具体步骤/文件路径/命令。
3. **可执行优化建议**（按优先级排序）：
   - 立即操作：如运行 `/compact` 压缩历史、或切换至空闲额度池模型。
   - 工作流优化：如对大文件改用行号范围读取、对冗长构建/测试日志加过滤、将大范围代码探索卸载到独立子智能体（Orchestrator / Subagent）以避免污染主上下文。
   - 长期配置优化：如精简常驻 `AGENTS.md` 规则或关闭未使用的 MCP 工具以降低 `baseSystemTokens`。
