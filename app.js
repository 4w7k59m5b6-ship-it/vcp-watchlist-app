/* VCP Watchlist PWA - Client-side Alpaca IEX Quote Viewer */
"use strict";

const STORAGE_KEY = "vcp_alpaca_settings_v1";
const DATA_BASE_URL = "https://data.alpaca.markets";
const INDEX_SYMBOLS = ["DIA", "QQQ", "SPY"];
const REQUEST_TIMEOUT_MS = 10000;
const LEVELS_PATH = "output/vcp_candidates.json";
const LEVELS_TTL_MS = 5 * 60 * 1000;
const LEVELS_RETRY_MS = 60 * 1000;
const LEVELS_STALE_DAYS = 4;

const DEFAULT_SETTINGS = {
  apiKey: "",
  secretKey: "",
  watchlistName: "VCP",
  baseUrl: "https://paper-api.alpaca.markets",
  refreshSec: 10,
  colorMode: "cn", // "cn" = 紅升綠跌, "us" = 綠升紅跌
  ghToken: "", // read-only GitHub token for the private vcp_auto_bot repo (optional)
  ghRepo: "4w7k59m5b6-ship-it/vcp_auto_bot",
  accountUsd: 0, // 本金 (USD)，0 表示隱藏入市量建議
  riskPct: 1.0, // 單筆最大止損風險 %
  maxPosPct: 20.0, // 單一持倉佔本金上限 %
};

/**
 * Pure helper functions (also exported for Node unit verification)
 */
function computeRowMetrics(asset, snapshot) {
  const symbol = String(asset.symbol || "").toUpperCase();
  const rawName = String(asset.name || symbol).trim();
  const name = rawName.length > 26 ? rawName.slice(0, 26) + "…" : rawName;

  if (!snapshot) {
    return {
      symbol,
      name,
      price: null,
      prevClose: null,
      changePct: null,
      volume: null,
      dailyBarT: null,
      avgVolume: null,
      volRatio: null,
    };
  }

  const tradePrice = snapshot.latestTrade && typeof snapshot.latestTrade.p === "number"
    ? snapshot.latestTrade.p
    : null;
  const dailyClose = snapshot.dailyBar && typeof snapshot.dailyBar.c === "number"
    ? snapshot.dailyBar.c
    : null;
  const prevClose = snapshot.prevDailyBar && typeof snapshot.prevDailyBar.c === "number"
    ? snapshot.prevDailyBar.c
    : null;

  const price = tradePrice ?? dailyClose ?? prevClose;
  const changePct =
    price !== null && prevClose !== null && prevClose > 0
      ? ((price - prevClose) / prevClose) * 100
      : null;

  const volume = snapshot.dailyBar && typeof snapshot.dailyBar.v === "number"
    ? snapshot.dailyBar.v
    : null;

  const dailyBarT = snapshot.dailyBar && snapshot.dailyBar.t ? snapshot.dailyBar.t : null;
  return { symbol, name, price, prevClose, changePct, volume, dailyBarT, avgVolume: null, volRatio: null };
}

/** ET calendar date (YYYY-MM-DD) for a given instant. */
function etDateString(now) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Fraction of the regular US session (09:30-16:00 ET) elapsed, used to scale the
 * 30D average volume. Returns 1 when the latest daily bar is not today's live
 * session (pre-market, after close, weekend, holiday) and null in the first 5 minutes.
 */
function getSessionFraction(dailyBarT, now = new Date()) {
  if (!dailyBarT || String(dailyBarT).slice(0, 10) !== etDateString(now)) return 1;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const pick = (t) => parseInt(parts.find((p) => p.type === t).value, 10);
  const hour = pick("hour") % 24;
  const mins = hour * 60 + pick("minute");
  const OPEN = 570;
  const CLOSE = 960;
  if (mins < OPEN || mins >= CLOSE) return 1;
  const elapsed = mins - OPEN;
  if (elapsed < 5) return null;
  return elapsed / (CLOSE - OPEN);
}

