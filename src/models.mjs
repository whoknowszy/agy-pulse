/**
 * Model metadata, context-window resolution, and quota pool grouping.
 * Zero external dependencies — Node 22+ ESM.
 */

const QUOTA_FRACTION_EPSILON = 1e-6;

/**
 * Extract the clientModelConfigs array from either an array or a GetUserStatus payload.
 * @param {unknown} userStatusOrModels
 * @returns {Array<object>}
 */
export function extractClientModelConfigs(userStatusOrModels) {
  if (Array.isArray(userStatusOrModels)) {
    return userStatusOrModels;
  }
  if (userStatusOrModels && typeof userStatusOrModels === 'object') {
    const us = userStatusOrModels.userStatus || userStatusOrModels;
    const cfgs = us?.cascadeModelConfigData?.clientModelConfigs;
    if (Array.isArray(cfgs)) {
      return cfgs;
    }
  }
  return [];
}

/**
 * Infer a normalized model family from modelId or label.
 * @param {string} modelId
 * @returns {'gemini'|'claude'|'openai'|'other'}
 */
export function inferModelFamily(modelId) {
  const id = String(modelId || '').toLowerCase().trim();
  if (!id) return 'other';
  if (id.startsWith('gemini') || id.includes('gemini') || id.includes('orchestrator')) {
    return 'gemini';
  }
  if (id.startsWith('claude') || id.includes('claude')) {
    return 'claude';
  }
  if (/^(gpt-|o1|o3|o4|codex)/.test(id)) {
    return 'openai';
  }
  return 'other';
}

/**
 * Turn a raw model ID (e.g. "gemini-4-carbon-medium", "claude-opus-5-5-high")
 * into a readable display label.
 * @param {string} modelId
 * @returns {string}
 */
export function humanizeModelId(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) return 'Unknown Model';

  const lower = raw.toLowerCase();

  // Handle orchestrator ids cleanly
  if (lower === 'gemini-pro-orchestrator') {
    return 'Orchestrator';
  }
  const orchMatch = lower.match(/^gemini-pro-orchestrator-(.+)$/);
  if (orchMatch) {
    const variant = capitalizeWord(orchMatch[1]);
    return `Orchestrator (${variant})`;
  }

  // Merge version pairs like "5-5" or "3-5" or "4-5" into "5.5"
  const parts = raw.split('-').filter(Boolean);
  const thinkingSuffixes = new Set(['low', 'medium', 'high', 'xhigh', 'minimal', 'max']);
  let thinking = null;
  if (parts.length > 1 && thinkingSuffixes.has(parts[parts.length - 1].toLowerCase())) {
    const suffix = parts.pop().toLowerCase();
    thinking = suffix === 'xhigh' ? 'XHigh' : capitalizeWord(suffix);
  }

  const merged = [];
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    const next = parts[i + 1];
    if (/^\d+$/.test(cur) && next && /^\d+$/.test(next)) {
      merged.push(`${cur}.${next}`);
      i++;
    } else {
      merged.push(capitalizeWord(cur));
    }
  }

  const base = merged.join(' ');
  return thinking ? `${base} (${thinking})` : base;
}

