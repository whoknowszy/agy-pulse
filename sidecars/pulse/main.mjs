/**
 * AGY Pulse Sidecar Backend
 * Serves the native Antigravity Aux Pane Web UI and real-time telemetry APIs.
 */

import { SidecarApp, Response } from 'sidecar_sdk';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  analyzeConversation,
  getDefaultAppDataDirs,
  TranscriptTailer,
} from '../../src/analyzer.mjs';
import {
  fetchUserQuotaSummary,
  fetchUserStatus,
  QuotaTracker,
} from '../../src/quota_tracker.mjs';
import { scanGlobalUsage } from '../../src/global_scanner.mjs';
import { extractClientModelConfigs, getModelSpec } from '../../src/models.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', '..');

const app = new SidecarApp();

const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const APP_DATA_DIRS = getDefaultAppDataDirs(process.env);
const DATA_DIR = join(
  process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR ||
    APP_DATA_DIRS[0] ||
    join(homedir(), '.gemini', 'antigravity'),
  'agy-pulse',
);

const tailer = new TranscriptTailer();
const quotaTracker = new QuotaTracker({ dataDir: DATA_DIR });

// ---------------------------------------------------------------------------
// Static & asset routes
// ---------------------------------------------------------------------------

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api(
  '/styles.css',
  () =>
    new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
      contentType: 'text/css; charset=utf-8',
      headers: { 'Cache-Control': 'no-cache' },
    }),
  'GET',
);

app.api(
  '/app.js',
  () =>
    new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
      contentType: 'application/javascript; charset=utf-8',
      headers: { 'Cache-Control': 'no-cache' },
    }),
  'GET',
);

function serveImageIfExists(absPath) {
  try {
    if (!existsSync(absPath)) {
      return new Response('not found', { status: 404, contentType: 'text/plain' });
    }
    return new Response(readFileSync(absPath), {
      contentType: 'image/png',
      headers: { 'Cache-Control': 'private, max-age=300' },
    });
  } catch {
    return new Response('not found', { status: 404, contentType: 'text/plain' });
  }
}

app.api('/assets/logo.png', () => serveImageIfExists(join(PLUGIN_ROOT, 'assets', 'logo.png')), 'GET');
app.api(
  '/assets/empty-pulse.png',
  () => serveImageIfExists(join(__dirname, 'assets', 'empty-pulse.png')),
  'GET',
);

// ---------------------------------------------------------------------------
// ConversationService RPC helpers (Connect HTTP+JSON)
// ---------------------------------------------------------------------------