/** Mean daily volume of the last maxDays completed bars (excluding the live day). */
function avgVolumeFromBars(bars, excludeDate, maxDays = 30, minDays = 5) {
  if (!Array.isArray(bars)) return null;
  const vols = bars
    .filter((b) => b && typeof b.v === "number" && String(b.t).slice(0, 10) !== excludeDate)
    .map((b) => b.v)
    .slice(-maxDays);
  if (vols.length < minDays) return null;
  return vols.reduce((a, b) => a + b, 0) / vols.length;
}

/** Time-adjusted relative volume: today / (avg * sessionFraction). */
function computeVolRatio(volume, avgVolume, fraction) {
  if (volume === null || avgVolume === null || fraction === null) return null;
  if (!(avgVolume > 0) || !(fraction > 0)) return null;
  return volume / (avgVolume * fraction);
}

function formatRatio(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return `${val.toFixed(1)}x`;
}

function formatPrice(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return Number(val).toFixed(2);
}

function formatChangePct(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

function formatVolume(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  if (val >= 1e8) return `${(val / 1e8).toFixed(2)}億`;
  if (val >= 1e4) {
    const wan = val / 1e4;
    return wan >= 100 ? `${wan.toFixed(1)}萬` : `${wan.toFixed(2)}萬`;
  }
  return Math.round(val).toLocaleString("en-US");
}

function sortRows(rows, sortKey, sortDir) {
  const dir = sortDir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortKey === "symbol") {
      return a.symbol.localeCompare(b.symbol) * dir;
    }
    const va = a[sortKey];
    const vb = b[sortKey];
    if (va === null && vb === null) return a.symbol.localeCompare(b.symbol);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va === vb) return a.symbol.localeCompare(b.symbol);
    return (va - vb) * dir;
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeLevelSymbol(ticker) {
  return String(ticker || "").trim().toUpperCase().replace(/-/g, ".");
}

function positiveNumOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** Build {SYMBOL: {a, b, pivot, stop, chaseA, chaseB, aiScore}} from vcp_candidates.json. */
function parseLevels(json) {
  const map = {};
  if (!json || typeof json !== "object") return map;
  for (const list of [json.tier1, json.tier2, json.all_reviewed]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const sym = normalizeLevelSymbol(item && item.ticker);
      if (!sym || map[sym]) continue;
      map[sym] = {
        a: positiveNumOrNull(item.entry_a_price),
        b: positiveNumOrNull(item.entry_b_price),
        pivot: positiveNumOrNull(item.pivot_price),
        stop: positiveNumOrNull(item.stop_price),
        chaseA: positiveNumOrNull(item.chase_a_price),
        chaseB: positiveNumOrNull(item.chase_b_price),
        aiScore: positiveNumOrNull(item.ai_score),
      };
    }
  }
  return map;
}

/** Match vcp_auto_bot VIX exposure ceiling: VIX >= 25 -> 50%, >= 20 -> 75%, else 100%. */
function parseExposureCeiling(json) {
  const raw = json && json.market_filter ? json.market_filter.vix_str : "";
  const vix = parseFloat(String(raw || ""));
  if (!Number.isFinite(vix) || vix <= 0) return 100;
  if (vix >= 25) return 50;
  if (vix >= 20) return 75;
  return 100;
}

/** Match gha-utils get_vcp_rating_band multiplier (ai_score on 0-10 scale). */
function getRatingMultiplier(aiScore) {
  if (aiScore === null || aiScore === undefined) return 1.0;
  const s100 = aiScore * 10;
  if (s100 >= 90) return 1.75;
  if (s100 >= 80) return 1.0;
  if (s100 >= 70) return 0.75;
  return 0.0;
}

/**
 * Position sizing matching gha-utils compute_breakout_position_plan.
 * planMult = 0.5 for Plan A (pilot half-size) and 1.0 for Plan B (full confirmation).
 */
