/**
 * Real-time Antigravity transcript tailer, step-index correlator, and exact
 * turn-by-turn context attribution engine.
 * Zero external dependencies — Node 22+ ESM.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getModelSpec } from './models.mjs';

const FILE_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'find_by_name',
  'grep_search',
  'list_dir',
]);

const COMMAND_TOOLS = new Set([
  'run_command',
  'command_status',
  'read_terminal',
]);

const SEARCH_MCP_TOOLS = new Set([
  'search_web',
  'read_url_content',
  'search_marketplace',
  'invoke_subagent',
]);

const CATEGORY_META = [
  { key: 'system', label: '系统提示 / 工具定义' },
  { key: 'file_read', label: '文件读取 / 检索' },
  { key: 'command', label: '命令输出 / 终端' },
  { key: 'search_mcp', label: '搜索 / MCP / 子代理' },
  { key: 'conversation', label: '对话 / 推理 / 编辑' },
];

/**
 * Infer surface identifier from an appData directory path.
 * @param {string} appDataDir
 * @returns {string}
 */
export function inferSurface(appDataDir) {
  const base = path.basename(String(appDataDir || '')).toLowerCase();
  if (base === 'antigravity') return 'desktop';
  if (base === 'antigravity-cli') return 'cli';
  if (base === 'antigravity-ide') return 'ide';
  return base || 'desktop';
}

/**
 * Resolve unique existing Antigravity appData directories on this machine.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function getDefaultAppDataDirs(env = process.env) {
  const candidates = [];

  if (env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR) {
    candidates.push(env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);
  }
  if (env?.ANTIGRAVITY_APP_DATA_DIR) {
    candidates.push(env.ANTIGRAVITY_APP_DATA_DIR);
  }
  if (env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    const parent = path.dirname(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
    try {
      if (fs.existsSync(path.join(parent, 'brain'))) {
        candidates.push(parent);
      }
    } catch {
      // ignore fs errors
    }
  }

  const home = env?.HOME || os.homedir();
  if (home) {
    candidates.push(
      path.join(home, '.gemini', 'antigravity'),
      path.join(home, '.gemini', 'antigravity-cli'),
      path.join(home, '.gemini', 'antigravity-ide')
    );
  }

  const seen = new Set();
  const result = [];
  for (const dir of candidates) {
    if (!dir || typeof dir !== 'string') continue;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        result.push(resolved);
      }
    } catch {
      // skip inaccessible dirs
    }
  }
  return result;
}

/**
 * Parse and validate a conversationId into safe relative path segments.
 * Supports both flat UUIDs and `v1/<realm>/<actor>/<id>` while strictly preventing path traversal.
 * @param {string} conversationId
 * @returns {string[] | null}
 */
function parseSafeConversationSegments(conversationId) {
  if (typeof conversationId !== 'string') return null;
  const trimmed = conversationId.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) return null;

  const segments = trimmed.split('/');
  if (segments.length === 0 || segments.length > 6) return null;

  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (!/^[a-zA-Z0-9._-]+$/.test(seg)) return null;
  }

  // Only allow flat IDs (1 segment) or versioned paths starting with v<digits>/...
  if (segments.length > 1 && !/^v\d+$/.test(segments[0])) {
    return null;
  }

  return segments;
}

/**
 * Locate compact and full transcript JSONL files for a conversationId across appDataDirs.
 * @param {string} conversationId
 * @param {string[]} [appDataDirs]
 * @returns {{ appDataDir: string, surface: string, compactPath: string | null, fullPath: string | null } | null}
 */
