#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TranscriptTailer,
  analyzeConversation,
  computeSessionMetrics,
} from '../src/analyzer.mjs';
import {
  buildQuotaGroups,
  extractClientModelConfigs,
  getModelSpec,
} from '../src/models.mjs';
import {
  fetchUserQuotaSummary,
  fetchUserStatus,
} from '../src/quota_tracker.mjs';

const STATE_FILE = path.join(
  process.env.PLUGIN_DATA || os.tmpdir(),
  'agy_pulse_alert_state.json'
);
const MAX_STATE_ENTRIES = 200;

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return { version: 1, conversations: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.conversations && typeof parsed.conversations === 'object') {
      return parsed;
    }
  } catch {
    // Ignore corrupted state and start fresh.
  }
  return { version: 1, conversations: {} };
}

function saveState(state) {
  try {
    const entries = Object.entries(state.conversations || {});
    if (entries.length > MAX_STATE_ENTRIES) {
      entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
      state.conversations = Object.fromEntries(entries.slice(0, MAX_STATE_ENTRIES));
    }
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmpPath = `${STATE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, STATE_FILE);
  } catch {
    // Never throw from state persistence.
  }
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return `${Math.round(num)}`;
}

function formatResetCountdown(resetTime, resetInSeconds, windowType = '5h') {
  let seconds = typeof resetInSeconds === 'number' ? resetInSeconds : null;
  let localTimeStr = '';
  if (resetTime) {
    const dt = new Date(resetTime);
    if (!Number.isNaN(dt.getTime())) {
      if (seconds === null) {
        seconds = Math.max(0, Math.round((dt.getTime() - Date.now()) / 1000));
      }
      const hhmm = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      if (windowType === 'weekly' || seconds >= 86400) {
        const mm = String(dt.getMonth() + 1).padStart(2, '0');
        const dd = String(dt.getDate()).padStart(2, '0');
        localTimeStr = `${mm}/${dd} ${hhmm}`;
      } else {
        localTimeStr = hhmm;
      }
    }
  }
  if (seconds === null) return localTimeStr || '待周期刷新';
  const days = Math.floor(seconds / 86400);
  const hrs = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const rel = days > 0 ? `${days}天 ${hrs}h` : hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
  return localTimeStr ? `${rel}（${localTimeStr} 重置）` : rel;
}

function findActiveGroup(groups, activeModelSpec) {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const modelId = (activeModelSpec?.modelId || '').toLowerCase();
  const poolKey = (activeModelSpec?.quotaPoolKey || '').toLowerCase();
  const family = (activeModelSpec?.family || '').toLowerCase();

  if (modelId) {
    const byModel = groups.find((g) =>
      Array.isArray(g.models) &&
      g.models.some((m) => String(m.modelId || m).toLowerCase() === modelId)
    );
    if (byModel) return byModel;
  }

  if (family) {
    const byFamily = groups.find(
      (g) =>
        String(g.family || '').toLowerCase() === family ||
        String(g.groupId || '').toLowerCase() === family
    );
    if (byFamily) return byFamily;
  }

  if (poolKey) {
    const byKey = groups.find(
      (g) =>
        String(g.groupId || '').toLowerCase() === poolKey ||
        String(g.name || '').toLowerCase().includes(poolKey)
    );
    if (byKey) return byKey;
  }

  if (groups.length === 1) return groups[0];
  return null;
}

async function run() {
  const rawInput = await readStdin();
  let payload = {};
  if (rawInput && rawInput.trim()) {
    try {
      payload = JSON.parse(rawInput);
    } catch {
      payload = {};
    }
  }

  const conversationId = payload.conversationId || '';
  const transcriptPath = payload.transcriptPath || '';
  const modelName = payload.modelName || '';

  // 1. Optionally fetch live subscription quota (5h + weekly, fast parallel timeout).
  let userStatus = null;
  let quotaSummary = null;
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (lsAddress) {
    const lsOpts = {
      lsAddress,
      csrfToken,
      timeoutMs: 800,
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

  const clientModelConfigs = extractClientModelConfigs(userStatus);

  // 2. Analyze current session transcript.
  let metrics = null;
  try {
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      metrics = analyzeConversation(conversationId, {
        transcriptPath,
        userStatusModels: clientModelConfigs,
      });
      if (!metrics) {
        const tailer = new TranscriptTailer();
        const steps = tailer.readSteps(transcriptPath);
        metrics = computeSessionMetrics(steps, {
          conversationId,
          transcriptPath,
          userStatusModels: clientModelConfigs,
        });
      }
    } else if (conversationId) {
      metrics = analyzeConversation(conversationId, {
        userStatusModels: clientModelConfigs,
      });
    }
  } catch {
    metrics = null;
  }

  const stateKey = conversationId || transcriptPath || 'default';
  const state = loadState();
  const prev = state.conversations[stateKey] || {
    contextRank: 0,
    quota_5h: { rank: 0, resetTime: null },
    quota_weekly: { rank: 0, resetTime: null },
    updatedAt: 0,
  };

  let nextContextRank = Number(prev.contextRank) || 0;
  // Backwards-compatible migration from legacy single quotaRank
  const nextQuotaState = {
    quota_5h: {
      rank: Number(prev.quota_5h?.rank ?? prev.quotaRank) || 0,
      resetTime: prev.quota_5h?.resetTime ?? prev.quotaResetTime ?? null,
    },
    quota_weekly: {
      rank: Number(prev.quota_weekly?.rank) || 0,
      resetTime: prev.quota_weekly?.resetTime ?? null,
    },
  };
  let stateChanged = false;
  const alerts = [];

  // 3. Context watermark check.
  const activeModel =
    metrics?.activeModel ||
    getModelSpec(modelName || 'auto', clientModelConfigs);
  const totalTokens = Number(metrics?.currentContext?.totalTokens) || 0;
  const contextWindow = Number(activeModel?.contextWindow) || 200_000;
  const sweetSpotTokens =
    Number(activeModel?.sweetSpotTokens) ||
    (contextWindow > 250_000 ? 200_000 : 150_000);
  const usagePercent =
    contextWindow > 0 ? (totalTokens / contextWindow) * 100 : 0;

  // Auto-reset if /compact dropped context below 60% / 150k.
  if (totalTokens > 0) {
    if (usagePercent < 60 && totalTokens < 150_000 && nextContextRank > 0) {
      nextContextRank = 0;
      stateChanged = true;
    } else if (usagePercent < 60 && nextContextRank >= 2) {
      nextContextRank = 1;
      stateChanged = true;
    }
  }

  let currentContextRank = 0;
  if (usagePercent >= 90) {
    currentContextRank = 3;
  } else if (usagePercent >= 75) {
    currentContextRank = 2;
  } else if (contextWindow > 250_000 && totalTokens >= sweetSpotTokens) {
    currentContextRank = 1;
  }

  if (currentContextRank > nextContextRank) {
    nextContextRank = currentContextRank;
    stateChanged = true;

    const topOffender = Array.isArray(metrics?.topOffenders) && metrics.topOffenders[0];
    const offenderNote = topOffender
      ? ` 最大占用源：\`${topOffender.toolName}\`（${formatTokens(topOffender.tokens)}${
          topOffender.filePath ? ` · \`${path.basename(topOffender.filePath)}\`` : ''
        }）。`
      : '';
    const modelLabel = activeModel?.label || activeModel?.modelId || '当前模型';
    const pctStr = usagePercent.toFixed(1);

    if (currentContextRank === 3) {
      alerts.push(
        `🔴 **AGY Pulse · 上下文临界预警（${pctStr}%）**\n` +
          `当前会话（${modelLabel}）上下文已达 **${formatTokens(totalTokens)} / ${formatTokens(contextWindow)}**。` +
          `${offenderNote}建议立即执行 \`/compact\` 释放上下文，避免响应退化或触发截断。`
      );
    } else if (currentContextRank === 2) {
      alerts.push(
        `🟠 **AGY Pulse · 上下文高水位提醒（${pctStr}%）**\n` +
          `当前会话（${modelLabel}）上下文已使用 **${formatTokens(totalTokens)} / ${formatTokens(contextWindow)}**。` +
          `${offenderNote}可在当前子任务完成后运行 \`/compact\` 或打开 AGY Pulse 侧栏排查占用。`
      );
    } else if (currentContextRank === 1) {
      alerts.push(
        `🟡 **AGY Pulse · 已越过 ${formatTokens(sweetSpotTokens)} 黄金注意力区**\n` +
          `当前会话（${modelLabel}）上下文为 **${formatTokens(totalTokens)} / ${formatTokens(contextWindow)}（${pctStr}%）**。` +
          `${offenderNote}继续推进前可考虑 \`/compact\` 以保持最高推理质量与缓存效率。`
      );
    }
  }

  // 4. Dual quota pool low watermark check (5 小时额度 & 每周额度 independently).
  const groups = buildQuotaGroups(quotaSummary, clientModelConfigs);
  const activeGroup = findActiveGroup(groups, activeModel);

  const checkBucket = (bucket, stateKeyName, windowTypeKey, defaultLabel) => {
    if (!bucket) return;
    const remainingPercent =
      typeof bucket.remainingPercent === 'number'
        ? bucket.remainingPercent
        : typeof bucket.remainingFraction === 'number'
          ? bucket.remainingFraction * 100
          : null;
    if (remainingPercent === null) return;

    const slot = nextQuotaState[stateKeyName];
    const bucketResetTime = bucket.resetTime || null;

    // Auto-reset when quota refreshes >50%.
    if (remainingPercent > 50 && slot.rank > 0) {
      slot.rank = 0;
      slot.resetTime = bucketResetTime;
      stateChanged = true;
    } else if (
      bucketResetTime &&
      slot.resetTime &&
      bucketResetTime !== slot.resetTime &&
      remainingPercent > 50
    ) {
      slot.rank = 0;
      slot.resetTime = bucketResetTime;
      stateChanged = true;
    }

    let currentRank = 0;
    if (remainingPercent <= 5) {
      currentRank = 2;
    } else if (remainingPercent <= 20) {
      currentRank = 1;
    }

    if (currentRank > slot.rank) {
      slot.rank = currentRank;
      slot.resetTime = bucketResetTime;
      stateChanged = true;

      const altGroup = groups.find((g) => {
        if (g.groupId === activeGroup.groupId) return false;
        const altBucket = windowTypeKey === 'weekly' ? g.weekly : g.fiveHour;
        if (!altBucket) return false;
        const altRem =
          typeof altBucket.remainingPercent === 'number'
            ? altBucket.remainingPercent
            : (altBucket.remainingFraction || 0) * 100;
        return altRem >= 35;
      });
      const altBucket = altGroup
        ? windowTypeKey === 'weekly'
          ? altGroup.weekly
          : altGroup.fiveHour
        : null;
      const altNote =
        altGroup && altBucket
          ? ` 另一模型组 **${altGroup.name}**（${defaultLabel}）仍余 ${(
              typeof altBucket.remainingPercent === 'number'
                ? altBucket.remainingPercent
                : (altBucket.remainingFraction || 0) * 100
            ).toFixed(1)}%，可按需切换。`
          : '';

      const windowLabel = defaultLabel;
      const usedPercent =
        typeof bucket.usedPercent === 'number'
          ? bucket.usedPercent
          : Math.max(0, Math.min(100, 100 - remainingPercent));
      const resetStr = formatResetCountdown(
        bucket.resetTime,
        bucket.resetInSeconds,
        windowTypeKey
      );
      const groupName = activeGroup.name || activeGroup.displayName || '当前模型组';

      if (currentRank === 2) {
        alerts.push(
          `🔴 **AGY Pulse · ${windowLabel}告急（${groupName} 已用 ${usedPercent.toFixed(1)}% · 仅剩 ${remainingPercent.toFixed(1)}%）**\n` +
            `当前${windowLabel}预计 **${resetStr}** 恢复。${altNote}`
        );
      } else if (currentRank === 1) {
        alerts.push(
          `🟠 **AGY Pulse · ${windowLabel}低水位（${groupName} 已用 ${usedPercent.toFixed(1)}% · 剩余 ${remainingPercent.toFixed(1)}%）**\n` +
            `当前${windowLabel}预计 **${resetStr}** 恢复，建议精简高消耗工具循环。${altNote}`
        );
      }
    }
  };

  if (activeGroup) {
    checkBucket(activeGroup.fiveHour, 'quota_5h', '5h', '5 小时额度');
    checkBucket(activeGroup.weekly, 'quota_weekly', 'weekly', '每周额度');
  }

  if (stateChanged) {
    state.conversations[stateKey] = {
      contextRank: nextContextRank,
      quota_5h: nextQuotaState.quota_5h,
      quota_weekly: nextQuotaState.quota_weekly,
      updatedAt: Date.now(),
    };
    saveState(state);
  }

  if (alerts.length > 0) {
    const response = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: alerts.join('\n\n'),
            },
          },
        },
      ],
    };
    process.stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  process.stdout.write('{}\n');
}

run()
  .then(() => {
    process.exit(0);
  })
  .catch(() => {
    process.stdout.write('{}\n');
    process.exit(0);
  });