async function callConversationService(method, body = {}, timeoutMs = 2000) {
  if (!LS_ADDRESS || !CSRF_TOKEN) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(
      `http://${LS_ADDRESS}/product.v1.ConversationService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': CSRF_TOKEN,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeConv(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw.conversation && typeof raw.conversation === 'object' ? raw.conversation : raw;
  const id = c.id || c.conversationId || '';
  if (!id) return null;
  const title = (c.annotations?.title || '').trim() || (c.state?.summary || '').trim() || '';
  return {
    id,
    title,
    summary: (c.state?.summary || '').trim(),
    runState: c.state?.runState || 'RUN_STATE_IDLE',
    updateTime: c.state?.updateTime || null,
    createTime: c.metadata?.createTime || null,
    parentConversationId: c.metadata?.parentConversationId || '',
    rootConversationId: c.metadata?.rootConversationId || '',
  };
}

async function getConversationMeta(convId) {
  if (!convId) return null;
  const raw = await callConversationService('GetConversation', { conversationId: convId });
  return normalizeConv(raw);
}

async function listChildConversations(convId) {
  if (!convId) return [];
  const raw = await callConversationService('ListConversations', {
    parentConversationId: convId,
    pageSize: 50,
    includeArchived: true,
  });
  const list = Array.isArray(raw?.conversations) ? raw.conversations : [];
  return list.map(normalizeConv).filter(Boolean);
}

let titlesCache = { ts: 0, map: {} };
let titlesInFlight = null;
const TITLES_TTL_MS = 15000;

async function getConversationTitlesCached(force = false) {
  const now = Date.now();
  if (!force && now - titlesCache.ts < TITLES_TTL_MS && Object.keys(titlesCache.map).length > 0) {
    return titlesCache.map;
  }
  if (titlesInFlight) return titlesInFlight;
  titlesInFlight = (async () => {
    try {
      const raw = await callConversationService('ListConversations', {
        pageSize: 100,
        includeArchived: false,
      });
      const list = Array.isArray(raw?.conversations) ? raw.conversations : [];
      const map = {};
      for (const item of list) {
        const norm = normalizeConv(item);
        if (norm && norm.id && norm.title) {
          map[norm.id] = norm.title;
        }
      }
      titlesCache = { ts: Date.now(), map };
      return map;
    } catch {
      return titlesCache.map;
    } finally {
      titlesInFlight = null;
    }
  })();
  return titlesInFlight;
}

// ---------------------------------------------------------------------------
// Throttled GetUserStatus + RetrieveUserQuotaSummary (at most once every 3s)
// ---------------------------------------------------------------------------

let quotaInputsCache = { ts: 0, userStatus: null, quotaSummary: null };
let quotaInputsInFlight = null;
const USER_STATUS_TTL_MS = 3000;

async function getQuotaInputsThrottled(force = false) {
  const now = Date.now();
  if (!force && quotaInputsCache.ts > 0 && now - quotaInputsCache.ts < USER_STATUS_TTL_MS) {
    return quotaInputsCache;
  }
  if (quotaInputsInFlight) return quotaInputsInFlight;
  quotaInputsInFlight = (async () => {
    try {
      const [userStatus, quotaSummary] = await Promise.all([
        fetchUserStatus({
          lsAddress: LS_ADDRESS,
          csrfToken: CSRF_TOKEN,
          timeoutMs: 2500,
        }),
        fetchUserQuotaSummary({
          lsAddress: LS_ADDRESS,
          csrfToken: CSRF_TOKEN,
          timeoutMs: 2500,
        }),
      ]);
      quotaInputsCache = {
        ts: Date.now(),
        userStatus: userStatus ?? quotaInputsCache.userStatus,
        quotaSummary: quotaSummary ?? quotaInputsCache.quotaSummary,
      };
      return quotaInputsCache;
    } catch {
      return quotaInputsCache;
    } finally {
      quotaInputsInFlight = null;
    }
  })();
  return quotaInputsInFlight;
}

function extractUserStatusModels(userStatus) {
  return extractClientModelConfigs(userStatus);
}

// ---------------------------------------------------------------------------
// Stable ETag helper (ignores volatile wall-clock fields)
// ---------------------------------------------------------------------------

function stripVolatileBucket(b) {
  if (!b || typeof b !== 'object') return b;
  const { resetInSeconds, windowElapsedSeconds, windowElapsedPercent, ...rest } = b;
  return rest;
}

function stripVolatileGroup(g) {
  if (!g || typeof g !== 'object') return g;
  return {
    ...g,
    fiveHour: stripVolatileBucket(g.fiveHour),
    weekly: stripVolatileBucket(g.weekly),
    buckets: Array.isArray(g.buckets) ? g.buckets.map(stripVolatileBucket) : g.buckets,
  };
}

function stripVolatileQuota(quota) {
  if (!quota || typeof quota !== 'object') return null;
  const { fetchedAt, ...rest } = quota;
  const pools = Array.isArray(rest.pools)
    ? rest.pools.map((p) => {
        const clean = stripVolatileBucket(p);
        if (clean && typeof clean === 'object') {
          if (clean.fiveHour) clean.fiveHour = stripVolatileBucket(clean.fiveHour);
          if (clean.weekly) clean.weekly = stripVolatileBucket(clean.weekly);
        }
        return clean;
      })
    : rest.pools;
  const groups = Array.isArray(rest.groups)
    ? rest.groups.map(stripVolatileGroup)
    : rest.groups;
  const activeGroup = stripVolatileGroup(rest.activeGroup);
  return { ...rest, pools, groups, activeGroup };
}

function makeEtag(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 32);
}

function sumTotals(a, b) {
  const inputTokens = (a?.inputTokens || 0) + (b?.inputTokens || 0);
  const cacheReadTokens = (a?.cacheReadTokens || 0) + (b?.cacheReadTokens || 0);
  const outputTokens = (a?.outputTokens || 0) + (b?.outputTokens || 0);
  const totalPromptTokens = inputTokens + cacheReadTokens;
  const grandTotalTokens = totalPromptTokens + outputTokens;
  const cacheHitRate =
    totalPromptTokens > 0
      ? Number(((cacheReadTokens / totalPromptTokens) * 100).toFixed(1))
      : 0;
  return {
    turnCount: (a?.turnCount || 0) + (b?.turnCount || 0),
    stepCount: (a?.stepCount || 0) + (b?.stepCount || 0),
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalPromptTokens,
    grandTotalTokens,
    cacheHitRate,
  };
}

// ---------------------------------------------------------------------------
// Cached Global Scanner (5s TTL, shared by /api/session and /api/global)
// ---------------------------------------------------------------------------

const globalFileCache = new Map();
let globalResultCache = { ts: 0, data: null };
const GLOBAL_TTL_MS = 5000;

function getGlobalUsageCached({ userStatusModels = [], conversationTitles = {}, force = false } = {}) {
  const now = Date.now();
  if (!force && globalResultCache.data && now - globalResultCache.ts < GLOBAL_TTL_MS) {
    return globalResultCache.data;
  }
  try {
    const scanned = scanGlobalUsage({
      appDataDirs: APP_DATA_DIRS,
      userStatusModels,
      conversationTitles,
      cache: globalFileCache,
    });
    globalResultCache = { ts: Date.now(), data: scanned };
    return scanned;
  } catch (err) {
    return globalResultCache.data || { error: String(err?.message || err) };
  }
}

function buildRolling5hSummary(globalData) {
  const r5 = globalData?.rolling5h;
  if (!r5 || typeof r5 !== 'object') return null;
  return {
    inputTokens: r5.inputTokens || 0,
    cacheReadTokens: r5.cacheReadTokens || 0,
    outputTokens: r5.outputTokens || 0,
    totalPromptTokens: r5.totalPromptTokens || 0,
    totalTokens: r5.grandTotalTokens || 0,
    grandTotalTokens: r5.grandTotalTokens || 0,
    sessionCount: r5.sessions || 0,
    turnCount: r5.turns || 0,
    cacheHitRate: r5.cacheHitRate || 0,
    byFamily: r5.byFamily || {},
  };
}

// ---------------------------------------------------------------------------
// GET /api/session
// ---------------------------------------------------------------------------

app.api(
  '/api/session',
  async (data) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const force = data.force === '1' || data.force === 'true';

    const [meta, childConvs, quotaInputs] = await Promise.all([
      conv ? getConversationMeta(conv) : Promise.resolve(null),
      conv ? listChildConversations(conv) : Promise.resolve([]),
      getQuotaInputsThrottled(force),
    ]);

    const { userStatus, quotaSummary } = quotaInputs;
    const userStatusModels = extractUserStatusModels(userStatus);

    let session = null;
    if (conv) {
      try {
        session = analyzeConversation(conv, {
          appDataDirs: APP_DATA_DIRS,
          tailer,
          userStatusModels,
        });
      } catch (err) {
        session = { error: String(err?.message || err) };
      }
    }

    // Analyze child subagent conversations and aggregate rollup
    const subagents = [];
    let subTotals = {
      turnCount: 0,
      stepCount: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalPromptTokens: 0,
      grandTotalTokens: 0,
      cacheHitRate: 0,
    };
    let runningSubagents = 0;

    for (const child of childConvs) {
      if (child.runState === 'RUN_STATE_RUNNING') runningSubagents += 1;
      let childMetrics = null;
      try {
        childMetrics = analyzeConversation(child.id, {
          appDataDirs: APP_DATA_DIRS,
          tailer,
          userStatusModels,
        });
      } catch {
        childMetrics = null;
      }
      if (childMetrics?.totals) {
        subTotals = sumTotals(subTotals, childMetrics.totals);
      }
      subagents.push({
        id: child.id,
        title: child.title || child.id.slice(0, 12),
        runState: child.runState || 'RUN_STATE_IDLE',
        updateTime: child.updateTime || null,
        activeModel: childMetrics?.activeModel || null,
        currentContext: childMetrics?.currentContext || null,
        totals: childMetrics?.totals || null,
        health: childMetrics?.currentContext?.health || childMetrics?.health || 'healthy',
      });
    }

    const mainTotals = session?.totals || {
      turnCount: 0,
      stepCount: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalPromptTokens: 0,
      grandTotalTokens: 0,
      cacheHitRate: 0,
    };

    const rollup = {
      mainTotals,
      subagentCount: subagents.length,
      runningSubagents,
      subagentTotals: subTotals,
      combinedTotals: sumTotals(mainTotals, subTotals),
    };

    const activeModelId =
      session?.activeModel?.modelId ||
      session?.currentContext?.modelId ||
      '';

    let quota = null;
    try {
      quota = quotaTracker.recordAndSummarize({
        userStatus,
        quotaSummary,
        activeConversationId: conv,
        activeModelId,
      });
    } catch {
      quota = { available: false, groups: [], pools: [], history: [] };
    }

    // Ensure fallback activeModel spec exists if session returned raw modelId
    if (session && !session.activeModel && activeModelId) {
      session.activeModel = getModelSpec(activeModelId, userStatusModels);
    }

    const globalSnap = getGlobalUsageCached({ userStatusModels, force: false });
    const rolling5h = buildRolling5hSummary(globalSnap);

    const etag = makeEtag({
      conversationId: conv || null,
      meta,
      session,
      subagents,
      rollup,
      quota: stripVolatileQuota(quota),
      rolling5h,
    });

    if (data.etag && data.etag === etag) {
      return { conversationId: conv || null, unchanged: true, etag };
    }

    return {
      conversationId: conv || null,
      meta,
      session,
      subagents,
      rollup,
      quota,
      rolling5h,
      etag,
      serverTime: Date.now(),
    };
  },
  'GET',
);

// ---------------------------------------------------------------------------
// GET /api/global (cached 5s)
// ---------------------------------------------------------------------------

app.api(
  '/api/global',
  async (data) => {
    const force = data.force === '1' || data.force === 'true';
    const conv = String(data.conversationId || app.config.conversationId || '').trim();

    const [quotaInputs, conversationTitles] = await Promise.all([
      getQuotaInputsThrottled(force),
      getConversationTitlesCached(force),
    ]);
    const { userStatus, quotaSummary } = quotaInputs;
    const userStatusModels = extractUserStatusModels(userStatus);

    const globalData = getGlobalUsageCached({
      userStatusModels,
      conversationTitles,
      force,
    });

    let quota = null;
    try {
      quota = quotaTracker.recordAndSummarize({
        userStatus,
        quotaSummary,
        activeConversationId: conv,
        activeModelId: '',
      });
    } catch {
      quota = { available: false, groups: [], pools: [], history: [] };
    }

    const stableGlobal =
      globalData && typeof globalData === 'object'
        ? (({ scannedAt, ...rest }) => rest)(globalData)
        : globalData;

    const etag = makeEtag({
      global: stableGlobal,
      quota: stripVolatileQuota(quota),
    });

    if (data.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      global: globalData,
      quota,
      etag,
      serverTime: Date.now(),
    };
  },
  'GET',
);

app.run();
