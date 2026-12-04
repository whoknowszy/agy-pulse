/**
 * Antigravity subscription quota fetcher (GetUserStatus + RetrieveUserQuotaSummary),
 * high-precision per-bucket delta tracker, burn-rate forecaster, and JSONL history store.
 * Zero external dependencies — Node 22+ ESM.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildQuotaGroups,
  extractClientModelConfigs,
  fractionToPercent,
  groupQuotaPools,
  inferModelFamily,
} from './models.mjs';

const DEDUPE_WINDOW_MS = 60_000;
const PRUNE_THRESHOLD_LINES = 5000;
const PRUNE_KEEP_LINES = 2000;
const RESET_FRACTION_JUMP = 0.02;
const RESET_TIME_ADVANCE_MS = 60_000;
const MIN_BURN_RATE_SPAN_MS = 60_000;
const HISTORY_SUMMARY_LIMIT = 180;

/**
 * Internal helper to POST to a local Antigravity LanguageServerService JSON RPC endpoint.
 * @param {string} method
 * @param {{ lsAddress?: string, csrfToken?: string, timeoutMs?: number }} [options]
 * @returns {Promise<object | null>}
 */
async function postLanguageServerJson(method, { lsAddress, csrfToken, timeoutMs = 2500 } = {}) {
  if (!lsAddress || !csrfToken) return null;

  const base = String(lsAddress).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const url = `http://${base}/exa.language_server_pb.LanguageServerService/${method}`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': String(csrfToken),
      },
      body: '{}',
      signal: AbortSignal.timeout(Math.max(100, Number(timeoutMs) || 2500)),
    });

    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * Fetch live user subscription & per-model quota status from the local Antigravity Language Server.
 * Returns parsed JSON object on success, or `null` gracefully on any error.
 *
 * @param {{ lsAddress?: string, csrfToken?: string, timeoutMs?: number }} [options]
 * @returns {Promise<object | null>}
 */
export async function fetchUserStatus({ lsAddress, csrfToken, timeoutMs = 2500 } = {}) {
  return postLanguageServerJson('GetUserStatus', { lsAddress, csrfToken, timeoutMs });
}

/**
 * Fetch live dual-window (5-hour + weekly) grouped quota summary from the local Antigravity Language Server.
 * Returns parsed JSON object on success, or `null` gracefully on any error.
 *
 * @param {{ lsAddress?: string, csrfToken?: string, timeoutMs?: number }} [options]
 * @returns {Promise<object | null>}
 */
export async function fetchUserQuotaSummary({ lsAddress, csrfToken, timeoutMs = 2500 } = {}) {
  return postLanguageServerJson('RetrieveUserQuotaSummary', { lsAddress, csrfToken, timeoutMs });
}

/**
 * Round a percent delta to 5 decimal places (7 decimal places of remainingFraction),
 * avoiding `-0` artifacts.
 * @param {number} value
 * @returns {number}
 */