function capitalizeWord(word) {
  if (!word) return '';
  const lower = word.toLowerCase();
  if (lower === 'gpt') return 'GPT';
  if (lower === 'ai') return 'AI';
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Determine default context window and sweet-spot threshold by modelId.
 * @param {string} modelId
 * @returns {{ contextWindow: number, sweetSpotTokens: number }}
 */
function getDefaultWindowForModel(modelId) {
  const id = String(modelId || '').toLowerCase().trim();

  if (
    id.startsWith('gemini-4-') ||
    id === 'gemini-4' ||
    id.startsWith('gemini-3.') ||
    id.startsWith('gemini-3-') ||
    id.startsWith('gemini-pro-orchestrator')
  ) {
    return { contextWindow: 1048576, sweetSpotTokens: 200000 };
  }

  if (
    id.startsWith('claude-opus-5-5') ||
    id.startsWith('claude-sonnet-5-5') ||
    /^claude-(?:opus|sonnet|haiku)-5[.-]5/.test(id)
  ) {
    return { contextWindow: 1000000, sweetSpotTokens: 200000 };
  }

  if (id.startsWith('claude-3') || id.startsWith('claude-4')) {
    return { contextWindow: 200000, sweetSpotTokens: 150000 };
  }

  return { contextWindow: 200000, sweetSpotTokens: 150000 };
}

/**
 * Round fraction * 100 to 5 decimal places (7 decimal places of fraction precision).
 * @param {number} fraction
 * @returns {number}
 */
export function fractionToPercent(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return 0;
  return Number((fraction * 100).toFixed(5));
}

function formatFamilyPoolName(family) {
  switch (family) {
    case 'gemini':
      return 'Gemini';
    case 'claude':
      return 'Claude';
    case 'openai':
      return 'OpenAI';
    default:
      return 'Other';
  }
}

/**
 * Group models from GetUserStatus `clientModelConfigs` that share the same quota bucket.
 * Grouping prefers family + resetTime + remainingFraction within 1e-6.
 *
 * @param {Array<object>} clientModelConfigs
 * @param {number} [nowMs]
 * @returns {Array<{
 *   poolId: string,
 *   name: string,
 *   family: string,
 *   remainingFraction: number,
 *   remainingPercent: number,
 *   resetTime: string | null,
 *   resetInSeconds: number | null,
 *   models: Array<{ modelId: string, label: string }>
 * }>}
 */
export function groupQuotaPools(clientModelConfigs = [], nowMs = Date.now()) {
  const configs = extractClientModelConfigs(clientModelConfigs);
  const buckets = [];

  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const quotaInfo = cfg.quotaInfo;
    if (!quotaInfo || typeof quotaInfo !== 'object') continue;

    const modelId = String(cfg.modelId || cfg.modelOrAlias?.model || '').trim();
    if (!modelId) continue;

    const label = String(cfg.label || cfg.displayName || humanizeModelId(modelId));
    const family = inferModelFamily(modelId || label);

    // Protobuf JSON omits 0.0 float fields; if resetTime is present and remainingFraction omitted, treat as 0.
    let remainingFraction;
    if (typeof quotaInfo.remainingFraction === 'number' && Number.isFinite(quotaInfo.remainingFraction)) {
      remainingFraction = quotaInfo.remainingFraction;
    } else if (quotaInfo.resetTime) {
      remainingFraction = 0;
    } else {
      continue;
    }

    const resetTime = typeof quotaInfo.resetTime === 'string' && quotaInfo.resetTime.trim()
      ? quotaInfo.resetTime.trim()
      : null;

    let bucket = buckets.find(
      (b) =>
        b.family === family &&
        b.resetTime === resetTime &&
        Math.abs(b.remainingFraction - remainingFraction) <= QUOTA_FRACTION_EPSILON
    );

    if (!bucket) {
      bucket = {
        family,
        remainingFraction,
        resetTime,
        models: [],
      };
      buckets.push(bucket);
    }

    if (!bucket.models.some((m) => m.modelId === modelId)) {
      bucket.models.push({ modelId, label });
    }
  }

  // Count pools per family so single-pool families get crisp IDs ("gemini", "claude")
  const familyTotals = new Map();
  for (const b of buckets) {
    familyTotals.set(b.family, (familyTotals.get(b.family) || 0) + 1);
  }
  const familySeen = new Map();

  return buckets.map((b) => {
    const idx = (familySeen.get(b.family) || 0) + 1;
    familySeen.set(b.family, idx);
    const totalForFamily = familyTotals.get(b.family) || 1;

    const poolId = totalForFamily === 1 ? b.family : `${b.family}-${idx}`;
    const baseName = formatFamilyPoolName(b.family);
    const name = totalForFamily === 1
      ? `${baseName} 共享额度池`
      : `${baseName} 额度池 #${idx}`;

    let resetInSeconds = null;
    let resetMs = NaN;
    if (b.resetTime) {
      resetMs = Date.parse(b.resetTime);
      if (Number.isFinite(resetMs)) {
        resetInSeconds = Math.max(0, Math.round((resetMs - nowMs) / 1000));
      }
    }

    const remainingPercent = fractionToPercent(b.remainingFraction);
    const usedPercent = Number(Math.max(0, Math.min(100, 100 - remainingPercent)).toFixed(2));

    let windowType = '5h';
    if (typeof resetInSeconds === 'number' && resetInSeconds > 6 * 3600) {
      windowType = 'weekly';
    } else if (typeof resetInSeconds === 'number' && resetInSeconds > 0 && resetInSeconds <= 5.5 * 3600) {
      windowType = '5h';
    }

    const windowLabel = windowType === 'weekly' ? '每周额度上限' : '5 小时额度';
    const windowDurationSeconds = windowType === 'weekly' ? 7 * 24 * 3600 : 5 * 3600;

    let windowStartTime = null;
    let windowElapsedSeconds = null;
    let windowElapsedPercent = null;
    if (Number.isFinite(resetMs) && typeof resetInSeconds === 'number') {
      windowStartTime = new Date(resetMs - windowDurationSeconds * 1000).toISOString();
      windowElapsedSeconds = Math.max(
        0,
        Math.min(windowDurationSeconds, windowDurationSeconds - resetInSeconds)
      );
      windowElapsedPercent = Number(((windowElapsedSeconds / windowDurationSeconds) * 100).toFixed(1));
    }

    return {
      poolId,
      name,
      family: b.family,
      remainingFraction: b.remainingFraction,
      remainingPercent,
      usedPercent,
      resetTime: b.resetTime,
      resetInSeconds,
      windowType,
      windowLabel,
      windowDurationSeconds,
      windowStartTime,
      windowElapsedSeconds,
      windowElapsedPercent,
      models: b.models,
    };
  });
}