function computePositionShares(entry, stop, worstEntry, opts) {
  const accountUsd = Number(opts && opts.accountUsd);
  const riskPct = Number(opts && opts.riskPct);
  const maxPosPct = Number(opts && opts.maxPosPct);
  const exposureCeilingPct = Number(opts && opts.exposureCeilingPct != null ? opts.exposureCeilingPct : 100);
  const planMult = Number(opts && opts.planMult != null ? opts.planMult : 1.0);
  const maxStopRiskPct = 8.0;

  if (
    !entry || !stop || entry <= 0 || stop <= 0 || entry <= stop ||
    !(accountUsd > 0) || !(riskPct > 0) || !(maxPosPct > 0) ||
    !(exposureCeilingPct > 0) || !(planMult > 0)
  ) {
    return null;
  }

  const consEntry = worstEntry && worstEntry >= entry ? worstEntry : entry;
  const riskPerShare = consEntry - stop;
  if (!(riskPerShare > 0)) return null;

  const stopDistPct = (riskPerShare / consEntry) * 100;
  if (stopDistPct > maxStopRiskPct) {
    return { shares: 0, valueUsd: 0, reason: "stop_wide", stopDistPct };
  }

  const ratingMult = getRatingMultiplier(opts ? opts.aiScore : null);
  const scale = Math.min(1, Math.max(0, exposureCeilingPct / 100));
  const effRiskPct = riskPct * ratingMult * scale * planMult;
  if (!(effRiskPct > 0)) return null;

  const effMaxPosPct = Math.min(maxPosPct, exposureCeilingPct) * planMult;
  const sharesByRisk = Math.floor((accountUsd * (effRiskPct / 100)) / riskPerShare);
  const sharesByCap = Math.floor((accountUsd * (effMaxPosPct / 100)) / consEntry);
  const shares = Math.max(0, Math.min(sharesByRisk, sharesByCap));
  const valueUsd = shares * consEntry;
  const reason = shares === 0 ? "cap_zero" : (sharesByCap < sharesByRisk ? "cap" : "risk");

  return { shares, valueUsd, reason, stopDistPct };
}

function formatUsdShort(val) {
  if (!Number.isFinite(val) || val <= 0) return "$0";
  if (val >= 1000) return `$${(val / 1000).toFixed(1)}k`;
  return `$${Math.round(val)}`;
}

function formatOnePlanSize(label, plan) {
  if (!plan) return "";
  if (plan.reason === "stop_wide") return `${label} 0股(止損>8%)`;
  if (plan.shares === 0) return `${label} 0股(超上限)`;
  return `${label} ${plan.shares}股 (${formatUsdShort(plan.valueUsd)})`;
}

function formatSizingLine(levels, opts) {
  if (!levels || !opts || !(Number(opts.accountUsd) > 0) || levels.stop === null) return "";
  const baseOpts = {
    accountUsd: opts.accountUsd,
    riskPct: opts.riskPct,
    maxPosPct: opts.maxPosPct,
    exposureCeilingPct: opts.exposureCeilingPct,
    aiScore: levels.aiScore,
  };
  const parts = [];
  if (levels.a !== null) {
    const planA = computePositionShares(levels.a, levels.stop, levels.chaseA, { ...baseOpts, planMult: 0.5 });
    const txtA = formatOnePlanSize("A(半倉)", planA);
    if (txtA) parts.push(txtA);
  }
  if (levels.b !== null) {
    const planB = computePositionShares(levels.b, levels.stop, levels.chaseB, { ...baseOpts, planMult: 1.0 });
    const txtB = formatOnePlanSize("B(標準)", planB);
    if (txtB) parts.push(txtB);
  }
  return parts.length > 0 ? `倉位：${parts.join(" · ")}` : "";
}

/** vcp_auto_bot writes updated_at as a naive HKT string: "YYYY-MM-DD HH:MM:SS". */
function parseUpdatedAt(str) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(String(str || "").trim());
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}+08:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isLevelsStale(updatedAt, now = new Date(), maxDays = LEVELS_STALE_DAYS) {
  if (!(updatedAt instanceof Date)) return true;
  return now.getTime() - updatedAt.getTime() > maxDays * 86400000;
}

function formatLevelsLine(levels) {
  if (!levels) return "";
  const parts = [];
  if (levels.a !== null) parts.push(`A ${levels.a.toFixed(2)}`);
  if (levels.b !== null) parts.push(`B ${levels.b.toFixed(2)}`);
  if (levels.pivot !== null && levels.pivot !== levels.b) parts.push(`P ${levels.pivot.toFixed(2)}`);
  if (levels.stop !== null) parts.push(`止損 ${levels.stop.toFixed(2)}`);
  return parts.join(" · ");
}

