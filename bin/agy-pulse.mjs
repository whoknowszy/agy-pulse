#!/usr/bin/env node
import path from 'node:path';
import {
  analyzeConversation,
  getDefaultAppDataDirs,
} from '../src/analyzer.mjs';
import { scanGlobalUsage } from '../src/global_scanner.mjs';
import {
  buildQuotaGroups,
  extractClientModelConfigs,
  groupQuotaPools,
} from '../src/models.mjs';
import {
  fetchUserQuotaSummary,
  fetchUserStatus,
} from '../src/quota_tracker.mjs';

function parseArgs(argv) {
  const opts = {
    json: false,
    session: null,
    today: false,
    blocks: false,
    noColor: Boolean(process.env.NO_COLOR),
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--today') {
      opts.today = true;
    } else if (arg === '--blocks') {
      opts.blocks = true;
    } else if (arg === '--no-color') {
      opts.noColor = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--session' || arg === '-s') {
      opts.session = argv[i + 1] || null;
      i += 1;
    } else if (arg.startsWith('--session=')) {
      opts.session = arg.slice('--session='.length) || null;
    }
  }
  return opts;
}

function createColors(enabled) {
  const wrap = (code) => (str) => (enabled ? `\x1b[${code}m${str}\x1b[0m` : String(str));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    cyan: wrap('36'),
    blue: wrap('34'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
    magenta: wrap('35'),
    gray: wrap('90'),
  };
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return `${Math.round(num)}`;
}

function formatPercent(val, digits = 1) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '0.0%';
  return `${num.toFixed(digits)}%`;
}

