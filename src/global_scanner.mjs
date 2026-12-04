/**
 * Cross-surface global token usage scanner across antigravity, antigravity-cli,
 * and antigravity-ide brain directories with mtimeMs caching.
 * Zero external dependencies — Node 22+ ESM.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDefaultAppDataDirs, inferSurface } from './analyzer.mjs';
import { getModelSpec } from './models.mjs';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const defaultScanCache = new Map();

/**
 * Format a timestamp (ms) into local calendar date `YYYY-MM-DD`.
 * @param {number} ms
 * @returns {string}
 */
function toLocalDateKey(ms) {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Recursively discover `brain/<convId>/.system_generated/logs/transcript.jsonl`
 * (including nested `v1/<realm>/<actor>/<id>` layouts) up to depth 5.
 * @param {string} brainDir
 * @param {string} relPrefix
 * @param {number} depth
 * @param {Array<{ conversationId: string, filePath: string }>} out
 */
function collectTranscriptFiles(brainDir, relPrefix, depth, out) {
  if (depth > 5) return;
  const currentDir = relPrefix ? path.join(brainDir, relPrefix) : brainDir;

  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.startsWith('.')) continue;

    const relId = relPrefix ? `${relPrefix}/${name}` : name;
    const candidateDir = path.join(currentDir, name);
    const compactPath = path.join(candidateDir, '.system_generated', 'logs', 'transcript.jsonl');

    try {
      if (fs.existsSync(compactPath) && fs.statSync(compactPath).isFile()) {
        out.push({ conversationId: relId, filePath: compactPath });
        continue;
      }
    } catch {
      // ignore stat errors
    }

    // Descend only into versioned prefix trees (e.g., v1/<realm>/<actor>/<id>)
    if ((depth === 0 && /^v\d+$/.test(name)) || depth > 0) {
      collectTranscriptFiles(brainDir, relId, depth + 1, out);
    }
  }
}

/**
 * Fast-scan a single `transcript.jsonl` extracting only PLANNER_RESPONSE token records
 * and optional user-request fallback title.
 * @param {string} filePath
 * @param {string} conversationId
 * @param {string} surface
 * @returns {object}
 */
function parseTranscriptSummary(filePath, conversationId, surface) {
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {
      conversationId,
      surface,
      filePath,
      inferredTitle: null,
      turns: [],
      firstTs: null,
      lastTs: null,
    };
  }

  const turns = [];
  let inferredTitle = null;
  let firstTs = null;
  let lastTs = null;

  const lines = content.split('\n');
  for (const line of lines) {
    if (!line) continue;

    // Grab first USER_INPUT for fallback title if not yet inferred
    if (!inferredTitle && line.includes('"USER_INPUT"')) {
      try {
        const step = JSON.parse(line);
        if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
          const match = step.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
          const raw = (match ? match[1] : step.content).replace(/\s+/g, ' ').trim();
          if (raw) {
            inferredTitle = raw.length > 64 ? `${raw.slice(0, 61)}...` : raw;
          }
        }
      } catch {
        // ignore
      }
      continue;
    }

    // Skip bulky non-planner lines without JSON.parse overhead
    if (!line.includes('"PLANNER_RESPONSE"')) continue;

    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;

    const ts = step.created_at ? Date.parse(step.created_at) : NaN;
    const validTs = Number.isFinite(ts) ? ts : null;
    if (validTs !== null) {
      if (firstTs === null || validTs < firstTs) firstTs = validTs;
      if (lastTs === null || validTs > lastTs) lastTs = validTs;
    }

    turns.push({
      stepIndex: Number(step.step_index) || 0,
      ts: validTs,
      model: String(step.model || 'unknown'),
      inputTokens: Math.max(0, Number(step.input_tokens) || 0),
      cacheReadTokens: Math.max(0, Number(step.cache_read_tokens) || 0),
      outputTokens: Math.max(0, Number(step.output_tokens) || 0),
    });
  }

  turns.sort((a, b) => a.stepIndex - b.stepIndex);

  return {
    conversationId,
    surface,
    filePath,
    inferredTitle,
    turns,
    firstTs,
    lastTs,
  };
}

function createEmptyBucket() {
  return {
    sessions: 0,
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalPromptTokens: 0,
    grandTotalTokens: 0,
    cacheHitRate: 0,
  };
}

function addTurnToBucket(bucket, turn) {
  bucket.turns += 1;
  bucket.inputTokens += turn.inputTokens;
  bucket.cacheReadTokens += turn.cacheReadTokens;
  bucket.outputTokens += turn.outputTokens;
}