/** Distance of the live price to the B trigger (falls back to pivot). */
function triggerInfo(price, levels) {
  if (price === null || price === undefined || !levels) return null;
  const useB = levels.b !== null;
  const ref = useB ? levels.b : levels.pivot;
  if (ref === null || ref === undefined) return null;
  const pct = ((price - ref) / ref) * 100;
  return { label: useB ? "B" : "P", pct, broken: price >= ref };
}

function formatTrigger(info) {
  if (!info) return "";
  const sign = info.pct > 0 ? "+" : "";
  return `${info.broken ? "已破" : "距"}${info.label} ${sign}${info.pct.toFixed(1)}%`;
}

/**
 * Row breakout highlight tier:
 * - "b": price >= B and volRatio >= 1.5 (takes priority over "a")
 * - "a": price >= A and volRatio >= 1.5
 * - "": no highlight (also suppressed when levels are stale or values missing)
 */
function getBreakoutTier(price, volRatio, levels, isStale = false) {
  if (
    isStale ||
    !levels ||
    typeof price !== "number" ||
    Number.isNaN(price) ||
    typeof volRatio !== "number" ||
    Number.isNaN(volRatio) ||
    volRatio < 1.5
  ) {
    return "";
  }
  if (typeof levels.b === "number" && price >= levels.b) return "b";
  if (typeof levels.a === "number" && price >= levels.a) return "a";
  return "";
}

// Export pure functions when running under Node.js for automated verification
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    computeRowMetrics,
    formatPrice,
    formatChangePct,
    formatVolume,
    sortRows,
    escapeHtml,
    etDateString,
    getSessionFraction,
    avgVolumeFromBars,
    computeVolRatio,
    formatRatio,
    normalizeLevelSymbol,
    parseLevels,
    parseUpdatedAt,
    isLevelsStale,
    formatLevelsLine,
    triggerInfo,
    formatTrigger,
    getBreakoutTier,
    parseExposureCeiling,
    getRatingMultiplier,
    computePositionShares,
    formatUsdShort,
    formatSizingLine,
  };
}