function formatDuration(seconds) {
  const secs = Math.max(0, Math.round(Number(seconds) || 0));
  const days = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (days > 0) return `${days}天 ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatReset(resetTime, resetInSeconds, windowType = '5h') {
  let secs = typeof resetInSeconds === 'number' ? resetInSeconds : null;
  let localStr = '';
  if (resetTime) {
    const dt = new Date(resetTime);
    if (!Number.isNaN(dt.getTime())) {
      if (secs === null) {
        secs = Math.max(0, Math.round((dt.getTime() - Date.now()) / 1000));
      }
      const hhmm = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      if (windowType === 'weekly' || secs >= 86400) {
        const mm = String(dt.getMonth() + 1).padStart(2, '0');
        const dd = String(dt.getDate()).padStart(2, '0');
        localStr = `${mm}/${dd} ${hhmm}`;
      } else {
        localStr = hhmm;
      }
    }
  }
  if (secs === null) return localStr || '待开始计周期';
  const countdown = formatDuration(secs);
  return localStr ? `剩余 ${countdown} → ${localStr} 重置` : `剩余 ${countdown}`;
}

function renderBar(percent, width, colorFn, dimFn) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  return `${colorFn('█'.repeat(filled))}${dimFn('░'.repeat(empty))}`;
}

function extractUserStatusInfo(userStatus, quotaSummary = null) {
  const hasUserStatus = Boolean(userStatus && typeof userStatus === 'object');
  const hasSummary = Boolean(quotaSummary && typeof quotaSummary === 'object');
  if (!hasUserStatus && !hasSummary) {
    return {
      available: false,
      tier: null,
      clientModelConfigs: [],
      groups: [],
      pools: [],
    };
  }
  const root = hasUserStatus ? (userStatus.userStatus || userStatus) : {};
  const planInfo = root?.planStatus?.planInfo || {};
  const userTier = root?.userTier || {};
  const tier =
    userTier.name ||
    planInfo.planName ||
    planInfo.teamsTier ||
    userTier.description ||
    'Active Subscription';
  const clientModelConfigs = extractClientModelConfigs(root);
  const groups = buildQuotaGroups(quotaSummary, clientModelConfigs);
  const pools = groupQuotaPools(clientModelConfigs);
  return {
    available: true,
    tier,
    clientModelConfigs,
    groups,
    pools,
  };
}

function printHelp() {
  process.stdout.write(`AGY Pulse CLI — Antigravity Context, Token & Quota Telemetry

Usage:
  agy-pulse.mjs [options]

Options:
  --json              Output structured JSON (no ANSI colors)
  --session, -s <id>  Inspect a specific conversation ID
  --today             Focus on today's cross-surface token usage
  --blocks            Focus on live quota pools, 5h rolling window & 7-day blocks
  --no-color          Disable ANSI colors
  --help, -h          Show this help message
`);
}

function pickLatestSessionId(globalUsage) {
  if (!globalUsage) return null;
  const candidates = [];
  if (Array.isArray(globalUsage.topSessions)) {
    candidates.push(...globalUsage.topSessions);
  }
  if (Array.isArray(globalUsage.recentSessions)) {
    candidates.push(...globalUsage.recentSessions);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const ta = new Date(a.lastTimestamp || a.lastUpdatedAt || a.updatedAt || a.mtimeMs || 0).getTime();
    const tb = new Date(b.lastTimestamp || b.lastUpdatedAt || b.updatedAt || b.mtimeMs || 0).getTime();
    return tb - ta;
  });
  return candidates[0]?.conversationId || null;
}

function getBucketTotal(bucket) {
  if (!bucket || typeof bucket !== 'object') return 0;
  return (
    Number(bucket.grandTotalTokens) ||
    Number(bucket.totalTokens) ||
    (Number(bucket.inputTokens) || 0) +
      (Number(bucket.cacheReadTokens) || 0) +
      (Number(bucket.outputTokens) || 0)
  );
}

function printPretty({ opts, quotaInfo, sessionMetrics, globalUsage }) {
  const c = createColors(!opts.noColor);
  const lines = [];

  lines.push('');
  lines.push(`${c.bold(c.cyan('⚡ AGY Pulse'))} ${c.dim('· Antigravity Context, Token & Quota Telemetry')}`);
  lines.push(c.dim('─'.repeat(72)));

  // 1. Live Subscription Quota (Dual 5h + Weekly per Model Group)
  const showQuota = !opts.today || opts.blocks;
  if (showQuota || opts.today) {
    lines.push(`${c.bold('1. 订阅额度（5 小时额度 & 每周额度）')}`);
    if (!quotaInfo.available) {
      lines.push(
        `   ${c.dim('未检测到 Antigravity 运行环境（ANTIGRAVITY_LS_ADDRESS 未设置），已跳过实时额度查询。')}`
      );
    } else {
      lines.push(`   订阅层级: ${c.bold(c.magenta(quotaInfo.tier || 'Active'))}`);
      const renderBucketLine = (bucket, labelOverride) => {
        const pct =
          typeof bucket.remainingPercent === 'number'
            ? bucket.remainingPercent
            : (Number(bucket.remainingFraction) || 0) * 100;
        const usedPct =
          typeof bucket.usedPercent === 'number'
            ? bucket.usedPercent
            : Math.max(0, Math.min(100, 100 - pct));
        const isWeekly = bucket.windowType === 'weekly';
        const rawLabel = labelOverride || (isWeekly ? '每周额度' : '5 小时额度');
        const badge = isWeekly ? c.magenta(`[${rawLabel}]`) : c.cyan(`[${rawLabel}]`);
        const pad = isWeekly ? '  ' : '';
        const barColor = pct <= 5 ? c.red : pct <= 20 ? c.yellow : c.green;
        const bar = renderBar(pct, 22, barColor, c.dim);
        const resetText = formatReset(bucket.resetTime, bucket.resetInSeconds, bucket.windowType);
        lines.push(
          `     ${badge}${pad} [${bar}] 已用 ${c.yellow(formatPercent(usedPct).padStart(5))} · 剩余 ${barColor(formatPercent(pct).padStart(6))}  ${c.dim(resetText)}`
        );
      };

      if (Array.isArray(quotaInfo.groups) && quotaInfo.groups.length > 0) {
        for (const group of quotaInfo.groups) {
          lines.push(`   ${c.bold(group.name || group.displayName || group.groupId)}`);
          if (group.fiveHour) {
            renderBucketLine(group.fiveHour, '5 小时额度');
          }
          if (group.weekly) {
            renderBucketLine(group.weekly, '每周额度');
          }
          if (!group.fiveHour && !group.weekly && Array.isArray(group.buckets)) {
            for (const b of group.buckets) {
              renderBucketLine(b);
            }
          }
          const modelNames = Array.isArray(group.models)
            ? group.models.map((m) => m.label || m.modelId).slice(0, 4).join(', ')
            : '';
          if (modelNames) {
            lines.push(`     ${c.gray(`模型: ${modelNames}`)}`);
          }
        }
      } else if (quotaInfo.pools.length > 0) {
        for (const pool of quotaInfo.pools) {
          lines.push(`   ${c.bold(pool.name)}`);
          renderBucketLine(pool, pool.windowLabel || '5 小时额度');
        }
      } else {
        lines.push(`   ${c.dim('未返回可用额度数据。')}`);
      }
    }
    lines.push('');
  }

  // 2. Current / Specified Session Context & Tokens
  const showSession = !opts.today && !opts.blocks;
  if (showSession || opts.session) {
    lines.push(`${c.bold('2. 会话上下文与 Token 剖析（Session Context）')}`);
    if (!sessionMetrics) {
      lines.push(`   ${c.dim('未找到可分析的本地会话记录。')}`);
    } else {
      const model = sessionMetrics.activeModel || {};
      const ctx = sessionMetrics.currentContext || {};
      const totals = sessionMetrics.totals || {};
      const totalTokens = Number(ctx.totalTokens) || 0;
      const ctxWin = Number(model.contextWindow) || 200_000;
      const usagePct =
        typeof ctx.usagePercent === 'number'
          ? ctx.usagePercent
          : ctxWin > 0
            ? (totalTokens / ctxWin) * 100
            : 0;
      const health = ctx.health || sessionMetrics.health || 'healthy';
      const healthColor = health === 'critical' ? c.red : health === 'warn' ? c.yellow : c.green;
      const healthLabel = health === 'critical' ? 'CRITICAL' : health === 'warn' ? 'WARN' : 'HEALTHY';

      lines.push(
        `   会话 ID : ${c.cyan(sessionMetrics.conversationId || 'unknown')}  ${healthColor(`[${healthLabel}]`)}`
      );
      lines.push(
        `   活跃模型: ${c.bold(model.label || model.modelId || 'unknown')} ${c.dim(`(${model.modelId || ''})`)}`
      );
      lines.push(
        `   窗口占用: [${renderBar(usagePct, 28, healthColor, c.dim)}] ${c.bold(formatTokens(totalTokens))} / ${formatTokens(ctxWin)} (${healthColor(formatPercent(usagePct))})` +
          (model.sweetSpotTokens ? c.dim(` · 黄金区 ${formatTokens(model.sweetSpotTokens)}`) : '')
      );
      const cacheRate =
        typeof totals.cacheHitRate === 'number'
          ? totals.cacheHitRate <= 1
            ? totals.cacheHitRate * 100
            : totals.cacheHitRate
          : 0;
      lines.push(
        `   累计用量: 轮次 ${c.bold(String(totals.turnCount || 0))} · ` +
          `总计 ${c.bold(formatTokens(totals.grandTotalTokens || 0))} · ` +
          `未缓存输入 ${formatTokens(totals.inputTokens || 0)} · ` +
          `缓存命中 ${c.green(formatTokens(totals.cacheReadTokens || 0))} (${c.green(formatPercent(cacheRate))}) · ` +
          `输出 ${formatTokens(totals.outputTokens || 0)}`
      );
      if (Array.isArray(sessionMetrics.compactions) && sessionMetrics.compactions.length > 0) {
        lines.push(`   压缩次数: ${c.yellow(String(sessionMetrics.compactions.length))} 次 /compact`);
      }

      // Breakdown categories
      const bd = sessionMetrics.breakdown || {};
      const catLabels = [
        ['system', '系统与规则'],
        ['file_read', '文件读取  '],
        ['command', '终端命令  '],
        ['search_mcp', '搜索/MCP  '],
        ['conversation', '对话与编辑'],
      ];
      lines.push(`   ${c.dim('上下文构成:')}`);
      for (const [key, label] of catLabels) {
        const entry = bd[key];
        const tokens = typeof entry === 'number' ? entry : Number(entry?.tokens) || 0;
        const pct = totalTokens > 0 ? (tokens / totalTokens) * 100 : 0;
        lines.push(
          `     ${label} [${renderBar(pct, 16, c.blue, c.dim)}] ${formatTokens(tokens).padStart(7)} (${formatPercent(pct).padStart(5)})`
        );
      }

      // Top 5 Context Offenders
      const offenders = Array.isArray(sessionMetrics.topOffenders)
        ? sessionMetrics.topOffenders.slice(0, 5)
        : [];
      if (offenders.length > 0) {
        lines.push(`   ${c.dim('Top 5 上下文占用来源:')}`);
        offenders.forEach((item, idx) => {
          const target = item.filePath
            ? path.basename(item.filePath)
            : (item.summary || item.category || '').slice(0, 42);
          const pctStr = formatPercent(item.percentOfContext || 0);
          lines.push(
            `     ${c.dim(`${idx + 1}.`)} ${c.bold(String(item.toolName || item.category).padEnd(16))} ` +
              `${c.yellow(formatTokens(item.tokens).padStart(7))} (${pctStr.padStart(5)})  ${c.dim(target)}`
          );
        });
      }
    }
    lines.push('');
  }

  // 3. Global Cross-Surface Summary (5h Rolling, Today, 7-Day)
  lines.push(`${c.bold('3. 跨端 Token 消耗统计（Desktop / CLI / IDE）')}`);
  if (!globalUsage) {
    lines.push(`   ${c.dim('未扫描到全局会话数据。')}`);
  } else {
    const r5h = globalUsage.rolling5h || {};
    const today = globalUsage.today || {};

    if (!opts.today) {
      lines.push(
        `   近 5 小时滚动窗口: 总计 ${c.bold(c.cyan(formatTokens(getBucketTotal(r5h))))} ` +
          `${c.dim(`(输入 ${formatTokens(r5h.inputTokens || 0)} · 缓存 ${formatTokens(r5h.cacheReadTokens || 0)} · 输出 ${formatTokens(r5h.outputTokens || 0)} · ${r5h.sessions ?? r5h.sessionCount ?? 0} 会话)`)}`
      );
    }

    lines.push(
      `   今日累计消耗     : 总计 ${c.bold(c.green(formatTokens(getBucketTotal(today))))} ` +
        `${c.dim(`(输入 ${formatTokens(today.inputTokens || 0)} · 缓存 ${formatTokens(today.cacheReadTokens || 0)} · 输出 ${formatTokens(today.outputTokens || 0)} · ${today.sessions ?? today.sessionCount ?? 0} 会话)`)}`
    );

    // Surfaces
    const surfaces = globalUsage.surfaces;
    if (surfaces && typeof surfaces === 'object') {
      const surfaceNames = {
        desktop: 'Desktop (antigravity)',
        cli: 'CLI (antigravity-cli)',
        ide: 'IDE (antigravity-ide)',
      };
      const surfaceList = Array.isArray(surfaces)
        ? surfaces
        : Object.entries(surfaces).map(([name, val]) => ({ name, ...(val || {}) }));
      if (surfaceList.length > 0) {
        const parts = surfaceList.map((s) => {
          const rawName = s.surface || s.name || 'unknown';
          const name = surfaceNames[rawName] || rawName;
          const tot = getBucketTotal(s);
          return `${name}: ${formatTokens(tot)} (${s.sessions ?? 0})`;
        });
        lines.push(`   跨端分布         : ${c.dim(parts.join('  |  '))}`);
      }
    }

    // 7-day bars
    if (!opts.today && Array.isArray(globalUsage.daily7d) && globalUsage.daily7d.length > 0) {
      const maxDay = Math.max(1, ...globalUsage.daily7d.map((d) => getBucketTotal(d)));
      lines.push(`   ${c.dim('近 7 天趋势:')}`);
      for (const d of globalUsage.daily7d) {
        const tot = getBucketTotal(d);
        const pct = (tot / maxDay) * 100;
        const dayLabel = String(d.date || d.day || '').padEnd(10);
        lines.push(
          `     ${dayLabel} [${renderBar(pct, 20, c.cyan, c.dim)}] ${formatTokens(tot).padStart(7)} ${c.dim(`(${d.sessions ?? d.sessionCount ?? 0} 会话)`)}`
        );
      }
    }

    // Top models
    if (Array.isArray(globalUsage.byModel) && globalUsage.byModel.length > 0) {
      lines.push(`   ${c.dim('模型消耗排行:')}`);
      for (const m of globalUsage.byModel.slice(0, 5)) {
        const label = String(m.label || m.modelId || 'unknown').slice(0, 26).padEnd(26);
        lines.push(
          `     ${label} ${c.bold(formatTokens(getBucketTotal(m)).padStart(7))} ${c.dim(`(输出 ${formatTokens(m.outputTokens || 0)})`)}`
        );
      }
    }
  }

  lines.push(c.dim('─'.repeat(72)));
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const appDataDirs = getDefaultAppDataDirs(process.env);

  let userStatus = null;
  let quotaSummary = null;
  if (process.env.ANTIGRAVITY_LS_ADDRESS) {
    const lsOpts = {
      lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
      timeoutMs: 2500,
    };
    try {
      [userStatus, quotaSummary] = await Promise.all([
        fetchUserStatus(lsOpts).catch(() => null),
        fetchUserQuotaSummary(lsOpts).catch(() => null),
      ]);
    } catch {
      userStatus = null;
      quotaSummary = null;
    }
  }

  const quotaInfo = extractUserStatusInfo(userStatus, quotaSummary);

  let globalUsage = null;
  try {
    globalUsage = scanGlobalUsage({
      appDataDirs,
      userStatusModels: quotaInfo.clientModelConfigs,
    });
  } catch {
    globalUsage = null;
  }

  let sessionMetrics = null;
  const targetSessionId = opts.session || pickLatestSessionId(globalUsage);
  if (targetSessionId) {
    try {
      sessionMetrics = analyzeConversation(targetSessionId, {
        appDataDirs,
        userStatusModels: quotaInfo.clientModelConfigs,
      });
    } catch {
      sessionMetrics = null;
    }
  }

  if (opts.json) {
    const mode = opts.session
      ? 'session'
      : opts.today
        ? 'today'
        : opts.blocks
          ? 'blocks'
          : 'all';

    const payload = {
      generatedAt: new Date().toISOString(),
      mode,
      quota: {
        available: quotaInfo.available,
        tier: quotaInfo.tier,
        groups: quotaInfo.groups,
        pools: quotaInfo.pools,
      },
      session: sessionMetrics,
      global: globalUsage,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  printPretty({ opts, quotaInfo, sessionMetrics, globalUsage });
}

main().catch((err) => {
  process.stderr.write(`AGY Pulse CLI error: ${err?.message || String(err)}\n`);
  process.exit(1);
});