export function findConversationFiles(conversationId, appDataDirs = getDefaultAppDataDirs()) {
  const segments = parseSafeConversationSegments(conversationId);
  if (!segments) return null;

  const dirs = Array.isArray(appDataDirs) ? appDataDirs : getDefaultAppDataDirs();
  for (const appDataDir of dirs) {
    if (!appDataDir || typeof appDataDir !== 'string') continue;
    const brainRoot = path.resolve(appDataDir, 'brain');
    const convDir = path.resolve(brainRoot, ...segments);

    // Double-check strict containment inside brainRoot
    const rel = path.relative(brainRoot, convDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }

    const logsDir = path.join(convDir, '.system_generated', 'logs');
    const fullCandidate = path.join(logsDir, 'transcript_full.jsonl');
    const compactCandidate = path.join(logsDir, 'transcript.jsonl');

    const fullPath = isReadableFile(fullCandidate) ? fullCandidate : null;
    const compactPath = isReadableFile(compactCandidate) ? compactCandidate : null;

    if (fullPath || compactPath) {
      return {
        appDataDir: path.resolve(appDataDir),
        surface: inferSurface(appDataDir),
        compactPath,
        fullPath,
      };
    }
  }

  return null;
}

function isReadableFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Incremental JSONL transcript reader with inode/offset/mtime caching.
 * - Unchanged files perform zero reads.
 * - Appended bytes are tailed incrementally from the last committed offset.
 * - Truncated or replaced files reset cleanly.
 */
export class TranscriptTailer {
  constructor() {
    /** @type {Map<string, { dev: number, ino: number, offset: number, lastSize: number, mtimeMs: number, parsedSteps: Array<object>, partialLine: string, tailStep: object | null }>} */
    this._cache = new Map();
  }

  /**
   * Read all parsed JSONL steps from a transcript file incrementally.
   * @param {string} filePath
   * @returns {Array<object>}
   */
  readSteps(filePath) {
    if (!filePath || typeof filePath !== 'string') return [];
    const resolved = path.resolve(filePath);

    let stat;
    try {
      stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        this._cache.delete(resolved);
        return [];
      }
    } catch {
      this._cache.delete(resolved);
      return [];
    }

    let entry = this._cache.get(resolved);
    const sameFile = entry && entry.dev === stat.dev && entry.ino === stat.ino;

    // Fast path: unchanged file
    if (sameFile && stat.size === entry.lastSize && stat.mtimeMs === entry.mtimeMs) {
      return entry.tailStep ? [...entry.parsedSteps, entry.tailStep] : entry.parsedSteps;
    }

    // Reset if new file, replaced inode, or truncated
    if (!sameFile || stat.size < entry.offset) {
      entry = {
        dev: stat.dev,
        ino: stat.ino,
        offset: 0,
        lastSize: 0,
        mtimeMs: 0,
        parsedSteps: [],
        partialLine: '',
        tailStep: null,
      };
      this._cache.set(resolved, entry);
    }

    // Read only bytes from committed offset to current EOF
    const bytesToRead = stat.size - entry.offset;
    if (bytesToRead > 0) {
      const buf = Buffer.allocUnsafe(bytesToRead);
      const fd = fs.openSync(resolved, 'r');
      let bytesRead = 0;
      try {
        while (bytesRead < bytesToRead) {
          const n = fs.readSync(fd, buf, bytesRead, bytesToRead - bytesRead, entry.offset + bytesRead);
          if (n <= 0) break;
          bytesRead += n;
        }
      } finally {
        fs.closeSync(fd);
      }

      const slice = bytesRead === bytesToRead ? buf : buf.subarray(0, bytesRead);
      const lastNewlineIdx = slice.lastIndexOf(0x0a); // '\n'

      if (lastNewlineIdx >= 0) {
        const completeChunk = slice.subarray(0, lastNewlineIdx + 1).toString('utf8');
        const lines = completeChunk.split('\n');
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          try {
            entry.parsedSteps.push(JSON.parse(trimmed));
          } catch {
            // Skip malformed JSON line
          }
        }
        entry.offset += lastNewlineIdx + 1;
        entry.partialLine = slice.subarray(lastNewlineIdx + 1).toString('utf8');
      } else {
        entry.partialLine = slice.toString('utf8');
      }

      // If the file doesn't end with a newline yet, parse the trailing line tentatively
      // without advancing entry.offset so future appends never double-count it.
      entry.tailStep = null;
      const trimmedTail = entry.partialLine.trim();
      if (trimmedTail) {
        try {
          entry.tailStep = JSON.parse(trimmedTail);
        } catch {
          // Incomplete JSON line mid-write; will be parsed on next append
        }
      }
    }

    entry.lastSize = stat.size;
    entry.mtimeMs = stat.mtimeMs;

    return entry.tailStep ? [...entry.parsedSteps, entry.tailStep] : entry.parsedSteps;
  }

  /**
   * Clear cache for one path or all paths.
   * @param {string} [filePath]
   */
  clear(filePath) {
    if (filePath) {
      this._cache.delete(path.resolve(filePath));
    } else {
      this._cache.clear();
    }
  }
}