/**
 * Resolve window metadata from resetTime and resetInSeconds.
 * @param {{ remainingPercent: number, resetTime: string | null, resetInSeconds: number | null, resetMs: number, explicitWindow?: string | null }} params
 */
function buildWindowMetadata({
  remainingPercent,
  resetTime,
  resetInSeconds,
  resetMs,
  explicitWindow = null,
}) {
  const usedPercent = Number(Math.max(0, Math.min(100, 100 - remainingPercent)).toFixed(2));

  let windowType = '5h';
  const normalizedExplicit = typeof explicitWindow === 'string' ? explicitWindow.toLowerCase().trim() : '';
  if (normalizedExplicit === 'weekly' || normalizedExplicit === 'week' || normalizedExplicit === '7d') {
    windowType = 'weekly';
  } else if (normalizedExplicit === '5h' || normalizedExplicit === '5hr' || normalizedExplicit === 'five_hour') {
    windowType = '5h';
  } else if (typeof resetInSeconds === 'number' && resetInSeconds > 6 * 3600) {
    windowType = 'weekly';
  } else if (typeof resetInSeconds === 'number' && resetInSeconds > 0 && resetInSeconds <= 5.5 * 3600) {
    windowType = '5h';
  }

  const windowLabel = windowType === 'weekly'
    ? (normalizedExplicit ? '每周额度' : '每周额度上限')
    : '5 小时额度';
  const windowDurationSeconds = windowType === 'weekly' ? 7 * 24 * 3600 : 5 * 3600;

  let windowStartTime = null;
  let windowElapsedSeconds = null;
  let windowElapsedPercent = null;
  if (resetTime && Number.isFinite(resetMs) && typeof resetInSeconds === 'number') {
    windowStartTime = new Date(resetMs - windowDurationSeconds * 1000).toISOString();
    windowElapsedSeconds = Math.max(
      0,
      Math.min(windowDurationSeconds, windowDurationSeconds - resetInSeconds)
    );
    windowElapsedPercent = Number(((windowElapsedSeconds / windowDurationSeconds) * 100).toFixed(1));
  }

  return {
    usedPercent,
    windowType,
    windowLabel,
    windowDurationSeconds,
    windowStartTime,
    windowElapsedSeconds,
    windowElapsedPercent,
  };
}

function inferQuotaGroupMeta(displayName, buckets = []) {
  const dn = String(displayName || '').trim();
  const lower = dn.toLowerCase();
  const bucketIds = buckets.map((b) => String(b?.bucketId || '').toLowerCase());

  if (lower.includes('gemini') || bucketIds.some((id) => id.startsWith('gemini'))) {
    return {
      groupId: 'gemini',
      family: 'gemini',
      name: 'Gemini 模型组',
    };
  }
  if (
    lower.includes('claude') ||
    lower.includes('gpt') ||
    bucketIds.some((id) => id.startsWith('3p') || id.startsWith('claude'))
  ) {
    return {
      groupId: 'claude',
      family: 'claude',
      name: 'Claude & GPT 模型组',
    };
  }

  const slug = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other';
  const family = inferModelFamily(dn);
  return {
    groupId: slug,
    family,
    name: dn || '其他模型组',
  };
}