function finalizeBucket(bucket) {
  bucket.totalPromptTokens = bucket.inputTokens + bucket.cacheReadTokens;
  bucket.grandTotalTokens = bucket.totalPromptTokens + bucket.outputTokens;
  bucket.cacheHitRate = bucket.totalPromptTokens > 0
    ? Number(((bucket.cacheReadTokens / bucket.totalPromptTokens) * 100).toFixed(1))
    : 0;
  return bucket;
}

/**
 * Scan all `brain/*\/.system_generated/logs/transcript.jsonl` across Antigravity surfaces
 * with `mtimeMs` caching and return aggregated cross-surface token usage telemetry.
 *
 * @param {{
 *   appDataDirs?: string[],
 *   userStatusModels?: Array<object>,
 *   conversationTitles?: Record<string, string>,
 *   cache?: Map<string, object>,
 *   nowMs?: number
 * }} [options]
 * @returns {{
 *   scannedAt: string,
 *   surfaces: Record<string, object>,
 *   rolling5h: object,
 *   today: object,
 *   daily7d: Array<object>,
 *   byModel: Array<object>,
 *   topSessions: Array<object>
 * }}
 */
export function scanGlobalUsage({
  appDataDirs,
  userStatusModels = [],
  conversationTitles = {},
  cache,
  nowMs = Date.now(),
} = {}) {
  const dirs = Array.isArray(appDataDirs) ? appDataDirs : getDefaultAppDataDirs();
  const scanCache = cache instanceof Map ? cache : defaultScanCache;

  const discovered = [];
  const seenFiles = new Set();

  for (const appDataDir of dirs) {
    if (!appDataDir || typeof appDataDir !== 'string') continue;
    const brainDir = path.join(path.resolve(appDataDir), 'brain');
    try {
      if (!fs.existsSync(brainDir) || !fs.statSync(brainDir).isDirectory()) continue;
    } catch {
      continue;
    }

    const surface = inferSurface(appDataDir);
    const foundInSurface = [];
    collectTranscriptFiles(brainDir, '', 0, foundInSurface);

    for (const item of foundInSurface) {
      const resolved = path.resolve(item.filePath);
      if (seenFiles.has(resolved)) continue;
      seenFiles.add(resolved);
      discovered.push({
        conversationId: item.conversationId,
        filePath: resolved,
        surface,
      });
    }
  }

  // Prune stale cache entries for deleted files
  for (const cachedPath of scanCache.keys()) {
    if (!seenFiles.has(cachedPath)) {
      scanCache.delete(cachedPath);
    }
  }

  const window5hStart = nowMs - FIVE_HOURS_MS;
  const todayKey = toLocalDateKey(nowMs);

  // Build 7-day calendar map (oldest -> today)
  const dailyMap = new Map();
  const dailyOrder = [];
  for (let offset = 6; offset >= 0; offset--) {
    const dayMs = nowMs - offset * 86_400_000;
    const dateKey = toLocalDateKey(dayMs);
    if (!dailyMap.has(dateKey)) {
      const bucket = {
        date: dateKey,
        label: dateKey.slice(5), // MM-DD
        ...createEmptyBucket(),
        _sessionIds: new Set(),
      };
      dailyMap.set(dateKey, bucket);
      dailyOrder.push(dateKey);
    }
  }

  const surfaces = {
    desktop: createEmptyBucket(),
    cli: createEmptyBucket(),
    ide: createEmptyBucket(),
  };

  const rolling5h = { ...createEmptyBucket(), _sessionIds: new Set(), _byFamily: new Map() };
  const today = { ...createEmptyBucket(), _sessionIds: new Set() };
  const modelMap = new Map();
  const sessionList = [];

  for (const item of discovered) {
    let stat;
    try {
      stat = fs.statSync(item.filePath);
    } catch {
      continue;
    }

    let cached = scanCache.get(item.filePath);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      const summary = parseTranscriptSummary(item.filePath, item.conversationId, item.surface);
      cached = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        summary,
      };
      scanCache.set(item.filePath, cached);
    }

    const summary = cached.summary;
    if (!summary || summary.turns.length === 0) continue;

    if (!surfaces[summary.surface]) {
      surfaces[summary.surface] = createEmptyBucket();
    }
    const surfaceBucket = surfaces[summary.surface];
    surfaceBucket.sessions += 1;

    const sessionTotals = createEmptyBucket();
    sessionTotals.sessions = 1;

    for (const turn of summary.turns) {
      addTurnToBucket(surfaceBucket, turn);
      addTurnToBucket(sessionTotals, turn);

      // Model aggregation
      let modelEntry = modelMap.get(turn.model);
      if (!modelEntry) {
        const spec = getModelSpec(turn.model, userStatusModels);
        modelEntry = {
          modelId: spec.modelId,
          label: spec.label,
          family: spec.family,
          ...createEmptyBucket(),
          _sessionIds: new Set(),
        };
        modelMap.set(turn.model, modelEntry);
      }
      addTurnToBucket(modelEntry, turn);
      modelEntry._sessionIds.add(summary.conversationId);

      // Time-windowed aggregations (fallback to file mtime if turn has no created_at)
      const effectiveTs = turn.ts !== null ? turn.ts : stat.mtimeMs;

      if (effectiveTs >= window5hStart && effectiveTs <= nowMs + 60_000) {
        addTurnToBucket(rolling5h, turn);
        rolling5h._sessionIds.add(summary.conversationId);
        const fam = modelEntry.family || 'other';
        let famBucket = rolling5h._byFamily.get(fam);
        if (!famBucket) {
          famBucket = {
            family: fam,
            ...createEmptyBucket(),
            _sessionIds: new Set(),
          };
          rolling5h._byFamily.set(fam, famBucket);
        }
        addTurnToBucket(famBucket, turn);
        famBucket._sessionIds.add(summary.conversationId);
      }

      const turnDateKey = toLocalDateKey(effectiveTs);
      if (turnDateKey === todayKey) {
        addTurnToBucket(today, turn);
        today._sessionIds.add(summary.conversationId);
      }

      const dayBucket = dailyMap.get(turnDateKey);
      if (dayBucket) {
        addTurnToBucket(dayBucket, turn);
        dayBucket._sessionIds.add(summary.conversationId);
      }
    }

    finalizeBucket(sessionTotals);

    const lastTurn = summary.turns[summary.turns.length - 1];
    const activeSpec = getModelSpec(lastTurn.model, userStatusModels);
    const title =
      conversationTitles?.[summary.conversationId] ||
      summary.inferredTitle ||
      summary.conversationId;

    sessionList.push({
      conversationId: summary.conversationId,
      title,
      surface: summary.surface,
      activeModel: activeSpec.modelId,
      activeModelLabel: activeSpec.label,
      turns: sessionTotals.turns,
      inputTokens: sessionTotals.inputTokens,
      cacheReadTokens: sessionTotals.cacheReadTokens,
      outputTokens: sessionTotals.outputTokens,
      totalPromptTokens: sessionTotals.totalPromptTokens,
      grandTotalTokens: sessionTotals.grandTotalTokens,
      cacheHitRate: sessionTotals.cacheHitRate,
      lastContextTokens: lastTurn.inputTokens + lastTurn.cacheReadTokens,
      lastTimestamp: summary.lastTs ? new Date(summary.lastTs).toISOString() : new Date(stat.mtimeMs).toISOString(),
    });
  }

  for (const key of Object.keys(surfaces)) {
    finalizeBucket(surfaces[key]);
  }

  rolling5h.sessions = rolling5h._sessionIds.size;
  delete rolling5h._sessionIds;
  finalizeBucket(rolling5h);
  const byFamily5h = {};
  for (const [fam, fb] of rolling5h._byFamily.entries()) {
    fb.sessions = fb._sessionIds.size;
    delete fb._sessionIds;
    finalizeBucket(fb);
    fb.percent = rolling5h.grandTotalTokens > 0
      ? Number(((fb.grandTotalTokens / rolling5h.grandTotalTokens) * 100).toFixed(1))
      : 0;
    byFamily5h[fam] = fb;
  }
  delete rolling5h._byFamily;
  rolling5h.byFamily = byFamily5h;

  today.sessions = today._sessionIds.size;
  delete today._sessionIds;
  finalizeBucket(today);

  const daily7d = dailyOrder.map((dateKey) => {
    const b = dailyMap.get(dateKey);
    b.sessions = b._sessionIds.size;
    delete b._sessionIds;
    return finalizeBucket(b);
  });

  const byModel = Array.from(modelMap.values())
    .map((m) => {
      m.sessions = m._sessionIds.size;
      delete m._sessionIds;
      return finalizeBucket(m);
    })
    .sort((a, b) => b.grandTotalTokens - a.grandTotalTokens);

  const topSessions = sessionList
    .sort((a, b) => b.grandTotalTokens - a.grandTotalTokens)
    .slice(0, 10);

  return {
    scannedAt: new Date(nowMs).toISOString(),
    surfaces,
    rolling5h,
    today,
    daily7d,
    byModel,
    topSessions,
  };
}