/**
 * Categorize a tool name into one of the four non-system context categories.
 * @param {string} toolName
 * @returns {'file_read'|'command'|'search_mcp'|'conversation'}
 */
export function categorizeTool(toolName) {
  const name = String(toolName || '').trim();
  if (!name) return 'conversation';
  const lower = name.toLowerCase();

  if (FILE_READ_TOOLS.has(lower)) return 'file_read';
  if (COMMAND_TOOLS.has(lower)) return 'command';
  if (
    SEARCH_MCP_TOOLS.has(lower) ||
    lower.startsWith('mcp_') ||
    lower.startsWith('browser')
  ) {
    return 'search_mcp';
  }
  return 'conversation';
}

/**
 * Lightweight token estimator for step_0 pre-planner content (handles both CJK and ASCII).
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    }
  }
  const otherCount = text.length - cjkCount;
  return Math.round(cjkCount / 1.5 + otherCount / 3.8);
}

/**
 * Compute proportional weight for a step based on its content payload.
 * @param {object} step
 * @returns {number}
 */
function getStepContentWeight(step) {
  let len = 0;
  if (typeof step?.content === 'string') len += step.content.length;
  if (typeof step?.error === 'string') len += step.error.length;
  if (typeof step?.thinking === 'string') len += step.thinking.length;
  return Math.max(1, len);
}

/**
 * Distribute an exact integer `total` across `weights` using the largest-remainder method.
 * Sum of returned integers is guaranteed to equal `total`.
 * @param {number} total
 * @param {number[]} weights
 * @returns {number[]}
 */
function distributeIntegers(total, weights) {
  const count = weights.length;
  if (count === 0) return [];
  const intTotal = Math.max(0, Math.round(total));
  if (intTotal === 0) return new Array(count).fill(0);

  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
  const weightSum = safeWeights.reduce((a, b) => a + b, 0);

  const floors = new Array(count);
  const remainders = new Array(count);
  let allocated = 0;

  for (let i = 0; i < count; i++) {
    const exact = (intTotal * safeWeights[i]) / weightSum;
    const fl = Math.floor(exact);
    floors[i] = fl;
    remainders[i] = { index: i, rem: exact - fl };
    allocated += fl;
  }

  let leftover = intTotal - allocated;
  if (leftover > 0) {
    remainders.sort((a, b) => b.rem - a.rem || a.index - b.index);
    for (let i = 0; i < leftover; i++) {
      floors[remainders[i].index] += 1;
    }
  }

  return floors;
}

/**
 * Extract filePath from tool_call args when applicable.
 * @param {string} toolName
 * @param {object | null | undefined} args
 * @returns {string | null}
 */
function extractFilePath(toolName, args) {
  if (!args || typeof args !== 'object') return null;
  const candidate =
    args.Path ||
    args.AbsolutePath ||
    args.TargetFile ||
    args.DirectoryPath ||
    args.SearchDirectory ||
    args.SearchPath ||
    args.path ||
    args.file_path ||
    null;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }
  return null;
}

/**
 * Build a concise human-readable summary for a step/offender.
 * @param {string} toolName
 * @param {object | null | undefined} args
 * @param {object} step
 * @param {string | null} filePath
 * @returns {string}
 */