function matchModelsForGroup(groupId, family, clientModelConfigs) {
  const configs = extractClientModelConfigs(clientModelConfigs);
  const models = [];
  const seen = new Set();

  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const modelId = String(cfg.modelId || cfg.modelOrAlias?.model || '').trim();
    if (!modelId || seen.has(modelId)) continue;
    const label = String(cfg.label || cfg.displayName || humanizeModelId(modelId));
    const mf = inferModelFamily(modelId || label);

    const matches =
      (groupId === 'gemini' && mf === 'gemini') ||
      (groupId === 'claude' && (mf === 'claude' || mf === 'openai')) ||
      (groupId !== 'gemini' && groupId !== 'claude' && mf === family);

    if (matches) {
      seen.add(modelId);
      models.push({ modelId, label });
    }
  }

  return models;
}

/**
 * Parse `RetrieveUserQuotaSummary` into structured model groups with both `fiveHour`
 * and `weekly` buckets, joined with `clientModelConfigs` models.
 * Falls back cleanly to `groupQuotaPools(clientModelConfigs)` when `quotaSummary` is absent.
 *
 * @param {object | null | undefined} quotaSummary
 * @param {Array<object> | object} [clientModelConfigs]
 * @param {number} [nowMs]
 * @returns {Array<{
 *   groupId: string,
 *   family: string,
 *   name: string,
 *   displayName: string,
 *   description: string | null,
 *   models: Array<{ modelId: string, label: string }>,
 *   fiveHour: object | null,
 *   weekly: object | null,
 *   buckets: Array<object>
 * }>}
 */
export function buildQuotaGroups(quotaSummary, clientModelConfigs = [], nowMs = Date.now()) {
  const configs = extractClientModelConfigs(clientModelConfigs);
  const rawGroups = quotaSummary?.response?.groups || quotaSummary?.groups || null;

  if (Array.isArray(rawGroups) && rawGroups.length > 0) {
    return rawGroups.map((rawGroup) => {
      const rawBuckets = Array.isArray(rawGroup?.buckets) ? rawGroup.buckets : [];
      const meta = inferQuotaGroupMeta(rawGroup?.displayName, rawBuckets);
      const models = matchModelsForGroup(meta.groupId, meta.family, configs);

      const parsedBuckets = rawBuckets.map((b) => {
        const bucketId = String(b?.bucketId || `${meta.groupId}-${b?.window || '5h'}`).trim();
        const remainingFraction =
          typeof b?.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
            ? b.remainingFraction
            : 0;
        const remainingPercent = fractionToPercent(remainingFraction);

        const resetTime = typeof b?.resetTime === 'string' && b.resetTime.trim()
          ? b.resetTime.trim()
          : null;
        let resetMs = NaN;
        let resetInSeconds = null;
        if (resetTime) {
          resetMs = Date.parse(resetTime);
          if (Number.isFinite(resetMs)) {
            resetInSeconds = Math.max(0, Math.round((resetMs - nowMs) / 1000));
          }
        }

        const explicitWindow =
          b?.window ||
          (bucketId.toLowerCase().includes('weekly') ? 'weekly' : bucketId.toLowerCase().includes('5h') ? '5h' : null);

        const win = buildWindowMetadata({
          remainingPercent,
          resetTime,
          resetInSeconds,
          resetMs,
          explicitWindow,
        });

        return {
          bucketId,
          displayName: typeof b?.displayName === 'string' ? b.displayName : null,
          description: typeof b?.description === 'string' ? b.description : null,
          windowType: win.windowType,
          windowLabel: win.windowLabel,
          windowDurationSeconds: win.windowDurationSeconds,
          remainingFraction,
          remainingPercent,
          usedPercent: win.usedPercent,
          resetTime,
          resetInSeconds,
          windowStartTime: win.windowStartTime,
          windowElapsedSeconds: win.windowElapsedSeconds,
          windowElapsedPercent: win.windowElapsedPercent,
        };
      });

      const fiveHour = parsedBuckets.find((b) => b.windowType === '5h') || null;
      const weekly = parsedBuckets.find((b) => b.windowType === 'weekly') || null;

      return {
        groupId: meta.groupId,
        family: meta.family,
        name: meta.name,
        displayName: String(rawGroup?.displayName || meta.name),
        description: typeof rawGroup?.description === 'string' ? rawGroup.description : null,
        models,
        fiveHour,
        weekly,
        buckets: parsedBuckets,
      };
    });
  }

  // Fallback: synthesize groups from groupQuotaPools(clientModelConfigs)
  const fallbackPools = groupQuotaPools(configs, nowMs);
  const byFamily = new Map();

  for (const pool of fallbackPools) {
    const groupId = pool.family === 'openai' ? 'claude' : pool.family;
    let group = byFamily.get(groupId);
    if (!group) {
      const name = groupId === 'gemini'
        ? 'Gemini 模型组'
        : groupId === 'claude'
          ? 'Claude & GPT 模型组'
          : `${formatFamilyPoolName(groupId)} 模型组`;
      group = {
        groupId,
        family: groupId,
        name,
        displayName: name,
        description: null,
        models: [],
        fiveHour: null,
        weekly: null,
        buckets: [],
      };
      byFamily.set(groupId, group);
    }

    for (const m of pool.models || []) {
      if (!group.models.some((existing) => existing.modelId === m.modelId)) {
        group.models.push(m);
      }
    }

    const bucket = {
      bucketId: pool.poolId,
      displayName: pool.windowLabel,
      description: null,
      windowType: pool.windowType,
      windowLabel: pool.windowType === 'weekly' ? '每周额度' : '5 小时额度',
      windowDurationSeconds: pool.windowDurationSeconds,
      remainingFraction: pool.remainingFraction,
      remainingPercent: pool.remainingPercent,
      usedPercent: pool.usedPercent,
      resetTime: pool.resetTime,
      resetInSeconds: pool.resetInSeconds,
      windowStartTime: pool.windowStartTime,
      windowElapsedSeconds: pool.windowElapsedSeconds,
      windowElapsedPercent: pool.windowElapsedPercent,
    };

    group.buckets.push(bucket);
    if (bucket.windowType === 'weekly' && !group.weekly) {
      group.weekly = bucket;
    } else if (bucket.windowType === '5h' && !group.fiveHour) {
      group.fiveHour = bucket;
    }
  }

  return Array.from(byFamily.values());
}