// Browser runtime
if (typeof window !== "undefined" && typeof document !== "undefined") {
  const state = {
    settings: { ...DEFAULT_SETTINGS },
    rows: [],
    sortKey: "changePct",
    sortDir: "desc",
    timerId: null,
    isFetching: false,
    barsCache: { key: "", map: {} },
    levels: { map: {}, updatedAt: null, exposureCeilingPct: 100, ts: 0, sig: "", status: "off", error: "" },
  };

  const els = {
    watchlistTitle: document.getElementById("watchlistTitle"),
    stockCountBadge: document.getElementById("stockCountBadge"),
    statusText: document.getElementById("statusText"),
    updatedAt: document.getElementById("updatedAt"),
    listContainer: document.getElementById("listContainer"),
    refreshBtn: document.getElementById("refreshBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    settingsModal: document.getElementById("settingsModal"),
    closeModalBtn: document.getElementById("closeModalBtn"),
    settingsForm: document.getElementById("settingsForm"),
    inputApiKey: document.getElementById("inputApiKey"),
    inputSecretKey: document.getElementById("inputSecretKey"),
    toggleSecretBtn: document.getElementById("toggleSecretBtn"),
    inputWatchlist: document.getElementById("inputWatchlist"),
    inputRefreshSec: document.getElementById("inputRefreshSec"),
    inputColorMode: document.getElementById("inputColorMode"),
    inputBaseUrl: document.getElementById("inputBaseUrl"),
    clearKeysBtn: document.getElementById("clearKeysBtn"),
    inputGhToken: document.getElementById("inputGhToken"),
    inputGhRepo: document.getElementById("inputGhRepo"),
    inputAccountUsd: document.getElementById("inputAccountUsd"),
    inputRiskPct: document.getElementById("inputRiskPct"),
    inputMaxPosPct: document.getElementById("inputMaxPosPct"),
  };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(next) {
    state.settings = { ...DEFAULT_SETTINGS, ...next };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
    applyThemeAndHeader();
  }

  function applyThemeAndHeader() {
    document.body.dataset.colorMode = state.settings.colorMode || "cn";
    els.watchlistTitle.textContent = state.settings.watchlistName || "VCP";
  }

  function setStatus(msg, isError = false) {
    els.statusText.textContent = msg;
    els.statusText.classList.toggle("error", isError);
  }

  async function alpacaFetch(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        method: "GET",
        headers: {
          "APCA-API-KEY-ID": state.settings.apiKey,
          "APCA-API-SECRET-KEY": state.settings.secretKey,
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const err = new Error(`HTTP ${resp.status}${errText ? ": " + errText.slice(0, 80) : ""}`);
        err.status = resp.status;
        throw err;
      }
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function updateIndexBar(snapshots) {
    for (const sym of INDEX_SYMBOLS) {
      const el = document.getElementById(`idx-${sym}`);
      if (!el) continue;
      const m = computeRowMetrics({ symbol: sym, name: sym }, snapshots[sym]);
      el.textContent = formatChangePct(m.changePct);
      el.className = "market-val " + (m.changePct > 0 ? "up" : m.changePct < 0 ? "down" : "flat");
    }
  }

  function renderSortArrows() {
    document.querySelectorAll(".sort-btn").forEach((btn) => {
      const key = btn.dataset.sort;
      const active =
        key === state.sortKey || (key === "volume" && state.sortKey === "volRatio");
      btn.classList.toggle("active", active);
      const arrowEl = btn.querySelector(".sort-arrow");
      if (!arrowEl) return;
      if (key === "volume") {
        const lbl = document.getElementById("volLabel");
        if (lbl) lbl.textContent = state.sortKey === "volRatio" ? "量比" : "成交量";
      }
      if (active) {
        arrowEl.textContent = state.sortDir === "desc" ? "↓" : "↑";
      } else {
        arrowEl.textContent = key === "symbol" ? "" : "↕";
      }
    });
  }

  function renderList() {
    renderSortArrows();
    els.stockCountBadge.textContent = String(state.rows.length);

    if (!state.settings.apiKey || !state.settings.secretKey) {
      els.listContainer.innerHTML = `
        <div class="empty-state">
          <h3>尚未設定 Alpaca API Key</h3>
          <p>請先輸入你嘅免費 Alpaca Paper API Key。<br/>Key 只會儲存在你部手機瀏覽器本機，安全唔會外洩。</p>
          <button id="openSetupInline" class="btn-primary" style="max-width:200px;margin:0 auto;">立即設定 Key</button>
        </div>
      `;
      const btn = document.getElementById("openSetupInline");
      if (btn) btn.addEventListener("click", openModal);
      return;
    }

    if (state.rows.length === 0) {
      els.listContainer.innerHTML = `
        <div class="empty-state">
          <h3>${escapeHtml(state.settings.watchlistName)} 暫時未有股票</h3>
          <p>今日未有符合 AI ≥ 8.0 分嘅 VCP 標的，或者等待下一次 <code>vcp_auto_bot</code> 排程自動更新。</p>
        </div>
      `;
      return;
    }

    const sorted = sortRows(state.rows, state.sortKey, state.sortDir);
    els.listContainer.innerHTML = sorted
      .map((row) => {
        const cls = row.changePct > 0 ? "up" : row.changePct < 0 ? "down" : "flat";
        const tvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(row.symbol)}`;
        const trig = triggerInfo(row.price, row.levels);
        const trigHtml = trig
          ? `<div class="vol-ratio${trig.broken ? " hot" : ""}">${formatTrigger(trig)}</div>`
          : "";
        const levelsLine = formatLevelsLine(row.levels);
        const levelsHtml = levelsLine
          ? `<div class="levels-line${row.levelsStale ? " stale" : ""}">${escapeHtml(levelsLine)}</div>`
          : "";
        const sizingLine = formatSizingLine(row.levels, {
          accountUsd: state.settings.accountUsd,
          riskPct: state.settings.riskPct,
          maxPosPct: state.settings.maxPosPct,
          exposureCeilingPct: state.levels.exposureCeilingPct,
        });
        const sizingHtml = sizingLine
          ? `<div class="sizing-line${row.levelsStale ? " stale" : ""}">${escapeHtml(sizingLine)}</div>`
          : "";
        const sigTier = getBreakoutTier(row.price, row.volRatio, row.levels, row.levelsStale);
        const rowCls = sigTier ? `stock-row signal-${sigTier}` : "stock-row";
        return `
          <a class="${rowCls}" href="${tvUrl}" target="_blank" rel="noopener noreferrer">
            <div class="cell-name">
              <div class="company-name">${escapeHtml(row.name)}</div>
              <div class="ticker-sub">
                <span class="us-badge">US</span>
                <span class="ticker-code">${escapeHtml(row.symbol)}</span>
              </div>
            </div>
            <div class="cell-num">${formatPrice(row.price)}${trigHtml}</div>
            <div class="cell-num ${cls}">${formatChangePct(row.changePct)}</div>
            <div class="cell-num cell-vol">${formatVolume(row.volume)}<div class="vol-ratio${row.volRatio !== null && row.volRatio >= 1.5 ? " hot" : ""}">${formatRatio(row.volRatio)}</div></div>
            ${levelsHtml}${sizingHtml}
          </a>
        `;
      })
      .join("");
    if (sorted.some((r) => formatLevelsLine(r.levels))) {
      els.listContainer.insertAdjacentHTML(
        "beforeend",
        '<div class="levels-legend">' +
          'A＝初級突破買點　B＝前高突破買點　P＝Pivot 樞紐價　止損＝跌破即離場<br/>' +
          '距 B：現價相對 B 價嘅百分比；已破 B：現價 ≥ B 價<br/>' +
          '<span class="legend-swatch sw-a"></span>≥A + 1.5x量（初級放量）　' +
          '<span class="legend-swatch sw-b"></span>≥B + 1.5x量（確認放量突破）' +
        '</div>'
      );
    }
  }

  /** 30D average IEX volume per symbol; cached per (ET date + symbol set). Failures degrade to no ratio. */
  async function loadAvgVolumes(symbols) {
    const key = `${etDateString(new Date())}|${[...symbols].sort().join(",")}`;
    if (state.barsCache.key === key) return state.barsCache.map;
    const map = {};
    try {
      const start = new Date(Date.now() - 70 * 86400000).toISOString();
      const qs = encodeURIComponent(symbols.join(","));
      const data = await alpacaFetch(
        `${DATA_BASE_URL}/v2/stocks/bars?symbols=${qs}&timeframe=1Day&start=${encodeURIComponent(start)}&limit=10000&feed=iex`
      );
      for (const sym of symbols) {
        map[sym] = (data && data.bars && data.bars[sym]) || [];
      }
      state.barsCache = { key, map };
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) throw err;
    }
    return map;
  }

  /** Read A/B/pivot/stop levels from the private vcp_auto_bot repo. Never throws; degrades to no levels. */
  async function loadLevels() {
    const { ghToken, ghRepo } = state.settings;
    if (!ghToken || !ghRepo) {
      state.levels = { map: {}, updatedAt: null, ts: 0, sig: "", status: "off", error: "" };
      return;
    }
    const sig = `${ghRepo}|${ghToken}`;
    const fresh =
      state.levels.sig === sig &&
      Date.now() - state.levels.ts < (state.levels.status === "error" ? LEVELS_RETRY_MS : LEVELS_TTL_MS);
    if (fresh) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const resp = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${LEVELS_PATH}`, {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: "application/vnd.github.raw+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const json = await resp.json();
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        throw new Error("格式錯誤");
      }
      state.levels = {
        map: parseLevels(json),
        updatedAt: parseUpdatedAt(json.updated_at),
        exposureCeilingPct: parseExposureCeiling(json),
        ts: Date.now(),
        sig,
        status: "ok",
        error: "",
      };
    } catch (err) {
      const reason = err && err.name === "AbortError" ? "逢時" : (err && err.message) || "未知錯誤";
      // Fallback: levels unavailable -> hide them (rows keep price/volume), retry soon.
      state.levels = { map: {}, updatedAt: null, exposureCeilingPct: 100, ts: Date.now(), sig, status: "error", error: reason };
    } finally {
      clearTimeout(timer);
    }
  }

  function levelsStatusSuffix() {
    const lv = state.levels;
    if (lv.status === "off") return { text: "", isError: false };
    if (lv.status === "error") return { text: " · 價位暫無", isError: false };
    const d = lv.updatedAt;
    const label = d ? `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "未知日期";
    if (isLevelsStale(d)) return { text: ` · ⚠ 價位資料過舊 (${label})`, isError: true };
    return { text: ` · 價位 ${label}`, isError: false };
  }

  async function refreshQuotes() {
    if (state.isFetching) return;
    if (!state.settings.apiKey || !state.settings.secretKey) {
      setStatus("請點擊右上角 ⚙ 設定 Alpaca Key");
      renderList();
      return;
    }

    state.isFetching = true;
    els.refreshBtn.classList.add("spinning");
    try {
      const base = (state.settings.baseUrl || DEFAULT_SETTINGS.baseUrl).replace(/\/+$/, "");
      const watchlists = await alpacaFetch(`${base}/v2/watchlists`);
      const targetName = (state.settings.watchlistName || "VCP").trim();
      const matched = Array.isArray(watchlists)
        ? watchlists.find((w) => String(w.name || "").trim() === targetName)
        : null;

      let assets = [];
      if (matched && matched.id) {
        const detail = await alpacaFetch(`${base}/v2/watchlists/${matched.id}`);
        assets = Array.isArray(detail.assets) ? detail.assets : [];
      }

      const symbols = assets.map((a) => String(a.symbol || "").toUpperCase()).filter(Boolean);
      const querySymbols = Array.from(new Set([...symbols, ...INDEX_SYMBOLS]));

      let snapshots = {};
      if (querySymbols.length > 0) {
        const qs = encodeURIComponent(querySymbols.join(","));
        snapshots = await alpacaFetch(`${DATA_BASE_URL}/v2/stocks/snapshots?symbols=${qs}&feed=iex`);
      }

      updateIndexBar(snapshots || {});
      const barsMap = symbols.length > 0 ? await loadAvgVolumes(symbols) : {};
      await loadLevels();
      const levelsStale = isLevelsStale(state.levels.updatedAt);
      const nowDate = new Date();
      state.rows = assets.map((a) => {
        const sym = String(a.symbol || "").toUpperCase();
        const row = computeRowMetrics(a, snapshots ? snapshots[sym] : null);
        const excludeDate = row.dailyBarT ? String(row.dailyBarT).slice(0, 10) : "";
        row.avgVolume = avgVolumeFromBars(barsMap[sym], excludeDate);
        row.volRatio = computeVolRatio(
          row.volume,
          row.avgVolume,
          getSessionFraction(row.dailyBarT, nowDate)
        );
        row.levels = state.levels.map[normalizeLevelSymbol(sym)] || null;
        row.levelsStale = levelsStale;
        return row;
      });

      const nowStr = new Date().toLocaleTimeString("zh-HK", { hour12: false });
      els.updatedAt.textContent = `IEX ${nowStr}`;
      if (!matched) {
        setStatus(`未搵到名為「${targetName}」嘅 Watchlist`, true);
      } else {
        const sfx = levelsStatusSuffix();
        setStatus(
          `已同步 Alpaca · ${state.settings.refreshSec > 0 ? `每 ${state.settings.refreshSec} 秒` : "手動"}${sfx.text}`,
          sfx.isError
        );
      }
      renderList();
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        stopPolling();
        setStatus("API Key 無效或權限不足 (401/403)，請重新設定", true);
        openModal();
      } else if (err && err.name === "AbortError") {
        setStatus("連線逾時，請稍後重試", true);
      } else {
        setStatus(`更新失敗：${err.message || err}`, true);
      }
    } finally {
      state.isFetching = false;
      els.refreshBtn.classList.remove("spinning");
    }
  }

  function stopPolling() {
    if (state.timerId !== null) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  function startPolling() {
    stopPolling();
    const sec = Number(state.settings.refreshSec || 0);
    if (sec > 0 && state.settings.apiKey && state.settings.secretKey && !document.hidden) {
      state.timerId = setInterval(refreshQuotes, sec * 1000);
    }
  }

  function openModal() {
    els.inputApiKey.value = state.settings.apiKey || "";
    els.inputSecretKey.value = state.settings.secretKey || "";
    els.inputWatchlist.value = state.settings.watchlistName || "VCP";
    els.inputRefreshSec.value = String(state.settings.refreshSec ?? 10);
    els.inputColorMode.value = state.settings.colorMode || "cn";
    els.inputBaseUrl.value = state.settings.baseUrl || DEFAULT_SETTINGS.baseUrl;
    els.inputGhToken.value = state.settings.ghToken || "";
    els.inputGhRepo.value = state.settings.ghRepo || DEFAULT_SETTINGS.ghRepo;
    els.inputAccountUsd.value = state.settings.accountUsd > 0 ? String(state.settings.accountUsd) : "";
    els.inputRiskPct.value = String(state.settings.riskPct ?? DEFAULT_SETTINGS.riskPct);
    els.inputMaxPosPct.value = String(state.settings.maxPosPct ?? DEFAULT_SETTINGS.maxPosPct);
    els.settingsModal.classList.remove("hidden");
  }

  function closeModal() {
    els.settingsModal.classList.add("hidden");
  }

  function init() {
    state.settings = loadSettings();
    applyThemeAndHeader();

    els.refreshBtn.addEventListener("click", refreshQuotes);
    els.settingsBtn.addEventListener("click", openModal);
    els.closeModalBtn.addEventListener("click", closeModal);
    els.settingsModal.addEventListener("click", (e) => {
      if (e.target === els.settingsModal) closeModal();
    });

    els.toggleSecretBtn.addEventListener("click", () => {
      const isPwd = els.inputSecretKey.type === "password";
      els.inputSecretKey.type = isPwd ? "text" : "password";
      els.toggleSecretBtn.textContent = isPwd ? "隱藏" : "顯示";
    });

    els.clearKeysBtn.addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEY);
      state.settings = { ...DEFAULT_SETTINGS };
      state.rows = [];
      stopPolling();
      applyThemeAndHeader();
      renderList();
      setStatus("已清除本機 Key");
      closeModal();
    });

    els.settingsForm.addEventListener("submit", (e) => {
      e.preventDefault();
      saveSettings({
        apiKey: els.inputApiKey.value.trim(),
        secretKey: els.inputSecretKey.value.trim(),
        watchlistName: els.inputWatchlist.value.trim() || "VCP",
        refreshSec: Number(els.inputRefreshSec.value),
        colorMode: els.inputColorMode.value,
        baseUrl: els.inputBaseUrl.value,
        ghToken: els.inputGhToken.value.trim(),
        ghRepo: els.inputGhRepo.value.trim() || DEFAULT_SETTINGS.ghRepo,
        accountUsd: Math.max(0, Number(els.inputAccountUsd.value) || 0),
        riskPct: Number(els.inputRiskPct.value) > 0 ? Number(els.inputRiskPct.value) : DEFAULT_SETTINGS.riskPct,
        maxPosPct: Number(els.inputMaxPosPct.value) > 0 ? Number(els.inputMaxPosPct.value) : DEFAULT_SETTINGS.maxPosPct,
      });
      closeModal();
      refreshQuotes();
      startPolling();
    });

    document.querySelectorAll(".sort-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.sort;
        if (key === "volume") {
          // Tap cycles: volume (desc) -> volume ratio (desc) -> volume (desc)
          state.sortKey = state.sortKey === "volume" ? "volRatio" : "volume";
          state.sortDir = "desc";
        } else if (state.sortKey === key) {
          state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
        } else {
          state.sortKey = key;
          state.sortDir = key === "symbol" ? "asc" : "desc";
        }
        renderList();
      });
    });

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        stopPolling();
      } else {
        refreshQuotes();
        startPolling();
      }
    });

    if (!state.settings.apiKey || !state.settings.secretKey) {
      renderList();
      openModal();
    } else {
      refreshQuotes();
      startPolling();
    }
  }

  init();
}