function buildStepSummary(toolName, args, step, filePath) {
  const lower = String(toolName || '').toLowerCase();

  if (filePath) {
    const base = path.basename(filePath);
    if (args?.StartLine && args?.EndLine) {
      return `${base} (L${args.StartLine}-${args.EndLine})`;
    }
    return base;
  }

  if (lower === 'run_command') {
    const cmd = String(args?.CommandLine || args?.toolSummary || '').trim().replace(/\s+/g, ' ');
    if (cmd) return cmd.length > 72 ? `${cmd.slice(0, 69)}...` : cmd;
  }

  if (lower === 'search_web' || lower === 'grep_search' || lower === 'find_by_name') {
    const q = String(args?.query || args?.Query || args?.Pattern || '').trim();
    if (q) return `${toolName}: ${q.length > 60 ? `${q.slice(0, 57)}...` : q}`;
  }

  if (lower === 'read_url_content') {
    const u = String(args?.Url || args?.url || '').trim();
    if (u) return u.length > 72 ? `${u.slice(0, 69)}...` : u;
  }

  if (lower === 'invoke_subagent') {
    const name = String(args?.Name || args?.name || args?.AgentName || '').trim();
    if (name) return `subagent: ${name}`;
  }

  if (toolName === 'USER_INPUT' || toolName === 'SYSTEM_MESSAGE') {
    const cleaned = String(step?.content || '')
      .replace(/<USER_REQUEST>\s*/gi, '')
      .replace(/<\/USER_REQUEST>[\s\S]*/gi, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?content=/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned;
    }
    return toolName === 'USER_INPUT' ? '用户输入' : '系统消息';
  }

  if (args && typeof args === 'object') {
    const snippet = args.toolSummary || args.focus || args.Description || args.Action;
    if (typeof snippet === 'string' && snippet.trim()) {
      const s = snippet.trim();
      return s.length > 72 ? `${s.slice(0, 69)}...` : s;
    }
  }

  return toolName || step?.type || 'step';
}

/**
 * Correlate intermediate steps between planner P_k and P_{k+1} to P_k.tool_calls.
 * Primary match uses exact `step_index === P_k.step_index + 1 + i`; fallback matches
 * remaining GENERIC steps in ascending step_index order against unmatched tool calls.
 *
 * @param {object} prevPlanner
 * @param {Array<object>} intermediateSteps - already sorted by step_index asc
 * @returns {Array<{ step: object, toolName: string, args: object | null, category: string, filePath: string | null, summary: string }>}
 */