/**
 * Resolve complete model specification for a given modelId.
 * Context window is strictly model-driven: dynamic values on matching `userStatusModels`
 * entry (`contextWindow` or `maxTokens`) take precedence over built-in mappings.
 *
 * @param {string} modelId
 * @param {Array<object>} [userStatusModels]
 * @returns {{
 *   modelId: string,
 *   label: string,
 *   family: string,
 *   contextWindow: number,
 *   sweetSpotTokens: number,
 *   quotaPoolKey: string
 * }}
 */
export function getModelSpec(modelId, userStatusModels = []) {
  const normalizedId = String(modelId || '').trim() || 'unknown';
  const configs = extractClientModelConfigs(userStatusModels);

  const match =
    configs.find((m) => m && m.modelId === normalizedId) ||
    configs.find((m) => m && typeof m.modelId === 'string' && m.modelId.toLowerCase() === normalizedId.toLowerCase()) ||
    configs.find((m) => m && m.modelOrAlias?.model === normalizedId) ||
    null;

  const family = inferModelFamily(normalizedId);
  const label = match?.label || match?.displayName || humanizeModelId(normalizedId);
  const defaults = getDefaultWindowForModel(normalizedId);

  let contextWindow = defaults.contextWindow;
  let sweetSpotTokens = defaults.sweetSpotTokens;

  const dynamicWindow =
    typeof match?.contextWindow === 'number' && Number.isFinite(match.contextWindow) && match.contextWindow > 0
      ? match.contextWindow
      : typeof match?.maxTokens === 'number' && Number.isFinite(match.maxTokens) && match.maxTokens > 0
        ? match.maxTokens
        : null;

  if (dynamicWindow !== null) {
    contextWindow = dynamicWindow;
    if (typeof match?.sweetSpotTokens === 'number' && Number.isFinite(match.sweetSpotTokens) && match.sweetSpotTokens > 0) {
      sweetSpotTokens = match.sweetSpotTokens;
    } else {
      sweetSpotTokens = contextWindow >= 500000
        ? 200000
        : Math.min(150000, Math.round(contextWindow * 0.75));
    }
  }

  let quotaPoolKey = family;
  if (configs.length > 0) {
    const pools = groupQuotaPools(configs);
    const matchingPool = pools.find((p) =>
      p.models.some((m) => m.modelId === normalizedId || m.modelId.toLowerCase() === normalizedId.toLowerCase())
    );
    if (matchingPool) {
      quotaPoolKey = matchingPool.poolId;
    }
  }

  return {
    modelId: normalizedId,
    label,
    family,
    contextWindow,
    sweetSpotTokens,
    quotaPoolKey,
  };
}
