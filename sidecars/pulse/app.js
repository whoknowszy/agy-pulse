/*
 * AGY Pulse Frontend
 * Real-time Antigravity Aux Pane Telemetry UI:
 * - Tab 1: 实时上下文 (Context Window Gauge, 100-Cell /context Grid, Breakdown, Top 8 Offenders, Waterfall SVG, Safe /compact)
 * - Tab 2: 额度与 Token (Subscription Tier, Grouped Quota Pools + Live Reset Countdown, Delta Strip, Quota Curve SVG, Token Ledger, Per-Model, Subagents)
 * - Tab 3: 全局统计 (5h Rolling Window, Today, 7-Day Stacked Chart SVG, Model Family Distribution, Top 10 Sessions)
 */
(() => {
  'use strict';

  const POLL_RUNNING_MS = 1200;
  const POLL_IDLE_MS = 3000;
  const POLL_HIDDEN_MS = 15000;

  const $ = (id) => document.getElementById(id);

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    window.location.search ||
    '';
  const urlParams = new URLSearchParams(rawSearch);
  const getConvId = () =>
    window.sidecar?.conversationId || urlParams.get('conversationId') || '';

  const state = {
    tab: 'context',
    cellMode: 'window', // 'window' | 'used'
    selectedQuotaPoolId: '',
    sessionEtag: '',
    sessionPayload: null,
    globalEtag: '',
    globalPayload: null,
    globalLastFetch: 0,
    compactConfirming: false,
    compactSending: false,
    compactFeedback: null, // { type: 'ok' | 'err', text: string, ts: number }
    lastSyncMs: 0,
    lastTabTitle: '',
    pollTimer: null,
    inFlight: false,
    consecutiveErrors: 0,
  };

  // ---------- Theme Sync (native Antigravity host tokens) ----------

  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f6f7f9)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // Graceful logo / empty-emblem image loading
  const logoImg = $('brand-logo');
  const logoFallback = $('brand-fallback');
  if (logoImg) {
    logoImg.addEventListener('error', () => {
      logoImg.classList.add('hidden');
      logoFallback?.classList.remove('hidden');
    });
  }
  const emptyEmblem = $('empty-emblem');
  if (emptyEmblem) {
    emptyEmblem.addEventListener('load', () => {
      emptyEmblem.classList.remove('hidden');
    });
    emptyEmblem.addEventListener('error', () => {
      emptyEmblem.classList.add('hidden');
    });
  }

  // ---------- Formatting & Helpers ----------

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));

  function fmtTokens(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '0';
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 100_000) return `${(v / 1_000).toFixed(0)}k`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
    return Math.round(v).toLocaleString('en-US');
  }

  function fmtExactTokens(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return Math.round(v).toLocaleString('en-US');
  }

  function fmtPct(v, decimals = 1) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return `${n.toFixed(decimals)}%`;
  }

  function fmtDeltaPct(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || Math.abs(n) < 0.0005) return '0.00%';
    const sign = n > 0 ? '+' : '';
    const abs = Math.abs(n);
    const digits = abs < 0.1 ? 3 : 2;
    return `${sign}${n.toFixed(digits)}%`;
  }

  function fmtDurationCompact(totalSec, windowType) {
    const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
    const days = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (days > 0 || (windowType === 'weekly' && sec >= 86400)) {
      return `${days}天 ${h}h`;
    }
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }

  function fmtCountdown(resetTimeIso, windowType = '5h') {
    if (!resetTimeIso) return '待开始计周期';
    const ts = Date.parse(resetTimeIso);
    if (!Number.isFinite(ts)) return '待开始计周期';
    const diffSec = Math.max(0, Math.floor((ts - Date.now()) / 1000));
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (windowType === 'weekly' || diffSec >= 86400) {
      const mo = String(d.getMonth() + 1).padStart(2, '0');
      const dy = String(d.getDate()).padStart(2, '0');
      return `剩余 ${fmtDurationCompact(diffSec, 'weekly')} → ${mo}/${dy} ${hh}:${mm} 重置`;
    }
    return `剩余 ${fmtDurationCompact(diffSec, '5h')} → ${hh}:${mm} 重置`;
  }

  function fmtRelTime(isoOrMs) {
    if (!isoOrMs) return '';
    const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    if (!Number.isFinite(ts)) return '';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return '刚刚';
    if (sec < 3600) return `${Math.floor(sec / 60)}m 前`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h 前`;
    return `${Math.floor(sec / 86400)}d 前`;
  }

  function fmtClockShort(isoOrMs) {
    const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    if (!Number.isFinite(ts)) return '';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function basename(p) {
    if (!p) return '';
    const parts = String(p).split(/[\\/]/);
    return parts[parts.length - 1] || p;
  }

  const CATEGORIES = [
    { key: 'system', label: '系统与工具定义', short: '系统', colorVar: '--cat-system' },
    { key: 'file_read', label: '文件读取与检索', short: '读文件', colorVar: '--cat-file' },
    { key: 'command', label: '终端命令输出', short: '终端', colorVar: '--cat-command' },
    { key: 'search_mcp', label: '搜索 / MCP / 子代理', short: '搜索/MCP', colorVar: '--cat-search' },
    { key: 'conversation', label: '对话 / 思考 / 编辑', short: '对话', colorVar: '--cat-conv' },
  ];

  const CAT_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));

  function healthLabel(h) {
    if (h === 'critical') return '告急';
    if (h === 'warn') return '偏高';
    return '健康';
  }

  function quotaLevel(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n)) return 'healthy';
    if (n < 5) return 'critical';
    if (n < 20) return 'warn';
    return 'healthy';
  }

  function normalizeHealth(session) {
    if (!session) return 'healthy';
    if (typeof session.currentContext?.health === 'string') return session.currentContext.health;
    if (typeof session.health === 'string') return session.health;
    if (session.health?.level) return session.health.level;
    return 'healthy';
  }

  function getActiveGroup(quota) {
    if (!quota?.available) return null;
    if (quota.activeGroup && typeof quota.activeGroup === 'object') return quota.activeGroup;
    const groups = Array.isArray(quota.groups) ? quota.groups : [];
    if (groups.length === 0) return null;
    if (quota.activeGroupId) {
      const match = groups.find((g) => g.groupId === quota.activeGroupId);
      if (match) return match;
    }
    return groups.find((g) => g.isActiveGroup) || groups[0];
  }

  function getActivePool(quota) {
    if (!quota?.available || !Array.isArray(quota.pools) || quota.pools.length === 0) return null;
    if (quota.activePoolId) {
      const match = quota.pools.find((p) => p.poolId === quota.activePoolId);
      if (match) return match;
    }
    return quota.pools[0];
  }

  function getBreakdownValues(session) {
    const raw = session?.breakdown || session?.currentContext?.breakdown || {};
    const out = {};
    for (const c of CATEGORIES) {
      const entry = raw[c.key];
      out[c.key] = typeof entry === 'number' ? entry : Number(entry?.tokens || 0);
    }
    return out;
  }

  // ---------- Network ----------

  async function apiGet(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return res.json();
  }

  // ---------- Dynamic Aux Pane Tab Title ----------

  function updateTabBadgeTitle(payload) {
    const session = payload?.session;
    const quota = payload?.quota;
    const activeGroup = getActiveGroup(quota);
    const activePool = getActivePool(quota);

    const ctxTokens = Number(session?.currentContext?.totalTokens || 0);
    const ctxWindow = Number(session?.activeModel?.contextWindow || 0);
    const usagePct =
      Number.isFinite(Number(session?.currentContext?.usagePercent))
        ? Number(session.currentContext.usagePercent)
        : ctxWindow > 0
          ? (ctxTokens / ctxWindow) * 100
          : 0;

    const ctxHealth = normalizeHealth(session);

    const h5Bucket = activeGroup?.fiveHour || (activePool?.windowType !== 'weekly' ? activePool : null);
    const wkBucket = activeGroup?.weekly || (activePool?.windowType === 'weekly' ? activePool : null);
    const h5Pct = h5Bucket && Number.isFinite(Number(h5Bucket.remainingPercent))
      ? Number(h5Bucket.remainingPercent)
      : NaN;
    const wkPct = wkBucket && Number.isFinite(Number(wkBucket.remainingPercent))
      ? Number(wkBucket.remainingPercent)
      : NaN;

    const validPcts = [h5Pct, wkPct].filter((v) => Number.isFinite(v));
    const minQPct = validPcts.length > 0 ? Math.min(...validPcts) : NaN;

    let dot = '🟢';
    if (ctxHealth === 'critical' || (Number.isFinite(minQPct) && minQPct < 5)) {
      dot = '🔴';
    } else if (ctxHealth === 'warn' || (Number.isFinite(minQPct) && minQPct < 20)) {
      dot = '🟠';
    }

    let quotaTitlePart = '';
    let quotaBadgeText = '';
    if (Number.isFinite(h5Pct) && Number.isFinite(wkPct)) {
      quotaTitlePart = `5h ${h5Pct.toFixed(0)}% / 周 ${wkPct.toFixed(0)}%`;
      quotaBadgeText = `5h ${h5Pct.toFixed(0)}% · 周 ${wkPct.toFixed(0)}%`;
    } else if (Number.isFinite(h5Pct)) {
      quotaTitlePart = `5h ${h5Pct.toFixed(0)}%`;
      quotaBadgeText = `5h ${h5Pct.toFixed(0)}%`;
    } else if (Number.isFinite(wkPct)) {
      quotaTitlePart = `周 ${wkPct.toFixed(0)}%`;
      quotaBadgeText = `周 ${wkPct.toFixed(0)}%`;
    }

    let title = 'AGY Pulse';
    if (session && !session.error && (ctxTokens > 0 || ctxWindow > 0)) {
      if (quotaTitlePart) {
        title = `${dot} Ctx ${usagePct.toFixed(0)}% · ${quotaTitlePart}`;
      } else {
        title = `${dot} Ctx ${usagePct.toFixed(1)}% · ${fmtTokens(ctxTokens)}`;
      }
    } else if (quotaTitlePart) {
      title = `${dot} AGY Pulse · ${quotaTitlePart}`;
    }

    if (title !== state.lastTabTitle) {
      state.lastTabTitle = title;
      try {
        window.sidecar?.ui?.setTabTitle?.(title);
      } catch {
        // ignore outside host
      }
    }

    // Also update internal tab pill badges
    const ctxBadge = $('tab-badge-context');
    if (ctxBadge) {
      if (session && !session.error && ctxWindow > 0) {
        ctxBadge.textContent = `${usagePct.toFixed(1)}%`;
        ctxBadge.className = `tab-badge ${ctxHealth}`;
      } else {
        ctxBadge.className = 'tab-badge hidden';
      }
    }

    const quotaBadge = $('tab-badge-quota');
    if (quotaBadge) {
      if (quotaBadgeText && Number.isFinite(minQPct)) {
        quotaBadge.textContent = quotaBadgeText;
        quotaBadge.className = `tab-badge ${quotaLevel(minQPct)}`;
      } else {
        quotaBadge.className = 'tab-badge hidden';
      }
    }
  }

  // ---------- Header Render ----------

  function renderHeader(payload) {
    const meta = payload?.meta;
    const session = payload?.session;
    const subagents = payload?.subagents || [];
    const runState = meta?.runState || 'RUN_STATE_IDLE';
    const anySubRunning = subagents.some((s) => s.runState === 'RUN_STATE_RUNNING');

    const pill = $('run-pill');
    const pillLabel = $('run-pill-label');
    if (pill && pillLabel) {
      if (runState === 'RUN_STATE_RUNNING') {
        pill.className = 'run-pill running';
        pillLabel.textContent = '运行中';
      } else if (runState === 'RUN_STATE_CANCELLING') {
        pill.className = 'run-pill cancelling';
        pillLabel.textContent = '取消中';
      } else if (anySubRunning) {
        pill.className = 'run-pill running';
        pillLabel.textContent = '子代理运行';
      } else {
        pill.className = 'run-pill idle';
        pillLabel.textContent = '空闲';
      }
    }

    const titleEl = $('conv-title');
    if (titleEl) {
      const convId = payload?.conversationId || getConvId();
      const title =
        meta?.title ||
        (convId ? `会话 ${convId.slice(0, 8)}…` : '未绑定当前会话');
      titleEl.textContent = title;
      titleEl.title = meta?.title ? `${meta.title} (${convId})` : convId;
    }

    const chip = $('header-model-chip');
    if (chip) {
      const label = session?.activeModel?.label || session?.activeModel?.modelId || '';
      if (label) {
        chip.textContent = label;
        chip.title = session?.activeModel?.modelId || label;
        chip.classList.remove('hidden');
      } else {
        chip.classList.add('hidden');
      }
    }
  }

  // ---------- Tab 1: 实时上下文 ----------

  function build100Cells(breakdown, denomTokens) {
    const cells = [];
    if (denomTokens <= 0) {
      for (let i = 0; i < 100; i++) cells.push({ key: 'free', tokens: 0 });
      return cells;
    }
    const entries = CATEGORIES.map((c) => ({
      key: c.key,
      tokens: Math.max(0, breakdown[c.key] || 0),
    }));
    const totalUsed = entries.reduce((s, e) => s + e.tokens, 0);
    const usedCellsTarget = Math.min(
      100,
      totalUsed > 0 ? Math.max(1, Math.round((totalUsed / denomTokens) * 100)) : 0,
    );

    // Largest-remainder method so cell counts match usedCellsTarget exactly
    const raw = entries.map((e) => {
      const exact = totalUsed > 0 ? (e.tokens / totalUsed) * usedCellsTarget : 0;
      return { ...e, count: Math.floor(exact), frac: exact - Math.floor(exact) };
    });
    let assigned = raw.reduce((s, r) => s + r.count, 0);
    const byFrac = [...raw].sort((a, b) => b.frac - a.frac);
    let idx = 0;
    while (assigned < usedCellsTarget && idx < byFrac.length) {
      if (byFrac[idx].tokens > 0) {
        byFrac[idx].count += 1;
        assigned += 1;
      }
      idx += 1;
    }

    for (const r of raw) {
      for (let i = 0; i < r.count; i++) {
        cells.push({ key: r.key, tokens: r.tokens });
      }
    }
    while (cells.length < 100) {
      cells.push({ key: 'free', tokens: Math.max(0, denomTokens - totalUsed) });
    }
    return cells.slice(0, 100);
  }

  function renderWaterfallSvg(turns, compactions, sweetSpotTokens) {
    if (!Array.isArray(turns) || turns.length === 0) {
      return '<div class="notice-banner">暂无足够轮次数据，产生多轮模型交互后将绘制上下文增长瀑布图。</div>';
    }

    const W = 460;
    const H = 132;
    const padL = 42;
    const padR = 12;
    const padT = 14;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxCtx = Math.max(
      1000,
      ...turns.map((t) => Number(t.totalTokens ?? t.contextTokens ?? 0)),
    );
    const showSweet = sweetSpotTokens > 0 && maxCtx >= sweetSpotTokens * 0.45;
    const yMax = Math.max(maxCtx * 1.15, showSweet ? sweetSpotTokens * 1.1 : maxCtx * 1.15);

    const xAt = (i) =>
      turns.length === 1 ? padL + plotW / 2 : padL + (i / (turns.length - 1)) * plotW;
    const yAt = (val) => padT + plotH - Math.min(1, Math.max(0, val / yMax)) * plotH;

    const pts = turns.map((t, i) => {
      const tok = Number(t.totalTokens ?? t.contextTokens ?? 0);
      return {
        i,
        x: xAt(i),
        y: yAt(tok),
        tok,
        out: Number(t.outputTokens ?? 0),
        stepIndex: t.stepIndex ?? i + 1,
        turn: Number.isFinite(Number(t.turnIndex)) ? Number(t.turnIndex) + 1 : (t.turn ?? i + 1),
      };
    });

    const lineD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

    // Y ticks
    const yTicks = [0, 0.5, 1].map((frac) => {
      const val = yMax * frac;
      const y = yAt(val);
      return `
        <line class="chart-grid-line" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" />
        <text class="chart-axis-text" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(fmtTokens(val))}</text>
      `;
    }).join('');

    // Sweet spot reference line
    let sweetSvg = '';
    if (showSweet) {
      const sy = yAt(sweetSpotTokens);
      sweetSvg = `
        <line class="chart-sweet-line" x1="${padL}" y1="${sy.toFixed(1)}" x2="${W - padR}" y2="${sy.toFixed(1)}" />
        <text class="chart-axis-text" x="${W - padR - 2}" y="${(sy - 3).toFixed(1)}" text-anchor="end" fill="var(--p-warn)">${esc(fmtTokens(sweetSpotTokens))} 黄金区</text>
      `;
    }

    // Compaction markers
    const compactSet = new Map();
    if (Array.isArray(compactions)) {
      for (const c of compactions) {
        if (c.stepIndex !== undefined) compactSet.set(c.stepIndex, c);
      }
    }
    let compactSvg = '';
    for (const p of pts) {
      const c = compactSet.get(p.stepIndex);
      if (c) {
        const saved = Number(c.savedTokens || Math.max(0, (c.beforeTokens || 0) - (c.afterTokens || 0)));
        compactSvg += `
          <line class="chart-compact-line" x1="${p.x.toFixed(1)}" y1="${padT}" x2="${p.x.toFixed(1)}" y2="${padT + plotH}" />
          <text class="chart-axis-text" x="${Math.min(W - padR - 4, p.x + 3).toFixed(1)}" y="${padT + 9}" fill="var(--p-healthy)">-${esc(fmtTokens(saved))}</text>
        `;
      }
    }

    // Interactive points
    const dotsSvg = pts
      .map((p) => {
        const isComp = compactSet.has(p.stepIndex);
        const c = compactSet.get(p.stepIndex);
        const tt = encodeURIComponent(
          JSON.stringify({
            title: `第 ${p.turn} 轮 (Step #${p.stepIndex})`,
            rows: [
              ['上下文', `${fmtExactTokens(p.tok)} tok`],
              ['本轮输出', `${fmtExactTokens(p.out)} tok`],
              ...(c
                ? [['/compact 节省', `-${fmtTokens(c.savedTokens || 0)} (${fmtPct(c.savedPercent || 0, 1)})`]]
                : []),
            ],
          }),
        );
        return `
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isComp ? 3.8 : 2.6}" fill="${isComp ? 'var(--p-healthy)' : 'var(--p-primary)'}" />
          <circle class="chart-hit" data-tooltip="${tt}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="10" fill="transparent" />
        `;
      })
      .join('');

    // X-axis labels (first, middle, last)
    const xLabelIdxs =
      pts.length <= 2 ? pts.map((_, i) => i) : [0, Math.floor((pts.length - 1) / 2), pts.length - 1];
    const xLabels = [...new Set(xLabelIdxs)]
      .map((i) => {
        const p = pts[i];
        return `<text class="chart-axis-text" x="${p.x.toFixed(1)}" y="${H - 5}" text-anchor="middle">T${p.turn}</text>`;
      })
      .join('');

    return `
      <div class="svg-wrap">
        <svg class="svg-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="wfGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--p-primary)" stop-opacity="0.26" />
              <stop offset="100%" stop-color="var(--p-primary)" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          ${yTicks}
          ${sweetSvg}
          <path d="${areaD}" fill="url(#wfGrad)" />
          <path d="${lineD}" fill="none" stroke="var(--p-primary)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          ${compactSvg}
          ${dotsSvg}
          ${xLabels}
        </svg>
      </div>
    `;
  }

  function renderContextTab(payload) {
    const panel = $('panel-context');
    if (!panel) return;
    const session = payload?.session;
    const meta = payload?.meta;

    if (!session || session.error || !session.currentContext || (session.totals?.turnCount || 0) === 0) {
      const msg = session?.error
        ? `读取上下文失败：${session.error}`
        : '当前会话尚未产生模型响应，发送首条消息后将自动展示实时上下文剖析。';
      panel.innerHTML = `
        <div class="empty-state">
          <img class="empty-emblem" src="/assets/empty-pulse.png" alt="" onerror="this.classList.add('hidden')" />
          <div class="empty-title">等待会话上下文数据</div>
          <div class="empty-desc">${esc(msg)}</div>
        </div>
      `;
      return;
    }

    const activeModel = session.activeModel || {};
    const ctxWindow = Number(activeModel.contextWindow || 200000);
    const sweetSpot = Number(activeModel.sweetSpotTokens || 200000);
    const curTokens = Number(session.currentContext.totalTokens || 0);
    const usagePct =
      Number.isFinite(Number(session.currentContext.usagePercent))
        ? Number(session.currentContext.usagePercent)
        : ctxWindow > 0
          ? (curTokens / ctxWindow) * 100
          : 0;
    const remainingTokens = Math.max(0, ctxWindow - curTokens);
    const health = normalizeHealth(session);
    const breakdown = getBreakdownValues(session);
    const breakdownSum = CATEGORIES.reduce((s, c) => s + (breakdown[c.key] || 0), 0);
    const totals = session.totals || {};
    const cacheHitPct = Number(totals.cacheHitRate || 0);
    const compactions = Array.isArray(session.compactions) ? session.compactions : [];
    const offenders = Array.isArray(session.topOffenders) ? session.topOffenders.slice(0, 8) : [];
    const turns = Array.isArray(session.turns) ? session.turns : [];

    // Gauge bar segments (% of full contextWindow)
    const segsHtml = CATEGORIES.map((c) => {
      const tok = breakdown[c.key] || 0;
      const pct = ctxWindow > 0 ? (tok / ctxWindow) * 100 : 0;
      if (pct <= 0) return '';
      return `<div class="gauge-seg" style="width:${Math.min(100, pct).toFixed(3)}%;background:var(${c.colorVar})" title="${esc(c.label)}: ${esc(fmtExactTokens(tok))} (${pct.toFixed(2)}%)"></div>`;
    }).join('');

    // Sweet spot marker position
    const sweetPct = ctxWindow > 0 ? Math.min(98, Math.max(2, (sweetSpot / ctxWindow) * 100)) : 0;
    const sweetAlign = sweetPct < 18 ? 'align-left' : sweetPct > 82 ? 'align-right' : '';
    const sweetHtml =
      sweetSpot > 0 && sweetSpot < ctxWindow
        ? `
          <div class="sweet-marker" style="left:${sweetPct.toFixed(2)}%"></div>
          <div class="sweet-label mono ${sweetAlign}" style="left:${sweetPct.toFixed(2)}%">${esc(fmtTokens(sweetSpot))} 黄金注意力区</div>
        `
        : '';

    // 100-Cell Proportional Grid
    const cellDenom = state.cellMode === 'used' ? Math.max(1, breakdownSum) : ctxWindow;
    const cells = build100Cells(breakdown, cellDenom);
    const cellsHtml = cells
      .map((cell) => {
        if (cell.key === 'free') {
          return `<div class="ctx-cell" title="剩余空闲窗口：${esc(fmtTokens(remainingTokens))}"></div>`;
        }
        const metaCat = CAT_MAP[cell.key];
        const share = cellDenom > 0 ? ((cell.tokens / cellDenom) * 100).toFixed(1) : '0.0';
        return `<div class="ctx-cell cat-${esc(cell.key)}" title="${esc(metaCat?.label || cell.key)}：${esc(fmtExactTokens(cell.tokens))} tok (${share}%)"></div>`;
      })
      .join('');

    // Category Breakdown Table
    const catRowsHtml = CATEGORIES.map((c) => {
      const tok = breakdown[c.key] || 0;
      const pctUsed = breakdownSum > 0 ? (tok / breakdownSum) * 100 : 0;
      const pctWin = ctxWindow > 0 ? (tok / ctxWindow) * 100 : 0;
      return `
        <div class="cat-row">
          <div class="cat-name">
            <span class="cat-dot" style="background:var(${c.colorVar})"></span>
            <span>${esc(c.label)}</span>
          </div>
          <div class="cat-tokens mono">${esc(fmtTokens(tok))}</div>
          <div class="cat-pct mono" title="占窗口 ${pctWin.toFixed(2)}%">${pctUsed.toFixed(1)}%</div>
        </div>
      `;
    }).join('');

    // Top 8 Offenders
    const offendersHtml =
      offenders.length === 0
        ? '<div class="notice-banner">当前上下文非常轻量，尚无显著高占用工具调用。</div>'
        : `<div class="offender-list">${offenders
            .map((o) => {
              const cat = CAT_MAP[o.category] || CAT_MAP.conversation;
              const pct = Number(o.percentOfContext || (curTokens > 0 ? (o.tokens / curTokens) * 100 : 0));
              const hasFile = Boolean(o.filePath);
              const displayTitle = hasFile
                ? basename(o.filePath)
                : o.summary || o.toolName || `Step #${o.stepIndex}`;
              const subHint = hasFile ? o.filePath : o.toolName || '';
              return `
                <div class="offender-row${hasFile ? ' clickable' : ''}" ${
                  hasFile ? `data-open-file="${esc(o.filePath)}" tabindex="0" role="button"` : ''
                } title="${esc(subHint || displayTitle)}">
                  <div class="offender-top">
                    <div class="offender-main">
                      <span class="offender-tag" style="background:color-mix(in srgb, var(${cat.colorVar}) 16%, transparent);color:var(${cat.colorVar})">${esc(cat.short)}</span>
                      <span class="offender-summary">${esc(displayTitle)}</span>
                      ${
                        hasFile
                          ? '<span class="open-link-hint" title="在编辑器中打开"><svg class="icon" viewBox="0 0 16 16"><path d="M6.5 3.5H4a1 1 0 0 0-1 1v7.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V9.5"/><path d="M9.5 3.5h3v3M12.5 3.5l-5 5"/></svg></span>'
                          : ''
                      }
                    </div>
                    <div class="offender-metrics mono">
                      <span style="color:var(--p-fg);font-weight:600">${esc(fmtTokens(o.tokens))}</span>
                      <span style="color:var(--p-fg-muted)">${pct.toFixed(1)}%</span>
                    </div>
                  </div>
                  <div class="offender-bar-track">
                    <div class="offender-bar-fill" style="width:${Math.min(100, Math.max(2, pct)).toFixed(1)}%;background:var(${cat.colorVar})"></div>
                  </div>
                </div>
              `;
            })
            .join('')}</div>`;

    // Safe /compact button state
    const isIdle = (meta?.runState || 'RUN_STATE_IDLE') === 'RUN_STATE_IDLE';
    const hasConv = Boolean(payload?.conversationId || getConvId());
    const canCompact = isIdle && hasConv && !state.compactSending;

    const feedbackHtml =
      state.compactFeedback && Date.now() - state.compactFeedback.ts < 12000
        ? `<div class="compact-feedback ${state.compactFeedback.type}">${esc(state.compactFeedback.text)}</div>`
        : '';

    const confirmHtml = state.compactConfirming
      ? `
        <div class="compact-confirm">
          <span>确认向当前会话发送 <code>/compact</code> 压缩上下文？</span>
          <div class="compact-confirm-actions">
            <button class="btn btn-primary" type="button" id="btn-compact-confirm"${state.compactSending ? ' disabled' : ''}>${state.compactSending ? '发送中…' : '确认压缩'}</button>
            <button class="btn" type="button" id="btn-compact-cancel">取消</button>
          </div>
        </div>
      `
      : '';

    panel.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">上下文窗口占用</span>
            <span class="pill pill-${health}">${healthLabel(health)}</span>
          </div>
          <span class="card-meta mono">${esc(activeModel.label || activeModel.modelId || '默认模型')}</span>
        </div>

        <div class="gauge-hero">
          <div class="gauge-pct mono ${health}">${usagePct.toFixed(1)}%</div>
          <div class="gauge-fraction mono">
            <strong>${esc(fmtTokens(curTokens))}</strong>
            <span class="denom">/ ${esc(fmtTokens(ctxWindow))}</span>
          </div>
        </div>

        <div class="gauge-bar-wrap">
          <div class="gauge-track">${segsHtml}</div>
          ${sweetHtml}
        </div>

        <div class="gauge-foot">
          <div class="gauge-foot-items">
            <span>缓存命中 <strong class="mono">${cacheHitPct.toFixed(1)}%</strong></span>
            <span>轮次 <strong class="mono">${totals.turnCount || 0}</strong></span>
            <span>剩余 <strong class="mono">${esc(fmtTokens(remainingTokens))}</strong></span>
          </div>
          ${
            compactions.length > 0
              ? `<span class="pill pill-healthy">已压缩 ${compactions.length} 次</span>`
              : ''
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">上下文构成矩阵</span>
            <span class="card-meta">100 格比例</span>
          </div>
          <div class="mini-switch" role="group" aria-label="矩阵基准切换">
            <button type="button" data-cell-mode="window" class="${state.cellMode === 'window' ? 'active' : ''}">占窗口</button>
            <button type="button" data-cell-mode="used" class="${state.cellMode === 'used' ? 'active' : ''}">占已用</button>
          </div>
        </div>

        <div class="cell-grid">${cellsHtml}</div>
        <div class="cat-table">${catRowsHtml}</div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">Top 8 上下文占用项</span>
          </div>
          <span class="card-meta">自上次压缩以来</span>
        </div>
        ${offendersHtml}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">逐轮上下文瀑布图</span>
          </div>
          <span class="card-meta mono">${turns.length} 轮</span>
        </div>
        ${renderWaterfallSvg(turns, compactions, sweetSpot)}
      </div>

      <div class="card compact-card">
        <div class="compact-row">
          <div class="compact-copy">
            <div class="compact-title">安全上下文压缩</div>
            <div class="compact-hint">${
              isIdle
                ? '会话当前空闲，可安全发送 /compact 保留摘要并释放上下文。'
                : '代理正在运行中，等待空闲状态后即可启用一键压缩。'
            }</div>
          </div>
          <button class="btn ${health !== 'healthy' ? 'btn-warn' : ''}" type="button" id="btn-compact-trigger"${
            canCompact ? '' : ' disabled'
          }>一键 /compact</button>
        </div>
        ${confirmHtml}
        ${feedbackHtml}
      </div>
    `;
  }

  // ---------- Tab 2: 额度与 Token ----------

  function renderQuotaCurveSvg(history, poolId) {
    const ptsRaw = [];
    for (const h of Array.isArray(history) ? history : []) {
      if (!h || typeof h !== 'object') continue;
      const nested = poolId && h.pools ? h.pools[poolId] : null;
      if (nested && typeof nested === 'object') {
        const pct = Number(
          nested.remainingPercent ?? (Number(nested.remainingFraction || 0) * 100),
        );
        ptsRaw.push({
          ts: h.ts || Date.parse(h.at || h.timestamp || '') || 0,
          pct,
          reset: Boolean(h.isReset || h.resetEvent),
        });
      } else if (!h.pools && (!poolId || !h.poolId || h.poolId === poolId)) {
        const pct = Number(h.remainingPercent ?? (Number(h.remainingFraction || 0) * 100));
        ptsRaw.push({
          ts: h.ts || Date.parse(h.at || h.timestamp || '') || 0,
          pct,
          reset: Boolean(h.isReset || h.resetEvent),
        });
      }
    }
    if (ptsRaw.length < 2) {
      return '<div class="notice-banner">已开始记录订阅额度快照，持续交互 2 个采样点后将呈现实时额度变化曲线。</div>';
    }

    const W = 460;
    const H = 128;
    const padL = 40;
    const padR = 12;
    const padT = 14;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const vals = ptsRaw.map((p) => p.pct);
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    // Smart Y zoom so small 0.1%-2% drops are clearly legible
    const span = Math.max(2, maxVal - minVal);
    const yMin = Math.max(0, Math.floor(minVal - span * 0.25));
    const yMax = Math.min(100, Math.ceil(maxVal + span * 0.2));
    const yRange = Math.max(1, yMax - yMin);

    const xAt = (i) => padL + (i / (ptsRaw.length - 1)) * plotW;
    const yAt = (v) => padT + plotH - ((v - yMin) / yRange) * plotH;

    const pts = ptsRaw.map((p, i) => ({
      x: xAt(i),
      y: yAt(p.pct),
      pct: p.pct,
      ts: p.ts,
      reset: p.reset,
    }));

    const lineD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

    const yTicks = [yMin, (yMin + yMax) / 2, yMax].map((val) => {
      const y = yAt(val);
      return `
        <line class="chart-grid-line" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" />
        <text class="chart-axis-text" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${val.toFixed(val % 1 === 0 ? 0 : 1)}%</text>
      `;
    }).join('');

    const dots = pts
      .map((p) => {
        const tt = encodeURIComponent(
          JSON.stringify({
            title: p.ts ? fmtClockShort(p.ts) : '额度快照',
            rows: [
              ['剩余额度', `${p.pct.toFixed(2)}%`],
              ...(p.reset ? [['事件', '检测到额度重置']] : []),
            ],
          }),
        );
        return `
          ${p.reset ? `<line class="chart-compact-line" x1="${p.x.toFixed(1)}" y1="${padT}" x2="${p.x.toFixed(1)}" y2="${padT + plotH}" />` : ''}
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.reset ? 3.5 : 2.3}" fill="${p.reset ? 'var(--p-healthy)' : 'var(--tok-cache)'}" />
          <circle class="chart-hit" data-tooltip="${tt}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="9" fill="transparent" />
        `;
      })
      .join('');

    const xIdxs = pts.length <= 2 ? [0, pts.length - 1] : [0, Math.floor((pts.length - 1) / 2), pts.length - 1];
    const xLabels = [...new Set(xIdxs)]
      .map((i) => `<text class="chart-axis-text" x="${pts[i].x.toFixed(1)}" y="${H - 5}" text-anchor="middle">${esc(fmtClockShort(pts[i].ts) || `#${i + 1}`)}</text>`)
      .join('');

    return `
      <div class="svg-wrap">
        <svg class="svg-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="quotaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--tok-cache)" stop-opacity="0.28" />
              <stop offset="100%" stop-color="var(--tok-cache)" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          ${yTicks}
          <path d="${areaD}" fill="url(#quotaGrad)" />
          <path d="${lineD}" fill="none" stroke="var(--tok-cache)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          ${dots}
          ${xLabels}
        </svg>
      </div>
    `;
  }

  function renderQuotaBucketRow(bucket) {
    if (!bucket || typeof bucket !== 'object') return '';
    const isWeekly = bucket.windowType === 'weekly';
    const label = bucket.windowLabel || (isWeekly ? '每周额度' : '5 小时额度');
    const pct = Number(bucket.remainingPercent ?? (Number(bucket.remainingFraction || 0) * 100));
    const usedPct = Number.isFinite(Number(bucket.usedPercent))
      ? Number(bucket.usedPercent)
      : Math.max(0, Math.min(100, 100 - pct));
    const lvl = quotaLevel(pct);
    const hasReset = Boolean(bucket.resetTime);
    const resetText = hasReset
      ? fmtCountdown(bucket.resetTime, isWeekly ? 'weekly' : '5h')
      : '待开始计周期';
    const sessDelta = Number(bucket.sessionDeltaPercent || 0);
    const deltaStr =
      Number.isFinite(sessDelta) && Math.abs(sessDelta) >= 0.0005
        ? `本会话 ${fmtDeltaPct(sessDelta)}`
        : '本会话 0.00%';

    return `
      <div class="bucket-row">
        <div class="bucket-head">
          <span class="bucket-label">
            <span class="cycle-pill ${isWeekly ? 'cycle-pill-weekly' : 'cycle-pill-5h'}">${esc(label)}</span>
          </span>
          <span class="bucket-right mono">
            <span class="pool-pct ${lvl}">${pct.toFixed(1)}%</span>
            <span class="pool-used-sub">已用 ${usedPct.toFixed(1)}%</span>
          </span>
        </div>
        <div class="progress-track" title="${esc(label)}：剩余 ${pct.toFixed(2)}% · 已用 ${usedPct.toFixed(2)}%">
          <div class="progress-fill ${lvl}" style="width:${Math.min(100, Math.max(0, pct)).toFixed(2)}%"></div>
        </div>
        <div class="pool-meta">
          <span class="mono"${
            hasReset
              ? ` data-reset-ts="${esc(bucket.resetTime)}" data-reset-window="${isWeekly ? 'weekly' : '5h'}"`
              : ''
          }>${esc(resetText)}</span>
          <span class="mono">${esc(deltaStr)}</span>
        </div>
      </div>
    `;
  }

  function renderQuotaTab(payload) {
    const panel = $('panel-quota');
    if (!panel) return;
    const quota = payload?.quota || { available: false, groups: [], pools: [], history: [] };
    const rolling5h = payload?.rolling5h || null;
    const session = payload?.session;
    const rollup = payload?.rollup;
    const subagents = Array.isArray(payload?.subagents) ? payload.subagents : [];

    const groups = Array.isArray(quota.groups) && quota.groups.length > 0
      ? quota.groups
      : (Array.isArray(quota.pools) ? quota.pools : []).map((p) => ({
          groupId: p.poolId,
          name: p.name || p.poolId,
          models: p.models || [],
          isActiveGroup: p.poolId === quota.activePoolId,
          fiveHour: p.fiveHour || (p.windowType !== 'weekly' ? { ...p, bucketId: p.bucketId || p.poolId } : null),
          weekly: p.weekly || (p.windowType === 'weekly' ? { ...p, bucketId: p.bucketId || p.poolId } : null),
        }));

    const activeGroup = getActiveGroup(quota) || groups.find((g) => g.isActiveGroup) || groups[0] || null;

    // Collect selectable buckets for Quota History Curve
    const curveOptions = [];
    for (const g of groups) {
      const shortGroup = (g.name || g.groupId || '').replace(/模型组|共享额度池|额度池/g, '').trim() || g.groupId;
      if (g.fiveHour) {
        const bid = g.fiveHour.bucketId || `${g.groupId}-5h`;
        curveOptions.push({ id: bid, fallbackId: g.groupId, label: `${shortGroup} 5h` });
      }
      if (g.weekly) {
        const bid = g.weekly.bucketId || `${g.groupId}-weekly`;
        curveOptions.push({ id: bid, fallbackId: g.groupId, label: `${shortGroup} 周` });
      }
    }
    const defaultCurveId =
      activeGroup?.fiveHour?.bucketId ||
      activeGroup?.weekly?.bucketId ||
      curveOptions[0]?.id ||
      '';
    if (!state.selectedQuotaPoolId || !curveOptions.some((o) => o.id === state.selectedQuotaPoolId)) {
      state.selectedQuotaPoolId = defaultCurveId;
    }

    // 1. Subscription Tier & Model Group Cards (5h + Weekly stacked)
    const tierName =
      typeof quota.tier === 'string'
        ? quota.tier
        : quota.tier?.name || quota.tier?.label || 'Antigravity 订阅';

    let groupsHtml = '';
    if (!quota.available || groups.length === 0) {
      groupsHtml = '<div class="notice-banner">暂未从 Language Server 获取到订阅额度数据，当前仅展示本地精确 Token 账本。</div>';
    } else {
      groupsHtml = `<div class="pool-list">${groups
        .map((grp) => {
          const isActive = Boolean(grp.isActiveGroup || grp.groupId === quota.activeGroupId);
          const models = Array.isArray(grp.models) ? grp.models : [];
          const rowsHtml = [
            grp.fiveHour ? renderQuotaBucketRow(grp.fiveHour) : '',
            grp.weekly ? renderQuotaBucketRow(grp.weekly) : '',
          ]
            .filter(Boolean)
            .join('');

          return `
            <div class="pool-item${isActive ? ' active-pool' : ''}">
              <div class="pool-head">
                <div class="pool-name-wrap">
                  <span class="pool-name">${esc(grp.name || grp.displayName || grp.groupId)}</span>
                  ${isActive ? '<span class="pill pill-primary">当前组</span>' : ''}
                </div>
                <span class="card-meta mono">${models.length > 0 ? `${models.length} 模型` : ''}</span>
              </div>
              <div class="bucket-stack">${rowsHtml}</div>
              ${
                models.length > 0
                  ? `<div class="pool-models">${models
                      .slice(0, 6)
                      .map((m) => `<span class="model-pill">${esc(m.label || m.modelId)}</span>`)
                      .join('')}${models.length > 6 ? `<span class="model-pill">+${models.length - 6}</span>` : ''}</div>`
                  : ''
              }
            </div>
          `;
        })
        .join('')}</div>`;
    }

    // 2. Quota Delta Strip (5h & Weekly session deltas + burn rate & forecast)
    const h5 = activeGroup?.fiveHour || null;
    const wk = activeGroup?.weekly || null;
    const primaryBucket = h5 || wk || {};

    const h5SessDelta = Number(h5?.sessionDeltaPercent ?? 0);
    const h5LastStep = Number(h5?.lastStepDeltaPercent ?? 0);
    const wkSessDelta = Number(wk?.sessionDeltaPercent ?? 0);
    const wkLastStep = Number(wk?.lastStepDeltaPercent ?? 0);
    const burnRate = primaryBucket.burnRatePerHourPercent;
    const forecast = primaryBucket.forecastAtResetPercent;
    const willExhaust = Boolean(primaryBucket.willExhaustBeforeReset);
    const runwayMin = primaryBucket.estimatedRunwayMinutes;

    let forecastText = '—';
    let forecastCls = '';
    if (willExhaust) {
      forecastCls = 'critical';
      forecastText =
        Number.isFinite(Number(runwayMin)) && Number(runwayMin) > 0
          ? `预计 ${Math.round(Number(runwayMin))}m 耗尽`
          : '重置前可能耗尽';
    } else if (Number.isFinite(Number(forecast))) {
      const fVal = Math.max(0, Number(forecast));
      forecastCls = quotaLevel(fVal);
      forecastText = `剩 ${fVal.toFixed(1)}%`;
    }

    const deltaCardHtml = quota.available && activeGroup
      ? `
        <div class="card">
          <div class="card-header">
            <div class="card-title-group">
              <span class="card-title">额度变化指标</span>
            </div>
            <span class="card-meta">${esc(activeGroup.name || activeGroup.groupId)}</span>
          </div>
          <div class="kpi-grid-4">
            <div class="kpi-box">
              <div class="kpi-label">5h 本会话 Δ</div>
              <div class="kpi-value mono ${h5SessDelta < -5 ? 'warn' : ''}">${esc(fmtDeltaPct(h5SessDelta))}</div>
              <div class="kpi-sub mono">最近步 ${esc(fmtDeltaPct(h5LastStep))}</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-label">周额度 本会话 Δ</div>
              <div class="kpi-value mono ${wkSessDelta < -3 ? 'warn' : ''}">${esc(fmtDeltaPct(wkSessDelta))}</div>
              <div class="kpi-sub mono">最近步 ${esc(fmtDeltaPct(wkLastStep))}</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-label">5h 燃烧速率</div>
              <div class="kpi-value mono">${
                Number.isFinite(Number(burnRate)) && Number(burnRate) > 0
                  ? `${Number(burnRate).toFixed(1)}%/h`
                  : '—'
              }</div>
              <div class="kpi-sub mono">当前 5h 周期</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-label">重置前预测</div>
              <div class="kpi-value mono ${forecastCls}">${esc(forecastText)}</div>
              <div class="kpi-sub mono">按当前速率</div>
            </div>
          </div>
        </div>
      `
      : '';

    // 2.5. 5-Hour Rolling Summary Strip (right inside Tab 2!)
    const FAMILY_META = {
      gemini: { label: 'Gemini', colorVar: '--cat-file' },
      claude: { label: 'Claude', colorVar: '--cat-search' },
      openai: { label: 'OpenAI', colorVar: '--cat-conv' },
      other: { label: 'Other', colorVar: '--cat-command' },
    };
    let rolling5hCardHtml = '';
    if (rolling5h) {
      const r5Total = Number(rolling5h.totalTokens ?? rolling5h.grandTotalTokens ?? 0);
      const r5Sessions = Number(rolling5h.sessionCount ?? rolling5h.sessions ?? 0);
      const r5Turns = Number(rolling5h.turnCount ?? rolling5h.turns ?? 0);
      const r5Hit = Number(rolling5h.cacheHitRate || 0);
      const famObj = rolling5h.byFamily || {};
      const famList = Object.entries(famObj)
        .map(([key, v]) => ({
          key,
          ...(FAMILY_META[key] || { label: key, colorVar: '--cat-system' }),
          tokens: Number(v?.grandTotalTokens ?? v?.totalTokens ?? 0),
          percent: Number(v?.percent ?? (r5Total > 0 ? ((Number(v?.grandTotalTokens || 0) / r5Total) * 100) : 0)),
        }))
        .filter((f) => f.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens);

      const famBarHtml =
        famList.length > 0
          ? `
            <div class="family-bar-track">
              ${famList
                .map(
                  (f) =>
                    `<div class="family-bar-seg" style="width:${Math.max(2, f.percent).toFixed(1)}%;background:var(${f.colorVar})" title="${esc(f.label)}: ${esc(fmtTokens(f.tokens))} (${f.percent.toFixed(1)}%)"></div>`,
                )
                .join('')}
            </div>
            <div class="family-legend">
              ${famList
                .map(
                  (f) =>
                    `<span class="family-legend-item"><span class="cat-dot" style="background:var(${f.colorVar})"></span>${esc(f.label)} <strong class="mono">${f.percent.toFixed(1)}%</strong> <span class="mono" style="color:var(--p-fg-muted)">(${esc(fmtTokens(f.tokens))})</span></span>`,
                )
                .join('')}
            </div>
          `
          : '';

      rolling5hCardHtml = `
        <div class="card">
          <div class="card-header">
            <div class="card-title-group">
              <span class="card-title">近 5 小时窗口消耗总览</span>
              <span class="cycle-pill cycle-pill-5h">5h 滚动</span>
            </div>
            <span class="card-meta mono">命中率 ${r5Hit.toFixed(1)}%</span>
          </div>
          <div class="kpi-grid-2">
            <div class="kpi-box">
              <div class="kpi-label">近 5 小时总 Token</div>
              <div class="kpi-value mono">${esc(fmtTokens(r5Total))}</div>
              <div class="kpi-sub mono">输入 ${esc(fmtTokens(rolling5h.inputTokens || 0))} · 缓存 ${esc(fmtTokens(rolling5h.cacheReadTokens || 0))}</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-label">5h 活跃会话</div>
              <div class="kpi-value mono">${r5Sessions} 个</div>
              <div class="kpi-sub mono">共 ${r5Turns} 轮 · 输出 ${esc(fmtTokens(rolling5h.outputTokens || 0))}</div>
            </div>
          </div>
          ${famBarHtml}
          <div class="r5-note">Google AI Pro/Ultra 采用 5 小时滚动配额池（受周上限约束），上方实时百分比即为当前 5 小时周期剩余额度。</div>
        </div>
      `;
    }

    // 3. Quota Change Curve (toggle between 5h & weekly buckets)
    const poolSwitchHtml =
      curveOptions.length > 1
        ? `<div class="mini-switch">${curveOptions
            .slice(0, 4)
            .map(
              (opt) =>
                `<button type="button" data-quota-pool="${esc(opt.id)}" class="${
                  opt.id === state.selectedQuotaPoolId ? 'active' : ''
                }">${esc(opt.label)}</button>`,
            )
            .join('')}</div>`
        : '';

    const curveCardHtml = quota.available
      ? `
        <div class="card">
          <div class="card-header">
            <div class="card-title-group">
              <span class="card-title">额度变化曲线</span>
            </div>
            ${poolSwitchHtml}
          </div>
          ${renderQuotaCurveSvg(quota.history, state.selectedQuotaPoolId)}
        </div>
      `
      : '';

    // 4. Session Token Ledger (pure tokens — NO dollar cost estimates!)
    const main = rollup?.mainTotals || session?.totals || {};
    const comb = rollup?.combinedTotals || main;
    const hasSubs = (rollup?.subagentCount || 0) > 0;
    const mainCacheHit = Number(main.cacheHitRate || 0);

    const ledgerCardHtml = `
      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">本会话 Token 账本</span>
          </div>
          <span class="pill pill-healthy mono">缓存命中 ${mainCacheHit.toFixed(1)}%</span>
        </div>
        <div class="ledger-list">
          <div class="ledger-row">
            <span class="ledger-label"><span class="cat-dot" style="background:var(--tok-input)"></span>未命中缓存输入 (Uncached Input)</span>
            <span class="mono">${esc(fmtExactTokens(main.inputTokens || 0))}</span>
          </div>
          <div class="ledger-row">
            <span class="ledger-label"><span class="cat-dot" style="background:var(--tok-cache)"></span>缓存读取 (Cache Read)</span>
            <span class="mono">${esc(fmtExactTokens(main.cacheReadTokens || 0))}</span>
          </div>
          <div class="ledger-row">
            <span class="ledger-label"><span class="cat-dot" style="background:var(--tok-output)"></span>输出与思考 (Output + Thinking)</span>
            <span class="mono">${esc(fmtExactTokens(main.outputTokens || 0))}</span>
          </div>
          <div class="ledger-row total">
            <span class="ledger-label">主会话总计 (${main.turnCount || 0} 轮)</span>
            <span class="mono">${esc(fmtExactTokens(main.grandTotalTokens || 0))}</span>
          </div>
          ${
            hasSubs
              ? `
                <div class="ledger-row grand">
                  <span class="ledger-label">主会话 + ${rollup.subagentCount} 个子代理总计</span>
                  <span class="mono">${esc(fmtExactTokens(comb.grandTotalTokens || 0))}</span>
                </div>
              `
              : ''
          }
        </div>
      </div>
    `;

    // 5. Per-Model Breakdown Table
    const byModelObj = session?.byModel || {};
    const byModelList = Array.isArray(byModelObj)
      ? byModelObj
      : Object.entries(byModelObj).map(([modelId, v]) => ({ modelId, ...v }));

    const modelTableHtml =
      byModelList.length > 0
        ? `
          <div class="card">
            <div class="card-header">
              <div class="card-title-group">
                <span class="card-title">按模型 Token 明细</span>
              </div>
              <span class="card-meta">${byModelList.length} 个模型</span>
            </div>
            <div class="data-table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th class="num">轮次</th>
                    <th class="num">Input</th>
                    <th class="num">Cache</th>
                    <th class="num">Output</th>
                    <th class="num">总计</th>
                  </tr>
                </thead>
                <tbody>
                  ${byModelList
                    .map((m) => {
                      const total =
                        m.grandTotalTokens ??
                        (m.inputTokens || 0) + (m.cacheReadTokens || 0) + (m.outputTokens || 0);
                      return `
                        <tr>
                          <td>${esc(m.label || m.modelId)}</td>
                          <td class="num mono">${m.turnCount || m.turns || 0}</td>
                          <td class="num mono">${esc(fmtTokens(m.inputTokens || 0))}</td>
                          <td class="num mono">${esc(fmtTokens(m.cacheReadTokens || 0))}</td>
                          <td class="num mono">${esc(fmtTokens(m.outputTokens || 0))}</td>
                          <td class="num mono" style="font-weight:620">${esc(fmtTokens(total))}</td>
                        </tr>
                      `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        `
        : '';

    // 6. Subagents Tree
    const subagentsCardHtml =
      subagents.length > 0
        ? `
          <div class="card">
            <div class="card-header">
              <div class="card-title-group">
                <span class="card-title">子代理树 (Subagents)</span>
                <span class="pill pill-neutral mono">${subagents.length}</span>
              </div>
              <span class="card-meta mono">累计 ${esc(fmtTokens(rollup?.subagentTotals?.grandTotalTokens || 0))}</span>
            </div>
            <div class="nav-list">
              ${subagents
                .map((sub) => {
                  const isRun = sub.runState === 'RUN_STATE_RUNNING';
                  const subPct = Number(sub.currentContext?.usagePercent || 0);
                  const subTot = Number(sub.totals?.grandTotalTokens || 0);
                  return `
                    <button class="nav-row" type="button" data-open-conv="${esc(sub.id)}" title="点击切换查看子代理会话">
                      <div class="nav-row-left">
                        <div class="nav-row-title">
                          <span class="run-dot" style="background:${isRun ? 'var(--p-healthy)' : 'var(--p-fg-faint)'}"></span>
                          <span class="nav-row-title-text">${esc(sub.title || sub.id.slice(0, 12))}</span>
                        </div>
                        <div class="nav-row-sub">
                          <span>${esc(sub.activeModel?.label || sub.activeModel?.modelId || '—')}</span>
                          <span>·</span>
                          <span class="mono">Ctx ${subPct.toFixed(1)}%</span>
                        </div>
                      </div>
                      <div class="nav-row-right">
                        <div class="mono" style="font-weight:620;font-size:11.5px">${esc(fmtTokens(subTot))}</div>
                        <div style="font-size:10px;color:var(--p-fg-muted)">${isRun ? '运行中' : '空闲'}</div>
                      </div>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    panel.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">订阅额度</span>
            <span class="pill pill-primary">${esc(tierName)}</span>
          </div>
          ${
            quota.available
              ? `<span class="card-meta">${groups.length} 个模型组</span>`
              : ''
          }
        </div>
        ${groupsHtml}
      </div>
      ${deltaCardHtml}
      ${rolling5hCardHtml}
      ${curveCardHtml}
      ${ledgerCardHtml}
      ${modelTableHtml}
      ${subagentsCardHtml}
    `;
  }

  // ---------- Tab 3: 全局统计 ----------

  function renderDaily7dSvg(daily7d) {
    const days = Array.isArray(daily7d) ? daily7d : [];
    if (days.length === 0) {
      return '<div class="notice-banner">最近 7 天暂无本地会话 Token 记录。</div>';
    }

    const W = 460;
    const H = 144;
    const padL = 40;
    const padR = 10;
    const padT = 18;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const norm = days.map((d) => {
      const inp = Number(d.inputTokens || 0);
      const cache = Number(d.cacheReadTokens || 0);
      const out = Number(d.outputTokens || 0);
      const total = Number(d.grandTotalTokens ?? d.totalTokens ?? inp + cache + out);
      return {
        date: d.date || d.day || '',
        label: String(d.date || d.day || '').slice(5) || d.label || '',
        inp,
        cache,
        out,
        total,
        sessions: Number(d.sessionCount ?? d.sessions ?? 0),
        turns: Number(d.turnCount ?? d.turns ?? 0),
      };
    });

    const maxTot = Math.max(1000, ...norm.map((d) => d.total));
    const slotW = plotW / norm.length;
    const barW = Math.min(34, Math.max(12, slotW * 0.56));

    const yTicks = [0, 0.5, 1].map((frac) => {
      const val = maxTot * frac;
      const y = padT + plotH - frac * plotH;
      return `
        <line class="chart-grid-line" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" />
        <text class="chart-axis-text" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(fmtTokens(val))}</text>
      `;
    }).join('');

    const barsSvg = norm
      .map((d, i) => {
        const cx = padL + i * slotW + slotW / 2;
        const x = cx - barW / 2;
        const totH = (d.total / maxTot) * plotH;
        const denom = Math.max(1, d.inp + d.cache + d.out);
        const hCache = totH * (d.cache / denom);
        const hInp = totH * (d.inp / denom);
        const hOut = Math.max(0, totH - hCache - hInp);

        const yBase = padT + plotH;
        const yCache = yBase - hCache;
        const yInp = yCache - hInp;
        const yOut = yInp - hOut;

        const tt = encodeURIComponent(
          JSON.stringify({
            title: `${d.date || d.label}`,
            rows: [
              ['总计', `${fmtTokens(d.total)} tok`],
              ['Cache Read', fmtTokens(d.cache)],
              ['Uncached Input', fmtTokens(d.inp)],
              ['Output', fmtTokens(d.out)],
              ['会话 / 轮次', `${d.sessions} 会话 · ${d.turns} 轮`],
            ],
          }),
        );

        return `
          <g class="chart-hit" data-tooltip="${tt}">
            ${hCache > 0.5 ? `<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCache.toFixed(1)}" fill="var(--tok-cache)" rx="1.5" />` : ''}
            ${hInp > 0.5 ? `<rect x="${x.toFixed(1)}" y="${yInp.toFixed(1)}" width="${barW.toFixed(1)}" height="${hInp.toFixed(1)}" fill="var(--tok-input)" rx="1.5" />` : ''}
            ${hOut > 0.5 ? `<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOut.toFixed(1)}" fill="var(--tok-output)" rx="1.5" />` : ''}
            ${d.total > 0 ? `<text class="chart-axis-text" x="${cx.toFixed(1)}" y="${Math.max(10, yOut - 4).toFixed(1)}" text-anchor="middle">${esc(fmtTokens(d.total))}</text>` : ''}
            <text class="chart-axis-text" x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(d.label)}</text>
            <rect x="${(cx - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent" />
          </g>
        `;
      })
      .join('');

    return `
      <div class="svg-wrap">
        <svg class="svg-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          ${yTicks}
          ${barsSvg}
        </svg>
      </div>
      <div class="legend-row">
        <span class="legend-item"><span class="cat-dot" style="background:var(--tok-cache)"></span>Cache Read</span>
        <span class="legend-item"><span class="cat-dot" style="background:var(--tok-input)"></span>Uncached Input</span>
        <span class="legend-item"><span class="cat-dot" style="background:var(--tok-output)"></span>Output</span>
      </div>
    `;
  }

  function renderGlobalTab(payload) {
    const panel = $('panel-global');
    if (!panel) return;
    const g = payload?.global;

    if (!g || g.error) {
      panel.innerHTML = `
        <div class="empty-state">
          <div class="empty-title">暂未获取到全局统计</div>
          <div class="empty-desc">${esc(g?.error || '正在扫描本地历史会话…')}</div>
        </div>
      `;
      return;
    }

    const r5 = g.rolling5h || {};
    const today = g.today || {};
    const surfaces = g.surfaces || {};
    const byModelObj = g.byModel || {};
    const byModelList = (Array.isArray(byModelObj)
      ? byModelObj
      : Object.entries(byModelObj).map(([modelId, v]) => ({ modelId, ...v }))
    ).sort(
      (a, b) =>
        (b.grandTotalTokens ?? b.totalTokens ?? 0) - (a.grandTotalTokens ?? a.totalTokens ?? 0),
    );
    const totalModelTok = byModelList.reduce(
      (s, m) => s + Number(m.grandTotalTokens ?? m.totalTokens ?? 0),
      0,
    );
    const topSessions = Array.isArray(g.topSessions) ? g.topSessions.slice(0, 10) : [];

    // Surface badges
    const surfaceItems = Array.isArray(surfaces)
      ? surfaces
      : Object.entries(surfaces).map(([name, v]) => ({ name, ...v }));
    const surfaceHtml =
      surfaceItems.length > 0
        ? `<div class="pool-models" style="margin-top:8px">${surfaceItems
            .map((s) => {
              const label =
                s.name === 'antigravity' || s.name === 'desktop'
                  ? 'Desktop'
                  : s.name === 'antigravity-cli' || s.name === 'cli'
                    ? 'CLI'
                    : s.name === 'antigravity-ide' || s.name === 'ide'
                      ? 'IDE'
                      : s.name;
              const cnt = s.sessionCount ?? s.sessions ?? 0;
              const tok = s.grandTotalTokens ?? s.totalTokens ?? 0;
              return `<span class="model-pill mono">${esc(label)}: ${cnt} 会话 · ${esc(fmtTokens(tok))}</span>`;
            })
            .join('')}</div>`
        : '';

    const r5Tot = r5.grandTotalTokens ?? r5.totalTokens ?? 0;
    const todayTot = today.grandTotalTokens ?? today.totalTokens ?? 0;
    const r5Hit = Number(r5.cacheHitRate || 0);
    const todayHit = Number(today.cacheHitRate || 0);

    // Model distribution
    const palette = ['--cat-system', '--cat-file', '--cat-conv', '--cat-search', '--cat-command'];
    const distHtml =
      byModelList.length === 0
        ? '<div class="notice-banner">暂无模型分布数据。</div>'
        : `<div class="dist-list">${byModelList
            .slice(0, 8)
            .map((m, idx) => {
              const tok = Number(m.grandTotalTokens ?? m.totalTokens ?? 0);
              const pct = totalModelTok > 0 ? (tok / totalModelTok) * 100 : 0;
              const colorVar = palette[idx % palette.length];
              return `
                <div class="dist-item">
                  <div class="dist-head">
                    <span>${esc(m.label || m.modelId)}</span>
                    <span class="mono" style="color:var(--p-fg-muted)"><strong style="color:var(--p-fg)">${esc(fmtTokens(tok))}</strong> · ${pct.toFixed(1)}%</span>
                  </div>
                  <div class="dist-track">
                    <div class="dist-fill" style="width:${Math.min(100, Math.max(1.5, pct)).toFixed(1)}%;background:var(${colorVar})"></div>
                  </div>
                </div>
              `;
            })
            .join('')}</div>`;

    // Top 10 sessions
    const sessionsHtml =
      topSessions.length === 0
        ? '<div class="notice-banner">暂未扫描到历史会话。</div>'
        : `<div class="nav-list">${topSessions
            .map((s, idx) => {
              const id = s.conversationId || s.id || '';
              const title = s.title || (id ? `会话 ${id.slice(0, 12)}` : '未命名会话');
              const tok = Number(s.grandTotalTokens ?? s.totalTokens ?? 0);
              const surf =
                s.surface === 'antigravity'
                  ? 'Desktop'
                  : s.surface === 'antigravity-cli'
                    ? 'CLI'
                    : s.surface === 'antigravity-ide'
                      ? 'IDE'
                      : s.surface || 'Desktop';
              return `
                <button class="nav-row" type="button" data-open-conv="${esc(id)}" title="点击打开会话 (${esc(id)})">
                  <div class="nav-row-left">
                    <div class="nav-row-title">
                      <span class="mono" style="color:var(--p-fg-muted);font-size:10.5px">#${idx + 1}</span>
                      <span class="nav-row-title-text">${esc(title)}</span>
                    </div>
                    <div class="nav-row-sub">
                      <span class="surface-pill">${esc(surf)}</span>
                      <span>${esc(s.activeModelLabel || s.primaryModelLabel || s.activeModel || s.primaryModel || s.modelLabel || s.modelId || '—')}</span>
                      ${s.lastTimestamp || s.updatedAt || s.mtimeMs ? `<span>· ${esc(fmtRelTime(s.lastTimestamp || s.updatedAt || s.mtimeMs))}</span>` : ''}
                    </div>
                  </div>
                  <div class="nav-row-right">
                    <div class="mono" style="font-weight:620;font-size:11.5px">${esc(fmtTokens(tok))}</div>
                    <div class="mono" style="font-size:10px;color:var(--p-fg-muted)">${s.turnCount || s.turns || 0} 轮</div>
                  </div>
                </button>
              `;
            })
            .join('')}</div>`;

    panel.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">滚动窗口与今日汇总</span>
          </div>
          <span class="card-meta">Desktop · CLI · IDE</span>
        </div>
        <div class="kpi-grid-2">
          <div class="kpi-box">
            <div class="kpi-label">近 5 小时滚动窗口</div>
            <div class="kpi-value mono">${esc(fmtTokens(r5Tot))}</div>
            <div class="kpi-sub mono">${r5.sessionCount ?? r5.sessions ?? 0} 会话 · ${r5.turnCount ?? r5.turns ?? 0} 轮 · 命中 ${r5Hit.toFixed(0)}%</div>
          </div>
          <div class="kpi-box">
            <div class="kpi-label">今日累计 Token</div>
            <div class="kpi-value mono">${esc(fmtTokens(todayTot))}</div>
            <div class="kpi-sub mono">${today.sessionCount ?? today.sessions ?? 0} 会话 · ${today.turnCount ?? today.turns ?? 0} 轮 · 命中 ${todayHit.toFixed(0)}%</div>
          </div>
        </div>
        ${surfaceHtml}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">最近 7 天 Token 堆叠趋势</span>
          </div>
          <span class="card-meta">纯 Token 用量</span>
        </div>
        ${renderDaily7dSvg(g.daily7d)}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">模型分布</span>
          </div>
          <span class="card-meta mono">总计 ${esc(fmtTokens(totalModelTok))}</span>
        </div>
        ${distHtml}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-title">Top 10 高消耗会话</span>
          </div>
          <span class="card-meta">点击直达会话</span>
        </div>
        ${sessionsHtml}
      </div>
    `;
  }

  // ---------- Event Delegation & Interactions ----------

  // Tab bar switching
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.tab;
      if (!next || next === state.tab) return;
      state.tab = next;
      document.querySelectorAll('.tab-btn').forEach((b) => {
        const active = b.dataset.tab === next;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.dataset.panel === next);
      });
      if (next === 'global' && Date.now() - state.globalLastFetch > 5000) {
        pollGlobal(false);
      } else if (next === 'context' && state.sessionPayload) {
        renderContextTab(state.sessionPayload);
      } else if (next === 'quota' && state.sessionPayload) {
        renderQuotaTab(state.sessionPayload);
      }
    });
  });

  // Manual refresh button
  const refreshBtn = $('btn-refresh');
  refreshBtn?.addEventListener('click', async () => {
    refreshBtn.classList.add('spinning');
    try {
      await pollSession(true);
      if (state.tab === 'global') {
        await pollGlobal(true);
      }
    } finally {
      setTimeout(() => refreshBtn.classList.remove('spinning'), 320);
    }
  });

  // Delegated clicks inside main content
  const mainEl = $('main-content');
  mainEl?.addEventListener('click', async (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;

    // 100-cell mode toggle
    const cellBtn = target.closest('[data-cell-mode]');
    if (cellBtn) {
      const mode = cellBtn.getAttribute('data-cell-mode');
      if (mode && mode !== state.cellMode) {
        state.cellMode = mode;
        if (state.sessionPayload) renderContextTab(state.sessionPayload);
      }
      return;
    }

    // Quota curve pool switch
    const poolBtn = target.closest('[data-quota-pool]');
    if (poolBtn) {
      const pid = poolBtn.getAttribute('data-quota-pool') || '';
      if (pid && pid !== state.selectedQuotaPoolId) {
        state.selectedQuotaPoolId = pid;
        if (state.sessionPayload) renderQuotaTab(state.sessionPayload);
      }
      return;
    }

    // Open file in Antigravity aux pane fileView
    const fileRow = target.closest('[data-open-file]');
    if (fileRow) {
      const filePath = fileRow.getAttribute('data-open-file');
      if (filePath) {
        try {
          window.sidecar?.ui?.toggleAuxPane?.({
            tabType: 'fileView',
            uri: 'file://' + encodeURI(filePath),
          });
        } catch {
          // ignore outside host
        }
      }
      return;
    }

    // Open conversation (subagent or top session)
    const convRow = target.closest('[data-open-conv]');
    if (convRow) {
      const cid = convRow.getAttribute('data-open-conv');
      if (cid) {
        try {
          window.sidecar?.ui?.toggleConversation?.(cid);
        } catch {
          // ignore outside host
        }
      }
      return;
    }

    // Safe one-click /compact inline confirmation flow
    if (target.closest('#btn-compact-trigger')) {
      state.compactConfirming = true;
      state.compactFeedback = null;
      if (state.sessionPayload) renderContextTab(state.sessionPayload);
      return;
    }

    if (target.closest('#btn-compact-cancel')) {
      state.compactConfirming = false;
      if (state.sessionPayload) renderContextTab(state.sessionPayload);
      return;
    }

    if (target.closest('#btn-compact-confirm')) {
      if (state.compactSending) return;
      state.compactSending = true;
      if (state.sessionPayload) renderContextTab(state.sessionPayload);
      try {
        if (!window.sidecar?.agent?.sendMessage) {
          throw new Error('当前环境不支持直接发送代理指令');
        }
        await window.sidecar.agent.sendMessage('/compact');
        state.compactConfirming = false;
        state.compactFeedback = {
          type: 'ok',
          text: '已发送 /compact 指令，等待代理完成上下文压缩…',
          ts: Date.now(),
        };
      } catch (err) {
        state.compactFeedback = {
          type: 'err',
          text: `发送失败：${err?.message || err}`,
          ts: Date.now(),
        };
      } finally {
        state.compactSending = false;
        if (state.sessionPayload) renderContextTab(state.sessionPayload);
        setTimeout(() => pollSession(true), 800);
      }
    }
  });

  // Keyboard support for clickable offender rows
  mainEl?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const fileRow = target.closest('[data-open-file]');
    if (fileRow) {
      ev.preventDefault();
      fileRow.click();
    }
  });

  // Floating SVG chart tooltip
  const tooltipEl = $('chart-tooltip');
  mainEl?.addEventListener('pointerover', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element) || !tooltipEl) return;
    const hit = target.closest('[data-tooltip]');
    if (!hit) return;
    try {
      const info = JSON.parse(decodeURIComponent(hit.getAttribute('data-tooltip') || ''));
      const rowsHtml = (info.rows || [])
        .map(([k, v]) => `<div class="tt-row"><span>${esc(k)}</span><span class="mono">${esc(v)}</span></div>`)
        .join('');
      tooltipEl.innerHTML = `<div class="tt-title">${esc(info.title || '')}</div>${rowsHtml}`;
      tooltipEl.classList.remove('hidden');
      positionTooltip(ev.clientX, ev.clientY);
    } catch {
      tooltipEl.classList.add('hidden');
    }
  });

  mainEl?.addEventListener('pointermove', (ev) => {
    if (!tooltipEl || tooltipEl.classList.contains('hidden')) return;
    positionTooltip(ev.clientX, ev.clientY);
  });

  mainEl?.addEventListener('pointerout', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element) || !tooltipEl) return;
    if (target.closest('[data-tooltip]')) {
      tooltipEl.classList.add('hidden');
    }
  });

  function positionTooltip(x, y) {
    if (!tooltipEl) return;
    const rect = tooltipEl.getBoundingClientRect();
    const left = Math.min(window.innerWidth - rect.width - 8, Math.max(8, x + 12));
    const top = Math.max(8, y - rect.height - 12);
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
  }

  // ---------- Live 1-second Reset Countdown Ticker ----------

  setInterval(() => {
    if (document.hidden) return;
    document.querySelectorAll('[data-reset-ts]').forEach((el) => {
      const ts = el.getAttribute('data-reset-ts');
      const win = el.getAttribute('data-reset-window') || '5h';
      if (ts) el.textContent = fmtCountdown(ts, win);
    });
  }, 1000);

  // ---------- Smart Adaptive Polling ----------

  function computePollDelay() {
    if (document.hidden) return POLL_HIDDEN_MS;
    const runState = state.sessionPayload?.meta?.runState || 'RUN_STATE_IDLE';
    const anySubRun = (state.sessionPayload?.subagents || []).some(
      (s) => s.runState === 'RUN_STATE_RUNNING',
    );
    if (runState === 'RUN_STATE_RUNNING' || anySubRun) return POLL_RUNNING_MS;
    return POLL_IDLE_MS;
  }

  function updateStatusBar() {
    const syncEl = $('status-sync');
    const pollEl = $('status-poll');
    if (syncEl) {
      if (state.consecutiveErrors > 0) {
        syncEl.textContent = `同步重试中 (${state.consecutiveErrors})`;
      } else if (state.lastSyncMs > 0) {
        syncEl.textContent = `已同步 ${fmtClockShort(state.lastSyncMs)}`;
      }
    }
    if (pollEl) {
      const ms = computePollDelay();
      pollEl.textContent = `${(ms / 1000).toFixed(1)}s`;
    }
  }

  async function pollSession(force = false) {
    const conv = getConvId();
    const q = new URLSearchParams();
    if (conv) q.set('conversationId', conv);
    if (!force && state.sessionEtag) q.set('etag', state.sessionEtag);
    if (force) q.set('force', '1');
    const data = await apiGet(`/api/session?${q.toString()}`);
    state.lastSyncMs = Date.now();
    state.consecutiveErrors = 0;

    if (data?.unchanged) {
      updateStatusBar();
      return;
    }

    state.sessionEtag = data?.etag || '';
    state.sessionPayload = data;
    renderHeader(data);
    updateTabBadgeTitle(data);
    renderContextTab(data);
    renderQuotaTab(data);
    updateStatusBar();
  }

  async function pollGlobal(force = false) {
    const conv = getConvId();
    const q = new URLSearchParams();
    if (conv) q.set('conversationId', conv);
    if (!force && state.globalEtag) q.set('etag', state.globalEtag);
    if (force) q.set('force', '1');
    const data = await apiGet(`/api/global?${q.toString()}`);
    state.globalLastFetch = Date.now();
    if (data?.unchanged) return;
    state.globalEtag = data?.etag || '';
    state.globalPayload = data;
    renderGlobalTab(data);
  }

  async function tick() {
    if (state.inFlight) return;
    state.inFlight = true;
    clearTimeout(state.pollTimer);
    try {
      await pollSession(false);
      if (state.tab === 'global' && Date.now() - state.globalLastFetch >= 5000) {
        await pollGlobal(false);
      }
    } catch {
      state.consecutiveErrors += 1;
      updateStatusBar();
    } finally {
      state.inFlight = false;
      const delay = computePollDelay();
      updateStatusBar();
      state.pollTimer = setTimeout(tick, delay);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      clearTimeout(state.pollTimer);
      tick();
    } else {
      updateStatusBar();
    }
  });

  // Boot
  tick();
})();