function roundPercentDelta(value) {
  const rounded = Number(value.toFixed(5));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Detect whether transition from `prevPool` to `curPool` is a quota window reset.
 * @param {{ remainingFraction: number, resetTime: string | null }} prevPool
 * @param {{ remainingFraction: number, resetTime: string | null }} curPool
 * @returns {boolean}
 */
function isPoolResetTransition(prevPool, curPool) {
  if (!prevPool || !curPool) return false;
  if (curPool.remainingFraction - prevPool.remainingFraction >= RESET_FRACTION_JUMP) {
    return true;
  }
  if (prevPool.resetTime && curPool.resetTime && prevPool.resetTime !== curPool.resetTime) {
    const prevMs = Date.parse(prevPool.resetTime);
    const curMs = Date.parse(curPool.resetTime);
    if (Number.isFinite(prevMs) && Number.isFinite(curMs) && curMs - prevMs > RESET_TIME_ADVANCE_MS) {
      return true;
    }
  }
  return false;
}

/**
 * Persistent quota snapshot tracker & burn-rate analyzer supporting both
 * `RetrieveUserQuotaSummary` dual buckets (5h + weekly) and `GetUserStatus` fallback.
 */
export class QuotaTracker {
  /**
   * @param {{ dataDir?: string }} [options]
   */
  constructor({ dataDir } = {}) {
    this.dataDir = path.resolve(dataDir || path.join(os.tmpdir(), 'agy-pulse'));
    this.historyPath = path.join(this.dataDir, 'quota_history.jsonl');
    /** @type {Array<{ ts: number, at: string, conversationId: string | null, modelId: string | null, pools: Record<string, { remainingFraction: number, resetTime: string | null }> }>} */
    this.entries = [];
    this._loaded = false;
    this._loadHistory();
  }

  _loadHistory() {
    this._loaded = true;
    this.entries = [];
    try {
      if (!fs.existsSync(this.historyPath)) return;
      const content = fs.readFileSync(this.historyPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed.ts === 'number' && parsed.pools && typeof parsed.pools === 'object') {
            this.entries.push(parsed);
          }
        } catch {
          // Skip corrupt line
        }
      }
    } catch {
      // Ignore unreadable history
    }
  }

  _shouldDeduplicate(snapshot) {
    if (this.entries.length === 0) return false;
    const prev = this.entries[this.entries.length - 1];
    if (snapshot.ts - prev.ts >= DEDUPE_WINDOW_MS) return false;
    if (snapshot.ts < prev.ts) return false;

    const prevKeys = Object.keys(prev.pools || {});
    const curKeys = Object.keys(snapshot.pools || {});
    if (prevKeys.length !== curKeys.length) return false;

    for (const key of curKeys) {
      const a = prev.pools[key];
      const b = snapshot.pools[key];
      if (!a || !b) return false;
      if (a.resetTime !== b.resetTime) return false;
      if (Math.abs(a.remainingFraction - b.remainingFraction) > 1e-9) return false;
    }

    return true;
  }

  _persistSnapshot(snapshot) {
    if (Object.keys(snapshot.pools).length === 0) return;
    if (this._shouldDeduplicate(snapshot)) return;

    this.entries.push(snapshot);

    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (this.entries.length > PRUNE_THRESHOLD_LINES) {
        this.entries = this.entries.slice(-PRUNE_KEEP_LINES);
        const tmpPath = `${this.historyPath}.${process.pid}.tmp`;
        const payload = this.entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
        fs.writeFileSync(tmpPath, payload, 'utf8');
        fs.renameSync(tmpPath, this.historyPath);
      } else {
        fs.appendFileSync(this.historyPath, JSON.stringify(snapshot) + '\n', 'utf8');
      }
    } catch {
      // Keep in-memory history even if disk write fails
    }
  }

  /**
   * Compute delta, burn rate, forecast, and reset telemetry for one bucket/pool key.
   * @param {object} bucket
   * @param {string} historyKey
   * @param {string | null} activeConversationId
   * @returns {object}
   */
  _computeBucketTelemetry(bucket, historyKey, activeConversationId) {
    const bucketEntries = [];
    for (const entry of this.entries) {
      const p = entry.pools?.[historyKey];
      if (p && typeof p.remainingFraction === 'number') {
        bucketEntries.push({
          ts: entry.ts,
          conversationId: entry.conversationId || null,
          remainingFraction: p.remainingFraction,
          resetTime: p.resetTime || null,
        });
      }
    }

    // Locate latest reset window start and count resets
    let windowStartIdx = 0;
    let resetCount = 0;
    let latestTransitionWasReset = false;

    for (let i = 1; i < bucketEntries.length; i++) {
      const isReset = isPoolResetTransition(bucketEntries[i - 1], bucketEntries[i]);
      if (isReset) {
        windowStartIdx = i;
        resetCount += 1;
      }
      if (i === bucketEntries.length - 1) {
        latestTransitionWasReset = isReset;
      }
    }

    const windowEntries = bucketEntries.slice(windowStartIdx);

    // 1. lastStepDeltaPercent: latest negative change on this bucket in active reset window
    let lastStepDeltaPercent = 0;
    for (let i = windowEntries.length - 1; i >= 1; i--) {
      const diffPct = (windowEntries[i].remainingFraction - windowEntries[i - 1].remainingFraction) * 100;
      if (diffPct < -1e-7) {
        lastStepDeltaPercent = roundPercentDelta(diffPct);
        break;
      }
    }

    // 2. sessionDeltaPercent: sum of negative deltas observed while conversationId === activeConversationId
    let sessionDeltaAccum = 0;
    if (activeConversationId) {
      for (let i = 1; i < windowEntries.length; i++) {
        if (windowEntries[i].conversationId !== activeConversationId) continue;
        const diffPct = (windowEntries[i].remainingFraction - windowEntries[i - 1].remainingFraction) * 100;
        if (diffPct < -1e-7) {
          sessionDeltaAccum += diffPct;
        }
      }
    }
    const sessionDeltaPercent = roundPercentDelta(sessionDeltaAccum);

    // 3. burnRatePerHourPercent: slope over active cycle snapshots >= 1 min apart
    let burnRatePerHourPercent = null;
    if (windowEntries.length >= 2) {
      const first = windowEntries[0];
      const last = windowEntries[windowEntries.length - 1];
      const elapsedMs = last.ts - first.ts;
      if (elapsedMs >= MIN_BURN_RATE_SPAN_MS) {
        const consumedPct = Math.max(0, (first.remainingFraction - last.remainingFraction) * 100);
        const hours = elapsedMs / 3_600_000;
        burnRatePerHourPercent = Number((consumedPct / hours).toFixed(3));
      }
    }

    // 4. forecastAtResetPercent, willExhaustBeforeReset, estimatedRunwayMinutes
    let forecastAtResetPercent = null;
    let willExhaustBeforeReset = false;
    let estimatedRunwayMinutes = null;

    if (burnRatePerHourPercent !== null) {
      if (burnRatePerHourPercent > 0) {
        estimatedRunwayMinutes = Math.round((bucket.remainingPercent / burnRatePerHourPercent) * 60);
      }
      if (typeof bucket.resetInSeconds === 'number' && Number.isFinite(bucket.resetInSeconds)) {
        const hoursToReset = bucket.resetInSeconds / 3600;
        const projected = bucket.remainingPercent - burnRatePerHourPercent * hoursToReset;
        forecastAtResetPercent = Number(Math.max(0, Math.min(100, projected)).toFixed(2));
        willExhaustBeforeReset = burnRatePerHourPercent > 0 && projected <= 0;
      }
    }

    return {
      ...bucket,
      lastStepDeltaPercent,
      sessionDeltaPercent,
      burnRatePerHourPercent,
      forecastAtResetPercent,
      willExhaustBeforeReset,
      estimatedRunwayMinutes,
      resetDetected: latestTransitionWasReset,
      resetCount,
    };
  }

  _buildHistorySummary() {
    const slice = this.entries.slice(-HISTORY_SUMMARY_LIMIT);
    return slice.map((entry, idx) => {
      const prev = idx > 0 ? slice[idx - 1] : null;
      let isReset = false;
      const pools = {};
      for (const [poolId, p] of Object.entries(entry.pools || {})) {
        if (prev?.pools?.[poolId] && isPoolResetTransition(prev.pools[poolId], p)) {
          isReset = true;
        }
        pools[poolId] = {
          remainingFraction: p.remainingFraction,
          remainingPercent: fractionToPercent(p.remainingFraction),
          resetTime: p.resetTime || null,
        };
      }
      return {
        ts: entry.ts,
        at: entry.at,
        conversationId: entry.conversationId || null,
        isReset,
        pools,
      };
    });
  }

  /**
   * Record a GetUserStatus + RetrieveUserQuotaSummary snapshot (with dedupe & pruning)
   * and return enriched dual-window (`fiveHour` + `weekly`) quota telemetry.
   *
   * @param {{
   *   userStatus?: object | null,
   *   quotaSummary?: object | null,
   *   activeConversationId?: string | null,
   *   activeModelId?: string | null,
   *   nowMs?: number
   * }} [options]
   * @returns {{
   *   available: boolean,
   *   fetchedAt: string,
   *   tier: object | null,
   *   credits: object | null,
   *   activePoolId: string | null,
   *   activeGroupId: string | null,
   *   activeGroup: object | null,
   *   groups: Array<object>,
   *   pools: Array<object>,
   *   summaryDescription: string | null,
   *   history: Array<object>
   * }}
   */
  recordAndSummarize({
    userStatus = null,
    quotaSummary = null,
    activeConversationId = null,
    activeModelId = null,
    nowMs = Date.now(),
  } = {}) {
    const fetchedAt = new Date(nowMs).toISOString();

    const hasUserStatus = Boolean(userStatus && typeof userStatus === 'object');
    const summaryGroups = quotaSummary?.response?.groups || quotaSummary?.groups || null;
    const hasQuotaSummary = Boolean(Array.isArray(summaryGroups) && summaryGroups.length > 0);
    const summaryDescription =
      typeof quotaSummary?.response?.description === 'string'
        ? quotaSummary.response.description
        : typeof quotaSummary?.description === 'string'
          ? quotaSummary.description
          : null;

    if (!hasUserStatus && !hasQuotaSummary) {
      return {
        available: false,
        fetchedAt,
        tier: null,
        credits: null,
        activePoolId: null,
        activeGroupId: null,
        activeGroup: null,
        groups: [],
        pools: [],
        summaryDescription: null,
        history: this._buildHistorySummary(),
      };
    }

    const us = hasUserStatus ? (userStatus.userStatus || userStatus) : {};
    const planStatus = us.planStatus || {};
    const planInfo = planStatus.planInfo || {};
    const userTier = us.userTier || {};

    const tier = hasUserStatus
      ? {
          id: userTier.id || null,
          name: userTier.name || planInfo.planName || null,
          description: userTier.description || null,
          teamsTier: planInfo.teamsTier || null,
        }
      : null;

    const credits = hasUserStatus
      ? {
          availablePromptCredits:
            typeof planStatus.availablePromptCredits === 'number' ? planStatus.availablePromptCredits : null,
          availableFlowCredits:
            typeof planStatus.availableFlowCredits === 'number' ? planStatus.availableFlowCredits : null,
          monthlyPromptCredits:
            typeof planInfo.monthlyPromptCredits === 'number' ? planInfo.monthlyPromptCredits : null,
          monthlyFlowCredits:
            typeof planInfo.monthlyFlowCredits === 'number' ? planInfo.monthlyFlowCredits : null,
        }
      : null;

    const clientModelConfigs = extractClientModelConfigs(us);
    const rawGroups = buildQuotaGroups(hasQuotaSummary ? quotaSummary : null, clientModelConfigs, nowMs);
    const basePools = groupQuotaPools(clientModelConfigs, nowMs);

    // Build snapshot map for quota_history.jsonl
    // When RetrieveUserQuotaSummary is available, key by bucketId (e.g. gemini-5h, gemini-weekly, 3p-5h, 3p-weekly).
    // Otherwise (fallback), key by basePool.poolId (e.g. gemini, claude) for 100% backwards compatibility.
    const snapshotPools = {};
    if (hasQuotaSummary) {
      for (const g of rawGroups) {
        for (const b of g.buckets || []) {
          if (!b?.bucketId) continue;
          snapshotPools[b.bucketId] = {
            remainingFraction: b.remainingFraction,
            resetTime: b.resetTime,
          };
        }
      }
    } else {
      for (const p of basePools) {
        snapshotPools[p.poolId] = {
          remainingFraction: p.remainingFraction,
          resetTime: p.resetTime,
        };
      }
    }

    this._persistSnapshot({
      ts: nowMs,
      at: fetchedAt,
      conversationId: activeConversationId || null,
      modelId: activeModelId || null,
      pools: snapshotPools,
    });

    // Enrich groups with per-bucket telemetry
    const enrichedGroups = rawGroups.map((g) => {
      const fiveHour = g.fiveHour
        ? this._computeBucketTelemetry(g.fiveHour, g.fiveHour.bucketId, activeConversationId)
        : null;
      const weekly = g.weekly
        ? this._computeBucketTelemetry(g.weekly, g.weekly.bucketId, activeConversationId)
        : null;
      const buckets = (g.buckets || []).map((b) => {
        if (fiveHour && b.bucketId === fiveHour.bucketId) return fiveHour;
        if (weekly && b.bucketId === weekly.bucketId) return weekly;
        return this._computeBucketTelemetry(b, b.bucketId, activeConversationId);
      });

      return {
        groupId: g.groupId,
        family: g.family,
        name: g.name,
        displayName: g.displayName,
        description: g.description,
        models: g.models,
        fiveHour,
        weekly,
        buckets,
        isActiveGroup: false,
      };
    });

    // Determine activeGroupId from activeModelId
    let activeGroupId = null;
    if (activeModelId) {
      const idLower = String(activeModelId).toLowerCase();
      const byExactModel = enrichedGroups.find((g) =>
        g.models.some((m) => m.modelId === activeModelId || m.modelId.toLowerCase() === idLower)
      );
      if (byExactModel) {
        activeGroupId = byExactModel.groupId;
      } else {
        const fam = inferModelFamily(activeModelId);
        const mappedFam = fam === 'openai' ? 'claude' : fam;
        const byFamily = enrichedGroups.find((g) => g.groupId === mappedFam || g.family === fam);
        if (byFamily) activeGroupId = byFamily.groupId;
      }
    }
    if (!activeGroupId && enrichedGroups.length > 0) {
      activeGroupId = enrichedGroups[0].groupId;
    }

    for (const g of enrichedGroups) {
      g.isActiveGroup = g.groupId === activeGroupId;
    }
    const activeGroup = enrichedGroups.find((g) => g.groupId === activeGroupId) || null;

    // Backwards-compatible pools[] array:
    // - If quotaSummary was provided, project each group's primary bucket (fiveHour || weekly) as a pool
    //   carrying poolId = group.groupId plus fiveHour/weekly references.
    // - If quotaSummary was absent, use basePools directly so legacy callers & tests stay identical.
    let pools;
    if (hasQuotaSummary) {
      pools = enrichedGroups
        .map((g) => {
          const primary = g.fiveHour || g.weekly;
          if (!primary) return null;
          return {
            poolId: g.groupId,
            name: g.name,
            family: g.family,
            models: g.models,
            ...primary,
            fiveHour: g.fiveHour,
            weekly: g.weekly,
          };
        })
        .filter(Boolean);
    } else {
      pools = basePools.map((p) => this._computeBucketTelemetry(p, p.poolId, activeConversationId));
    }

    let activePoolId = null;
    if (activeModelId) {
      const idLower = String(activeModelId).toLowerCase();
      const byExactModel = pools.find((p) =>
        p.models.some((m) => m.modelId === activeModelId || m.modelId.toLowerCase() === idLower)
      );
      if (byExactModel) {
        activePoolId = byExactModel.poolId;
      } else {
        const fam = inferModelFamily(activeModelId);
        const mappedFam = fam === 'openai' ? 'claude' : fam;
        const byFamily = pools.find((p) => p.poolId === mappedFam || p.family === fam);
        if (byFamily) activePoolId = byFamily.poolId;
      }
    }
    if (!activePoolId && pools.length > 0) {
      activePoolId = pools[0].poolId;
    }

    return {
      available: true,
      fetchedAt,
      tier,
      credits,
      activePoolId,
      activeGroupId,
      activeGroup,
      groups: enrichedGroups,
      pools,
      summaryDescription,
      history: this._buildHistorySummary(),
    };
  }
}