function correlateIntermediateSteps(prevPlanner, intermediateSteps) {
  const toolCalls = Array.isArray(prevPlanner?.tool_calls) ? prevPlanner.tool_calls : [];
  const usedToolIndices = new Set();
  const matchedByStep = new Map();

  // Pass 1: exact step_index correlation (P_k.step_index + 1 + i -> tool_calls[i])
  const baseIdx = Number(prevPlanner?.step_index);
  if (Number.isFinite(baseIdx) && toolCalls.length > 0) {
    for (const step of intermediateSteps) {
      if (step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE') continue;
      const offset = Number(step.step_index) - (baseIdx + 1);
      if (Number.isInteger(offset) && offset >= 0 && offset < toolCalls.length && !usedToolIndices.has(offset)) {
        usedToolIndices.add(offset);
        matchedByStep.set(step, toolCalls[offset]);
      }
    }
  }

  // Pass 2: fallback ordered matching for any unmatched GENERIC steps
  const remainingToolCalls = [];
  for (let i = 0; i < toolCalls.length; i++) {
    if (!usedToolIndices.has(i)) remainingToolCalls.push(toolCalls[i]);
  }
  let fallbackCursor = 0;

  return intermediateSteps.map((step) => {
    if (step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE') {
      const toolName = step.type;
      return {
        step,
        toolName,
        args: null,
        category: 'conversation',
        filePath: null,
        summary: buildStepSummary(toolName, null, step, null),
      };
    }

    let tc = matchedByStep.get(step) || null;
    if (!tc && fallbackCursor < remainingToolCalls.length) {
      tc = remainingToolCalls[fallbackCursor++];
    }

    const toolName = tc?.name || step.tool_name || step.type || 'GENERIC';
    const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
    const category = categorizeTool(toolName);
    const filePath = extractFilePath(toolName, args);
    const summary = buildStepSummary(toolName, args, step, filePath);

    return {
      step,
      toolName,
      args,
      category,
      filePath,
      summary,
    };
  });
}

/**
 * Reconcile breakdown category integers so their sum equals `targetTotal` EXACTLY.
 * Any rounding remainder is applied to the largest active bucket.
 *
 * @param {{ system: number, file_read: number, command: number, search_mcp: number, conversation: number }} active
 * @param {number} targetTotal
 */
function reconcileExactBreakdown(active, targetTotal) {
  const keys = ['system', 'file_read', 'command', 'search_mcp', 'conversation'];
  for (const k of keys) {
    active[k] = Math.max(0, Math.round(active[k] || 0));
  }

  const target = Math.max(0, Math.round(targetTotal || 0));
  let sum = keys.reduce((acc, k) => acc + active[k], 0);
  let diff = target - sum;
  if (diff === 0) return;

  if (diff > 0) {
    // Add positive remainder to the largest active bucket (tie-break: conversation)
    let largestKey = 'conversation';
    let largestVal = -1;
    for (const k of keys) {
      if (active[k] > largestVal) {
        largestVal = active[k];
        largestKey = k;
      }
    }
    active[largestKey] += diff;
    return;
  }

  // diff < 0: deduct from largest active buckets without going negative
  let toRemove = -diff;
  const sortedKeys = [...keys].sort((a, b) => active[b] - active[a]);
  for (const k of sortedKeys) {
    if (toRemove <= 0) break;
    const take = Math.min(active[k], toRemove);
    active[k] -= take;
    toRemove -= take;
  }
}

/**
 * Compute full session metrics from parsed JSONL transcript steps.
 *
 * @param {Array<object>} steps
 * @param {{ conversationId?: string, transcriptPath?: string, userStatusModels?: Array<object> }} [options]
 * @returns {object}
 */
export function computeSessionMetrics(
  steps,
  { conversationId = '', transcriptPath = '', userStatusModels = [] } = {}
) {
  const rawSteps = Array.isArray(steps) ? steps : [];

  // Always sort by step_index ascending (lines in transcript_full.jsonl can be in completion order)
  const sortedSteps = rawSteps
    .map((step, idx) => ({ step, idx }))
    .filter((x) => x.step && typeof x.step === 'object')
    .sort((a, b) => {
      const sa = Number.isFinite(Number(a.step.step_index)) ? Number(a.step.step_index) : a.idx;
      const sb = Number.isFinite(Number(b.step.step_index)) ? Number(b.step.step_index) : b.idx;
      return sa - sb || a.idx - b.idx;
    })
    .map((x) => x.step);

  const planners = sortedSteps.filter((s) => s.type === 'PLANNER_RESPONSE');

  // Cumulative totals & byModel
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  const modelMap = new Map();

  for (const p of planners) {
    const inp = Math.max(0, Number(p.input_tokens) || 0);
    const cache = Math.max(0, Number(p.cache_read_tokens) || 0);
    const out = Math.max(0, Number(p.output_tokens) || 0);
    totalInput += inp;
    totalCacheRead += cache;
    totalOutput += out;

    const modelId = String(p.model || 'unknown');
    let entry = modelMap.get(modelId);
    if (!entry) {
      const spec = getModelSpec(modelId, userStatusModels);
      entry = {
        modelId: spec.modelId,
        label: spec.label,
        family: spec.family,
        turns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalPromptTokens: 0,
        grandTotalTokens: 0,
        cacheHitRate: 0,
      };
      modelMap.set(modelId, entry);
    }
    entry.turns += 1;
    entry.inputTokens += inp;
    entry.cacheReadTokens += cache;
    entry.outputTokens += out;
  }

  const byModel = Array.from(modelMap.values())
    .map((m) => {
      m.totalPromptTokens = m.inputTokens + m.cacheReadTokens;
      m.grandTotalTokens = m.totalPromptTokens + m.outputTokens;
      m.cacheHitRate = m.totalPromptTokens > 0
        ? Number(((m.cacheReadTokens / m.totalPromptTokens) * 100).toFixed(1))
        : 0;
      return m;
    })
    .sort((a, b) => b.grandTotalTokens - a.grandTotalTokens);

  const totalPromptTokens = totalInput + totalCacheRead;
  const grandTotalTokens = totalPromptTokens + totalOutput;
  const cacheHitRate = totalPromptTokens > 0
    ? Number(((totalCacheRead / totalPromptTokens) * 100).toFixed(1))
    : 0;

  const latestPlanner = planners.length > 0 ? planners[planners.length - 1] : null;
  const activeModel = getModelSpec(latestPlanner?.model || '', userStatusModels);

  const latestInput = Math.max(0, Number(latestPlanner?.input_tokens) || 0);
  const latestCacheRead = Math.max(0, Number(latestPlanner?.cache_read_tokens) || 0);
  const latestOutput = Math.max(0, Number(latestPlanner?.output_tokens) || 0);
  const currentTotalTokens = latestInput + latestCacheRead;

  const active = {
    system: 0,
    file_read: 0,
    command: 0,
    search_mcp: 0,
    conversation: 0,
  };

  let baseSystemTokens = 0;
  const compactions = [];
  const turns = [];
  let activeSteps = []; // non-system attributed steps since last compaction

  if (planners.length > 0) {
    const p0 = planners[0];
    const p0Idx = Number(p0.step_index);
    const ctx0 = Math.max(0, Number(p0.input_tokens) || 0) + Math.max(0, Number(p0.cache_read_tokens) || 0);

    // Estimate step_0 (all non-planner steps before P_0) user input tokens
    const preSteps = sortedSteps.filter((s) => Number(s.step_index) < p0Idx && s.type !== 'PLANNER_RESPONSE');
    const preWeights = preSteps.map((s) => estimateTokens(String(s.content || '')));
    const rawPreTotal = preWeights.reduce((a, b) => a + b, 0);
    const user0Tokens = Math.min(rawPreTotal, ctx0);
    baseSystemTokens = Math.max(0, ctx0 - user0Tokens);

    active.system = baseSystemTokens;
    active.conversation = user0Tokens;

    if (user0Tokens > 0 && preSteps.length > 0) {
      const allocs = distributeIntegers(user0Tokens, preWeights);
      for (let i = 0; i < preSteps.length; i++) {
        if (allocs[i] <= 0) continue;
        const s = preSteps[i];
        activeSteps.push({
          stepIndex: Number(s.step_index),
          toolName: s.type || 'USER_INPUT',
          category: 'conversation',
          summary: buildStepSummary(s.type || 'USER_INPUT', null, s, null),
          filePath: null,
          tokens: allocs[i],
          createdAt: s.created_at || null,
        });
      }
    }

    turns.push({
      turnIndex: 0,
      stepIndex: p0Idx,
      model: p0.model || 'unknown',
      contextTokens: ctx0,
      inputTokens: Math.max(0, Number(p0.input_tokens) || 0),
      cacheReadTokens: Math.max(0, Number(p0.cache_read_tokens) || 0),
      outputTokens: Math.max(0, Number(p0.output_tokens) || 0),
      deltaTokens: ctx0,
      isCompaction: false,
      createdAt: p0.created_at || null,
    });

    // Turn-by-turn exact delta attribution between P_k and P_{k+1}
    for (let k = 0; k < planners.length - 1; k++) {
      const prev = planners[k];
      const next = planners[k + 1];
      const prevIdx = Number(prev.step_index);
      const nextIdx = Number(next.step_index);

      const prevCtx = Math.max(0, Number(prev.input_tokens) || 0) + Math.max(0, Number(prev.cache_read_tokens) || 0);
      const nextCtx = Math.max(0, Number(next.input_tokens) || 0) + Math.max(0, Number(next.cache_read_tokens) || 0);
      const prevOut = Math.max(0, Number(prev.output_tokens) || 0);

      const delta = nextCtx - (prevCtx + prevOut);
      const netDiff = nextCtx - prevCtx;

      const intermediate = sortedSteps.filter(
        (s) => s.type !== 'PLANNER_RESPONSE' && Number(s.step_index) > prevIdx && Number(s.step_index) < nextIdx
      );
      const correlated = correlateIntermediateSteps(prev, intermediate);

      // Compaction detection: significant negative delta AND context actually shrunk
      if (delta < -1000 && nextCtx < prevCtx) {
        const beforeTokens = prevCtx;
        const afterTokens = nextCtx;
        const savedTokens = Math.max(0, beforeTokens - afterTokens);
        const savedPercent = beforeTokens > 0
          ? Number(((savedTokens / beforeTokens) * 100).toFixed(1))
          : 0;

        compactions.push({
          turnIndex: k + 1,
          stepIndex: nextIdx,
          beforeTokens,
          afterTokens,
          savedTokens,
          savedPercent,
          createdAt: next.created_at || null,
        });

        const sysBaseline = Math.min(baseSystemTokens, nextCtx);
        active.system = sysBaseline;
        active.file_read = 0;
        active.command = 0;
        active.search_mcp = 0;
        active.conversation = Math.max(0, nextCtx - sysBaseline);
        activeSteps = [];

        turns.push({
          turnIndex: k + 1,
          stepIndex: nextIdx,
          model: next.model || 'unknown',
          contextTokens: nextCtx,
          inputTokens: Math.max(0, Number(next.input_tokens) || 0),
          cacheReadTokens: Math.max(0, Number(next.cache_read_tokens) || 0),
          outputTokens: Math.max(0, Number(next.output_tokens) || 0),
          deltaTokens: netDiff,
          isCompaction: true,
          createdAt: next.created_at || null,
        });
        continue;
      }

      if (delta >= 0) {
        active.conversation += prevOut;
        if (delta > 0) {
          if (correlated.length > 0) {
            const weights = correlated.map((c) => getStepContentWeight(c.step));
            const allocs = distributeIntegers(delta, weights);
            for (let i = 0; i < correlated.length; i++) {
              const tokens = allocs[i];
              const item = correlated[i];
              active[item.category] += tokens;
              if (tokens > 0) {
                activeSteps.push({
                  stepIndex: Number(item.step.step_index),
                  toolName: item.toolName,
                  category: item.category,
                  summary: item.summary,
                  filePath: item.filePath,
                  tokens,
                  createdAt: item.step.created_at || null,
                });
              }
            }
          } else {
            active.conversation += delta;
          }
        }
      } else {
        // Non-compaction negative delta (e.g. thinking tokens not retained in next prompt)
        if (netDiff > 0) {
          if (correlated.length > 0) {
            const outWeight = Math.max(1, Math.round(prevOut * 3.5));
            const weights = [outWeight, ...correlated.map((c) => getStepContentWeight(c.step))];
            const allocs = distributeIntegers(netDiff, weights);
            active.conversation += allocs[0];
            for (let i = 0; i < correlated.length; i++) {
              const tokens = allocs[i + 1];
              const item = correlated[i];
              active[item.category] += tokens;
              if (tokens > 0) {
                activeSteps.push({
                  stepIndex: Number(item.step.step_index),
                  toolName: item.toolName,
                  category: item.category,
                  summary: item.summary,
                  filePath: item.filePath,
                  tokens,
                  createdAt: item.step.created_at || null,
                });
              }
            }
          } else {
            active.conversation += netDiff;
          }
        } else if (netDiff < 0) {
          active.conversation = Math.max(0, active.conversation + netDiff);
        }
      }

      turns.push({
        turnIndex: k + 1,
        stepIndex: nextIdx,
        model: next.model || 'unknown',
        contextTokens: nextCtx,
        inputTokens: Math.max(0, Number(next.input_tokens) || 0),
        cacheReadTokens: Math.max(0, Number(next.cache_read_tokens) || 0),
        outputTokens: Math.max(0, Number(next.output_tokens) || 0),
        deltaTokens: netDiff,
        isCompaction: false,
        createdAt: next.created_at || null,
      });
    }

    // Guarantee exact invariant: sum(active) === currentTotalTokens
    reconcileExactBreakdown(active, currentTotalTokens);
  }

  const contextWindow = activeModel.contextWindow;
  const sweetSpotTokens = activeModel.sweetSpotTokens;
  const usagePercent = contextWindow > 0
    ? Number(((currentTotalTokens / contextWindow) * 100).toFixed(2))
    : 0;
  const sweetSpotPercent = contextWindow > 0
    ? Number(((sweetSpotTokens / contextWindow) * 100).toFixed(2))
    : 0;
  const remainingTokens = Math.max(0, contextWindow - currentTotalTokens);

  let health = 'healthy';
  if (usagePercent >= 85 || currentTotalTokens >= sweetSpotTokens * 1.5) {
    health = 'critical';
  } else if (usagePercent >= 65 || currentTotalTokens >= sweetSpotTokens) {
    health = 'warn';
  }

  const breakdownDetails = CATEGORY_META.map(({ key, label }) => {
    const tokens = active[key];
    return {
      key,
      label,
      tokens,
      percent: currentTotalTokens > 0
        ? Number(((tokens / currentTotalTokens) * 100).toFixed(1))
        : 0,
      windowPercent: contextWindow > 0
        ? Number(((tokens / contextWindow) * 100).toFixed(2))
        : 0,
    };
  });

  const topOffenders = [...activeSteps]
    .sort((a, b) => b.tokens - a.tokens || a.stepIndex - b.stepIndex)
    .slice(0, 8)
    .map((item) => ({
      stepIndex: item.stepIndex,
      toolName: item.toolName,
      category: item.category,
      summary: item.summary,
      filePath: item.filePath,
      tokens: item.tokens,
      percentOfContext: currentTotalTokens > 0
        ? Number(((item.tokens / currentTotalTokens) * 100).toFixed(1))
        : 0,
      createdAt: item.createdAt,
    }));

  const timestamps = sortedSteps
    .map((s) => s.created_at)
    .filter((t) => typeof t === 'string' && t.length > 0);

  return {
    conversationId,
    transcriptPath,
    hasData: planners.length > 0,
    activeModel,
    currentContext: {
      totalTokens: currentTotalTokens,
      inputTokens: latestInput,
      cacheReadTokens: latestCacheRead,
      outputTokens: latestOutput,
      contextWindow,
      remainingTokens,
      usagePercent,
      sweetSpotTokens,
      sweetSpotPercent,
      health,
      baseSystemTokens,
    },
    breakdown: {
      system: active.system,
      file_read: active.file_read,
      command: active.command,
      search_mcp: active.search_mcp,
      conversation: active.conversation,
    },
    breakdownDetails,
    topOffenders,
    compactions,
    turns,
    totals: {
      turnCount: planners.length,
      stepCount: sortedSteps.length,
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      totalPromptTokens,
      grandTotalTokens,
      cacheHitRate,
    },
    byModel,
    firstTimestamp: timestamps[0] || null,
    lastTimestamp: timestamps[timestamps.length - 1] || null,
  };
}

const defaultTailer = new TranscriptTailer();

/**
 * Locate, tail, and analyze a conversation's transcript into session metrics.
 * Prefers `transcript_full.jsonl` over `transcript.jsonl` for accurate content length attribution.
 *
 * @param {string} conversationId
 * @param {{
 *   appDataDirs?: string[],
 *   tailer?: TranscriptTailer,
 *   userStatusModels?: Array<object>,
 *   transcriptPath?: string
 * }} [options]
 * @returns {object | null}
 */
export function analyzeConversation(
  conversationId,
  { appDataDirs, tailer, userStatusModels = [], transcriptPath } = {}
) {
  const activeTailer = tailer || defaultTailer;

  let resolvedPath = null;
  let surface = null;
  let appDataDir = null;

  if (transcriptPath && isReadableFile(transcriptPath)) {
    resolvedPath = path.resolve(transcriptPath);
    // Prefer full sibling if compact transcriptPath was passed
    if (path.basename(resolvedPath) === 'transcript.jsonl') {
      const siblingFull = path.join(path.dirname(resolvedPath), 'transcript_full.jsonl');
      if (isReadableFile(siblingFull)) {
        resolvedPath = siblingFull;
      }
    }
  } else {
    const found = findConversationFiles(conversationId, appDataDirs);
    if (!found) return null;
    resolvedPath = found.fullPath || found.compactPath;
    surface = found.surface;
    appDataDir = found.appDataDir;
  }

  if (!resolvedPath) return null;

  const steps = activeTailer.readSteps(resolvedPath);
  const metrics = computeSessionMetrics(steps, {
    conversationId: conversationId || '',
    transcriptPath: resolvedPath,
    userStatusModels,
  });

  return {
    ...metrics,
    surface,
    appDataDir,
  };
}
